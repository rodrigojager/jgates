import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { dotnetTestSpec } from "../dist/adapters/dotnet-test/index.js";
import { computeSourceIdentity } from "../dist/core/gates/source.js";
import { registerWorkspace, createRunDir } from "../dist/core/home/index.js";
import { canonicalPath } from "../dist/core/ids/index.js";
import { describeAnalysis, executeRun, planOutputs, prepareAnalysis, verifyInputs } from "../dist/core/run/index.js";
import { setLocale } from "../dist/i18n/index.js";
import { routes } from "../dist/server/routes/history.js";

setLocale("en");

function fixture(t, files, { repository = true } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-b4-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const projectDir = path.join(dir, "project");
  const home = path.join(dir, "home");
  fs.mkdirSync(projectDir);
  const env = {
    ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(dir, "no-git-config"),
    GIT_ATTR_NOSYSTEM: "1", JGATES_GIT: "git", JGATES_KEEP_SNAPSHOTS: "0", JGATES_NO_CACHE: "1",
  };
  const git = (...args) => {
    const result = spawnSync("git", ["-c", "user.name=JGates Test", "-c", "user.email=test@example.invalid",
      "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd: projectDir, env, encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = (name, contents) => {
    const file = path.join(projectDir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
    return file;
  };
  for (const [name, contents] of Object.entries(files)) {
    const file = write(name, contents);
    // Give Git a stable stat entry so the fixture remains clean while the file is locked.
    fs.utimesSync(file, 946684800, 946684800);
  }
  let commit = null;
  if (repository) {
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "fixture");
    commit = git("rev-parse", "HEAD");
  }
  const prepare = (options = {}) => prepareAnalysis({
    workspacePath: projectDir, home, workspaceId: "b4", runId: "analysis", env, ...options,
  });
  return { projectDir, home, env, git, write, commit, prepare };
}

function analyze(prepared) {
  return describeAnalysis(prepared, {
    verified: verifyInputs(prepared), decision: "passed", version: "test", now: new Date(0),
  }).analyzed;
}

function passingRun({ projectDir, home, env }) {
  return executeRun({
    workspacePath: projectDir, home, env, version: "test", adapter: "fixture-check", options: {}, cache: false,
    async execute() {
      return {
        stages: [{ id: "fixture-check", kind: "step", adapter: "fixture-check", state: "completed", interpreted: true }],
        requirements: [{ id: "fixture-check", required: true }],
        disabled: [], findings: [], logs: [], outputs: [],
      };
    },
  });
}

async function lockFile(t, file) {
  if (process.platform !== "win32") {
    if (process.getuid?.() === 0) {
      // Root bypasses chmod. Inject the same OS error at the file-open boundary.
      const open = fs.openSync;
      const mock = t.mock.method(fs, "openSync", (candidate, ...args) => {
        if (candidate === file) throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
        return open(candidate, ...args);
      });
      return () => mock.mock.restore();
    }
    const mode = fs.statSync(file).mode & 0o777;
    fs.chmodSync(file, 0);
    return () => fs.chmodSync(file, mode);
  }

  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", [
    "$ErrorActionPreference = 'Stop'",
    "$file = [IO.File]::Open($env:JGATES_B4_LOCK_FILE, 'Open', 'Read', 'None')",
    "try { [Console]::WriteLine('locked'); [void][Console]::ReadLine() } finally { $file.Dispose() }",
  ].join("; ")], { env: { ...process.env, JGATES_B4_LOCK_FILE: file }, windowsHide: true });
  const closed = new Promise((resolve) => child.once("close", resolve));
  const lines = createInterface({ input: child.stdout });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdin.on("error", () => {});
  try {
    const ready = await Promise.race([once(lines, "line"), once(child, "error").then(([error]) => { throw error; }), closed]);
    assert.deepEqual(ready, ["locked"], stderr);
  } catch (error) {
    child.kill();
    await closed;
    throw error;
  } finally {
    lines.close();
  }
  return async () => {
    child.stdin.end();
    assert.equal(await closed, 0, stderr);
  };
}

const trackedFiles = { "readme.txt": "readable input\n", "stock.py": "quantity = 1\n" };
const stockPath = (workspace) => path.join(workspace.projectDir, "stock.py");

