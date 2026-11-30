import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseArgs } from "../dist/cli/args.js";
import { command as gcCommand } from "../dist/cli/commands/gc.js";
import { applyRetention, DEFAULT_RETENTION, markRun, planRetention } from "../dist/core/artifacts/index.js";
import { applyCleanup, planCleanup, renderAppliedLine } from "../dist/core/cleanup/index.js";
import { piiFixDir, readRegistry } from "../dist/core/home/index.js";
import { translator, withLocale } from "../dist/i18n/index.js";
import { routes as storageRoutes } from "../dist/server/routes/storage.js";

const MAIN = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));
const OPEN = "ws_1111111111111111";
const MOVED = "ws_2222222222222222";
const FORMER = "ws_3333333333333333";
const MISSING = "ws_4444444444444444";
const MOVED_REVIEW = "sem_20200101T000000Z_aaaaaaaa";
const OPEN_REVIEW = "sem_20200101T000001Z_bbbbbbbb";
const OLD = "2020-01-01T00:00:00.000Z";
const VERSION = "2.0.0";
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value));

function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-f7-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const workspaces = path.join(home, "workspaces");
  const folder = (id) => path.join(workspaces, id);
  const entries = [];
  fs.mkdirSync(workspaces, { recursive: true });

  function workspace(id, { exists = false, ...links } = {}) {
    const project = path.join(root, id);
    if (exists) fs.mkdirSync(project);
    fs.mkdirSync(folder(id));
    entries.push({ id, name: id, path: project, lastAccess: OLD, ...links });
    writeJson(path.join(home, "workspaces.json"), { schemaVersion: 1, workspaces: entries });
    return project;
  }

  function archive(id, runId, { category = "runs", marks } = {}) {
    const dir = path.join(folder(id), category, runId);
    fs.mkdirSync(dir, { recursive: true });
    writeJson(path.join(dir, "result.json"), { decision: "passed", complete: true, startedAt: OLD, finishedAt: OLD });
    if (marks) writeJson(path.join(dir, "marks.json"), marks);
    return dir;
  }

  const env = {
    JGATES_HOME: home, JGATES_CONTAINER_RUNTIME: path.join(root, "no-engine.cjs"),
    JGATES_IMAGE_JSON: "", JGATES_RETENTION_DAYS: "1",
    JGATES_RETENTION_WORKSPACE_MB: "2048", JGATES_RETENTION_TOTAL_MB: "10240",
    SEMANTIC_GATE_HOME: path.join(root, "keys"),
  };

  function gc(...args) {
    const output = spawnSync(process.execPath, [MAIN, "gc", "--locale", "en", ...args], {
      env: { ...process.env, ...env }, cwd: root, encoding: "utf8", timeout: 30_000,
    });
    assert.ifError(output.error);
    assert.equal(output.status, 0, output.stderr || output.stdout);
    return args.includes("--json") ? JSON.parse(output.stdout) : output.stdout;
  }

  return { home, workspaces, folder, workspace, archive, env, gc };
}

function filesBelow(dir) {
  const files = new Map();
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const [name, bytes] of filesBelow(file)) files.set(name, bytes);
    } else {
      files.set(file, fs.statSync(file).size);
    }
  }
  return files;
}

const sizeOf = (dir) => [...filesBelow(dir).values()].reduce((sum, size) => sum + size, 0);
const removedIds = (receipt) => receipt.removedRuns.map(({ runId }) => runId).sort();
const absentIds = (receipt) => receipt.alreadyAbsent.map(({ runId }) => runId).sort();
const plan = ({ home }) => planRetention(home, DEFAULT_RETENTION);
const cleanupPlan = ({ home, env }) => planCleanup({ home, env, mode: "clean", version: VERSION, scope: { runs: true } });

