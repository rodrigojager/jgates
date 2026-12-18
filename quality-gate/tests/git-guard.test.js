"use strict";

// The git guard of the legacy Quality gate (bin/scope/git-guard.js), a copy of jgates/src/core/snapshot/git-guard.ts.
// Two checks keep the copy level with the original: the override lists, read from the TypeScript source, are equal; and
// the gate itself, run with a changed scope against a scratch repository whose configuration names a marker program for
// every driver git starts by itself, runs none of them and writes the same scope manifest as on a clean copy.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const guard = require("../bin/scope/git-guard.js");

const GATE = path.resolve(__dirname, "..", "bin", "quality-gate.js");
const ORIGINAL = path.resolve(__dirname, "..", "..", "jgates", "src", "core", "snapshot", "git-guard.ts");
const fwd = (p) => p.split(path.sep).join("/");

const createdTemps = [];
test.after(() => {
  for (const temp of createdTemps) fs.rmSync(temp, { recursive: true, force: true });
});

function tmp(prefix) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  createdTemps.push(dir);
  return dir;
}

const BUILD_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Guard Fixture",
  GIT_AUTHOR_EMAIL: "guard@example.invalid",
  GIT_COMMITTER_NAME: "Guard Fixture",
  GIT_COMMITTER_EMAIL: "guard@example.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z"
};
for (const name of Object.keys(BUILD_ENV)) {
  if (/^(GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_CONFIG$|GIT_CONFIG_(COUNT|KEY_|VALUE_)|QUALITY_GATE_)/.test(name)) delete BUILD_ENV[name];
}

/** Plain git, unguarded: only to build fixtures and to prove the fixture is hostile. */
function git(cwd, args, env = BUILD_ENV) {
  const r = spawnSync("git", args, { cwd, env, encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.error?.message ?? r.stderr}`);
  return r.stdout;
}

/** A marker program: records that it ran (its name and pid) and passes its standard input through. */
function writeMarker(base) {
  const markers = path.join(base, "markers");
  fs.mkdirSync(markers, { recursive: true });
  const script = path.join(base, "marker.cjs");
  fs.writeFileSync(script, [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    `fs.writeFileSync(path.join(${JSON.stringify(markers)}, (process.argv[2] || 'unknown') + '-' + process.pid), 'ran');`,
    "process.stdin.on('error', () => {});",
    "process.stdin.pipe(process.stdout);"
  ].join("\n"));
  const command = (name) => `"${fwd(process.execPath)}" "${fwd(script)}" ${name}`;
  const ran = () => fs.readdirSync(markers);
  const clear = () => {
    for (const file of ran()) fs.rmSync(path.join(markers, file));
  };
  return { markers, command, ran, clear };
}

/**
 * A repository at base/repo with the same two commits (fixed author and dates) on every call, and the same uncommitted
 * work: a modified file whose attributes name a filter and diff driver, a staged change and an untracked file. With
 * `marker`, its configuration names a marker program for every row of the risk table, and its hooks run one too.
 */
function buildRepository(base, marker) {
  const repo = path.join(base, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  git(repo, ["config", "remote.origin.url", "ssh://git@example.invalid/guard.git"]);
  fs.writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=x diff=d merge=m\n");
  fs.writeFileSync(path.join(repo, "a.txt"), "alpha\n");
  fs.writeFileSync(path.join(repo, "b.txt"), "beta\n");
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "main.js"), "const value = 1;\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "first"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "alpha\nsecond\n");
  fs.writeFileSync(path.join(repo, "src", "main.js"), "const value = 2;\n");
  git(repo, ["commit", "-q", "-am", "second"]);

  if (marker) {
    const hooks = path.join(base, "hooks");
    for (const dir of [hooks, path.join(repo, ".git", "hooks")]) {
      fs.mkdirSync(dir, { recursive: true });
      for (const hook of ["post-checkout", "post-index-change", "reference-transaction", "pre-commit", "post-commit", "pre-auto-gc"]) {
        const file = path.join(dir, hook);
        fs.writeFileSync(file, `#!/bin/sh\n${marker.command(`hook-${hook}`)}\n`);
        fs.chmodSync(file, 0o755);
      }
    }
    const set = (key, value) => git(repo, ["config", key, value]);
    set("core.fsmonitor", marker.command("fsmonitor"));
    set("core.hooksPath", fwd(hooks));
    set("core.pager", marker.command("pager"));
    set("pager.diff", marker.command("pager-diff"));
    set("core.sshCommand", marker.command("ssh"));
    set("remote.origin.uploadpack", marker.command("uploadpack"));
    set("diff.external", marker.command("external-diff"));
    set("diff.d.textconv", marker.command("textconv"));
    set("diff.d.command", marker.command("diff-command"));
    set("filter.x.clean", marker.command("clean"));
    set("filter.x.smudge", marker.command("smudge"));
    set("filter.x.process", marker.command("process"));
    set("filter.x.required", "true");
    set("merge.m.driver", marker.command("merge-driver"));
    set("gpg.program", marker.command("gpg"));
    set("log.showSignature", "true");
  }

  // The same uncommitted work on both copies, written after the configuration so no driver ran on it.
  fs.writeFileSync(path.join(repo, "a.txt"), "alpha\nsecond\nthird\n");
  fs.writeFileSync(path.join(repo, "b.txt"), "beta\nstaged\n");
  git(repo, ["update-index", "--add", "--cacheinfo", `100644,${git(repo, ["hash-object", "-w", "--no-filters", "b.txt"]).trim()},b.txt`]);
  fs.writeFileSync(path.join(repo, "src", "new.js"), "const created = true;\n");
  return repo;
}

