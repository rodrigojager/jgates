import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BUILD_ENV, buildRepository as buildFixture, fwd, normalize, plainGit, writeMarker } from "./fixtures/hostile-git.mjs";

// The git guard (core/snapshot/git-guard.ts): a repository whose configuration names a program for every driver git
// starts by itself (file monitor, external diff, text conversion, clean, smudge and process filters, merge driver,
// hooks path, SSH command, pager, signature program), one of them behind a conditional include and one in the
// configuration of a linked worktree. Every exported function of git.ts, revision.ts and materialize.ts runs against
// it: no marker program runs, and each result equals the one on a repository built the same way without those
// settings. An inherited GIT_CONFIG does not hide a driver, a file named by GIT_CONFIG_GLOBAL is read with its drivers
// neutralized and its safe.directory honored, a caller's `-c core.fsmonitor=...` is refused, a driver list that cannot
// be read refuses the command, and a foreign core.worktree is refused.

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", "dist");
const load = (rel) => import(pathToFileURL(path.join(dist, ...rel.split("/"))).href);
const gitApi = await load("core/snapshot/git.js");
const guardApi = await load("core/snapshot/git-guard.js");
const revisionApi = await load("core/snapshot/revision.js");
const materializeApi = await load("core/snapshot/materialize.js");

const GIT = gitApi.resolveGit(process.env);
const tmp = (prefix) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

const git = (cwd, args, env) => plainGit(GIT, cwd, args, env);
const buildRepository = (base, marker) => buildFixture(GIT, base, marker);

function readTree(dir) {
  const out = {};
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[fwd(path.relative(dir, full))] = fs.readFileSync(full, "utf8");
    }
  };
  walk(dir);
  return out;
}

/** Runs every exported function of git.ts, revision.ts and materialize.ts in `dir` and returns what each answered. */
function everyFunction(fixture, dir, home) {
  const env = process.env;
  const results = {};
  results.resolveGit = gitApi.resolveGit(env) === GIT;
  gitApi.setGitReadCache(null);
  const context = gitApi.gitContext(dir, env);
  results.gitContext = context;
  results.gitProblem = gitApi.gitProblem("fatal: not a git repository", dir);
  results.resolveCommit = gitApi.resolveCommit(context, dir, "HEAD", env);
  results.workingTreeStatus = gitApi.workingTreeStatus(context, dir, env);
  results.gitFiles = gitApi.gitFiles(context, dir, env);
  for (const args of [
    ["status", "--porcelain=v1", "--untracked-files=all"],
    ["diff", "HEAD~1", "HEAD"],
    ["diff"],
    ["log", "-p", "-n", "2", "--format=%H %s"],
    ["show", "HEAD"],
    ["show", "HEAD:a.txt"],
    ["cat-file", "-p", "HEAD:a.txt"],
    ["ls-files", "-s"],
    ["check-attr", "-a", "a.txt"],
  ]) {
    const r = gitApi.runGit(GIT, args, dir, env);
    results[`runGit ${args.join(" ")}`] = { status: r.status, stdout: r.stdout };
  }
  const hashed = gitApi.runGitInput(GIT, ["hash-object", "--stdin", "--path", "a.txt"], dir, env, "alpha\n");
  results.runGitInput = { status: hashed.status, stdout: hashed.stdout };
  results.readRepositoryConfig = gitApi.readRepositoryConfig(GIT, dir, env, "core.autocrlf");
  if (context.repository) {
    results.emptyTreeId = revisionApi.emptyTreeId(context, dir, env);
    const base = revisionApi.resolveComparisonBase(context, dir, "HEAD~1", env);
    results.resolveComparisonBase = base;
    const tree = base.ok ? revisionApi.revisionTree(context, base.revision, env) : null;
    results.revisionTree = tree;
    const snapshots = materializeApi.snapshotsDir(home, `ws-${path.basename(fixture.base)}`);
    const viaRevision = path.join(snapshots, `rev-${path.basename(dir)}`);
    if (base.ok) {
      const snap = revisionApi.materializeRevision(context, base.revision, viaRevision, env);
      results.materializeRevision = { tree: snap.tree, notMaterialized: snap.notMaterialized, files: readTree(viaRevision) };
      materializeApi.removeSnapshot(viaRevision);
    }
    const empty = path.join(snapshots, `empty-${path.basename(dir)}`);
    const emptySnap = revisionApi.materializeRevision(context, { kind: "empty-tree", tree: results.emptyTreeId }, empty, env);
    results.materializeEmpty = { tree: emptySnap.tree, files: readTree(empty) };
    materializeApi.removeSnapshot(empty);
    const viaCommit = path.join(snapshots, `commit-${path.basename(dir)}`);
    const snap = materializeApi.materializeCommit(context, results.resolveCommit, viaCommit, env);
    results.materializeCommit = { tree: snap.tree, commit: snap.commit, notMaterialized: snap.notMaterialized, files: readTree(viaCommit) };
    materializeApi.removeSnapshot(viaCommit);
    results.snapshotRemoved = !fs.existsSync(viaCommit) && !fs.existsSync(`${viaCommit}.index`);
  }
  return normalize(results, fixture.base);
}

