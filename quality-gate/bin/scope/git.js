"use strict";

const { spawnSync } = require("node:child_process");
const messages = require("./messages.en.json");
const { guardedGitSync } = require("./git-guard.js");

const LARGE_OUTPUT_LIMIT = 64 * 1024 * 1024;

function quoteForDisplay(value) {
  if (/^[A-Za-z0-9_./:=@-]+$/.test(value)) return value;
  return '"' + value.replace(/(["\\$`])/g, "\\$1") + '"';
}

function commandLine(command, args) {
  return [command, ...args].map(quoteForDisplay).join(" ");
}

function recordCommand(command, args, result) {
  return {
    command: commandLine(command, args),
    exitCode: result.status ?? null,
    stderr: String(result.stderr || result.error?.message || "").trim().slice(0, 4000)
  };
}

function scopeError(code, message, details) {
  return Object.assign(new Error(message), {
    name: "ScopeResolutionError", code, exitCode: 3, details
  });
}

/** The guard's refusals a person can act on (git-guard.js): each is a scope error with its own reason and next step. */
const GUARD_REFUSALS = new Set(["GIT_FOREIGN_WORKTREE", "GIT_TOO_OLD", "GIT_GUARD_UNREADABLE"]);

function guardRefusalError(refusal, command, context) {
  const message = context.message ?? ((key, values = {}) => messages[key].replace(/\{(\w+)\}/g, (_, name) => String(values[name])));
  const values = { ...refusal.values };
  let key = refusal.code;
  if (key === "GIT_TOO_OLD" && !values.version) key = "GIT_TOO_OLD_UNKNOWN";
  if (key === "GIT_GUARD_UNREADABLE" && !values.detail) values.detail = message("GIT_GUARD_CONFIG_CUT");
  return scopeError(refusal.code, message(key, values), { ...context, command, commandExitCode: null, stderr: refusal.message });
}

function assertGitCommandSucceeded(result, args, purpose, context = {}, options = {}) {
  if (!result.error && result.status === 0) return;
  if (options.allowBufferLimit && result.error?.code === "ENOBUFS") return;
  const message = context.message ?? ((key) => messages[key]);
  const { command, exitCode, stderr } = recordCommand("git", args, result);
  if (GUARD_REFUSALS.has(result.error?.code)) throw guardRefusalError(result.error, command, context);
  const values = {
    purpose: message(purpose), command, exitCode: exitCode ?? message("GIT_SCOPE_NO_STATUS"),
    stderr: stderr || message("GIT_SCOPE_COMMAND_FAILED")
  };
  const diagnostic = context.message?.("GIT_SCOPE_RESOLUTION_FAILED", values) ??
    messages.GIT_SCOPE_RESOLUTION_FAILED.replace(/\{(\w+)\}/g, (_, key) => values[key]);
  throw scopeError("GIT_SCOPE_RESOLUTION_FAILED", diagnostic, { ...context, command, commandExitCode: exitCode, stderr });
}

// Every git call goes through the guard (git-guard.js): a repository's own settings can start no program. The command
// line recorded for the manifest stays the one the caller asked for.
function runCapturedLarge(command, args, cwd, encoding = "utf8", input, env = process.env) {
  const options = { encoding, input, timeout: 60000, maxBuffer: LARGE_OUTPUT_LIMIT };
  if (command === "git") return guardedGitSync(args, cwd, options, env);
  return spawnSync(command, args, { ...options, cwd, env });
}

function gitChecked(cwd, args, purpose, context = {}, options = {}) {
  const result = runCapturedLarge("git", args, cwd, options.encoding, options.input, options.env ?? process.env);
  context.commands?.push(recordCommand("git", args, result));
  assertGitCommandSucceeded(result, args, purpose, context, options);
  return result.stdout;
}

function splitNul(text) {
  return String(text || "").split("\0").filter(Boolean);
}

function* parseNumstatZ(text) {
  const tokens = splitNul(text);
  let commit = null;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const header = /^\n?commit:([a-f0-9]+)$/.exec(token);
    if (header) {
      commit = header[1];
      continue;
    }
    const entry = /^\n?(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(token);
    if (!entry) continue;
    // A rename has an empty path field followed by the old and new paths.
    const file = entry[3] || tokens[index + 2];
    if (!entry[3]) index += 2;
    yield { file, commit, additions: Number(entry[1]), deletions: Number(entry[2]), binary: entry[1] === "-" };
  }
}

function pinRange(targetPath, range, context) {
  const { base, head } = range;
  const resolve = (ref) => gitChecked(targetPath,
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], "gitPinRevision", context).trim();
  const headSha = resolve(head || "HEAD");
  // Like the integrated planner, a changed scope with only a head compares that head with its parent.
  // A root commit has no parent, so resolving the base fails as an unresolved revision.
  const baseRef = base || (head && context?.scope === "changed" ? `${headSha}~1` : "HEAD");
  const baseSha = baseRef === (head || "HEAD") ? headSha : resolve(baseRef);
  const mergeBase = baseSha === headSha ? headSha : gitChecked(targetPath,
    ["merge-base", baseSha, headSha], "gitMergeBase", context).trim();
  return { base, head, baseSha, headSha, mergeBase };
}

function createRevisionView(targetPath, pinned, context) {
  if (!pinned) return null;
  const { headSha } = pinned;
  const prefix = gitChecked(targetPath, ["rev-parse", "--show-prefix"], "gitTargetPrefix", context).replace(/\r?\n$/, "");
  const tree = gitChecked(targetPath, ["ls-tree", "-r", "-z", "--full-tree", headSha], "gitListPinnedTree", context);
  const entries = new Map();
  for (const item of splitNul(tree)) {
    const tab = item.indexOf("\t");
    const file = item.slice(tab + 1);
    if (!file.startsWith(prefix)) continue;
    const [mode, , oid] = item.slice(0, tab).split(" ");
    entries.set(file.slice(prefix.length), { mode, oid });
  }

  const has = (file) => entries.has(file);
  const isBlob = (file) => /^100[67][0-7]{2}$/.test(entries.get(file)?.mode || "");
  function readMany(rels) {
    const files = [...new Set(rels)];
    const ids = [...new Set(files.filter(isBlob).map((file) => entries.get(file).oid))];
    const blobs = new Map();
    for (let offset = 0; offset < ids.length; offset += 128) {
      const batch = ids.slice(offset, offset + 128);
      const output = gitChecked(targetPath, ["cat-file", "--batch"], "gitReadPinnedBlobs", context, {
        encoding: null, input: batch.join("\n") + "\n"
      });
      let cursor = 0;
      for (const id of batch) {
        const newline = output.indexOf(10, cursor);
        const header = newline < 0 ? null : /^([a-f0-9]+) blob (\d+)$/.exec(output.toString("ascii", cursor, newline));
        const end = header ? newline + 1 + Number(header[2]) : -1;
        if (!header || header[1] !== id || output[end] !== 10) {
          const key = "GIT_SCOPE_BLOB_RESPONSE_INVALID";
          throw scopeError("GIT_SCOPE_RESOLUTION_FAILED", context?.message?.(key) ?? messages[key], context);
        }
        blobs.set(id, output.subarray(newline + 1, end));
        cursor = end + 1;
      }
    }
    return new Map(files.map((file) => [file, isBlob(file) ? blobs.get(entries.get(file).oid) : null]));
  }
  return {
    headSha, entries, has, isBlob, readMany,
    readText: (file) => readMany([file]).get(file)?.toString("utf8") ?? null
  };
}

module.exports = {
  LARGE_OUTPUT_LIMIT, assertGitCommandSucceeded, commandLine, createRevisionView,
  gitChecked, parseNumstatZ, pinRange, quoteForDisplay, recordCommand, runCapturedLarge, scopeError, splitNul
};
