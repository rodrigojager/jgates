import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRunDir, registerWorkspace, workspaceDir } from "../dist/core/home/index.js";
import { toSarif } from "../dist/core/results/sarif.js";
import { routes as historyRoutes } from "../dist/server/routes/history.js";
import { routes as resultRoutes } from "../dist/server/routes/results.js";

const historyRoute = historyRoutes.find((route) => route.method === "GET" && route.path === "/api/history");
const logRoute = resultRoutes.find((route) => route.method === "GET" && route.path === "/api/results/:runId/logs/:name");
const logName = "tool.log";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-f3-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const projectDir = path.join(dir, "project");
  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(projectDir, ".jgates"), { recursive: true });
  fs.mkdirSync(path.join(projectDir, "a"));
  fs.mkdirSync(path.join(projectDir, "b"));
  fs.writeFileSync(path.join(projectDir, ".jgates", "workspace.yml"), [
    "schemaVersion: 1", "discovery:", "  mode: explicit", "components:",
    "  - id: a", "    path: a", "    language: python",
    "  - id: b", "    path: b", "    language: python", "",
  ].join("\n"));
  const workspace = registerWorkspace(projectDir, { home });
  const server = { projectDir, home, workspace };
  return {
    workspaceDir: workspaceDir(home, workspace.id),
    writeRun(runId, sequence, findings) {
      const run = createRunDir(home, workspace.id, runId);
      fs.writeFileSync(path.join(run, "result.json"), JSON.stringify({
        schemaVersion: 1, runId, workspace, decision: "failed", complete: true,
        startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, sequence)).toISOString(),
        findings, stages: [], requirements: [],
      }));
      return run;
    },
    writeLog(run, source) {
      const logs = path.join(run, "logs");
      fs.mkdirSync(logs);
      const file = path.join(logs, logName);
      fs.writeFileSync(file, source);
      return file;
    },
    async getHistory(query) {
      const response = await historyRoute.handler({ query, server });
      assert.equal(response.status, 200);
      assert.equal(response.json.status, "OK");
      return response.json;
    },
    async getLog(offset, limit) {
      const response = await logRoute.handler({
        params: { runId: "logs", name: logName },
        query: { offset: String(offset), limit: String(limit) },
        server,
      });
      assert.equal(response.status, 200);
      assert.equal(response.json.status, "OK");
      assert.equal(response.json.name, logName);
      return response.json;
    },
  };
}

function finding(ruleId, severity, category, file, extra = {}) {
  return {
    stageId: "ruff", tool: "ruff", ruleId, severity, normalizedSeverity: severity, category,
    message: `Finding ${ruleId}`, blocking: severity === "high", waived: false,
    location: { path: file, line: 1 }, fingerprint: `jgf1:${ruleId}`,
    ...extra,
  };
}

for (const limit of [1, 2, 3, 5]) {
  test(`52: UTF-8 log pages preserve every byte with limit ${limit}`, async (t) => {
    const archive = fixture(t);
    const source = "abçX😀漢\n";
    const bytes = Buffer.from(source);
    archive.writeLog(archive.writeRun("logs", 0, []), source);
    const texts = [];
    let cursor = 0;
    while (cursor < bytes.length) {
      const page = await archive.getLog(cursor, limit);
      assert.equal(page.bytes, bytes.length);
      assert.equal(page.offset, cursor);
      assert.ok(page.next > cursor && page.next <= bytes.length);
      assert.deepEqual(Buffer.from(page.text), bytes.subarray(cursor, page.next), `page at byte ${cursor}`);
      assert.equal(page.done, page.next === bytes.length);
      texts.push(page.text);
      cursor = page.next;
    }
    assert.equal(texts.join(""), source);
    const eof = await archive.getLog(cursor, limit);
    assert.deepEqual(
      { offset: eof.offset, next: eof.next, bytes: eof.bytes, text: eof.text, done: eof.done },
      { offset: cursor, next: cursor, bytes: cursor, text: "", done: true },
    );
  });
}

