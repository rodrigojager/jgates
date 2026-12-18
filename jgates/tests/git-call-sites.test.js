import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// No unguarded git call can come back (G2 of PLAN-git.md). The test reads the product's source (jgates/src) and fails on
// any process start whose command is git, directly or through a local wrapper, outside the shared helper module
// (core/snapshot/git.ts and core/snapshot/git-guard.ts) and the two named exceptions: updateRemoteTags, the one call
// that needs a transport, and the `config --global --add safe.directory` of the prerequisites, which writes the user's
// own configuration at their request. Synthetic sources show the scan catches a direct call, a call through a variable,
// a call through a local wrapper and a shell string. Then the hooks command, which reads core.hooksPath through the
// guard's readRepositoryConfig, chooses the same hooks folder and mode as plain git for a default and a custom path.

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, "..", "src");
const MAIN = path.resolve(here, "..", "dist", "cli", "main.js");

/** The shared helper module: the only place that starts git on a user's repository. */
const HELPER = new Set(["core/snapshot/git.ts", "core/snapshot/git-guard.ts"]);

/** The named exceptions: a file, the function that starts git there, and why it is outside the guard. */
const EXCEPTIONS = [
  { file: "core/update/index.ts", fn: "updateRemoteTags", reason: "the product's own update: git ls-remote needs a transport; started in the JGates home folder with a cleaned environment" },
  { file: "core/prerequisites/index.ts", fn: "fixPrerequisite", reason: "git config --global --add safe.directory writes the user's own configuration at their request" },
];

const PROCESS_FUNCTIONS = new Set(["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]);

/**
 * The source with the contents of comments, strings, template literals and regular expressions replaced by spaces, so
 * that braces, parentheses and calls inside them are not read as code. Positions are preserved.
 */
function maskSource(src) {
  const out = src.split("");
  const blank = (from, to) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  let i = 0;
  let lastSignificant = "";
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === "/" && next === "/") {
      const end = src.indexOf("\n", i);
      const stop = end < 0 ? src.length : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === "\\" ? 2 : 1;
      blank(i + 1, j);
      i = j + 1;
      lastSignificant = c;
      continue;
    }
    if (c === "/" && (lastSignificant === "" || "(,=:[!&|?{};+-*%<>~^".includes(lastSignificant))) {
      let j = i + 1;
      let inClass = false;
      while (j < src.length && src[j] !== "\n" && (src[j] !== "/" || inClass)) {
        if (src[j] === "\\") j++;
        else if (src[j] === "[") inClass = true;
        else if (src[j] === "]") inClass = false;
        j++;
      }
      blank(i + 1, j);
      i = j + 1;
      lastSignificant = "/";
      continue;
    }
    if (!/\s/.test(c)) lastSignificant = /[\w$]/.test(c) ? "a" : c;
    // "return /re/" starts a regular expression too.
    if (/[\w$]/.test(c)) {
      const word = /^[\w$]+/.exec(src.slice(i))[0];
      lastSignificant = word === "return" || word === "typeof" ? "(" : "a";
      i += word.length;
      continue;
    }
    i++;
  }
  return out.join("");
}

/** The index of the bracket that closes the one at `open` in masked source, or -1. */
function closing(masked, open) {
  const pairs = { "(": ")", "[": "]", "{": "}" };
  const stack = [];
  for (let k = open; k < masked.length; k++) {
    const ch = masked[k];
    if (pairs[ch]) stack.push(pairs[ch]);
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (stack.pop() !== ch) return -1;
      if (stack.length === 0) return k;
    }
  }
  return -1;
}

/** Splits an argument list at its top-level commas (masked source gives the positions, the original the text). */
function splitArgs(src, masked, from, to) {
  const out = [];
  let depth = 0;
  let start = from;
  for (let k = from; k < to; k++) {
    const ch = masked[k];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      out.push(src.slice(start, k));
      start = k + 1;
    }
  }
  if (src.slice(start, to).trim() !== "") out.push(src.slice(start, to));
  return out;
}

