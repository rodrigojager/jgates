import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

// Code the checkout does not hold, said out loud (CF5, K5): a scratch repository with a committed Git LFS pointer whose
// working-tree copy is hydrated, an uninitialized submodule, a path a sparse checkout leaves out and a link that points
// outside the workspace. A commit view names the four as gaps; the hydrated file of the working tree reads as an
// ordinary file; a shallow clone is a note. A security audit stopped by its budget opens with its unit and file counts
// in REPORT.md, in the terminal text and in the `coverage` facts of the Trace card. No test spends model tokens.

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(here, "..", "dist");
const MAIN = path.join(DIST, "cli", "main.js");
const load = (rel) => import(pathToFileURL(path.join(DIST, rel)).href);
const auditor = await import(pathToFileURL(path.resolve(here, "..", "..", "tests", "v2", "fixtures", "cloudflare", "auditor.mjs")).href);
const { FIXTURES, fakeAuditor, runAudit, setupWorkspace } = auditor;

const { absentCode, isLfsPointer } = await load("core/semantic-scope/absent.js");
const { commitView, workingTreeView } = await load("core/semantic-scope/views.js");
const { resolveSemanticScope } = await load("core/semantic-scope/resolve.js");
const { gitContext } = await load("core/snapshot/index.js");
const { workspaceId } = await load("core/ids/index.js");
const { reviewEvidence } = await load("core/semantic-evidence/build.js");
const modules = await load("core/semantic-modules/index.js");
const cf = modules.securityAudit;

const POINTER = ["version https://git-lfs.github.com/spec/v1", `oid sha256:${"a".repeat(64)}`, "size 2048", ""].join("\n");
const HYDRATED = "model weights: the real content Git LFS fetched\n";
const SUBMODULE_COMMIT = "1234567890abcdef1234567890abcdef12345678";

/** Stages a blob of `text` at `p` with `mode` without writing it to the working tree (no filter, no link on disk). */
function stage(ws, mode, p, text) {
  const r = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: ws.dir, input: text, encoding: "utf8", env: ws.env });
  assert.equal(r.status, 0, r.stderr);
  ws.git("update-index", "--add", "--cacheinfo", `${mode},${r.stdout.trim()},${p}`);
}

/** The scratch repository: code, an LFS pointer, a submodule that is not initialized, a sparse path and a link. */
function scratchRepository(prefix) {
  const ws = setupWorkspace(prefix, { "src/app.js": "exports.run = () => 1;\n", "docs/sparse/a.js": "exports.a = 1;\n", ".gitattributes": "*.bin filter=lfs diff=lfs merge=lfs -text\n" });
  fs.mkdirSync(path.join(ws.root, "outside"));
  fs.writeFileSync(path.join(ws.root, "outside", "secret.txt"), "outside the workspace\n");
  stage(ws, "100644", "assets/model.bin", POINTER);
  stage(ws, "120000", "link-out", "../outside/secret.txt");
  stage(ws, "160000", "vendor/lib", SUBMODULE_COMMIT);
  fs.writeFileSync(path.join(ws.dir, ".gitmodules"), '[submodule "lib"]\n\tpath = vendor/lib\n\turl = https://example.invalid/lib.git\n');
  ws.git("add", ".gitmodules");
  ws.git("commit", "-q", "-m", "absent code");
  // The sparse checkout leaves docs/sparse out of the working tree.
  ws.git("config", "core.sparseCheckout", "true");
  ws.git("update-index", "--skip-worktree", "docs/sparse/a.js");
  fs.rmSync(path.join(ws.dir, "docs"), { recursive: true, force: true });
  // The working tree holds the content Git LFS put in place of the pointer.
  fs.mkdirSync(path.join(ws.dir, "assets"), { recursive: true });
  fs.writeFileSync(path.join(ws.dir, "assets", "model.bin"), HYDRATED);
  return ws;
}

test("pointer: the first line of the Git LFS specification and an oid, within the pointer size", () => {
  assert.equal(isLfsPointer(Buffer.from(POINTER)), true);
  assert.equal(isLfsPointer(Buffer.from(HYDRATED)), false);
  assert.equal(isLfsPointer(Buffer.from("version https://git-lfs.github.com/spec/v1\n")), false, "no oid line");
  assert.equal(isLfsPointer(Buffer.from(POINTER + "x".repeat(2000))), false, "larger than a pointer");
});

