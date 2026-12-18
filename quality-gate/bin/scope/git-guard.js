"use strict";

// What makes a git process safe to start on a repository someone else wrote, for the legacy Quality gate. This is a
// copy of the rules of jgates/src/core/snapshot/git-guard.ts: this package is plain CommonJS with no build and imports
// nothing from jgates/ (ADR-0029). tests/git-guard.test.js keeps the two level.
//
// A repository can name programs that git starts by itself, also during commands that only read: a file monitor,
// external diff, text conversion and content filters, merge drivers, hooks, transports, a pager. The guard keeps all
// of them from running. Every override travels in git's environment configuration (GIT_CONFIG_COUNT,
// GIT_CONFIG_KEY_n, GIT_CONFIG_VALUE_n), never in the repository and never as `-c`. There is no switch that turns it off.

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

/** A refusal: `values` holds what its localized message names (scope/git.js turns it into a scope error). */
function guardError(code, message, values = {}) {
  return Object.assign(new Error(`${code}: ${message}`), { name: "GitGuardError", code, values });
}

/** Configuration that wins over the repository's on every call. */
const GUARD_CONFIG = Object.freeze({
  "core.fsmonitor": "false",
  "core.hooksPath": os.devNull,
  "diff.external": "",
  "protocol.allow": "never",
  "core.pager": "cat"
});

/** Variables that would point git at another repository, index or work tree than the one asked for. */
const GIT_REDIRECTS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE"];