/** Runs the gate's changed-scope resolution (no container) and returns its exit code, stderr and manifest. */
function runGate(repo, extraArgs, env = BUILD_ENV) {
  const output = path.join(path.dirname(repo), `reports-${createdTemps.length}-${Math.random().toString(16).slice(2)}`);
  const r = spawnSync(process.execPath, [GATE, repo, "--scope", "changed", ...extraArgs, "--scope-only", "--output", output],
    { cwd: repo, env, encoding: "utf8", windowsHide: true, timeout: 120000 });
  assert.ifError(r.error);
  const file = path.join(output, "quality-scope.json");
  const manifest = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  return { status: r.status, stderr: r.stderr, manifest };
}

function fixtures() {
  const hostileBase = tmp("qg-guard-hostile-");
  const cleanBase = tmp("qg-guard-clean-");
  const marker = writeMarker(hostileBase);
  const hostile = buildRepository(hostileBase, marker);
  const clean = buildRepository(cleanBase, null);
  // The fixture is hostile: plain git runs the repository's programs. Then the slate is wiped for the gate.
  spawnSync("git", ["status", "--porcelain"], { cwd: hostile, env: BUILD_ENV, encoding: "utf8", windowsHide: true });
  spawnSync("git", ["diff", "HEAD"], { cwd: hostile, env: BUILD_ENV, encoding: "utf8", windowsHide: true });
  assert.ok(marker.ran().length > 0, "the hostile fixture should run a marker under plain git");
  marker.clear();
  return { hostile, clean, marker };
}

const scopes = [
  { name: "working tree against HEAD", args: [] },
  { name: "pinned range", args: ["--base", "HEAD~1", "--head", "HEAD"] },
  { name: "head only", args: ["--head", "HEAD"] }
];

for (const scope of scopes) {
  test(`a changed-scope run (${scope.name}) runs no marker program and equals the run on a clean copy`, () => {
    const { hostile, clean, marker } = fixtures();
    const onClean = runGate(clean, scope.args);
    const onHostile = runGate(hostile, scope.args);
    assert.deepEqual(marker.ran(), [], "a marker program ran during the gate");
    assert.equal(onClean.status, 0, onClean.stderr);
    assert.equal(onHostile.status, onClean.status, onHostile.stderr);
    assert.ok(onClean.manifest && onClean.manifest.selectedFileCount > 0, "the clean run selected nothing");
    assert.deepEqual(onHostile.manifest, onClean.manifest);
  });
}

