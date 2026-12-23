import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

// A project folder that moved and was linked to its old history: whatever a list shows of the old runs, the screen or
// command that opens one of them finds too.

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist");
const load = (rel) => import(pathToFileURL(path.join(DIST, rel)).href);
const { registerWorkspace, relinkWorkspace, workspaceDir } = await load("core/home/index.js");
const { findRunDir, listRuns } = await load("core/artifacts/index.js");
const { readGroupPreference, writeGroupPreference } = await load("core/semantic-evidence/group-preferences.js");
const runRoutes = (await load("server/routes/runs.js")).routes;

const RUN = "run_20260101T000000Z_0000aaaa";

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jg-relinked-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const home = path.join(root, "home");
  const folder = (name) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "jgates.yml"), "schemaVersion: 1\n");
    return dir;
  };
  const before = registerWorkspace(folder("before"), { home });
  const after = registerWorkspace(folder("after"), { home });
  return { home, before, after, server: { home, workspace: after, plans: new Map(), log: () => undefined } };
}

test("a run of the old folder is found, followed and saved as a profile from the new one", async (t) => {
  const { home, before, after, server } = fixture(t);
  const dir = path.join(workspaceDir(home, before.id), "runs", RUN);
  fs.mkdirSync(dir, { recursive: true });
  const plan = { schemaVersion: 1, kind: "jgates-plan", profile: { id: "standard" }, selection: { request: { profile: "standard", skip: [], only: [] } }, invocations: [{ id: "ruff", adapter: "ruff" }], groups: { willRun: [], disabled: [], notApplicable: [], unavailable: [], notConfigured: [], uncoveredRequirements: [] }, blockers: [] };
  fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify(plan));
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify({ schemaVersion: 1, runId: RUN, startedAt: "2026-01-01T00:00:00.000Z", decision: "passed", complete: true, stages: [], findings: [] }));
  const cli = () => spawnSync(process.execPath, [path.join(DIST, "cli", "main.js"), "profiles", "save", "--run", RUN, "--as", "kept", "--cwd", after.path, "--json"], { encoding: "utf8", env: { ...process.env, JGATES_HOME: home } });

  assert.equal(findRunDir(home, after.id, RUN), null);
  assert.equal(JSON.parse(cli().stdout).code, "RUN_NOT_FOUND");

  relinkWorkspace(before.id, after.path, { home });
  assert.deepEqual(listRuns(home, after.id).map((r) => r.runId), [RUN]);
  assert.equal(findRunDir(home, after.id, RUN), dir);
  assert.throws(() => findRunDir(home, after.id, "../outside"), /invalid run id/);
  const progress = await runRoutes.find((r) => r.method === "GET" && r.path === "/api/runs/:id/progress").handler({ params: { id: RUN }, query: {}, server });
  assert.equal(progress.json.done, true);
  assert.equal(progress.json.result.runId, RUN);
  assert.deepEqual(progress.json.steps.map((s) => s.id), ["ruff"]);
  const saved = cli();
  assert.equal(saved.status, 0, saved.stdout + saved.stderr);
  assert.equal(JSON.parse(saved.stdout).id, "kept");
});

test("the separations stored for a report of the old folder are read, and the next change goes on from their revision", (t) => {
  const { home, before, after } = fixture(t);
  const report = { kind: "run", id: "sem_20260101T000000Z_aaaaaaaa" };
  const [a, b] = [`${report.id}/C1`, `${report.id}/C2`];
  const known = new Set([a, b]);
  assert.equal(writeGroupPreference(home, before.id, report, { revision: 0, separated: [{ ref: a, from: [b] }] }, known).ok, true);
  assert.equal(readGroupPreference(home, after.id, report).state, "absent");
  relinkWorkspace(before.id, after.path, { home });
  assert.deepEqual(readGroupPreference(home, after.id, report).preference.separated, [{ ref: a, from: [b] }]);
  assert.deepEqual(writeGroupPreference(home, after.id, report, { revision: 0, separated: [] }, known), { ok: false, code: "GROUPS_REVISION_STALE", revision: 1 });
  assert.equal(writeGroupPreference(home, after.id, report, { revision: 1, separated: [] }, known).ok, true);
  assert.deepEqual(readGroupPreference(home, after.id, report).preference.separated, []);
});