/** The functions of a file with their body spans: declarations, methods and arrow functions bound to a name. */
function functionSpans(src, masked) {
  const spans = [];
  const declaration = /(?:\bfunction\s*\*?\s*([\w$]+)\s*(?:<[^>]*>)?\s*\(|\b(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b[^(]*\(|\([^)]*\)\s*(?::[^=]+)?=>|[\w$]+\s*=>)|^[ \t]*(?:(?:public|private|protected|static|async|readonly)\s+)*([\w$]+)\s*\([^)]*\)\s*(?::[^{;]+)?\{)/gm;
  for (const m of masked.matchAll(declaration)) {
    const name = m[1] ?? m[2] ?? m[3];
    if (!name || ["if", "for", "while", "switch", "catch", "return"].includes(name)) continue;
    let k = m.index + m[0].length;
    // Skip to the body: the first "{" at this level that does not open a type literal (one that follows ":", "|", "&",
    // "<" or ","), or the expression after "=>".
    let depth = m[0].trimEnd().endsWith("(") ? 1 : 0;
    let start = -1;
    for (; k < masked.length; k++) {
      const ch = masked[k];
      if (ch === "(" || ch === "[") depth++;
      else if (ch === ")" || ch === "]") depth--;
      else if (depth === 0 && ch === "{") {
        const before = masked.slice(0, k).trimEnd().slice(-1);
        if (":|&<,".includes(before)) {
          const end = closing(masked, k);
          if (end < 0) break;
          k = end;
          continue;
        }
        start = k;
        break;
      } else if (depth === 0 && ch === ";") break;
    }
    if (m[0].trimEnd().endsWith("{")) start = m.index + m[0].trimEnd().length - 1;
    if (start < 0) {
      const end = masked.indexOf(";", m.index);
      spans.push({ name, from: m.index, to: end < 0 ? masked.length : end });
      continue;
    }
    const end = closing(masked, start);
    spans.push({ name, from: m.index, to: end < 0 ? masked.length : end });
  }
  return spans;
}

function enclosing(spans, at) {
  let best = null;
  for (const s of spans) if (s.from <= at && at <= s.to && (!best || s.to - s.from < best.to - best.from)) best = s;
  return best?.name ?? null;
}

/** Names bound to child_process: the functions imported by name, and the namespaces. */
function childProcessBindings(masked, src) {
  const names = new Map();
  const namespaces = new Set();
  const imports = /\bimport\s+([^;]+?)\s+from\s+(["'])(?:node:)?child_process\2/g;
  for (const m of src.matchAll(imports)) {
    if (masked.slice(m.index, m.index + 6) !== "import") continue;
    const clause = m[1];
    const star = /\*\s+as\s+([\w$]+)/.exec(clause);
    if (star) namespaces.add(star[1]);
    const def = /^([\w$]+)\s*(?:,|$)/.exec(clause.trim());
    if (def) namespaces.add(def[1]);
    const named = /\{([^}]*)\}/.exec(clause);
    if (named) {
      for (const part of named[1].split(",")) {
        const [imported, local] = part.trim().split(/\s+as\s+/);
        if (imported && PROCESS_FUNCTIONS.has(imported.trim())) names.set((local ?? imported).trim(), imported.trim());
      }
    }
  }
  const requires = /\b(?:const|let|var)\s+([^=]+?)\s*=\s*require\(\s*(["'])(?:node:)?child_process\2\s*\)/g;
  for (const m of src.matchAll(requires)) {
    const left = m[1].trim();
    if (left.startsWith("{")) {
      for (const part of left.slice(1, -1).split(",")) {
        const [imported, local] = part.trim().split(/\s*:\s*/);
        if (imported && PROCESS_FUNCTIONS.has(imported)) names.set((local ?? imported).trim(), imported);
      }
    } else namespaces.add(left);
  }
  return { names, namespaces };
}

/** True when the text of a command argument names git: a "git" string, a shell string that starts with git, or a git value. */
function namesGit(text) {
  for (const m of text.matchAll(/(["'`])((?:\\.|(?!\1).)*)\1/g)) {
    if (/^\s*git(?:\.exe)?(?:\s|$)/i.test(m[2])) return true;
  }
  const code = text.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""');
  return /\bresolveGit\b|(?:^|[^\w$])git(?:Exe|Executable|Path|Bin|Binary|Command)?\b(?![\w$])|\.git\b/i.test(code);
}

/** The text of an argument with the declarations of the names it uses, followed up to three levels. */
function expand(src, masked, text) {
  let out = text;
  let frontier = text;
  for (let level = 0; level < 3; level++) {
    let added = "";
    for (const id of new Set(frontier.match(/[A-Za-z_$][\w$]*/g) ?? [])) {
      const decl = new RegExp(`\\b(?:const|let|var)\\s+${id.replace(/\$/g, "\\$")}\\b\\s*(?::[^=;]+)?=`, "g");
      for (const m of masked.matchAll(decl)) {
        const start = m.index + m[0].length;
        let depth = 0;
        let k = start;
        for (; k < masked.length; k++) {
          const ch = masked[k];
          if (ch === "(" || ch === "[" || ch === "{") depth++;
          else if (ch === ")" || ch === "]" || ch === "}") depth--;
          if (depth < 0 || (depth === 0 && (ch === ";" || ch === "\n"))) break;
        }
        added += " " + src.slice(start, k);
      }
    }
    if (added === "") break;
    out += added;
    frontier = added;
  }
  return out;
}

/**
 * Every place a source file starts git: a child_process call whose command names git, or a call of a local wrapper (a
 * function of the file that passes a non-literal command to child_process) whose arguments name git.
 */
export function gitStarts(src) {
  const masked = maskSource(src);
  const { names, namespaces } = childProcessBindings(masked, src);
  if (names.size === 0 && namespaces.size === 0) return [];
  const spans = functionSpans(src, masked);
  const calls = [];
  const callRe = /(?<![\w$.])([\w$]+)(?:\s*\.\s*([\w$]+))?\s*\(/g;
  for (const m of masked.matchAll(callRe)) {
    const direct = !m[2] && names.has(m[1]);
    const viaNamespace = m[2] !== undefined && namespaces.has(m[1]) && PROCESS_FUNCTIONS.has(m[2]);
    if (!direct && !viaNamespace) continue;
    const open = m.index + m[0].length - 1;
    const close = closing(masked, open);
    if (close < 0) continue;
    const args = splitArgs(src, masked, open + 1, close);
    calls.push({ at: m.index, first: args[0] ?? "", fn: enclosing(spans, m.index) });
  }
  const found = [];
  const wrappers = new Set();
  for (const c of calls) {
    const literal = /^\s*(["'`])[^"'`]*\1\s*$/.test(c.first);
    if (namesGit(expand(src, masked, c.first))) found.push({ line: src.slice(0, c.at).split("\n").length, fn: c.fn, via: "child_process" });
    else if (!literal && c.fn) wrappers.add(c.fn);
  }
  for (const wrapper of wrappers) {
    const re = new RegExp(`(?<![\\w$.])${wrapper.replace(/\$/g, "\\$")}\\s*\\(`, "g");
    for (const m of masked.matchAll(re)) {
      const before = masked.slice(Math.max(0, m.index - 12), m.index);
      if (/function\s*\*?\s*$/.test(before)) continue;
      const open = m.index + m[0].length - 1;
      const close = closing(masked, open);
      if (close < 0) continue;
      const text = expand(src, masked, src.slice(open + 1, close));
      if (namesGit(text)) found.push({ line: src.slice(0, m.index).split("\n").length, fn: enclosing(spans, m.index), via: wrapper });
    }
  }
  return found;
}

function sourceFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...sourceFiles(p));
    else if (/\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/.test(e.name) && !e.name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

test("the scan catches a git call added directly, through a variable, through a local wrapper or as a shell string", () => {
  const direct = `import { spawnSync } from "node:child_process";\nexport function f() {\n  return spawnSync("git", ["status"]);\n}\n`;
  assert.deepEqual(gitStarts(direct), [{ line: 3, fn: "f", via: "child_process" }]);

  const variable = `import cp from "child_process";\nimport { resolveGit } from "../snapshot/git.js";\nexport function g(env) {\n  const exe = resolveGit(env);\n  return cp.execFileSync(exe, ["log"]);\n}\n`;
  assert.deepEqual(gitStarts(variable), [{ line: 5, fn: "g", via: "child_process" }]);

  const member = `import * as cp from "node:child_process";\nclass V {\n  read() {\n    return cp.spawnSync(this.git.git, ["cat-file", "--batch"]);\n  }\n}\n`;
  assert.deepEqual(gitStarts(member), [{ line: 4, fn: "read", via: "child_process" }]);

  const wrapper = `import { spawn as start } from "node:child_process";\nfunction run(cmd: string, args: string[]) {\n  return start(cmd, args);\n}\nexport const h = (): void => {\n  run("git", ["fetch"]);\n};\n`;
  assert.deepEqual(gitStarts(wrapper), [{ line: 6, fn: "h", via: "run" }]);

  const argv = `import { spawnSync } from "node:child_process";\nfunction once(argv: string[]) {\n  const [command, ...args] = argv;\n  return spawnSync(command as string, args);\n}\nexport function k(git: string) {\n  const argv = [git, "config", "--global"];\n  return once(argv);\n}\n`;
  assert.deepEqual(gitStarts(argv), [{ line: 8, fn: "k", via: "once" }]);

  const shell = `const { execSync } = require("node:child_process");\nfunction s() {\n  execSync("git rev-parse HEAD");\n}\n`;
  assert.deepEqual(gitStarts(shell), [{ line: 3, fn: "s", via: "child_process" }]);

  const unrelated = `import { spawnSync } from "node:child_process";\n// spawnSync("git", ["status"]) in a comment\nconst text = 'spawnSync("git")';\nexport function d(re: RegExp) {\n  re.exec("git");\n  spawnSync("docker", ["ps", "--filter", "label=jgates-git"]);\n  return spawnSync(process.execPath, ["-e", "0"]);\n}\n`;
  assert.deepEqual(gitStarts(unrelated), []);
  assert.deepEqual(gitStarts(`export const x = (re: RegExp) => re.exec("git status");\n`), [], "no child_process import, no process start");
});

test("jgates/src starts git only through the shared helper and the two named exceptions", () => {
  const unexpected = [];
  const hits = new Map(EXCEPTIONS.map((e) => [`${e.file}#${e.fn}`, 0]));
  for (const file of sourceFiles(SRC)) {
    const rel = path.relative(SRC, file).split(path.sep).join("/");
    if (HELPER.has(rel)) continue;
    for (const start of gitStarts(fs.readFileSync(file, "utf8"))) {
      const key = `${rel}#${start.fn}`;
      if (hits.has(key)) hits.set(key, hits.get(key) + 1);
      else unexpected.push(`${rel}:${start.line} (${start.fn ?? "top level"}, via ${start.via})`);
    }
  }
  assert.deepEqual(unexpected, [], `git started outside core/snapshot/git.ts; route it through runGit, runGitAsync, runGitInput or runGitBytes:\n${unexpected.join("\n")}`);
  for (const e of EXCEPTIONS) assert.ok(hits.get(`${e.file}#${e.fn}`) > 0, `the named exception ${e.file} ${e.fn} no longer starts git: remove it from the list (${e.reason})`);
  assert.ok(fs.readFileSync(path.join(SRC, "core", "snapshot", "git.ts"), "utf8").includes("prepareGuardedCallSync"), "the helper module applies the guard");
});

// The standalone Quality gate keeps its own port of the guard (ADR-0029): quality-gate/bin starts git only in
// scope/git-guard.js and through the two process wrappers that hand a git command to guardedGitSync.
const QUALITY_BIN = path.resolve(here, "..", "..", "quality-gate", "bin");
const QUALITY_HELPER = "scope/git-guard.js";
const QUALITY_ROUTERS = new Map([
  ["quality-gate.js", "runCaptured"],
  ["scope/git.js", "runCapturedLarge"],
]);

test("quality-gate/bin starts git only through its guard", () => {
  const unexpected = [];
  for (const file of sourceFiles(QUALITY_BIN)) {
    const rel = path.relative(QUALITY_BIN, file).split(path.sep).join("/");
    if (rel === QUALITY_HELPER) continue;
    const src = fs.readFileSync(file, "utf8");
    for (const start of gitStarts(src)) {
      if (start.via === QUALITY_ROUTERS.get(rel)) continue;
      unexpected.push(`${rel}:${start.line} (${start.fn ?? "top level"}, via ${start.via})`);
    }
  }
  assert.deepEqual(unexpected, [], `git started outside quality-gate/bin/scope/git-guard.js:\n${unexpected.join("\n")}`);
  for (const [rel, router] of QUALITY_ROUTERS) {
    const src = fs.readFileSync(path.join(QUALITY_BIN, ...rel.split("/")), "utf8");
    const body = src.slice(src.indexOf(`function ${router}(`));
    assert.match(body.slice(0, body.indexOf("\n}")), /if \(command === "git"\) return guardedGitSync\(/, `${rel} ${router} hands git to the guard`);
  }
});

// ---- the hooks command reads the person's hooks path, not the guard's ----------------------------------------------

const dirs = [];
test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (prefix) => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
};
const BUILD_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const plainGit = (dir, ...args) => spawnSync("git", args, { cwd: dir, encoding: "utf8", env: BUILD_ENV });
const same = (a, b) => (process.platform === "win32" ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));

function hooksRepo(hooksPath) {
  const dir = tmp("jgates-git-sites-");
  const home = tmp("jgates-git-sites-home-");
  assert.equal(plainGit(dir, "init", "-q").status, 0);
  if (hooksPath !== null) assert.equal(plainGit(dir, "config", "core.hooksPath", hooksPath).status, 0);
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [MAIN, "hooks", ...args, "--cwd", dir, "--json"], { encoding: "utf8", env: { ...BUILD_ENV, JGATES_HOME: home, NO_COLOR: "1" }, timeout: 60_000 });
    return { code: r.status, doc: JSON.parse(r.stdout), out: r.stdout + r.stderr };
  };
  // What git says without any guard: the configured path, and the folder it runs hooks from.
  const configured = plainGit(dir, "config", "--get", "core.hooksPath");
  const unguarded = {
    hooksPath: configured.status === 0 ? configured.stdout.trim() : null,
    hooksDir: path.resolve(dir, plainGit(dir, "rev-parse", "--git-path", "hooks").stdout.trim()),
  };
  return { dir, cli, unguarded };
}

test("hooks install chooses the same mode as plain git for a default hooks path", () => {
  const r = hooksRepo(null);
  assert.equal(r.unguarded.hooksPath, null);
  const installed = r.cli("install", "pre-commit");
  assert.equal(installed.code, 0, installed.out);
  assert.equal(installed.doc.status, "INSTALLED");
  assert.ok(same(installed.doc.path, path.join(r.unguarded.hooksDir, "pre-commit")), `${installed.doc.path} is not in ${r.unguarded.hooksDir}`);
  assert.ok(fs.readFileSync(installed.doc.path, "utf8").includes("# jgates-hook: pre-commit"));
  const removed = r.cli("uninstall", "pre-commit");
  assert.equal(removed.doc.status, "REMOVED");
  assert.ok(same(removed.doc.path, installed.doc.path));
});

test("hooks install chooses the same mode as plain git for a custom hooks path, and uninstall looks there", () => {
  const r = hooksRepo(".githooks");
  assert.equal(r.unguarded.hooksPath, ".githooks");
  const installed = r.cli("install", "pre-commit");
  assert.equal(installed.code, 0, installed.out);
  assert.equal(installed.doc.status, "MANUAL");
  assert.equal(installed.doc.reason, "core.hooksPath");
  assert.equal(fs.existsSync(path.join(r.dir, ".githooks", "pre-commit")), false, "nothing written under the custom path");
  assert.equal(fs.existsSync(path.join(r.dir, ".git", "hooks", "pre-commit")), false, "nothing written under the default path");

  // A hook of JGates already in the custom folder is the one uninstall removes: the folder git itself would run.
  fs.mkdirSync(path.join(r.dir, ".githooks"), { recursive: true });
  fs.writeFileSync(path.join(r.dir, ".githooks", "pre-commit"), "#!/bin/sh\n# jgates-hook: pre-commit\n");
  const removed = r.cli("uninstall", "pre-commit");
  assert.equal(removed.doc.status, "REMOVED");
  assert.ok(same(removed.doc.path, path.join(r.unguarded.hooksDir, "pre-commit")), `${removed.doc.path} is not in ${r.unguarded.hooksDir}`);
});