test("52: a client cursor inside a character advances to the next boundary", async (t) => {
  const archive = fixture(t);
  archive.writeLog(archive.writeRun("logs", 0, []), "😀X");
  const page = await archive.getLog(2, 1);
  assert.deepEqual(
    { offset: page.offset, next: page.next, bytes: page.bytes, text: page.text, done: page.done },
    { offset: 4, next: 5, bytes: 5, text: "X", done: true },
  );
});

test("52: the log endpoint still scrubs each returned page", async (t) => {
  const archive = fixture(t);
  archive.writeLog(archive.writeRun("logs", 0, []), "first\nfixture@example.invalid\n");
  const first = await archive.getLog(0, 6);
  const second = await archive.getLog(first.next, 50);
  assert.equal(first.text, "first\n");
  assert.equal(second.text, "[redacted]\n");
  assert.equal(second.done, true);
});

test("53: default and explicit same-finding filters exclude split matches", async (t) => {
  const archive = fixture(t);
  archive.writeRun("split", 1, [
    finding("E1", "high", "lint", "a/check.py", { component: "a" }),
    finding("E2", "low", "security", "b/check.py"),
  ]);
  const query = { severity: "high", component: "b" };
  const response = await archive.getHistory(query);
  assert.deepEqual(response.runs.map((run) => run.runId), []);
  assert.deepEqual(response.page, { offset: 0, limit: 500, total: 0, unfilteredTotal: 1 });
  assert.deepEqual(response.filters, {
    severities: ["high", "low"], categories: ["lint", "security"], components: ["a", "b"],
  });
  assert.deepEqual((await archive.getHistory({ ...query, match: "same-finding" })).runs, []);
  assert.deepEqual((await archive.getHistory({ severity: "high", category: "security" })).runs, []);
  assert.ok(historyRoute.query.properties.match.enum.includes("same-finding"));
  assert.ok(historyRoute.query.properties.match.enum.includes("any-finding"));
});

test("53: any-finding mode retains independent severity, category and component matches", async (t) => {
  const archive = fixture(t);
  archive.writeRun("split", 1, [
    finding("E1", "high", "lint", "a/check.py", { component: "a" }),
    finding("E2", "low", "security", "b/check.py"),
  ]);
  const response = await archive.getHistory({ severity: "high", category: "security", component: "b", match: "any-finding" });
  assert.deepEqual(response.runs.map((run) => run.runId), ["split"]);
  assert.equal(response.page.total, 1);
});

test("53: a single finding with all selected properties matches in both modes", async (t) => {
  const archive = fixture(t);
  // The archived component wins even when the current workspace maps the path to a different component.
  archive.writeRun("matching", 1, [finding("E1", "high", "security", "a/check.py", { component: "b" })]);
  const query = { severity: "high", category: "security", component: "b" };
  for (const filters of [query, { ...query, match: "same-finding" }, { ...query, match: "any-finding" }]) {
    const response = await archive.getHistory(filters);
    assert.deepEqual(response.runs.map((run) => run.runId), ["matching"]);
    assert.equal(response.page.total, 1);
  }
});