test("commit view: the pointer, the submodule, the sparse path and the link are four named gaps; nothing outside is read", () => {
  const ws = scratchRepository("absent-commit");
  try {
    const git = gitContext(ws.dir, ws.env);
    const view = commitView(ws.dir, git, git.head, ws.env);
    const absent = absentCode(view, { git, dir: ws.dir, env: ws.env });
    assert.deepEqual(
      absent.map((e) => [e.path, e.kind]),
      [
        ["assets/model.bin", "lfs-pointer"],
        ["docs/sparse/a.js", "sparse"],
        ["link-out", "link"],
        ["vendor/lib", "submodule"],
      ],
    );
    assert.match(absent.find((e) => e.kind === "link").detail, /leaves the workspace/);
    assert.match(absent.find((e) => e.kind === "submodule").detail, /not initialized/);
    for (const e of absent) assert.equal(e.detail.includes("outside the workspace\n"), false, "no content of the target is kept");
    // The link is listed, never read: the view holds no file at its path and nothing of what it points to.
    assert.equal(view.has("link-out"), false);
    assert.equal(view.files.some((f) => f.includes("secret")), false);

    // The scope resolution carries them, and so does its hash.
    const resolution = resolveSemanticScope({ workspacePath: ws.dir, home: ws.home, env: ws.env, request: { target: "HEAD" } });
    assert.deepEqual(resolution.blockers, []);
    assert.deepEqual(resolution.absent.map((e) => e.kind), ["lfs-pointer", "sparse", "link", "submodule"]);
    // An exclusion takes an entry out of the scope, and out of the gaps.
    const narrowed = resolveSemanticScope({ workspacePath: ws.dir, home: ws.home, env: ws.env, request: { target: "HEAD", exclusions: ["vendor"] } });
    assert.deepEqual(narrowed.absent.map((e) => e.path), ["assets/model.bin", "docs/sparse/a.js", "link-out"]);
    assert.notEqual(narrowed.scopeHash, resolution.scopeHash);
  } finally {
    ws.cleanup();
  }
});

test("working tree: the file Git LFS already hydrated is an ordinary file; the submodule and the sparse path stay gaps", (t) => {
  const ws = scratchRepository("absent-tree");
  try {
    const git = gitContext(ws.dir, ws.env);
    const view = workingTreeView(ws.dir, git, ws.env);
    const absent = absentCode(view, { git, dir: ws.dir, env: ws.env });
    assert.equal(absent.some((e) => e.path === "assets/model.bin"), false, "hydrated: not a gap");
    assert.equal(view.read("assets/model.bin")?.toString("utf8"), HYDRATED, "read as the ordinary file it is");
    assert.deepEqual(absent.filter((e) => e.kind !== "link").map((e) => [e.path, e.kind]), [
      ["docs/sparse/a.js", "sparse"],
      ["vendor/lib", "submodule"],
    ]);
    // A link on disk, where this system lets a test make one: listed as a gap, never read.
    let linked = false;
    try {
      fs.symlinkSync(path.join("..", "outside", "secret.txt"), path.join(ws.dir, "link-out"));
      linked = true;
    } catch {
      t.diagnostic("this system refused to make a symbolic link; the link on disk is not checked here");
    }
    if (linked) {
      const again = workingTreeView(ws.dir, git, ws.env);
      assert.deepEqual(absentCode(again, { git, dir: ws.dir, env: ws.env }).filter((e) => e.kind === "link").map((e) => e.path), ["link-out"]);
      assert.equal(again.read("link-out"), null);
    }
  } finally {
    ws.cleanup();
  }
});

test("shallow clone: a note, not a blocker", () => {
  const ws = scratchRepository("absent-shallow");
  const clone = path.join(ws.root, "shallow");
  try {
    const r = spawnSync("git", ["clone", "-q", "--depth", "1", "--no-checkout", pathToFileURL(ws.dir).href, clone], { encoding: "utf8", env: ws.env });
    assert.equal(r.status, 0, r.stderr);
    spawnSync("git", ["checkout", "-q", "HEAD", "--", "src", ".gitattributes"], { cwd: clone, encoding: "utf8", env: ws.env });
    fs.copyFileSync(path.join(ws.dir, "jgates.yml"), path.join(clone, "jgates.yml"));
    const resolution = resolveSemanticScope({ workspacePath: clone, home: ws.home, env: ws.env });
    assert.ok(resolution.warnings.some((w) => w.code === "SCOPE_SHALLOW_CLONE"), JSON.stringify(resolution.warnings));
    assert.equal(resolution.blockers.some((b) => b.code === "SCOPE_SHALLOW_CLONE"), false);
  } finally {
    ws.cleanup();
  }
});