function expectUnreadable(inputs) {
  assert.equal(inputs.unreadable?.length, 1);
  assert.equal(inputs.unreadable[0].path, "stock.py");
  assert.match(inputs.unreadable[0].code, /^(EBUSY|EACCES|EPERM)$/);
}

test("120: locked during both reads", async (t) => {
  const workspace = fixture(t, trackedFiles);
  const release = await lockFile(t, stockPath(workspace));
  try {
    assert.throws(() => fs.openSync(stockPath(workspace), "r"), { code: /^(EBUSY|EACCES|EPERM)$/ });
    const result = await passingRun(workspace);
    const { analyzed } = result;
    assert.equal(analyzed.approval.code, "INPUTS_UNREADABLE");
    assert.equal(analyzed.approval.approved, false);
    assert.match(analyzed.approval.message, /stock\.py/);
    assert.equal(result.decision, "incomplete");
    assert.equal(result.complete, false);
    assert.equal(result.exitCode, 2);
    assert.equal(analyzed.dirty, false);
    assert.equal(analyzed.stale, false);
    assert.equal(analyzed.inputs.verified, true);
    assert.equal(analyzed.inputs.hash, analyzed.inputs.after);
    assert.equal(analyzed.inputs.files, 1);
    expectUnreadable(analyzed.inputs);
    assert.equal(computeSourceIdentity(workspace.projectDir, { env: workspace.env }).traceable, false);
  } finally {
    await release();
  }
});

test("120: locked during one read", async (t) => {
  const workspace = fixture(t, trackedFiles);
  const release = await lockFile(t, stockPath(workspace));
  let prepared;
  try {
    prepared = workspace.prepare();
  } finally {
    await release();
  }
  const analyzed = analyze(prepared);
  assert.equal(analyzed.approval.code, "INPUTS_CHANGED");
  assert.equal(analyzed.approval.approved, false);
  assert.match(analyzed.approval.message, /out of date/);
  assert.equal(analyzed.stale, true);
  assert.notEqual(analyzed.inputs.hash, analyzed.inputs.after);
  expectUnreadable(analyzed.inputs);
});

test("120: intentional deletion", async (t) => {
  const workspace = fixture(t, trackedFiles);
  fs.unlinkSync(stockPath(workspace));
  const { analyzed, decision, exitCode } = await passingRun(workspace);
  assert.deepEqual([decision, exitCode], ["passed", 0]);
  assert.equal(analyzed.approval.code, "DIRTY_WORKING_TREE");
  assert.equal(analyzed.approval.approved, false);
  assert.match(analyzed.approval.message, /local changes \(1 file\)/);
  assert.deepEqual(analyzed.git.changes.tracked, [{ path: "stock.py", status: " D" }]);
  assert.equal(analyzed.inputs.files, 1);
  assert.deepEqual(analyzed.inputs.unreadable ?? [], []);
});

test("120: fully readable", async (t) => {
  const workspace = fixture(t, trackedFiles);
  const { analyzed, decision, exitCode } = await passingRun(workspace);
  assert.deepEqual([decision, exitCode], ["passed", 0]);
  assert.equal(analyzed.approval.code, "COMMIT_APPROVED");
  assert.equal(analyzed.approval.approved, true);
  assert.ok(analyzed.approval.message.includes(workspace.commit));
  assert.equal(analyzed.inputs.files, 2);
  assert.equal(analyzed.inputs.hash, analyzed.inputs.after);
});

test("120: a directory that cannot be enumerated leaves the run incomplete", async (t) => {
  const workspace = fixture(t, { "src/stock.py": trackedFiles["stock.py"], "readme.txt": trackedFiles["readme.txt"] }, { repository: false });
  const sourceDir = path.join(canonicalPath(workspace.projectDir), "src");
  const readdir = fs.readdirSync;
  const mock = t.mock.method(fs, "readdirSync", (candidate, ...args) => {
    if (candidate === sourceDir) {
      throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
    }
    return readdir(candidate, ...args);
  });
  try {
    const { analyzed, decision, complete, exitCode } = await passingRun(workspace);
    assert.equal(analyzed.approval.code, "INPUTS_UNREADABLE");
    assert.equal(analyzed.approval.approved, false);
    assert.match(analyzed.approval.message, /\bsrc\b/);
    assert.deepEqual(analyzed.inputs.unenumerated, [{ path: "src", code: "EACCES" }]);
    assert.deepEqual([decision, complete, exitCode], ["incomplete", false, 2]);
  } finally {
    mock.mock.restore();
  }
});