const skip = GIT ? false : "git is not installed";

test("GUARD_CONFIG, guardEnv and guardArgs", { skip }, () => {
  assert.deepEqual(Object.keys(guardApi.GUARD_CONFIG).sort(), ["core.fsmonitor", "core.hooksPath", "core.pager", "diff.external", "protocol.allow"].sort());
  assert.equal(guardApi.GUARD_CONFIG["core.fsmonitor"], "false");
  assert.equal(guardApi.GUARD_CONFIG["core.hooksPath"], os.devNull);
  assert.equal(guardApi.GUARD_CONFIG["diff.external"], "");
  assert.equal(guardApi.GUARD_CONFIG["protocol.allow"], "never");
  assert.equal(guardApi.GUARD_CONFIG["core.pager"], "cat");

  const inherited = {
    PATH: process.env.PATH,
    GIT_CONFIG: "/elsewhere",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.fsmonitor",
    GIT_CONFIG_VALUE_0: "evil",
    GIT_CONFIG_PARAMETERS: "'core.fsmonitor'='evil'",
    GIT_CONFIG_GLOBAL: "/home/me/.gitconfig-ci",
    GIT_CONFIG_SYSTEM: "/etc/gitconfig-ci",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_EXTERNAL_DIFF: "evil",
    GIT_SSH: "evil",
    GIT_SSH_COMMAND: "evil",
    GIT_ASKPASS: "evil",
    GIT_ATTR_SOURCE: "HEAD",
    GIT_DIR: "/elsewhere/.git",
    GIT_PAGER: "evil",
  };
  const env = guardApi.guardEnv(inherited, { GIT_INDEX_FILE: "/tmp/index" });
  for (const name of ["GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_EXTERNAL_DIFF", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_ASKPASS", "GIT_ATTR_SOURCE", "GIT_DIR"]) {
    assert.equal(env[name], undefined, name);
  }
  // The variables that only choose which file git reads as the user's or the system's configuration are kept.
  assert.equal(env.GIT_CONFIG_GLOBAL, "/home/me/.gitconfig-ci");
  assert.equal(env.GIT_CONFIG_SYSTEM, "/etc/gitconfig-ci");
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(env.GIT_PAGER, "cat");
  assert.equal(env.GIT_ALLOW_PROTOCOL, "");
  assert.equal(env.GIT_NO_LAZY_FETCH, "1");
  assert.equal(env.GIT_OPTIONAL_LOCKS, "0");
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(env.GIT_INDEX_FILE, "/tmp/index");
  const pairs = [];
  for (let i = 0; i < Number(env.GIT_CONFIG_COUNT); i++) pairs.push([env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]);
  assert.deepEqual(Object.fromEntries(pairs), guardApi.GUARD_CONFIG);
  assert.throws(() => guardApi.guardEnv(process.env, { GIT_DIR: "/elsewhere" }), (e) => e.code === "GIT_GUARD_OVERRIDE");

  assert.deepEqual(guardApi.guardArgs(["diff", "--name-only", "a", "--", "x"]), ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=dirty", "--name-only", "a", "--", "x"]);
  assert.deepEqual(guardApi.guardArgs(["status", "--porcelain"]), ["status", "--ignore-submodules=dirty", "--porcelain"]);
  assert.deepEqual(guardApi.guardArgs(["diff-index", "HEAD"]), ["diff-index", "--ignore-submodules=dirty", "HEAD"]);
  assert.deepEqual(guardApi.guardArgs(["--literal-pathspecs", "log", "-n", "1"]), ["--literal-pathspecs", "log", "--no-ext-diff", "--no-textconv", "--no-color", "-n", "1"]);
  assert.deepEqual(guardApi.guardArgs(["-c", "core.autocrlf=false", "show", "HEAD"]), ["-c", "core.autocrlf=false", "show", "--no-ext-diff", "--no-textconv", "--no-color", "HEAD"]);
  assert.deepEqual(guardApi.guardArgs(["rev-parse", "HEAD"]), ["rev-parse", "HEAD"]);
  for (const args of [
    ["-c", "core.fsmonitor=evil", "status"],
    ["-c", "Core.FSMonitor=evil", "status"],
    ["-c", "core.hooksPath=/x", "status"],
    ["-c", "filter.lfs.smudge=evil", "status"],
    ["-c", "diff.d.textconv=evil", "status"],
    ["-c", "merge.m.driver=evil", "status"],
    ["--config-env=core.pager=EVIL", "log"],
    ["--config-env", "protocol.allow=EVIL", "fetch"],
    ["diff", "--ext-diff"],
    ["log", "--textconv"],
    ["status", "--ignore-submodules=none"],
    ["diff", "--ignore-submodules=untracked"],
  ]) {
    assert.throws(() => guardApi.guardArgs(args), (e) => e.code === "GIT_GUARD_OVERRIDE", args.join(" "));
  }
});

test("driverOverrides, foreignWorkTree and the parsed driver list", { skip }, () => {
  const list = guardApi.parseConfigList(
    [
      "local", "file:.git/config", "filter.lfs.clean\ngit-lfs clean -- %f",
      "local", "file:.git/config", "filter.My.Dotted.process\nevil",
      "local", "file:.git/config", "diff.d.textconv\nevil",
      "local", "file:.git/config", "merge.m.driver\nevil",
      "local", "file:.git/config", "core.bare",
      "",
    ].join("\0"),
  );
  assert.ok(list);
  assert.equal(list.length, 5);
  assert.equal(list[4].value, null);
  const overrides = Object.fromEntries(guardApi.driverOverrides(list));
  assert.deepEqual(overrides, {
    "filter.lfs.clean": "",
    "filter.lfs.smudge": "",
    "filter.lfs.process": "",
    "filter.lfs.required": "false",
    "filter.My.Dotted.clean": "",
    "filter.My.Dotted.smudge": "",
    "filter.My.Dotted.process": "",
    "filter.My.Dotted.required": "false",
    "diff.d.textconv": "",
    "diff.d.command": "",
    "merge.m.driver": "",
  });
  assert.equal(guardApi.parseConfigList("local\0file:.git/config\0core.bare\ntrue"), null, "a list without its last NUL is cut");
  assert.equal(guardApi.parseConfigList("local\0file:.git/config\0"), null, "a list with half an entry is cut");

  const root = tmp("jgates-guard-root-");
  const inside = [{ scope: "local", origin: "file:.git/config", key: "core.worktree", value: ".." }];
  assert.equal(guardApi.foreignWorkTree(inside, root), null);
  const outside = [{ scope: "local", origin: "file:.git/config", key: "core.worktree", value: "../../elsewhere" }];
  const foreign = guardApi.foreignWorkTree(outside, root);
  assert.equal(foreign?.key, "core.worktree");
  assert.equal(foreign?.value, "../../elsewhere");
});

test("gitCapabilities reads the version once and accepts this git", { skip }, (t) => {
  const caps = guardApi.gitCapabilities(GIT);
  t.diagnostic(`git version on this host: ${caps.version}`);
  assert.equal(caps.configEnv, true);
  assert.equal(caps.noLazyFetch, true);
  assert.equal(caps.problem, null);
  assert.equal(guardApi.gitCapabilities(GIT), caps, "read once");
});

test("the fixture is hostile: plain git runs its programs", { skip }, () => {
  const base = tmp("jgates-guard-probe-");
  const marker = writeMarker(base);
  const fixture = buildRepository(base, marker);
  spawnSync(GIT, ["status", "--porcelain"], { cwd: fixture.repo, env: BUILD_ENV, encoding: "utf8", windowsHide: true });
  const diff = spawnSync(GIT, ["diff", "HEAD~1", "HEAD"], { cwd: fixture.repo, env: BUILD_ENV, encoding: "utf8", windowsHide: true });
  const ran = marker.ran().map((name) => name.replace(/-\d+$/, ""));
  assert.ok(ran.includes("fsmonitor"), ran.join(", "));
  assert.ok(ran.includes("external-diff") || ran.includes("diff-command"), `${ran.join(", ")}; git diff: ${diff.status} ${diff.stderr}`);
  // The conditional include and the worktree configuration are in effect for plain git.
  assert.match(git(fixture.repo, ["config", "--get", "filter.x.smudge"]), /smudge/);
  assert.match(git(fixture.wt, ["config", "--get", "filter.x.process"]), /process/);
});

test("every function answers the same on the hostile repository and runs none of its programs", { skip }, () => {
  guardApi.forgetGuardReads();
  const home = tmp("jgates-guard-home-");
  const cleanBase = tmp("jgates-guard-clean-");
  const hostileBase = tmp("jgates-guard-hostile-");
  const clean = buildRepository(cleanBase, null);
  const marker = writeMarker(hostileBase);
  const hostile = buildRepository(hostileBase, marker);

  for (const where of ["repo", "wt", path.join("repo", "sub")]) {
    const expected = everyFunction(clean, path.join(clean.base, where), home);
    const actual = everyFunction(hostile, path.join(hostile.base, where), home);
    assert.deepEqual(actual, expected, where);
    assert.deepEqual(marker.ran(), [], `${where}: ${marker.ran().join(", ")}`);
  }

  // A merge driver and a transport: no marker either (their answers are failures on both sides).
  gitApi.runGit(GIT, ["merge-tree", "--write-tree", "main", "side"], hostile.repo, process.env);
  const remote = gitApi.runGit(GIT, ["ls-remote", "origin"], hostile.repo, process.env);
  assert.notEqual(remote.status, 0);
  assert.deepEqual(marker.ran(), [], marker.ran().join(", "));

  // The hooks path the repository really set, without the guard's null device.
  assert.equal(gitApi.readRepositoryConfig(GIT, hostile.repo, process.env, "core.hooksPath"), fwd(path.join(hostile.base, "hooks")));
  assert.equal(gitApi.readRepositoryConfig(GIT, clean.repo, process.env, "core.hooksPath"), null);
});

test("runGitAsync is guarded the same way", { skip }, async () => {
  guardApi.forgetGuardReads();
  const cleanBase = tmp("jgates-guard-aclean-");
  const hostileBase = tmp("jgates-guard-ahostile-");
  const clean = buildRepository(cleanBase, null);
  const marker = writeMarker(hostileBase);
  const hostile = buildRepository(hostileBase, marker);
  for (const args of [["status", "--porcelain=v1"], ["log", "-p", "-n", "2", "--format=%H"], ["diff", "HEAD~1", "HEAD"]]) {
    for (const where of ["repo", "wt"]) {
      const expected = await gitApi.runGitAsync(GIT, args, path.join(clean.base, where), process.env);
      const actual = await gitApi.runGitAsync(GIT, args, path.join(hostile.base, where), process.env);
      assert.deepEqual({ status: actual.status, stdout: actual.stdout }, { status: expected.status, stdout: expected.stdout }, `${where}: ${args.join(" ")}`);
    }
  }
  assert.deepEqual(marker.ran(), [], marker.ran().join(", "));
});

test("an inherited GIT_CONFIG or GIT_CONFIG_* does not hide a driver", { skip }, async () => {
  guardApi.forgetGuardReads();
  const base = tmp("jgates-guard-inherit-");
  const marker = writeMarker(base);
  const fixture = buildRepository(base, marker);
  const empty = path.join(base, "empty.cfg");
  fs.writeFileSync(empty, "");
  const env = {
    ...process.env,
    GIT_CONFIG: empty,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "filter.x.clean",
    GIT_CONFIG_VALUE_0: marker.command("inherited-clean"),
  };
  const sync = gitApi.runGit(GIT, ["status", "--porcelain"], fixture.repo, env);
  assert.equal(sync.status, 0, sync.stderr);
  const input = gitApi.runGitInput(GIT, ["hash-object", "--stdin", "--path", "a.txt"], fixture.repo, env, "alpha\n");
  assert.equal(input.status, 0, input.stderr);
  const async = await gitApi.runGitAsync(GIT, ["diff", "HEAD~1", "HEAD"], fixture.repo, env);
  assert.equal(async.status, 0, async.stderr);
  assert.deepEqual(marker.ran(), [], marker.ran().join(", "));
});

test("a configuration file named by GIT_CONFIG_GLOBAL is read: its drivers are neutralized and its safe.directory is honored", { skip }, async () => {
  guardApi.forgetGuardReads();
  const base = tmp("jgates-guard-global-");
  const marker = writeMarker(base);
  // A repository with no driver of its own; its attributes name filter x and diff driver d.
  const fixture = buildRepository(base, null);
  const global = path.join(base, "global.gitconfig");
  const set = (key, value) => git(base, ["config", "--file", global, key, value]);
  set("core.fsmonitor", marker.command("global-fsmonitor"));
  set("filter.x.clean", marker.command("global-clean"));
  set("filter.x.smudge", marker.command("global-smudge"));
  set("filter.x.process", marker.command("global-process"));
  set("filter.x.required", "true");
  set("diff.d.textconv", marker.command("global-textconv"));
  set("diff.d.command", marker.command("global-diff-command"));
  set("safe.directory", fwd(fixture.repo));
  fs.writeFileSync(path.join(fixture.repo, "a.txt"), "alpha\nsecond\nchanged\n");
  const later = new Date(Date.now() + 120_000);
  fs.utimesSync(path.join(fixture.repo, "a.txt"), later, later);

  // Plain git with that file runs its programs: the file is hostile.
  const plainEnv = { ...BUILD_ENV, GIT_CONFIG_GLOBAL: global };
  spawnSync(GIT, ["status", "--porcelain"], { cwd: fixture.repo, env: plainEnv, encoding: "utf8", windowsHide: true });
  spawnSync(GIT, ["diff", "HEAD~1", "HEAD"], { cwd: fixture.repo, env: plainEnv, encoding: "utf8", windowsHide: true });
  assert.ok(marker.ran().length > 0, "plain git ran a program of the GIT_CONFIG_GLOBAL file");
  for (const name of marker.ran()) fs.rmSync(path.join(marker.markers, name));

  // The guard keeps the variable, reads the same file, and overrides every driver it names.
  const env = { ...process.env, GIT_CONFIG_GLOBAL: global };
  for (const args of [["status", "--porcelain"], ["diff"], ["diff", "HEAD~1", "HEAD"], ["log", "-p", "-n", "2", "--format=%H"], ["show", "HEAD"]]) {
    const r = gitApi.runGit(GIT, args, fixture.repo, env);
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
    const a = await gitApi.runGitAsync(GIT, args, fixture.repo, env);
    assert.equal(a.status, 0, `${args.join(" ")}: ${a.stderr}`);
  }
  const hashed = gitApi.runGitInput(GIT, ["hash-object", "--stdin", "--path", "a.txt"], fixture.repo, env, "alpha\n");
  assert.equal(hashed.status, 0, hashed.stderr);
  assert.deepEqual(marker.ran(), [], marker.ran().join(", "));

  // safe.directory from that file is honored: git's own switch makes the repository look owned by someone else.
  const foreignOwner = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" };
  guardApi.forgetGuardReads();
  const refused = gitApi.gitContext(fixture.repo, { ...foreignOwner, GIT_CONFIG_GLOBAL: path.join(base, "absent.gitconfig") });
  assert.equal(refused.repository, false);
  assert.equal(refused.problem?.code, "UNSAFE_REPOSITORY", JSON.stringify(refused));
  const trusted = gitApi.gitContext(fixture.repo, { ...foreignOwner, GIT_CONFIG_GLOBAL: global });
  assert.equal(trusted.repository, true, JSON.stringify(trusted));
  assert.match(trusted.head ?? "", /^[0-9a-f]{40}$/);
  assert.equal(gitApi.readRepositoryConfig(GIT, fixture.repo, env, "safe.directory"), fwd(fixture.repo));
  assert.deepEqual(marker.ran(), [], marker.ran().join(", "));
});

test("a caller's -c for a guarded key is refused", { skip }, async () => {
  const base = tmp("jgates-guard-override-");
  const marker = writeMarker(base);
  const fixture = buildRepository(base, null);
  const args = ["-c", `core.fsmonitor=${marker.command("caller")}`, "status"];
  assert.throws(() => gitApi.runGit(GIT, args, fixture.repo, process.env), (e) => e.code === "GIT_GUARD_OVERRIDE");
  await assert.rejects(gitApi.runGitAsync(GIT, args, fixture.repo, process.env), (e) => e.code === "GIT_GUARD_OVERRIDE");
  assert.throws(() => gitApi.runGitInput(GIT, args, fixture.repo, process.env, ""), (e) => e.code === "GIT_GUARD_OVERRIDE");
  assert.deepEqual(marker.ran(), []);
});

test("a driver list that cannot be read, or is cut, refuses the command", { skip }, async () => {
  guardApi.forgetGuardReads();
  // Unreadable: a configuration git cannot parse.
  const brokenBase = tmp("jgates-guard-broken-");
  const marker = writeMarker(brokenBase);
  const broken = buildRepository(brokenBase, marker);
  fs.appendFileSync(path.join(broken.repo, ".git", "config"), "\n[core\n\tbroken\n");
  const sync = gitApi.runGit(GIT, ["status", "--porcelain"], broken.repo, process.env);
  assert.equal(sync.status, null);
  assert.match(sync.stderr, /GIT_GUARD_UNREADABLE/);
  const async = await gitApi.runGitAsync(GIT, ["status", "--porcelain"], broken.repo, process.env);
  assert.equal(async.status, null);
  assert.match(async.stderr, /GIT_GUARD_UNREADABLE/);

  // Cut: a list larger than the guard reads, in a repository git itself still serves.
  const bigBase = tmp("jgates-guard-big-");
  const big = buildRepository(bigBase, marker);
  const filler = path.join(bigBase, "filler.cfg");
  const line = `\tvalue = ${"x".repeat(1024 * 1024)}\n`;
  fs.writeFileSync(filler, `[filler]\n${line.repeat(17)}`);
  git(big.repo, ["config", "include.path", fwd(filler)]);
  assert.equal(spawnSync(GIT, ["rev-parse", "HEAD"], { cwd: big.repo, env: BUILD_ENV, windowsHide: true }).status, 0, "git itself reads the repository");
  const cut = gitApi.runGit(GIT, ["status", "--porcelain"], big.repo, process.env);
  assert.equal(cut.status, null);
  assert.match(cut.stderr, /GIT_GUARD_UNREADABLE/);
  const cutAsync = await gitApi.runGitAsync(GIT, ["status", "--porcelain"], big.repo, process.env);
  assert.equal(cutAsync.status, null);
  assert.match(cutAsync.stderr, /GIT_GUARD_UNREADABLE/);
  assert.deepEqual(marker.ran(), [], marker.ran().join(", "));
});

test("a changed configuration file is read again", { skip }, () => {
  guardApi.forgetGuardReads();
  const base = tmp("jgates-guard-fresh-");
  const marker = writeMarker(base);
  const fixture = buildRepository(base, null);
  assert.equal(gitApi.runGit(GIT, ["status", "--porcelain"], fixture.repo, process.env).status, 0);
  // The driver list was read without a clean filter; now the repository names one.
  git(fixture.repo, ["config", "filter.x.clean", marker.command("late-clean")]);
  git(fixture.repo, ["config", "filter.x.required", "true"]);
  const later = new Date(Date.now() + 120_000);
  fs.utimesSync(path.join(fixture.repo, "a.txt"), later, later);
  const r = gitApi.runGit(GIT, ["status", "--porcelain"], fixture.repo, process.env);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(marker.ran(), [], marker.ran().join(", "));
});

test("a repository whose core.worktree is another directory is refused", { skip }, async () => {
  guardApi.forgetGuardReads();
  const base = tmp("jgates-guard-foreign-");
  const fixture = buildRepository(base, null);
  const elsewhere = path.join(base, "elsewhere");
  fs.mkdirSync(elsewhere);
  git(fixture.repo, ["config", "core.worktree", fwd(elsewhere)]);
  const r = gitApi.runGit(GIT, ["status", "--porcelain"], fixture.repo, process.env);
  assert.equal(r.status, null);
  assert.match(r.stderr, /GIT_FOREIGN_WORKTREE/);
  assert.match(r.stderr, /core\.worktree/);
  const a = await gitApi.runGitAsync(GIT, ["rev-parse", "HEAD"], fixture.repo, process.env);
  assert.match(a.stderr, /GIT_FOREIGN_WORKTREE/);
  const context = gitApi.gitContext(fixture.repo, process.env);
  assert.equal(context.repository, false);
  assert.match(context.problem?.message ?? "", /core\.worktree/);
});

test("a submodule's own drivers do not run when the work tree is compared", { skip }, async () => {
  guardApi.forgetGuardReads();
  const base = tmp("jgates-guard-submodule-");
  const marker = writeMarker(base);
  const inner = path.join(base, "inner");
  fs.mkdirSync(inner);
  git(inner, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(inner, "a.txt"), "a\n");
  git(inner, ["add", "."]);
  git(inner, ["commit", "-qm", "inner"]);
  const outer = path.join(base, "outer");
  fs.mkdirSync(outer);
  git(outer, ["init", "-q", "-b", "main"]);
  git(outer, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", fwd(inner), "sub"]);
  git(outer, ["commit", "-qm", "outer"]);
  // The submodule's own configuration and attributes name a clean filter; the outer repository names none.
  const sub = path.join(outer, "sub");
  git(sub, ["config", "filter.evil.clean", marker.command("submodule-clean")]);
  const info = path.join(outer, ".git", "modules", "sub", "info");
  fs.mkdirSync(info, { recursive: true });
  fs.writeFileSync(path.join(info, "attributes"), "* filter=evil\n");
  fs.writeFileSync(path.join(sub, "a.txt"), "b\n");
  const later = new Date(Date.now() + 120_000);
  fs.utimesSync(path.join(sub, "a.txt"), later, later);
  // Plain git runs it: the fixture is hostile.
  git(outer, ["status", "--porcelain"]);
  assert.ok(marker.ran().length > 0, "plain git ran the submodule's filter");
  for (const name of marker.ran()) fs.rmSync(path.join(marker.markers, name));

  for (const args of [["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."], ["diff", "--name-only", "-z"], ["diff-index", "--name-only", "HEAD"]]) {
    const r = gitApi.runGit(GIT, args, outer, process.env);
    assert.equal(r.status, 0, r.stderr);
    const a = await gitApi.runGitAsync(GIT, args, outer, process.env);
    assert.equal(a.status, 0, a.stderr);
  }
  assert.deepEqual(marker.ran(), [], marker.ran().join(", "));
  // A submodule whose recorded commit changed is still reported.
  git(sub, ["-c", "filter.evil.clean=cat", "commit", "-q", "--allow-empty", "-m", "moved"]);
  assert.match(gitApi.runGit(GIT, ["status", "--porcelain"], outer, process.env).stdout, /^ M sub$/m);
  assert.deepEqual(marker.ran(), [], marker.ran().join(", "));
});