test("budget: an audit stopped by its budget opens with its unit and file counts in REPORT.md, the terminal and the coverage facts", async () => {
  const AROUND = { "requirements.txt": "flask==3.0.3\n", "pyproject.toml": '[project]\nname = "sample"\nversion = "0.1.0"\n', "pkg/version.py": '"""The version."""\n\n__version__ = "0.1.0"\n' };
  const ws = setupWorkspace("absent-budget", { ...FIXTURES.clean, ...AROUND });
  try {
    // A submodule the checkout does not hold, inside the audit's focus.
    stage(ws, "160000", "vendor/lib", SUBMODULE_COMMIT);
    ws.git("commit", "-q", "-m", "submodule");
    const { result, outcome, investigation, audit } = await runAudit(ws, { budget: { maxCalls: 9 }, script: fakeAuditor({ coverageId: cf.coverageId, reconReads: ["jgates.yml", "src/routes.js", "src/db.js", "src/driver.js"] }) });
    assert.equal(outcome.state, "budget-exhausted");
    assert.equal(outcome.conclusion.status, "INCOMPLETE");

    // The executor's coverage names the gap, inside the method's focus.
    const gap = investigation.coverage.gaps.find((g) => g.code === "NOT_HELD_BY_CHECKOUT");
    assert.deepEqual([gap.path, gap.kind, gap.inFocus, gap.leavesIncomplete], ["vendor/lib", "submodule", true, true]);

    // The audit's summary: units and files apart, each with its own denominator.
    const coverage = investigation.report.coverage;
    assert.ok(coverage.units.total > 0 && coverage.units.examined <= coverage.units.total, JSON.stringify(coverage));
    assert.ok(coverage.subjects.due > 0 && coverage.subjects.read < coverage.subjects.due, JSON.stringify(coverage));
    assert.ok(coverage.gaps >= 1);
    const line = `${coverage.units.examined} of ${coverage.units.total} units examined; ${coverage.subjects.read} of ${coverage.subjects.due} files read.`;

    // REPORT.md leads with them and is not presented as a result.
    const report = fs.readFileSync(audit("REPORT.md"), "utf8");
    assert.ok(report.startsWith(`# Security audit report\n\n**${line} This audit did not finish; what follows is not a result.**`), report.slice(0, 300));
    assert.match(report, /Dependency advisories: this method checked none\./);
    assert.match(report, /dependency checks of Quality/);
    assert.match(report, /Supply-chain assessment method/);
    assert.match(report, /- vendor\/lib \(submodule\): submodule not initialized/);
    const meta = JSON.parse(fs.readFileSync(audit("run-metadata.json"), "utf8"));
    assert.deepEqual(meta.coverage, coverage);
    assert.equal(meta.dependency_advisories, "not-checked");

    // The coverage section: the same numbers on the Trace card.
    const wsId = workspaceId(ws.dir);
    const evidence = reviewEvidence(ws.home, wsId, { kind: "run", id: result.runId });
    const section = evidence.sections.coverage;
    assert.ok(section, JSON.stringify(evidence.unavailable));
    assert.deepEqual(section.units, coverage.units);
    assert.deepEqual(section.files, coverage.subjects);
    assert.equal(section.stopped, true);
    assert.deepEqual(section.absent.map((e) => [e.path, e.kind, e.unfinished]), [["vendor/lib", "submodule", ["security-audit"]]]);
    const trace = evidence.phases.trace;
    assert.deepEqual(trace.find((f) => f.key === "semev_coverage_units"), { mascot: "trace", key: "semev_coverage_units", count: coverage.units.examined, of: coverage.units.total });
    assert.deepEqual(trace.find((f) => f.key === "semev_coverage_gaps"), { mascot: "trace", key: "semev_coverage_gaps", count: coverage.gaps });

    // The terminal says the same, and that the run is not a result.
    const cli = spawnSync(process.execPath, [MAIN, "semantic", "report", result.runId, "--cwd", ws.dir], { encoding: "utf8", env: { ...process.env, JGATES_HOME: ws.home, JGATES_LOCALE: "en", NO_COLOR: "1" } });
    assert.equal(cli.status === 0 || cli.status === 1 || cli.status === 2, true, cli.stderr);
    assert.ok(cli.stdout.includes(line), cli.stdout);
    assert.match(cli.stdout, /The budget stopped this review before it finished: what it found is not a result\./);
    // It leads: the coverage line comes before the findings, in the terminal, the Markdown and the copy for an agent.
    const before = (text, marker) => text.indexOf(line) >= 0 && text.indexOf(line) < text.indexOf(marker);
    assert.ok(before(cli.stdout, "Findings"), cli.stdout);
    for (const format of ["markdown"]) {
      const out = spawnSync(process.execPath, [MAIN, "semantic", "report", result.runId, "--format", format, "--cwd", ws.dir], { encoding: "utf8", env: { ...process.env, JGATES_HOME: ws.home, JGATES_LOCALE: "en", NO_COLOR: "1" } });
      assert.ok(before(out.stdout, "## Findings"), out.stdout);
    }
  } finally {
    ws.cleanup();
  }
});