function withWrites(workspaceWrites) {
  return { groups: { willRun: [{ effects: { workspaceWrites } }], notApplicableOrDisabled: [] } };
}

test("121: component Module A beside Module", (t) => {
  const workspace = fixture(t, { "Module A/Tests.csproj": "<Project />\n", "Module/keep.js": "exports.keep = 1;\n" });
  const command = dotnetTestSpec.prepare({
    scanDir: path.join(workspace.projectDir, "Module A"), root: "Module A", mode: "unit",
    selection: { value: "Integration" }, detection: { present: false }, coverage: false, out: "fixture-output",
  });
  assert.deepEqual(command.workspaceWrites, ["Module A/bin", "Module A/obj"]);
  const outputs = planOutputs(withWrites(command.workspaceWrites));
  const before = workspace.prepare({ outputs });

  const generatedPath = workspace.write("Module A/bin/generated.txt", "generated\n");
  const generated = analyze(before);
  fs.unlinkSync(generatedPath);
  workspace.write("Module/keep.js", "exports.keep = 2;\n");
  const edited = analyze(before);

  assert.deepEqual({
    outputs,
    generatedHash: generated.inputs.after,
    generatedApproval: generated.approval.code,
    sourceChanged: edited.inputs.after !== edited.inputs.hash,
    sourceApproval: edited.approval.code,
    modified: edited.inputs.changes.modified,
  }, {
    outputs: ["Module A/bin", "Module A/obj"],
    generatedHash: before.before.hash,
    generatedApproval: "COMMIT_APPROVED",
    sourceChanged: true,
    sourceApproval: "INPUTS_CHANGED",
    modified: ["Module/keep.js"],
  });
  assert.match(edited.approval.message, /1 analyzed file changed/);
});

test("121: legacy annotated bridge write", () => {
  assert.deepEqual(planOutputs(withWrites([".quality/scopes (until the projection root is configurable)"])), [".quality/scopes"]);
});

test("121: an ordinary output path with parentheses keeps its full name", () => {
  assert.deepEqual(planOutputs(withWrites([".\\out (x)\\"])), ["out (x)"]);
});

