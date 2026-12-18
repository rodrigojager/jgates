import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

// The AI review flow keeps what it showed and shows everything it counts: the scope preview resolves the Quality run
// the setup will attach, the history pages and names the queue of each review, the result of a review names its queue
// and says why it cannot be resumed, the method list of a new review leaves out confirm-by-reproduction (it starts from
// a finding), and a finding a reproduction confirmed is confirmed in the final report too. Runs are written by hand
// (no provider, no model, no container).

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(here, "..", "dist");
const load = (rel) => import(pathToFileURL(path.join(DIST, rel)).href);

const semantic = await load("core/semantic/index.js");
const { workspaceId } = await load("core/ids/index.js");
const runsRoutes = (await load("server/routes/semantic-runs.js")).routes;
const viewsRoutes = (await load("server/routes/semantic-views.js")).routes;
const scopeRoutes = (await load("server/routes/semantic-scope.js")).routes;
const route = (routes, method, routePath) => routes.find((r) => r.method === method && r.path === routePath);

const temps = [];
test.after(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const tmp = (prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
};

/** A Git workspace with one file and its own JGates home; `server` is what the routes are given. */
function workspace() {
  const dir = tmp("jg-semflow-ws-");
  const home = tmp("jg-semflow-home-");
  fs.writeFileSync(path.join(dir, "app.js"), "exports.find = (db, id) => db.query('SELECT * FROM t WHERE id = ' + id);\n");
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: dir }).status, 0);
  const wsId = workspaceId(dir);
  const server = { home, workspace: { id: wsId, path: dir, name: "flow" }, policyMode: false, log: () => undefined };
  return { dir, home, wsId, server };
}

const FINDING_TITLE = "SQL built from input";

/** A settled Semantic run written by hand: its result (conclusion and investigation) and its plan. */
function writeRun(ws, runId, { methods = ["general-review"], startedAt, findings = [], candidates = [], decision = "failed", complete = true } = {}) {
  const dir = path.join(semantic.semanticRunsDir(ws.home, ws.wsId), runId);
  fs.mkdirSync(dir, { recursive: true });
  const result = {
    partial: false,
    decision,
    complete,
    startedAt,
    finishedAt: startedAt,
    semanticRun: { methods, outcome: { state: "completed", calls: 1, conclusion: { findings }, investigation: { candidates } } },
  };
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
  fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify({ rigor: "standard", scope: { resolution: { mode: "full" } } }));
  return dir;
}

test("a finding a reproduction confirmed is confirmed in the detail view, the final report and its exports alike (G-012)", () => {
  const ws = workspace();
  const seed = "sem_20261101T100000Z_aaaa0001";
  const repro = "sem_20261101T110000Z_aaaa0002";
  writeRun(ws, seed, {
    startedAt: "2026-11-01T10:00:00.000Z",
    findings: [{ candidateId: "C1", severity: "important", confirmation: "needs-validation", category: "injection", message: `${FINDING_TITLE}: the id is concatenated`, path: "app.js", line: 1 }],
    candidates: [{ id: "C1", status: "needs-validation", title: FINDING_TITLE, path: "app.js", line: 1 }],
  });
  const reproDir = writeRun(ws, repro, { methods: ["confirm-by-reproduction"], startedAt: "2026-11-01T11:00:00.000Z", decision: "passed" });
  fs.mkdirSync(path.join(reproDir, "evidence", "confirm-by-reproduction"), { recursive: true });
  fs.writeFileSync(
    path.join(reproDir, "evidence", "confirm-by-reproduction", "reproduction.json"),
    JSON.stringify({ kind: "semantic-reproduction", seedRun: { runId: seed }, findings: [{ finding: { candidateId: "C1" }, outcome: "reproduced", detail: "the reproducer failed for the defect" }], skipped: [] }),
  );

  // The detail view: confirmed, with what the run recorded kept apart.
  const report = route(viewsRoutes, "GET", "/api/semantic/runs/:id/report").handler({ params: { id: seed }, server: ws.server }).json.report;
  assert.equal(report.findings[0].confirmation, "confirmed");
  assert.equal(report.findings[0].recordedConfirmation, "needs-validation");
  assert.equal(report.findings[0].candidateId, "C1");

  // The final report (what Copy for the agent, Markdown and JSON are made of): the same finding, confirmed, under the
  // key the report screen matches the run's findings by (category|title).
  const final = semantic.runFinalReport(ws.home, ws.wsId, seed);
  assert.equal(final.findings.length, 1);
  assert.equal(final.findings[0].confirmation, "confirmed");
  assert.equal(final.findings[0].key, `injection|${FINDING_TITLE.toLowerCase()}`);

  // One resolution for both.
  const resolved = semantic.resolvedFindings(semantic.readSemanticRun(ws.home, ws.wsId, seed), semantic.reproductionOf(ws.home, ws.wsId, semantic.readSemanticRun(ws.home, ws.wsId, seed)));
  assert.deepEqual(resolved.map((r) => [r.candidateId, r.recorded, r.confirmation]), [["C1", "needs-validation", "confirmed"]]);
});