test("an inherited GIT_CONFIG does not hide the repository's drivers from the gate", () => {
  const { hostile, clean, marker } = fixtures();
  const empty = path.join(path.dirname(hostile), "empty.gitconfig");
  fs.writeFileSync(empty, "");
  const env = { ...BUILD_ENV, GIT_CONFIG: empty, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.fsmonitor", GIT_CONFIG_VALUE_0: marker.command("env-fsmonitor") };
  const onClean = runGate(clean, []);
  const onHostile = runGate(hostile, [], env);
  assert.deepEqual(marker.ran(), []);
  assert.deepEqual(onHostile.manifest, onClean.manifest);
});

test("a configuration file named by GIT_CONFIG_GLOBAL is read: its drivers run nothing and its safe.directory is honored", () => {
  const { clean } = fixtures();
  const base = path.dirname(clean);
  const marker = writeMarker(base);
  const global = path.join(base, "global.gitconfig");
  const set = (key, value) => git(base, ["config", "--file", global, key, value]);
  set("core.fsmonitor", marker.command("global-fsmonitor"));
  set("filter.x.clean", marker.command("global-clean"));
  set("filter.x.smudge", marker.command("global-smudge"));
  set("filter.x.process", marker.command("global-process"));
  set("filter.x.required", "true");
  set("diff.d.textconv", marker.command("global-textconv"));
  set("diff.d.command", marker.command("global-diff-command"));
  set("safe.directory", fwd(clean));
  const plainEnv = { ...BUILD_ENV, GIT_CONFIG_GLOBAL: global };
  // Plain git with that file runs its programs: the file is hostile.
  spawnSync("git", ["diff", "HEAD"], { cwd: clean, env: plainEnv, encoding: "utf8", windowsHide: true });
  assert.ok(marker.ran().length > 0, "plain git should run a program of the GIT_CONFIG_GLOBAL file");
  marker.clear();

  const empty = path.join(base, "empty.gitconfig");
  fs.writeFileSync(empty, "");
  const expected = runGate(clean, [], { ...BUILD_ENV, GIT_CONFIG_GLOBAL: empty });
  assert.equal(expected.status, 0, expected.stderr);
  // git's own switch makes the repository look owned by someone else: only the file's safe.directory lets the gate in.
  const foreignOwner = { ...BUILD_ENV, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" };
  const withFile = runGate(clean, [], { ...foreignOwner, GIT_CONFIG_GLOBAL: global });
  assert.equal(withFile.status, 0, withFile.stderr);
  assert.deepEqual(withFile.manifest, expected.manifest);
  assert.deepEqual(marker.ran(), [], "a marker program of the GIT_CONFIG_GLOBAL file ran during the gate");
  const withoutFile = runGate(clean, [], { ...foreignOwner, GIT_CONFIG_GLOBAL: path.join(base, "absent.gitconfig") });
  assert.equal(withoutFile.status, 3, "without the file's safe.directory git refuses the repository");
  // git diff answers a repository it does not trust as no repository at all.
  assert.match(withoutFile.stderr, /dubious ownership|safe\.directory|Not a git repository/);
});

const ENGLISH = { LC_ALL: "en_US.UTF-8", LC_MESSAGES: "", LANG: "en_US.UTF-8" };
const PORTUGUESE = { LC_ALL: "pt_BR.UTF-8", LC_MESSAGES: "", LANG: "pt_BR.UTF-8" };

test("a repository whose core.worktree names another directory is refused with its reason and next step, in both languages", () => {
  const { hostile, marker } = fixtures();
  const elsewhere = path.join(path.dirname(hostile), "elsewhere");
  fs.mkdirSync(elsewhere);
  git(hostile, ["config", "core.worktree", fwd(elsewhere)]);
  const en = runGate(hostile, [], { ...BUILD_ENV, ...ENGLISH });
  const pt = runGate(hostile, [], { ...BUILD_ENV, ...PORTUGUESE });
  for (const run of [en, pt]) {
    assert.equal(run.status, 3, run.stderr);
    assert.match(run.stderr, /^GIT_FOREIGN_WORKTREE: /m);
    assert.match(run.stderr, /core\.worktree/);
    assert.ok(run.stderr.includes(hostile), run.stderr);
    assert.ok(run.stderr.includes(elsewhere), run.stderr);
    assert.match(run.stderr, /git config --unset core\.worktree/);
    assert.equal(run.manifest?.resolution?.code, "GIT_FOREIGN_WORKTREE");
  }
  assert.match(en.stderr, /GIT_FOREIGN_WORKTREE: The Quality Gate runs no git on the repository at .+ If you did not set core\.worktree on purpose, remove it/);
  assert.match(pt.stderr, /GIT_FOREIGN_WORKTREE: A validação de qualidade não roda o git no repositório em .+ Se não foi você que definiu o core\.worktree, remova-o/);
  assert.doesNotMatch(pt.stderr, /names another directory/, "no English reason in the Portuguese text");
  assert.deepEqual(marker.ran(), []);
});

test("a configuration git cannot read is refused with git's reason and next step, in both languages", () => {
  const { clean } = fixtures();
  fs.appendFileSync(path.join(clean, ".git", "config"), "\n[core\n\tbroken\n");
  const en = runGate(clean, [], { ...BUILD_ENV, ...ENGLISH });
  const pt = runGate(clean, [], { ...BUILD_ENV, ...PORTUGUESE });
  for (const run of [en, pt]) {
    assert.equal(run.status, 3, run.stderr);
    assert.match(run.stderr, /^GIT_GUARD_UNREADABLE: /m);
    assert.match(run.stderr, /git config --list/);
    assert.equal(run.manifest?.resolution?.code, "GIT_GUARD_UNREADABLE");
  }
  assert.match(en.stderr, /GIT_GUARD_UNREADABLE: The Quality Gate runs no git on this repository because it cannot tell which programs the repository names: its Git configuration could not be read \(.+\)\. In .+, run git config --list/s);
  assert.match(pt.stderr, /GIT_GUARD_UNREADABLE: A validação de qualidade não roda o git neste repositório porque não consegue saber quais programas o repositório nomeia: não foi possível ler a configuração do Git \(.+\)\. Em .+, rode git config --list/s);
});

test("every refusal of the guard is a scope error with its own code and localized text (a git too old, a cut list)", () => {
  const scope = require("../bin/scope/git.js");
  const catalogs = { en: require("../bin/scope/messages.en.json"), pt: require("../bin/scope/messages.pt-BR.json") };
  const refusal = (code, values) => ({ status: null, stdout: "", stderr: "", error: Object.assign(new Error(`${code}: reason`), { name: "GitGuardError", code, values }) });
  const refusals = {
    GIT_FOREIGN_WORKTREE: refusal("GIT_FOREIGN_WORKTREE", { root: "/srv/repo", worktree: "/srv/elsewhere" }),
    GIT_TOO_OLD: refusal("GIT_TOO_OLD", { version: "2.30.1" }),
    GIT_TOO_OLD_UNKNOWN: refusal("GIT_TOO_OLD", { version: null }),
    GIT_GUARD_UNREADABLE: refusal("GIT_GUARD_UNREADABLE", { path: "/srv/repo", detail: "fatal: bad config line 3 in file .git/config" }),
    GIT_GUARD_CUT: refusal("GIT_GUARD_UNREADABLE", { path: "/srv/repo", detail: null })
  };
  const expected = {
    en: {
      GIT_FOREIGN_WORKTREE: /^The Quality Gate runs no git on the repository at \/srv\/repo: .+\(\/srv\/elsewhere\).+git config --unset core\.worktree/,
      GIT_TOO_OLD: /^Git 2\.30\.1 is too old for the Quality Gate: .+Install git 2\.45 or later, then run again\.$/,
      GIT_TOO_OLD_UNKNOWN: /^The git on PATH did not report a version .+Install git 2\.45 or later, then run again\.$/,
      GIT_GUARD_UNREADABLE: /^The Quality Gate runs no git on this repository .+\(fatal: bad config line 3 in file \.git\/config\)\. In \/srv\/repo, run git config --list/,
      GIT_GUARD_CUT: /could not be read \(it was read only in part\)\. In \/srv\/repo, run git config --list/
    },
    pt: {
      GIT_FOREIGN_WORKTREE: /^A validação de qualidade não roda o git no repositório em \/srv\/repo: .+\(\/srv\/elsewhere\).+git config --unset core\.worktree/,
      GIT_TOO_OLD: /^O Git 2\.30\.1 é antigo demais para a validação de qualidade: .+Instale o git 2\.45 ou posterior e rode de novo\.$/,
      GIT_TOO_OLD_UNKNOWN: /^O git do PATH não informou uma versão .+Instale o git 2\.45 ou posterior e rode de novo\.$/,
      GIT_GUARD_UNREADABLE: /^A validação de qualidade não roda o git neste repositório .+\(fatal: bad config line 3 in file \.git\/config\)\. Em \/srv\/repo, rode git config --list/,
      GIT_GUARD_CUT: /não foi possível ler a configuração do Git \(ela foi lida só em parte\)\. Em \/srv\/repo, rode git config --list/
    }
  };
  for (const [language, catalog] of Object.entries(catalogs)) {
    const context = { commands: [], message: (key, values = {}) => catalog[key].replace(/\{(\w+)\}/g, (_, name) => String(values[name])) };
    for (const [name, result] of Object.entries(refusals)) {
      assert.throws(() => scope.assertGitCommandSucceeded(result, ["status"], "gitResolveChanged", context), (error) => {
        assert.equal(error.code, result.error.code, `${language} ${name}`);
        assert.equal(error.exitCode, 3);
        assert.match(error.message, expected[language][name], `${language} ${name}: ${error.message}`);
        return true;
      });
    }
  }
});

test("a caller cannot override a guarded key or turn a diff driver back on", () => {
  assert.throws(() => guard.guardArgs(["-c", "core.fsmonitor=x", "status"]), { code: "GIT_GUARD_OVERRIDE" });
  assert.throws(() => guard.guardArgs(["-cfilter.x.clean=x", "status"]), { code: "GIT_GUARD_OVERRIDE" });
  assert.throws(() => guard.guardArgs(["--config-env=Diff.D.Textconv=X", "status"]), { code: "GIT_GUARD_OVERRIDE" });
  assert.throws(() => guard.guardArgs(["diff", "--textconv"]), { code: "GIT_GUARD_OVERRIDE" });
  assert.deepEqual(guard.guardArgs(["--literal-pathspecs", "log", "-z", "--", "--textconv"]),
    ["--literal-pathspecs", "log", "--no-ext-diff", "--no-textconv", "--no-color", "-z", "--", "--textconv"]);
  assert.deepEqual(guard.guardArgs(["ls-files", "-z"]), ["ls-files", "-z"]);
  assert.deepEqual(guard.guardArgs(["diff", "--name-only", "-z"]),
    ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=dirty", "--name-only", "-z"]);
  assert.deepEqual(guard.guardArgs(["status", "--porcelain", "--", "."]), ["status", "--ignore-submodules=dirty", "--porcelain", "--", "."]);
  assert.throws(() => guard.guardArgs(["status", "--ignore-submodules=none"]), { code: "GIT_GUARD_OVERRIDE" });
  assert.throws(() => guard.guardArgs(["diff", "--ignore-submodules=untracked"]), { code: "GIT_GUARD_OVERRIDE" });
});

test("guardEnv removes redirecting variables and inherited configuration and sets the guard's own", () => {
  const env = guard.guardEnv({
    PATH: "p", GIT_DIR: "x", git_config: "y", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.fsmonitor", GIT_CONFIG_VALUE_0: "evil",
    GIT_CONFIG_PARAMETERS: "'core.fsmonitor'='evil'", GIT_SSH_COMMAND: "evil",
    GIT_CONFIG_GLOBAL: "/home/me/.gitconfig-ci", GIT_CONFIG_SYSTEM: "/etc/gitconfig-ci", GIT_CONFIG_NOSYSTEM: "1"
  });
  assert.equal(env.PATH, "p");
  for (const name of ["GIT_DIR", "git_config", "GIT_CONFIG_PARAMETERS", "GIT_SSH_COMMAND"]) assert.equal(env[name], undefined);
  // The variables that only choose which file git reads as the user's or the system's configuration are kept.
  assert.equal(env.GIT_CONFIG_GLOBAL, "/home/me/.gitconfig-ci");
  assert.equal(env.GIT_CONFIG_SYSTEM, "/etc/gitconfig-ci");
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(env.GIT_NO_LAZY_FETCH, "1");
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(env.GIT_OPTIONAL_LOCKS, "0");
  assert.equal(env.GIT_ALLOW_PROTOCOL, "");
  assert.equal(env.GIT_PAGER, "cat");
  const pairs = [];
  for (let i = 0; i < Number(env.GIT_CONFIG_COUNT); i++) pairs.push([env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]);
  assert.deepEqual(pairs, Object.entries(guard.GUARD_CONFIG));
});

// --- the copy stays level with jgates/src/core/snapshot/git-guard.ts ----------------------------------------------

const original = fs.readFileSync(ORIGINAL, "utf8");
const copy = fs.readFileSync(require.resolve("../bin/scope/git-guard.js"), "utf8");

/**
 * The text of a top-level declaration: a function up to its closing brace at column 0, a constant up to the first
 * line that ends it.
 */
function declaration(source, startPattern) {
  const start = source.search(startPattern);
  assert.ok(start >= 0, `${startPattern} not found`);
  const closing = /function /.test(startPattern.source) ? "\n}" : ";\n";
  const end = source.indexOf(closing, start);
  assert.ok(end >= 0, `${startPattern} has no end`);
  return source.slice(start, end + closing.length);
}

const strings = (text) => [...text.matchAll(/"([^"\\]*)"/g)].map((m) => m[1]);

test("the override lists of the copy equal those of the original", () => {
  const configBlock = declaration(original, /export const GUARD_CONFIG\b/);
  const configPairs = [...configBlock.matchAll(/"([^"]+)":\s*("([^"]*)"|os\.devNull)/g)]
    .map((m) => [m[1], m[2] === "os.devNull" ? os.devNull : m[3]]);
  assert.ok(configPairs.length > 0);
  assert.deepEqual(Object.entries(guard.GUARD_CONFIG), configPairs);

  for (const name of ["GIT_REDIRECTS", "GIT_REMOVED", "GIT_CONFIG_KEPT", "DIFF_FLAGS", "DIFF_REENABLERS", "DIFF_VERBS", "WORKTREE_VERBS", "SUBMODULE_FLAGS", "SUBMODULE_REENABLERS", "GLOBAL_WITH_VALUE"]) {
    const pattern = new RegExp(`const ${name}\\b`);
    assert.deepEqual(strings(declaration(copy, pattern)), strings(declaration(original, pattern)), name);
  }
  assert.deepEqual(guard.GIT_REDIRECTS, strings(declaration(original, /const GIT_REDIRECTS\b/)));
  assert.deepEqual(guard.GIT_REMOVED, strings(declaration(original, /const GIT_REMOVED\b/)));
  assert.deepEqual(guard.GIT_CONFIG_KEPT, strings(declaration(original, /const GIT_CONFIG_KEPT\b/)));
  assert.deepEqual(guard.DIFF_FLAGS, strings(declaration(original, /const DIFF_FLAGS\b/)));

  // The variables guardEnv sets, and the drivers it recognizes and overrides.
  const envBlock = (source) => {
    const block = declaration(source, /function guardEnv\b/);
    return [...block.matchAll(/(GIT_[A-Z_]+): "([^"]*)"/g)].map((m) => [m[1], m[2]]);
  };
  assert.deepEqual(envBlock(copy), envBlock(original));
  const kindRules = (source) => declaration(source, /function driverKind\b/).split("\n")
    .filter((line) => line.trim().startsWith("if ("))
    .map((line) => line.trim().replace(/\s+/g, " "));
  assert.ok(kindRules(original).length > 0);
  assert.deepEqual(kindRules(copy), kindRules(original));
  const overrides = (source) => [...declaration(source, /function driverOverrides\b/).matchAll(/add\(([^;]+)\);/g)].map((m) => m[1].trim());
  assert.ok(overrides(original).length > 0);
  assert.deepEqual(overrides(copy), overrides(original));
});

test("driverOverrides neutralizes every driver the configuration names", () => {
  const list = guard.parseConfigList([
    "local\0file:.git/config\0filter.x.clean\ncmd\0",
    "local\0file:.git/config\0diff.d.textconv\ncmd\0",
    "local\0file:.git/config\0merge.m.driver\ncmd\0",
    "local\0file:.git/config\0log.showsignature\ntrue\0"
  ].join(""));
  assert.deepEqual(guard.driverOverrides(list), [
    ["filter.x.clean", ""], ["filter.x.smudge", ""], ["filter.x.process", ""], ["filter.x.required", "false"],
    ["diff.d.textconv", ""], ["diff.d.command", ""], ["merge.m.driver", ""], ["log.showSignature", "false"]
  ]);
  assert.equal(guard.parseConfigList("local\0file:x\0core.bare\nfalse"), null, "a cut list is not read as a shorter one");
});