function setEnv(t, env) {
  const original = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("130: gc inventories linked Quality, Semantic, cache and other evidence and preserves all protected histories", async (t) => {
  const m = setup(t);
  const projectDir = m.workspace(OPEN, { exists: true });
  m.workspace(MOVED, { linkedFrom: [FORMER] });
  m.workspace(FORMER, { relinkedTo: MOVED });
  m.workspace(MISSING);
  const movedReview = m.archive(FORMER, MOVED_REVIEW, { category: "semantic-runs", marks: { preserved: true } });
  const missingRun = m.archive(MISSING, "run_baseline", { marks: { baseline: true } });
  const openReview = m.archive(OPEN, OPEN_REVIEW, { category: "semantic-runs", marks: { baseline: true, preserved: true } });
  const candidate = m.archive(OPEN, "run_old");
  const cache = path.join(m.folder(MOVED), "cache");
  fs.mkdirSync(cache);
  fs.writeFileSync(path.join(cache, "index"), Buffer.alloc(71));
  fs.writeFileSync(path.join(m.folder(FORMER), "draft.txt"), Buffer.alloc(113));

  const before = filesBelow(m.workspaces);
  const dry = m.gc("--dry-run", "--json");
  assert.equal(dry.mode, "dry-run");
  assert.deepEqual(dry.runs.map(({ runId, reason }) => [runId, reason]), [["run_old", "age"]]);
  const moved = dry.missingWorkspaces.find(({ id }) => id === MOVED);
  const missing = dry.missingWorkspaces.find(({ id }) => id === MISSING);
  assert.deepEqual([moved.removable, missing.removable], [false, false]);
  assert.deepEqual(moved.keptReviews, [MOVED_REVIEW]);
  assert.deepEqual(missing.keptRuns, ["run_baseline"]);
  const movedEvidence = new Map(moved.evidence.map((entry) => [entry.category, entry]));
  assert.equal(movedEvidence.get("ai-reviews").bytes, sizeOf(movedReview));
  assert.ok(movedEvidence.get("ai-reviews").protected.some(({ id, reason }) => id === MOVED_REVIEW && reason === "preserved"));
  assert.equal(movedEvidence.get("cache").bytes, 71);
  assert.equal(movedEvidence.get("other").bytes, 113);
  const quality = missing.evidence.find(({ category }) => category === "quality-runs");
  assert.equal(quality.bytes, sizeOf(missingRun));
  assert.ok(quality.protected.some(({ id, reason }) => id === "run_baseline" && reason === "baseline"));

  const previewText = m.gc("--dry-run");
  for (const id of [MOVED_REVIEW, "run_baseline"]) assert.ok(previewText.includes(id), previewText);
  assert.match(previewText, /\b71\b/);
  assert.match(previewText, /\b113\b/);
  assert.deepEqual(filesBelow(m.workspaces), before);

  setEnv(t, m.env);
  const route = storageRoutes.find(({ method, path }) => method === "GET" && path === "/api/storage");
  const response = await route.handler({ query: {}, server: { home: m.home, workspace: { id: OPEN }, projectDir, version: VERSION, log() {} } });
  assert.equal(response.status, 200);
  const rows = new Map(response.json.workspaces.map((row) => [row.id, row]));
  assert.equal(rows.size, 3);
  assert.deepEqual([rows.get(MOVED).reviews, rows.get(MOVED).markedReviews, rows.get(MOVED).bytes], [1, 1, sizeOf(movedReview) + 184]);
  assert.deepEqual([rows.get(MISSING).runs, rows.get(MISSING).marked], [1, 1]);
  assert.deepEqual([rows.get(OPEN).reviews, rows.get(OPEN).markedReviews], [1, 1]);

  const expectedBytes = sizeOf(candidate);
  const { applied } = m.gc("--yes", "--json");
  assert.deepEqual(removedIds(applied), ["run_old"]);
  assert.deepEqual(applied.removedWorkspaces, []);
  assert.deepEqual(applied.skipped, []);
  const after = filesBelow(m.workspaces);
  const disappeared = [...before].filter(([name]) => !after.has(name));
  assert.deepEqual(disappeared.map(([file]) => file), [path.join(candidate, "result.json")]);
  assert.equal(applied.freedBytes, disappeared.reduce((sum, [, bytes]) => sum + bytes, 0));
  assert.equal(applied.freedBytes, expectedBytes);
  assert.ok([movedReview, missingRun, openReview].every((dir) => fs.existsSync(dir)));
  assert.deepEqual(readRegistry(m.home).workspaces.map(({ id }) => id).sort(), [OPEN, MOVED, FORMER, MISSING].sort());
});

test("130: control: gc keeps marked runs but removes an unprotected missing workspace", (t) => {
  const m = setup(t);
  m.workspace(OPEN, { exists: true });
  m.workspace(MISSING);
  const marked = m.archive(OPEN, "run_marked", { marks: { baseline: true, preserved: true } });
  const old = m.archive(MISSING, "run_unprotected");
  const bytes = sizeOf(old);
  const dry = m.gc("--dry-run", "--json");
  assert.deepEqual(dry.runs.map(({ runId, reason }) => [runId, reason]), [["run_unprotected", "workspace-missing"]]);
  assert.equal(dry.missingWorkspaces.find(({ id }) => id === MISSING).removable, true);
  const { applied } = m.gc("--yes", "--json");
  assert.deepEqual(removedIds(applied), ["run_unprotected"]);
  assert.deepEqual(applied.removedWorkspaces, [MISSING]);
  assert.equal(applied.freedBytes, bytes);
  assert.ok(fs.existsSync(marked));
  assert.ok(!fs.existsSync(m.folder(MISSING)));
  assert.deepEqual(readRegistry(m.home).workspaces.map(({ id }) => id), [OPEN]);
});

for (const [reason, change] of [
  ["preserved", (m) => markRun(m.home, OPEN, "run_target", { preserved: true })],
  ["baseline", (m) => markRun(m.home, OPEN, "run_target", { baseline: true })],
  ["active", (_, dir) => {
    writeJson(path.join(dir, "result.json"), { startedAt: OLD, partial: true });
    writeJson(path.join(dir, "heartbeat.json"), { schemaVersion: 1, pid: process.pid, startedAt: OLD, updatedAt: new Date().toISOString() });
  }],
  ["changed", (_, dir) => writeJson(path.join(dir, "result.json"), { startedAt: "2020-01-02T00:00:00.000Z" })],
]) {
  test(`131: retention refuses a planned run that became ${reason} and removes the untouched candidate`, (t) => {
    const m = setup(t);
    m.workspace(OPEN, { exists: true });
    const target = m.archive(OPEN, "run_target");
    const control = m.archive(OPEN, "run_control");
    const bytes = sizeOf(control);
    const preview = plan(m);
    assert.deepEqual(preview.runs.map(({ runId }) => runId).sort(), ["run_control", "run_target"]);
    change(m, target);

    const receipt = applyRetention(m.home, preview);
    assert.ok(fs.existsSync(target));
    assert.ok(!fs.existsSync(control));
    assert.deepEqual(removedIds(receipt), ["run_control"]);
    assert.deepEqual(receipt.refused.map(({ runId, reason }) => [runId, reason]), [["run_target", reason]]);
    assert.ok(receipt.skipped.some((entry) => entry.path === target && entry.reason === reason));
    assert.equal(receipt.freedBytes, bytes);
  });
}

test("131: retention verifies marks after claiming a run for removal", (t) => {
  const m = setup(t);
  m.workspace(OPEN, { exists: true });
  const target = m.archive(OPEN, "run_target");
  const preview = plan(m);
  const rename = fs.renameSync;
  let markedAtClaim = false;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (from === target && !markedAtClaim) {
      markRun(m.home, OPEN, "run_target", { preserved: true });
      markedAtClaim = true;
    }
    return rename(from, to);
  });
  const receipt = applyRetention(m.home, preview);
  assert.ok(fs.existsSync(target));
  assert.ok(markedAtClaim);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, "marks.json"), "utf8")).preserved, true);
  assert.deepEqual(receipt.refused.map(({ runId, reason }) => [runId, reason]), [["run_target", "preserved"]]);
  assert.deepEqual(removedIds(receipt), []);
  assert.equal(receipt.freedBytes, 0);
});