test("the history pages with a total and names the queue of each review; a review's result names its queue too (G-060, C-024, G-014)", () => {
  const ws = workspace();
  const alone = "sem_20261102T090000Z_bbbb0001";
  const first = "sem_20261102T100000Z_bbbb0002";
  const second = "sem_20261102T100001Z_bbbb0003";
  writeRun(ws, alone, { startedAt: "2026-11-02T09:00:00.000Z" });
  writeRun(ws, first, { startedAt: "2026-11-02T10:00:00.000Z" });
  writeRun(ws, second, { methods: ["security-audit"], startedAt: "2026-11-02T10:00:01.000Z" });
  semantic.writeSelection(ws.home, ws.wsId, { schemaVersion: 1, selectionId: first, createdAt: "2026-11-02T10:00:00.000Z", methods: [{ method: "general-review", runId: first }, { method: "security-audit", runId: second }], finishedAt: "2026-11-02T10:05:00.000Z" });

  const history = route(runsRoutes, "GET", "/api/semantic/runs");
  const page1 = history.handler({ query: { limit: "2" }, server: ws.server }).json;
  assert.equal(page1.total, 3);
  assert.deepEqual(page1.runs.map((r) => r.runId), [second, first]);
  assert.equal(page1.nextOffset, 2);
  assert.deepEqual(page1.runs.map((r) => r.selection), [first, first]);
  const page2 = history.handler({ query: { limit: "2", offset: "2" }, server: ws.server }).json;
  assert.deepEqual(page2.runs.map((r) => r.runId), [alone]);
  assert.equal(page2.runs[0].selection, null);
  assert.equal(page2.nextOffset, null);
  // Without a limit the newest 50 still come, with the total.
  const all = history.handler({ query: {}, server: ws.server }).json;
  assert.equal(all.runs.length, 3);
  assert.equal(all.total, 3);

  const reportOf = (id) => route(viewsRoutes, "GET", "/api/semantic/runs/:id/report").handler({ params: { id }, server: ws.server }).json.report;
  assert.equal(reportOf(second).selection, first);
  assert.equal(reportOf(alone).selection, null);
});

test("a stopped review that cannot be resumed carries the reason and the next step as sentences (C-025)", () => {
  const ws = workspace();
  const runId = "sem_20261103T100000Z_cccc0001";
  // Cancelled before any stage completed: no resume state, so nothing to continue from.
  writeRun(ws, runId, { startedAt: "2026-11-03T10:00:00.000Z", decision: "cancelled", complete: false });
  const report = route(viewsRoutes, "GET", "/api/semantic/runs/:id/report").handler({ params: { id: runId }, server: ws.server }).json.report;
  assert.equal(report.resume.available, false);
  assert.equal(report.resume.code, "RESUME_NOTHING_COMPLETED");
  assert.ok(report.resume.message.includes(runId), report.resume.message);
  assert.ok(typeof report.resume.fix === "string" && report.resume.fix.length > 0);
});

test("the method list of a new review leaves out confirm-by-reproduction, which starts from a finding (C-028)", () => {
  const ws = workspace();
  const options = route(viewsRoutes, "GET", "/api/semantic/options").handler({ query: {}, server: ws.server }).json;
  assert.ok(options.catalog.length > 0);
  assert.ok(options.catalog.some((m) => m.id === "general-review"));
  assert.ok(!options.catalog.some((m) => m.id === "confirm-by-reproduction"), options.catalog.map((m) => m.id).join(", "));
  // The CLI's catalog still lists every registered method.
  assert.ok(semantic.semanticMethodCatalog().some((m) => m.id === "confirm-by-reproduction"));
});

test("the scope preview resolves the Quality run the setup will attach, by its ID, and refuses one that is gone (G-011)", () => {
  const ws = workspace();
  const preview = route(scopeRoutes, "POST", "/api/semantic/scope/preview");
  const none = preview.handler({ body: { scope: { mode: "full" } }, server: ws.server }).json;
  assert.equal(none.quality, null);
  const gone = preview.handler({ body: { scope: { mode: "full" }, quality: "run_20200101T000000Z_00000000" }, server: ws.server }).json;
  assert.equal(gone.quality, null);
  assert.equal(gone.ready, false);
  assert.ok(gone.blockers.some((b) => b.code === "QUALITY_RUN_NOT_FOUND"), JSON.stringify(gone.blockers));
});