test("54: a warm history query opens no unchanged results and sizes only its returned run", async (t) => {
  const archive = fixture(t);
  const runsDir = path.join(archive.workspaceDir, "runs");
  const numRuns = 200;
  for (let i = 0; i < numRuns; i++) {
    const file = i === 0 ? "b/check.py" : "a/check.py";
    const run = archive.writeRun(`run-${i}`, i, [finding("E1", "high", "lint", file)]);
    archive.writeLog(run, `Run ${i}\n`);
  }
  const query = { component: "b", limit: "1" };
  const cold = await archive.getHistory(query);
  const selected = path.join(runsDir, "run-0");
  const selectedResult = path.join(selected, "result.json");
  const expectedBytes = fs.statSync(selectedResult).size + fs.statSync(path.join(selected, "logs", logName)).size;
  const resultReads = [];
  const walkedRuns = new Set();
  const sizedLogs = new Set();
  const readFile = fs.readFileSync;
  const readdir = fs.readdirSync;
  const lstat = fs.lstatSync;
  const inArchive = (file) => typeof file === "string" && file.startsWith(`${runsDir}${path.sep}`);

  const mocks = [
    t.mock.method(fs, "readFileSync", (file, ...args) => {
      if (inArchive(file) && path.basename(file) === "result.json") resultReads.push(file);
      return readFile(file, ...args);
    }),
    t.mock.method(fs, "readdirSync", (dir, ...args) => {
      if (inArchive(dir)) walkedRuns.add(path.relative(runsDir, dir).split(path.sep)[0]);
      return readdir(dir, ...args);
    }),
    t.mock.method(fs, "lstatSync", (file, ...args) => {
      if (inArchive(file) && path.basename(file) === logName) sizedLogs.add(file);
      return lstat(file, ...args);
    }),
  ];
  let warm;
  try {
    warm = await archive.getHistory(query);
  } finally {
    for (const mock of mocks) mock.mock.restore();
  }

  assert.deepEqual(warm.runs.map((run) => ({ id: run.runId, bytes: run.bytes })), [{ id: "run-0", bytes: expectedBytes }]);
  assert.deepEqual(warm.page, { offset: 0, limit: 1, total: 1, unfilteredTotal: numRuns });
  assert.deepEqual(warm, cold);
  assert.equal(resultReads.length, 0, "no unchanged result.json reopened after the first request");
  assert.deepEqual([...walkedRuns], ["run-0"]);
  assert.ok([...sizedLogs].every((file) => file === path.join(selected, "logs", logName)));
  const index = JSON.parse(fs.readFileSync(path.join(archive.workspaceDir, "history-index.json"), "utf8"));
  assert.equal(index.schemaVersion, 1);
});

function exportFindings(findings) {
  const sarif = toSarif({ runId: "export", version: "1.0.0", findings });
  assert.equal(sarif.version, "2.1.0");
  return sarif.runs[0].results;
}

test("55: a complete comparison exports native new and unchanged states and preserves custom metadata", () => {
  const results = exportFindings([
    finding("E1", "high", "lint", "a/check.py", { baselineState: "new" }),
    finding("E2", "low", "lint", "b/check.py", { baselineState: "unchanged" }),
  ]);
  assert.deepEqual(results.map((result) => result.ruleId), ["ruff/E1", "ruff/E2"]);
  assert.deepEqual(results.map((result) => result.baselineState), ["new", "unchanged"]);
  assert.deepEqual(results.map((result) => result.properties.baselineState), ["new", "unchanged"]);
  assert.deepEqual(results.map((result) => result.partialFingerprints), [
    { "jgates/v1": "jgf1:E1" }, { "jgates/v1": "jgf1:E2" },
  ]);
});

test("55: an export without comparison omits the native and custom baseline fields", () => {
  const [result] = exportFindings([finding("E1", "high", "lint", "a/check.py")]);
  assert.equal(Object.hasOwn(result, "baselineState"), false);
  assert.equal(Object.hasOwn(result.properties, "baselineState"), false);
});

test("55: a partially classified export omits native state and keeps existing custom state", () => {
  const [classified, unclassified] = exportFindings([
    finding("E1", "high", "lint", "a/check.py", { baselineState: "new" }),
    finding("E2", "low", "lint", "b/check.py"),
  ]);
  assert.equal(Object.hasOwn(classified, "baselineState"), false);
  assert.equal(Object.hasOwn(unclassified, "baselineState"), false);
  assert.equal(classified.properties.baselineState, "new");
  assert.equal(Object.hasOwn(unclassified.properties, "baselineState"), false);
});
