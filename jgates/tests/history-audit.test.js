import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerWorkspace, relinkWorkspace, createRunDir } from "../dist/core/home/index.js";
import { findingComponent } from "../dist/server/routes/finding-component.js";
import { routes } from "../dist/server/routes/history.js";
import { routes as resultRoutes } from "../dist/server/routes/results.js";
import { assertReviewedRevisions } from "../dist/server/routes/reviewed-save.js";
import { readRevision } from "../dist/core/codecs/yaml/index.js";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-history-audit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const projectDir = path.join(dir, "project");
  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(projectDir, ".jgates"), { recursive: true });
  fs.mkdirSync(path.join(projectDir, "api"));
  fs.writeFileSync(path.join(projectDir, ".jgates", "workspace.yml"), [
    "schemaVersion: 1", "discovery:", "  mode: explicit", "components:",
    "  - id: root", "    path: .", "    language: python",
    "  - id: api", "    path: api", "    language: python", "",
  ].join("\n"));
  const workspace = registerWorkspace(projectDir, { home });
  const server = { projectDir, home, workspace };
  const writeRun = (runId, number, findings) => {
    const run = createRunDir(home, workspace.id, runId);
    fs.writeFileSync(path.join(run, "result.json"), JSON.stringify({
      schemaVersion: 1, runId, workspace, decision: "failed", findings, stages: [], requirements: [],
      startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, number)).toISOString(),
    }));
  };
  const get = async (routePath, query) => {
    const route = routes.find((route) => route.path === routePath && route.method === "GET");
    return (await route.handler({ query, server })).json;
  };
  return { ...server, writeRun, get };
}

const finding = (file, number = 0) => ({
  tool: "ruff", ruleId: `E${number}`, stageId: "ruff", severity: "high", normalizedSeverity: "high",
  message: `Finding ${number}`, blocking: true, waived: false, location: { path: file, line: 1 },
});

test("routes resolve components at nested roots and fall back to the root project", (t) => {
  const { projectDir } = fixture(t);
  const component = findingComponent(projectDir);
  assert.equal(component(finding("./api/check.py")), "api");
  assert.equal(component(finding(path.join(projectDir, "api", "check.py"))), "api");
  assert.equal(component(finding("api-docs/check.py")), "root");
  assert.equal(component(finding("..\\outside.py")), null);
  assert.equal(component({ ...finding("api/check.py"), component: "original-api" }), "original-api");
});

test("the Result response supplies finding components for an unchanged stored result", async (t) => {
  const { projectDir, home, workspace, writeRun } = fixture(t);
  writeRun("sample", 0, [finding("api/check.py"), finding("main.py")]);
  const route = resultRoutes.find((route) => route.path === "/api/results/:runId" && route.method === "GET");
  const response = await route.handler({ params: { runId: "sample" }, server: { projectDir, home, workspace } });
  assert.deepEqual(response.json.result.findings.map((item) => item.component), ["api", "root"]);
  const file = path.join(home, "workspaces", workspace.id, "runs", "sample", "result.json");
  assert.ok(JSON.parse(fs.readFileSync(file, "utf8")).findings.every((item) => !("component" in item)));
});

test("a Result from a previous workspace path opens after relinking", async (t) => {
  const { projectDir, home, workspace, writeRun } = fixture(t);
  writeRun("before-move", 0, [finding(path.join(projectDir, "api", "check.py"))]);
  const newPath = `${projectDir}-moved`;
  fs.renameSync(projectDir, newPath);
  const relinked = relinkWorkspace(workspace.id, newPath, { home });
  const server = { projectDir: newPath, home, workspace: relinked };
  const route = resultRoutes.find((route) => route.path === "/api/results/:runId" && route.method === "GET");
  const response = await route.handler({ params: { runId: "before-move" }, server });
  assert.equal(response.json.result.runId, "before-move");
  assert.equal(response.json.result.findings[0].component, "api");
});

test("History exposes run 501 and applies component filters before paging", async (t) => {
  const { writeRun, get } = fixture(t);
  writeRun("oldest", 0, [finding("root.py")]);
  for (let i = 1; i <= 500; i++) writeRun(`run-${i}`, i, [finding("api/check.py")]);
  const first = await get("/api/history", {});
  assert.equal(first.runs.length, 500);
  assert.deepEqual(first.filters.components, ["api", "root"]);
  assert.equal(first.page.total, 501);
  const next = await get("/api/history", { offset: "500" });
  assert.deepEqual(next.runs.map((run) => run.runId), ["oldest"]);
  const root = await get("/api/history", { component: "root", limit: "50" });
  assert.deepEqual(root.runs.map((run) => run.runId), ["oldest"]);
  assert.equal(root.page.unfilteredTotal, 501);
  assert.equal((await get("/api/history", { result: "passed" })).page.total, 0);
});

test("comparison pages expose every finding counted in each category", async (t) => {
  const { writeRun, get } = fixture(t);
  writeRun("before", 0, []);
  const findings = Array.from({ length: 501 }, (_, i) => finding("root.py", i));
  findings.push({ ...finding("root.py", 501), blocking: false, review: true });
  writeRun("after", 1, findings);
  const query = { base: "before", head: "after" };
  const first = await get("/api/history/compare", query);
  assert.equal(first.counts.new, 501);
  assert.equal(first.new.length, 500);
  assert.equal(first.counts.newReview, 1);
  const next = await get("/api/history/compare", { ...query, group: "new", offset: "500" });
  assert.equal(next.page.total, 501);
  assert.deepEqual(next.items.map((item) => item.ruleId), ["E500"]);
});

test("reviewed writes reject a changed, newly created or unreviewed target", (t) => {
  const { projectDir } = fixture(t);
  const files = { "jgates.yml": path.join(projectDir, "jgates.yml"), "extra.yml": path.join(projectDir, "extra.yml") };
  fs.writeFileSync(files["jgates.yml"], "version: 1\n");
  const reviewed = Object.fromEntries(Object.entries(files).map(([name, file]) => [name, readRevision(file).hash]));
  assert.doesNotThrow(() => assertReviewedRevisions(reviewed, files));
  const conflict = (error) => error.status === 409 && error.code === "REVISION_CONFLICT";
  assert.throws(() => assertReviewedRevisions({ "jgates.yml": reviewed["jgates.yml"] }, files), conflict);
  assert.throws(() => assertReviewedRevisions({ ...reviewed, "other.yml": null }, files), conflict);
  fs.writeFileSync(files["extra.yml"], "value: new\n");
  assert.throws(() => assertReviewedRevisions(reviewed, files), conflict);
  fs.rmSync(files["extra.yml"]);
  fs.writeFileSync(files["jgates.yml"], "version: 2\n");
  assert.throws(() => assertReviewedRevisions(reviewed, files), conflict);
});