test("131: a review marked after preview blocks removal of its missing workspace", async (t) => {
  const m = setup(t);
  m.workspace(MISSING, { linkedFrom: [FORMER] });
  m.workspace(FORMER, { relinkedTo: MISSING });
  const review = m.archive(FORMER, MOVED_REVIEW, { category: "semantic-runs" });
  const preview = plan(m);
  const cleanup = await cleanupPlan(m);
  assert.equal(preview.missingWorkspaces[0].removable, true);
  writeJson(path.join(review, "marks.json"), { preserved: true });

  const receipt = applyRetention(m.home, preview);
  assert.ok(fs.existsSync(review));
  assert.deepEqual(receipt.removedWorkspaces, []);
  assert.deepEqual(receipt.refusedWorkspaces, [{ id: MISSING, reason: "preserved", kept: [MOVED_REVIEW] }]);
  assert.equal(receipt.freedBytes, 0);
  assert.deepEqual(readRegistry(m.home).workspaces.map(({ id }) => id).sort(), [FORMER, MISSING].sort());
  const applied = await applyCleanup(cleanup, m.home, {});
  assert.deepEqual([applied.removed, applied.refused, applied.failed, applied.freedBytes], [0, 1, 0, 0]);
  assert.deepEqual(applied.lines.map(({ outcome, reason }) => [outcome, reason]), [["refused", "preserved"]]);
});

