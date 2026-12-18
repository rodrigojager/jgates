import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

// The safe read of a workspace (core/semantic-scope/safe-read.ts) and its readers: the file views
// (core/semantic-scope/views.ts) and the regressions fixture (core/regressions/fixture.ts). A scratch workspace holds an
// ordinary file, a link to a file inside, a link to a file outside and a directory junction to a folder outside with a
// file under it. None of the outside content is ever read, each link is listed with its target text, a commit view
// keeps a mode 120000 entry as a link and a mode 160000 entry as a submodule, and a fixture asked of a repository where
// git fails is refused instead of walked.

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", "dist");
const load = (rel) => import(pathToFileURL(path.join(dist, ...rel.split("/"))).href);
const { safeStat, safeRead } = await load("core/semantic-scope/safe-read.js");
const { workingTreeView, commitView } = await load("core/semantic-scope/views.js");
const { workspaceFiles } = await load("core/regressions/fixture.js");
const gitApi = await load("core/snapshot/git.js");

const GIT = gitApi.resolveGit(process.env);
const SECRET = "OUTSIDE-SECRET-7f3a";
const ORDINARY = "ordinary content\n";
const tmp = (prefix) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

const BUILD_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Safe Read Fixture",
  GIT_AUTHOR_EMAIL: "safe-read@example.invalid",
  GIT_COMMITTER_NAME: "Safe Read Fixture",
  GIT_COMMITTER_EMAIL: "safe-read@example.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};
delete BUILD_ENV.GIT_DIR;
delete BUILD_ENV.GIT_WORK_TREE;