/** Inherited variables that would start a program or hide the configuration the guard reads. */
const GIT_REMOVED = ["GIT_CONFIG", "GIT_EXTERNAL_DIFF", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_ASKPASS", "GIT_ATTR_SOURCE"];

/**
 * The only inherited GIT_CONFIG_* variables kept: they choose which file git reads as the user's or the system's
 * configuration (a person's or a CI's safe.directory, for example). The guard reads the list those files give, with the
 * same variables, and overrides every driver it finds there.
 */
const GIT_CONFIG_KEPT = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"];

function appendConfig(env, pairs) {
  let count = Number(env.GIT_CONFIG_COUNT ?? "0");
  if (!Number.isInteger(count) || count < 0) count = 0;
  const out = { ...env };
  for (const [key, value] of pairs) {
    out[`GIT_CONFIG_KEY_${count}`] = key;
    out[`GIT_CONFIG_VALUE_${count}`] = value;
    count += 1;
  }
  out.GIT_CONFIG_COUNT = String(count);
  return out;
}

/**
 * The environment of a guarded git process: redirecting and program-starting variables removed (every inherited
 * GIT_CONFIG_* too, except GIT_CONFIG_KEPT), no pager, no prompt, no optional locks, no lazy fetch, no allowed protocol,
 * and GUARD_CONFIG.
 */
function guardEnv(env) {
  const clean = {};
  for (const [name, value] of Object.entries(env)) {
    const upper = name.toUpperCase();
    if ((upper.startsWith("GIT_CONFIG_") && !GIT_CONFIG_KEPT.includes(upper)) || GIT_REMOVED.includes(upper) || GIT_REDIRECTS.includes(upper)) continue;
    clean[name] = value;
  }
  const base = {
    ...clean,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_PAGER: "cat",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1"
  };
  return appendConfig(base, Object.entries(GUARD_CONFIG));
}

/** The commands whose output may run a diff driver: they get no external diff, no text conversion and no color. */
const DIFF_VERBS = new Set(["diff", "show", "log"]);
const DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-color"];
/** Arguments that would turn back on what DIFF_FLAGS turn off. */
const DIFF_REENABLERS = new Set(["--ext-diff", "--textconv"]);
/**
 * The commands that compare the work tree and would start a git inside each submodule to see whether its work tree
 * changed. That git reads the submodule's own configuration, whose drivers the guard never read: they get
 * SUBMODULE_FLAGS, which still report a submodule whose recorded commit changed.
 */
const WORKTREE_VERBS = new Set(["status", "diff", "diff-files", "diff-index"]);
const SUBMODULE_FLAGS = ["--ignore-submodules=dirty"];
/** Arguments that would look into a submodule's work tree again. */
const SUBMODULE_REENABLERS = new Set(["--ignore-submodules=none", "--ignore-submodules=untracked"]);

/** Global options of git that take their value in the next argument. */
const GLOBAL_WITH_VALUE = new Set(["-C", "-c", "--config-env", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--list-cmds", "--attr-source"]);

function splitKey(key) {
  const first = key.indexOf(".");
  const last = key.lastIndexOf(".");
  if (first <= 0 || last === key.length - 1) return null;
  return {
    section: key.slice(0, first).toLowerCase(),
    subsection: first === last ? null : key.slice(first + 1, last),
    variable: key.slice(last + 1).toLowerCase()
  };
}

function driverKind({ section, subsection, variable }) {
  if (section === "filter" && subsection !== null && ["clean", "smudge", "process", "required"].includes(variable)) return "filter";
  if (section === "diff" && subsection !== null && (variable === "textconv" || variable === "command")) return "diff";
  if (section === "merge" && subsection !== null && variable === "driver") return "merge";
  if (section === "gpg" && variable === "program") return "signature";
  if (section === "log" && subsection === null && variable === "showsignature") return "signature";
  return null;
}

/** True for a key the guard sets or overrides: a caller may not set it. Section and variable names are case-insensitive. */
function guardedKey(key) {
  const parts = splitKey(key);
  if (!parts) return false;
  const plain = `${parts.section}.${parts.variable}`;
  if (parts.subsection === null && Object.keys(GUARD_CONFIG).some((k) => k.toLowerCase() === plain)) return true;
  return driverKind(parts) !== null;
}

/**
 * The arguments git receives: `--no-ext-diff --no-textconv --no-color` right after `diff`, `show` and `log`, and
 * `--ignore-submodules=dirty` right after `status`, `diff`, `diff-files` and `diff-index`. A caller's `-c` or
 * `--config-env` for a guarded key, `--ext-diff`/`--textconv` on those commands, or an `--ignore-submodules` that looks
 * into submodule work trees, throws GIT_GUARD_OVERRIDE.
 */
function guardArgs(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    const arg = args[i];
    let setting = null;
    if (arg === "-c" || arg === "--config-env") setting = args[i + 1] ?? "";
    else if (arg.startsWith("-c") && arg.length > 2) setting = arg.slice(2);
    else if (arg.startsWith("--config-env=")) setting = arg.slice("--config-env=".length);
    if (setting !== null) {
      const key = setting.split("=", 1)[0] ?? "";
      if (guardedKey(key)) throw guardError("GIT_GUARD_OVERRIDE", `a caller may not set ${key}`);
    }
    i += GLOBAL_WITH_VALUE.has(arg) ? 2 : 1;
  }
  const verb = args[i];
  if (verb === undefined) return [...args];
  const diff = DIFF_VERBS.has(verb);
  const worktree = WORKTREE_VERBS.has(verb);
  if (!diff && !worktree) return [...args];
  const rest = args.slice(i + 1);
  const end = rest.indexOf("--");
  for (const a of end < 0 ? rest : rest.slice(0, end)) {
    if ((diff && DIFF_REENABLERS.has(a)) || (worktree && SUBMODULE_REENABLERS.has(a))) {
      throw guardError("GIT_GUARD_OVERRIDE", `a caller may not pass ${a} to git ${verb}`);
    }
  }
  return [...args.slice(0, i + 1), ...(diff ? DIFF_FLAGS : []), ...(worktree ? SUBMODULE_FLAGS : []), ...rest];
}

/** Parses `git config --list -z --show-scope --show-origin`; null when it is cut (it must end with a NUL and hold whole entries). */
function parseConfigList(stdout) {
  if (stdout === "") return [];
  if (!stdout.endsWith("\0")) return null;
  const parts = stdout.slice(0, -1).split("\0");
  if (parts.length % 3 !== 0) return null;
  const entries = [];
  for (let i = 0; i < parts.length; i += 3) {
    const item = parts[i + 2];
    const nl = item.indexOf("\n");
    const key = nl < 0 ? item : item.slice(0, nl);
    if (key === "" || !key.includes(".")) return null;
    entries.push({ scope: parts[i], origin: parts[i + 1], key, value: nl < 0 ? null : item.slice(nl + 1) });
  }
  return entries;
}

/**
 * The overrides that neutralize every driver the list names: each content filter (clean, smudge, process emptied, not
 * required), each diff driver (text conversion and command emptied), each merge driver (emptied), and, when a signature
 * program or `log.showSignature` is set, signatures not shown. An empty command makes git run nothing.
 */
function driverOverrides(configList) {
  const out = [];
  const seen = new Set();
  const add = (key, value) => {
    if (seen.has(key)) return;
    seen.add(key);
    out.push([key, value]);
  };
  for (const entry of configList) {
    const parts = splitKey(entry.key);
    if (!parts) continue;
    const kind = driverKind(parts);
    const name = parts.subsection ?? "";
    if (kind === "filter") {
      add(`filter.${name}.clean`, "");
      add(`filter.${name}.smudge`, "");
      add(`filter.${name}.process`, "");
      add(`filter.${name}.required`, "false");
    } else if (kind === "diff") {
      add(`diff.${name}.textconv`, "");
      add(`diff.${name}.command`, "");
    } else if (kind === "merge") {
      add(`merge.${name}.driver`, "");
    } else if (kind === "signature") {
      add("log.showSignature", "false");
    }
  }
  return out;
}

const samePath = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

function realOrResolved(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/** The file an origin names, absolute (a relative one is relative to `base`), or null for an origin that is no file. */
function originFile(origin, base) {
  if (!origin.startsWith("file:")) return null;
  const file = origin.slice("file:".length);
  return file === "" ? null : path.resolve(base, file);
}

/** The work tree `core.worktree` names when it is another directory than `repositoryRoot`, or null. */
function foreignWorkTree(configList, repositoryRoot) {
  let found = null;
  for (const entry of configList) {
    if (entry.scope !== "command" && entry.key.toLowerCase() === "core.worktree" && entry.value !== null) found = entry;
  }
  if (!found) return null;
  const file = originFile(found.origin, repositoryRoot);
  const resolved = path.resolve(file ? path.dirname(file) : repositoryRoot, found.value);
  if (samePath(realOrResolved(resolved), realOrResolved(repositoryRoot))) return null;
  return { key: "core.worktree", value: found.value, resolved };
}

const capabilities = new Map();
const atLeast = (v, major, minor) => v[0] > major || (v[0] === major && v[1] >= minor);

/** What the guard relies on (configuration through the environment, git 2.31; GIT_NO_LAZY_FETCH, git 2.45), read once per git. */
function gitCapabilities(git) {
  const known = capabilities.get(git);
  if (known) return known;
  const r = spawnSync(git, ["version"], { encoding: "utf8", windowsHide: true, timeout: 30000, env: guardEnv(process.env) });
  // A git that does not start runs nothing: the call itself fails the same way. Asked again next time.
  if (r.error) return { version: null, configEnv: false, noLazyFetch: false, problem: null };
  const match = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(r.stdout ?? "");
  let result;
  if (r.status !== 0 || !match) {
    result = { version: null, configEnv: false, noLazyFetch: false, problem: `${git} did not report a version the Quality gate can check` };
  } else {
    const v = [Number(match[1]), Number(match[2]), Number(match[3] ?? "0")];
    const configEnv = atLeast(v, 2, 31);
    const noLazyFetch = atLeast(v, 2, 45);
    const version = v.join(".");
    result = {
      version, configEnv, noLazyFetch,
      problem: configEnv && noLazyFetch ? null
        : `git ${version} lacks ${configEnv ? "GIT_NO_LAZY_FETCH" : "configuration through the environment"}; the Quality gate needs git 2.45 or later`
    };
  }
  capabilities.set(git, result);
  return result;
}

/** The folder that holds the nearest `.git` entry at or above `dir` (a work tree root), or null. */
function repositoryRootOf(dir) {
  let current = path.resolve(dir);
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

/** The driver list per folder git runs in, with the size and time of every configuration file git reported. */
const configLists = new Map();

function stampOf(file) {
  try {
    const s = fs.statSync(file);
    return { file, size: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return null;
  }
}

function stillFresh(listed) {
  return listed.stamps.every((s) => {
    const now = stampOf(s.file);
    return now !== null && now.size === s.size && now.mtimeMs === s.mtimeMs;
  });
}

const CONFIG_LIST_ARGS = ["config", "--list", "-z", "--show-scope", "--show-origin"];
const CONFIG_LIST_MAX = 16 * 1024 * 1024;

/** The repository's configuration list, read before every command (reused while no file it came from changed). Fails closed. */
function readConfigList(git, cwd, env) {
  const key = JSON.stringify([git, path.resolve(cwd), env.HOME ?? null, env.USERPROFILE ?? null, env.XDG_CONFIG_HOME ?? null,
    ...GIT_CONFIG_KEPT.map((name) => env[name] ?? null)]);
  const known = configLists.get(key);
  if (known && stillFresh(known)) return known;
  configLists.delete(key);
  const r = spawnSync(git, CONFIG_LIST_ARGS, { cwd, env: guardEnv(env), encoding: "utf8", maxBuffer: CONFIG_LIST_MAX, windowsHide: true, timeout: 30000 });
  // `detail` is git's own reason, or null when the list was cut (the message says so in the person's language).
  const unreadable = (reason, detail) => guardError("GIT_GUARD_UNREADABLE", reason, { path: path.resolve(cwd), detail });
  if (r.error) return unreadable(`the repository configuration could not be read: ${r.error.message}`, r.error.message);
  if (r.status !== 0) {
    const detail = String(r.stderr ?? "").trim() || `exit ${r.status}`;
    return unreadable(`the repository configuration could not be read: ${detail}`, detail);
  }
  const entries = parseConfigList(r.stdout ?? "");
  if (!entries) return unreadable("the repository configuration was read only in part", null);
  const base = repositoryRootOf(cwd) ?? path.resolve(cwd);
  const files = new Set();
  for (const entry of entries) {
    const file = originFile(entry.origin, base);
    if (file) files.add(file);
  }
  // A file git read but that cannot be stamped is read again on every call.
  const listed = { entries, stamps: [...files].map((file) => stampOf(file) ?? { file, size: -1, mtimeMs: -1 }) };
  configLists.set(key, listed);
  return listed;
}

/**
 * Prepares a guarded call: the caller's arguments checked and completed, the git version checked, the driver list read,
 * a foreign work tree refused, and the environment with every driver neutralized. Throws a GitGuardError on refusal.
 */
function prepareGuardedCall(git, args, cwd, env = process.env) {
  const guarded = guardArgs(args);
  const caps = gitCapabilities(git);
  if (caps.problem) throw guardError("GIT_TOO_OLD", caps.problem, { version: caps.version });
  const listed = readConfigList(git, cwd, env);
  if (listed instanceof Error) throw listed;
  const root = repositoryRootOf(cwd);
  const foreign = root ? foreignWorkTree(listed.entries, root) : null;
  if (foreign) {
    throw guardError("GIT_FOREIGN_WORKTREE",
      `core.worktree of the repository at ${root} names another directory (${foreign.resolved}); the Quality gate runs no git on it`,
      { root, worktree: foreign.resolved });
  }
  return { args: guarded, env: appendConfig(guardEnv(env), driverOverrides(listed.entries)) };
}

/**
 * Runs git through the guard with spawnSync and returns its result. A refused call starts nothing and returns a result
 * shaped like a failed spawn: `status` null and an `error` whose code names the refusal.
 */
function guardedGitSync(args, cwd, options = {}, env = process.env) {
  let call;
  try {
    call = prepareGuardedCall("git", args, cwd, env);
  } catch (error) {
    if (!error.code || !String(error.code).startsWith("GIT_")) throw error;
    const empty = options.encoding === null || options.encoding === "buffer" ? Buffer.alloc(0) : "";
    return { pid: 0, output: [null, empty, empty], stdout: empty, stderr: empty, status: null, signal: null, error };
  }
  return spawnSync("git", call.args, { windowsHide: true, ...options, cwd, env: call.env });
}

/** Forgets the driver lists and the capabilities read so far. */
function forgetGuardReads() {
  configLists.clear();
  capabilities.clear();
}

module.exports = {
  GUARD_CONFIG, GIT_REDIRECTS, GIT_REMOVED, GIT_CONFIG_KEPT, DIFF_FLAGS, SUBMODULE_FLAGS,
  driverOverrides, foreignWorkTree, forgetGuardReads, gitCapabilities, guardArgs, guardEnv, guardedGitSync,
  parseConfigList, prepareGuardedCall, repositoryRootOf
};