test("132: repeated retention credits measured bytes once and reports an independently removed run as absent", (t) => {
  const m = setup(t);
  m.workspace(OPEN, { exists: true });
  const target = m.archive(OPEN, "run_target");
  const concurrent = m.archive(OPEN, "run_concurrent");
  const preview = plan(m);
  assert.equal(preview.runs.length, 2);
  fs.writeFileSync(path.join(target, "late.log"), Buffer.alloc(391));
  const bytes = sizeOf(target);
  fs.rmSync(concurrent, { recursive: true });

  const first = applyRetention(m.home, preview);
  const second = applyRetention(m.home, preview);
  assert.ok(!fs.existsSync(target));
  assert.deepEqual(removedIds(first), ["run_target"]);
  assert.equal(first.freedBytes, bytes);
  assert.deepEqual(absentIds(first), ["run_concurrent"]);
  assert.deepEqual(first.refused, []);
  assert.deepEqual(removedIds(second), []);
  assert.equal(second.freedBytes, 0);
  assert.deepEqual(absentIds(second), ["run_concurrent", "run_target"]);
  assert.deepEqual(second.skipped, []);
});

test("132: a missing workspace receipt credits the files actually removed across its linked folders", (t) => {
  const m = setup(t);
  m.workspace(MISSING, { linkedFrom: [FORMER] });
  m.workspace(FORMER, { relinkedTo: MISSING });
  m.archive(FORMER, "run_old");
  m.archive(FORMER, MOVED_REVIEW, { category: "semantic-runs" });
  const preview = plan(m);
  assert.equal(preview.missingWorkspaces[0].removable, true);
  fs.writeFileSync(path.join(m.folder(MISSING), "late-draft.txt"), Buffer.alloc(413));
  const bytes = sizeOf(m.workspaces);

  const first = applyRetention(m.home, preview);
  assert.deepEqual(removedIds(first), ["run_old"]);
  assert.deepEqual(first.removedWorkspaces, [MISSING]);
  assert.equal(first.freedBytes, bytes);
  assert.deepEqual(fs.readdirSync(m.workspaces), []);

  const second = applyRetention(m.home, preview);
  assert.deepEqual(removedIds(second), []);
  assert.deepEqual(second.removedWorkspaces, []);
  assert.deepEqual(absentIds(second), ["run_old"]);
  assert.equal(second.freedBytes, 0);
});