function git(cwd, args, input) {
  const r = spawnSync(GIT, ["-c", "core.symlinks=true", "-c", "core.autocrlf=false", ...args], { cwd, env: BUILD_ENV, encoding: "utf8", input });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** Whether this machine lets the test create a file symbolic link (Windows needs developer mode or a privilege). */
function canLinkFiles(base) {
  const probe = path.join(base, "probe-link");
  try {
    fs.symlinkSync(path.join(base, "probe-target"), probe, "file");
    fs.rmSync(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** A folder outside the workspace with a secret file, and the workspace itself with its links. */
function scratch() {
  const base = tmp("jgates-safe-read-");
  const outside = path.join(base, "outside");
  const ws = path.join(base, "ws");
  fs.mkdirSync(outside);
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.txt"), SECRET);
  fs.writeFileSync(path.join(ws, "a.txt"), ORDINARY);
  fs.writeFileSync(path.join(ws, "src", "b.txt"), "b\n");
  const fileLinks = canLinkFiles(base);
  if (fileLinks) {
    fs.symlinkSync(path.join(ws, "a.txt"), path.join(ws, "in-link"), "file");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(ws, "out-link"), "file");
  }
  // A junction on Windows (no privilege needed); a directory link elsewhere.
  fs.symlinkSync(outside, path.join(ws, "junc"), "junction");
  return { base, outside, ws, fileLinks };
}

const noSecretIn = (buffers) => {
  for (const b of buffers) if (b) assert.ok(!Buffer.from(b).toString("utf8").includes(SECRET), "outside content was read");
};

test("safeStat and safeRead never follow a link and never leave the root", () => {
  const { base, ws, fileLinks } = scratch();
  try {
    const a = safeStat(ws, "a.txt");
    assert.deepEqual(a, { kind: "file", size: Buffer.byteLength(ORDINARY), target: null });
    const read = safeRead(ws, "a.txt", 1024);
    assert.equal(read.ok, true);
    assert.deepEqual(read.content, fs.readFileSync(path.join(ws, "a.txt")), "an ordinary file reads as it is");
    assert.equal(safeRead(ws, "src/b.txt", 1024).ok, true);
    assert.equal(safeStat(ws, "src").kind, "directory");
    assert.deepEqual(safeRead(ws, "src", 1024), { ok: false, code: "NOT_A_FILE" });
    assert.deepEqual(safeRead(ws, "a.txt", 3), { ok: false, code: "TOO_LARGE" });
    assert.deepEqual(safeRead(ws, "nothing.txt", 1024), { ok: false, code: "MISSING" });
    assert.equal(safeStat(ws, "nothing.txt").kind, "missing");
    assert.deepEqual(safeRead(ws, "../outside/secret.txt", 1024), { ok: false, code: "ESCAPES_ROOT" });
    assert.deepEqual(safeRead(ws, path.join(base, "outside", "secret.txt"), 1024), { ok: false, code: "ESCAPES_ROOT" });

    const junc = safeStat(ws, "junc");
    assert.equal(junc.kind, "link", "a junction is a link");
    assert.ok(junc.target !== null && junc.target.includes("outside"), `junction target listed: ${junc.target}`);
    assert.equal(safeStat(ws, "junc/secret.txt").kind, "link", "a path under a junction is a link");
    assert.deepEqual(safeRead(ws, "junc/secret.txt", 1024), { ok: false, code: "LINK" });

    if (fileLinks) {
      for (const name of ["in-link", "out-link"]) {
        const st = safeStat(ws, name);
        assert.equal(st.kind, "link", `${name} is a link`);
        assert.ok(st.target !== null, `${name} has its target text`);
        assert.deepEqual(safeRead(ws, name, 1024), { ok: false, code: "LINK" }, `${name} is never read`);
      }
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("a folder view without Git lists each link and reads none", () => {
  const { base, ws, fileLinks } = scratch();
  try {
    const view = workingTreeView(ws, { available: false, repository: false, git: null }, process.env);
    assert.equal(view.kind, "directory");
    assert.deepEqual(view.files, ["a.txt", "src/b.txt"], "only the regular files are files");
    const links = view.unread.filter((e) => e.kind === "link").map((e) => e.path);
    assert.ok(links.includes("junc"), "the junction is listed");
    if (fileLinks) for (const name of ["in-link", "out-link"]) assert.ok(links.includes(name), `${name} is listed`);
    for (const e of view.unread) assert.ok(e.target !== null, `${e.path} carries its target text`);
    assert.equal(view.read("junc/secret.txt"), null);
    assert.equal(view.read("out-link"), null);
    assert.equal(view.read("in-link"), null, "a link inside is not read either");
    assert.equal(view.read("a.txt")?.toString("utf8"), ORDINARY);
    noSecretIn(view.files.map((f) => view.read(f)));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("a working-tree view of a repository lists an untracked junction as a link and reads nothing outside", { skip: GIT ? false : "git not found" }, () => {
  const { base, ws, fileLinks } = scratch();
  try {
    git(ws, ["init", "-q"]);
    git(ws, ["add", "a.txt", "src/b.txt"]);
    git(ws, ["commit", "-q", "-m", "init"]);
    const context = gitApi.gitContext(ws, BUILD_ENV);
    assert.equal(context.repository, true);
    const view = workingTreeView(ws, context, BUILD_ENV);
    assert.equal(view.kind, "working-tree");
    assert.ok(view.files.includes("a.txt"));
    assert.ok(!view.files.some((f) => f === "junc" || f.startsWith("junc/")), `nothing under the junction is a file: ${view.files.join(", ")}`);
    const links = view.unread.map((e) => e.path);
    assert.ok(links.includes("junc"), `the junction is listed as a link: ${JSON.stringify(view.unread)}`);
    if (fileLinks) assert.ok(links.includes("out-link") && links.includes("in-link"));
    noSecretIn(view.files.map((f) => view.read(f)));
    noSecretIn([view.read("junc/secret.txt"), view.read("out-link")]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("a commit view keeps mode 120000 as a link and 160000 as a submodule, and reads neither", { skip: GIT ? false : "git not found" }, () => {
  const base = tmp("jgates-safe-read-commit-");
  try {
    const ws = path.join(base, "ws");
    fs.mkdirSync(ws);
    fs.writeFileSync(path.join(ws, "a.txt"), ORDINARY);
    git(ws, ["init", "-q"]);
    git(ws, ["add", "a.txt"]);
    const linkText = "../outside/secret.txt";
    const blob = git(ws, ["hash-object", "-w", "--stdin"], linkText);
    git(ws, ["update-index", "--add", "--cacheinfo", `120000,${blob},out-link`]);
    git(ws, ["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor/sub`]);
    git(ws, ["commit", "-q", "-m", "links"]);
    const context = gitApi.gitContext(ws, BUILD_ENV);
    const head = git(ws, ["rev-parse", "HEAD"]);
    const view = commitView(ws, context, head, BUILD_ENV);
    assert.deepEqual(view.files, ["a.txt"]);
    assert.deepEqual(view.unread, [
      { path: "out-link", kind: "link", target: linkText },
      { path: "vendor/sub", kind: "submodule", target: null },
    ]);
    assert.equal(view.read("out-link"), null);
    assert.equal(view.read("vendor/sub"), null);
    assert.equal(view.read("a.txt")?.toString("utf8"), ORDINARY, "an ordinary file reads as it is");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("a fixture copies no link and refuses a repository where git fails", { skip: GIT ? false : "git not found" }, () => {
  const { base, ws, fileLinks } = scratch();
  try {
    // Without a repository: a walk that never enters a link.
    const plain = workspaceFiles(ws, BUILD_ENV);
    assert.ok("files" in plain, JSON.stringify(plain));
    assert.deepEqual(plain.files.map((f) => f.path).sort(), ["a.txt", "src/b.txt"]);
    noSecretIn(plain.files.map((f) => f.content));
    if (fileLinks) assert.ok(!plain.files.some((f) => f.path === "in-link" || f.path === "out-link"));

    // A repository: Git's listing, read safely.
    fs.writeFileSync(path.join(ws, ".gitignore"), "ignored.txt\n");
    fs.writeFileSync(path.join(ws, "ignored.txt"), "ignored\n");
    git(ws, ["init", "-q"]);
    git(ws, ["add", "a.txt", "src/b.txt", ".gitignore"]);
    git(ws, ["commit", "-q", "-m", "init"]);
    const listed = workspaceFiles(ws, BUILD_ENV);
    assert.ok("files" in listed, JSON.stringify(listed));
    const paths = listed.files.map((f) => f.path);
    assert.ok(paths.includes("a.txt") && !paths.includes("ignored.txt"));
    assert.ok(!paths.some((p) => p === "junc" || p.startsWith("junc/") || p === "out-link" || p === "in-link"), paths.join(", "));
    noSecretIn(listed.files.map((f) => f.content));

    // Git made to fail in the repository: the fixture is refused, never walked (the walk would copy ignored.txt).
    fs.rmSync(path.join(ws, ".git"), { recursive: true, force: true });
    fs.writeFileSync(path.join(ws, ".git"), "gitdir: ./no-such-git-dir\n");
    const refused = workspaceFiles(ws, BUILD_ENV);
    assert.ok("problem" in refused, `refused instead of walked: ${JSON.stringify(refused).slice(0, 200)}`);
    assert.match(refused.problem, /Git/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