const realSource = "quantity = 1\n".repeat(101);
const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash("sha256").update(realSource).digest("hex")}\nsize ${Buffer.byteLength(realSource)}\n`;

function lfsWorkspace(t) {
  return fixture(t, { ".gitattributes": "stock.py filter=b4-lfs\n", "stock.py": pointer });
}

test("122: LFS pointer committed", async (t) => {
  const workspace = lfsWorkspace(t);
  const prepared = workspace.prepare({ head: workspace.commit });
  assert.equal(fs.readFileSync(path.join(prepared.path, "stock.py"), "utf8"), pointer);
  const snapshot = analyze(prepared);
  const { analyzed, decision, complete, exitCode } = await passingRun(workspace);
  for (const state of [snapshot, analyzed]) {
    assert.equal(state.approval.code, "INPUTS_NOT_MATERIALIZED");
    assert.equal(state.approval.approved, false);
    assert.equal(state.approval.commit, workspace.commit);
    assert.match(state.approval.message, /stock\.py/);
    assert.deepEqual(state.inputs.lfsPointers, ["stock.py"]);
    assert.deepEqual(state.snapshot.notMaterialized, [{ path: "stock.py", kind: "lfs-pointer" }]);
  }
  assert.deepEqual([decision, complete, exitCode], ["incomplete", false, 2]);
});

test("122: a smudge filter the repository configures never runs; the snapshot keeps the pointer and withholds approval", (t) => {
  const workspace = lfsWorkspace(t);
  const missing = workspace.prepare({ head: workspace.commit });
  assert.equal(fs.readFileSync(path.join(missing.path, "stock.py"), "utf8"), pointer);
  verifyInputs(missing);
  // A working smudge command stands in for Git LFS retrieving this one known object; it leaves a marker when it runs.
  // A snapshot is made with content filters off (the guarded Git helper), so the repository's program never runs.
  const object = workspace.write(".git/b4-object", realSource);
  const marker = path.join(path.dirname(object), "b4-smudge-ran");
  const filter = workspace.write(".git/b4-smudge.cjs", 'const fs = require("node:fs"); fs.readFileSync(0); fs.writeFileSync(process.argv[3], "ran"); process.stdout.write(fs.readFileSync(process.argv[2]));');
  const quote = (file) => '"' + file.replaceAll("\\", "/") + '"';
  workspace.git("config", "--local", "filter.b4-lfs.smudge", [process.execPath, filter, object, marker].map(quote).join(" "));
  workspace.git("config", "--local", "filter.b4-lfs.required", "true");

  const prepared = workspace.prepare({ head: workspace.commit });
  assert.equal(fs.existsSync(marker), false, "the repository's smudge program never ran");
  assert.equal(fs.readFileSync(path.join(prepared.path, "stock.py"), "utf8"), pointer);
  const analyzed = analyze(prepared);
  assert.equal(analyzed.approval.commit, workspace.commit);
  assert.equal(analyzed.approval.code, "INPUTS_NOT_MATERIALIZED");
  assert.equal(analyzed.approval.approved, false);
  assert.deepEqual(analyzed.inputs.lfsPointers, ["stock.py"]);
  assert.deepEqual(analyzed.snapshot.notMaterialized, [{ path: "stock.py", kind: "lfs-pointer" }]);
});

test("122: excluded LFS asset", (t) => {
  const workspace = fixture(t, { "src/main.py": realSource, "generated/asset.png": pointer });
  const prepared = workspace.prepare({ head: workspace.commit, outputs: ["generated"] });
  assert.equal(fs.readFileSync(path.join(prepared.path, "generated/asset.png"), "utf8"), pointer);
  const analyzed = analyze(prepared);
  assert.equal(analyzed.inputs.files, 1);
  assert.deepEqual(analyzed.inputs.lfsPointers, []);
  assert.deepEqual(analyzed.snapshot.notMaterialized, []);
  assert.equal(analyzed.approval.code, "COMMIT_APPROVED");
});

test("122: an in-scope binary LFS asset withholds commit approval", async (t) => {
  const workspace = fixture(t, { "src/main.py": realSource, "asset.png": pointer });
  const { analyzed, decision, complete, exitCode } = await passingRun(workspace);
  assert.deepEqual([decision, complete, exitCode], ["passed", true, 0]);
  assert.equal(analyzed.approval.code, "INPUTS_NOT_MATERIALIZED");
  assert.equal(analyzed.approval.approved, false);
  assert.match(analyzed.approval.message, /asset\.png/);
  assert.deepEqual(analyzed.snapshot.notMaterialized, [{ path: "asset.png", kind: "lfs-pointer" }]);
});

test("QA-41: history attribution", async (t) => {
  const { projectDir, home, commit, write, prepare } = fixture(t, trackedFiles);
  const workspace = registerWorkspace(projectDir, { home });
  const clean = analyze(prepare());
  for (const name of ["tools.yml", "profiles.yml", "policy.yml"]) write(`.jgates/${name}`, "schemaVersion: 1\n");
  const dirty = analyze(prepare());
  for (const [runId, analyzed] of [["dirty", dirty], ["clean", clean]]) {
    const run = createRunDir(home, workspace.id, runId);
    fs.writeFileSync(path.join(run, "result.json"), JSON.stringify({
      schemaVersion: 1, runId, workspace, analyzed, decision: "passed", complete: true, exitCode: 0,
      stages: [], requirements: [], findings: [], startedAt: "2026-11-27T22:48:33.000Z",
    }));
  }
  const route = routes.find(({ path, method }) => path === "/api/history" && method === "GET");
  const response = await route.handler({ query: { result: "passed" }, server: { projectDir, home, workspace } });
  assert.equal(response.status, 200);
  assert.equal(response.json.page.total, 2);
  const byId = Object.fromEntries(response.json.runs.map((row) => [row.runId, row]));
  assert.equal(byId.dirty.decision, "passed");
  assert.equal(byId.dirty.commit, commit);
  assert.deepEqual(byId.dirty.attribution, { approved: false, code: "DIRTY_WORKING_TREE", localChanges: 3 });
  assert.deepEqual(byId.clean.attribution, { approved: true, code: "COMMIT_APPROVED", localChanges: 0 });
});