test("132: cleanup returns distinct removed, absent and refused lines and counts", async (t) => {
  const m = setup(t);
  m.workspace(OPEN, { exists: true });
  const target = m.archive(OPEN, "run_target");
  const concurrent = m.archive(OPEN, "run_concurrent");
  const marked = m.archive(OPEN, "run_marked");
  const preview = await cleanupPlan(m);
  assert.equal(preview.totals.remove, 3);
  fs.writeFileSync(path.join(target, "late.log"), Buffer.alloc(219));
  const bytes = sizeOf(target);
  fs.rmSync(concurrent, { recursive: true });
  markRun(m.home, OPEN, "run_marked", { preserved: true });

  const first = await applyCleanup(preview, m.home, {});
  assert.deepEqual([first.removed, first.absent, first.refused, first.inUse, first.failed, first.freedBytes], [1, 1, 1, 0, 0, bytes]);
  const lines = new Map(first.lines.map((line) => [line.item.run, line]));
  assert.deepEqual([lines.get("run_target").outcome, lines.get("run_target").freedBytes], ["removed", bytes]);
  assert.deepEqual([lines.get("run_concurrent").outcome, lines.get("run_concurrent").freedBytes], ["absent", 0]);
  assert.deepEqual([lines.get("run_marked").outcome, lines.get("run_marked").reason, lines.get("run_marked").freedBytes], ["refused", "preserved", 0]);
  assert.ok(fs.existsSync(marked));
  const absentText = withLocale("en", () => renderAppliedLine(lines.get("run_concurrent")));
  const refusedText = withLocale("en", () => renderAppliedLine(lines.get("run_marked")));
  assert.match(absentText, /run_concurrent/);
  assert.match(absentText, /absent|already (gone|missing|removed)|no longer exists/i);
  assert.match(refusedText, /run_marked/);
  assert.match(refusedText, /preserv/i);
  const second = await applyCleanup(preview, m.home, {});
  assert.deepEqual([second.removed, second.absent, second.refused, second.failed, second.freedBytes], [0, 2, 1, 0, 0]);
});

test("132: gc --yes --json reports a run removed between planning and application as already absent", async (t) => {
  const m = setup(t);
  m.workspace(OPEN, { exists: true });
  const target = m.archive(OPEN, "run_target");
  const concurrent = m.archive(OPEN, "run_concurrent");
  const bytes = sizeOf(target);
  setEnv(t, m.env);
  const lstat = fs.lstatSync;
  let removedByOtherCleanup = false;
  // The PII retention scan follows the run preview and precedes its application in the gc command.
  t.mock.method(fs, "lstatSync", (file, ...opts) => {
    if (file === piiFixDir(m.home, OPEN) && !removedByOtherCleanup) {
      removedByOtherCleanup = true;
      fs.rmSync(concurrent, { recursive: true });
    }
    return lstat(file, ...opts);
  });
  const parsed = parseArgs(["gc", "--yes", "--json"], () => gcCommand.options);
  assert.equal(parsed.problem, null);
  let stdout = "";
  let stderr = "";
  const status = await withLocale("en", () => gcCommand.run({
    ...parsed, json: true, version: VERSION, commands: [gcCommand], t: translator("cli"),
    stdout: (chunk) => { stdout += chunk; },
    stderr: (chunk) => { stderr += chunk; },
  }));
  assert.equal(status, 0, stderr);
  assert.ok(removedByOtherCleanup);
  const result = JSON.parse(stdout);
  assert.equal(result.mode, "applied");
  assert.deepEqual(result.runs.map(({ runId }) => runId).sort(), ["run_concurrent", "run_target"]);
  assert.deepEqual(removedIds(result.applied), ["run_target"]);
  assert.deepEqual(absentIds(result.applied), ["run_concurrent"]);
  assert.equal(result.applied.freedBytes, bytes);
  assert.deepEqual(result.applied.skipped, []);
  assert.ok(!fs.existsSync(target));
  const repeated = m.gc("--yes", "--json");
  assert.deepEqual(repeated.runs, []);
  assert.deepEqual(removedIds(repeated.applied), []);
  assert.deepEqual(absentIds(repeated.applied), []);
  assert.equal(repeated.applied.freedBytes, 0);
});
