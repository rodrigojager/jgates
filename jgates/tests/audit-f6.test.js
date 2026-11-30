import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { listRuns, planRetention } from "../dist/core/artifacts/index.js";
import { planCleanup } from "../dist/core/cleanup/plan.js";
import { renderPlanLines } from "../dist/core/cleanup/render.js";
import { createRunDir, readRegistry, registerWorkspace, relinkWorkspace, workspaceLineage } from "../dist/core/home/index.js";
import { loadCatalog, withLocale } from "../dist/i18n/index.js";
import { routes as resultRoutes } from "../dist/server/routes/results.js";

const VERSION = "2.0.0";
const FAKE_DOCKER = fileURLToPath(new URL("./docker/fake-docker.cjs", import.meta.url));
const RUN_ID = "run_20260101T000000Z_deadbeef";
const START = "2026-01-01T00:00:00.000Z";
const FINISH = "2026-01-01T00:01:00.000Z";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-f6-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const folder = (name) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    return dir;
  };
  const workspace = (name) => registerWorkspace(folder(name), { home });
  return { root, home, folder, workspace };
}

const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value));

function writeRun(home, workspace, runId, startedAt = START, outcome = {}) {
  const dir = createRunDir(home, workspace.id, runId);
  writeJson(path.join(dir, "result.json"), {
    schemaVersion: 1, runId, workspace, startedAt, finishedAt: FINISH,
    decision: "passed", complete: true, exitCode: 0, findings: [], stages: [], requirements: [], metrics: [], ...outcome,
  });
  return dir;
}

function assertExclusiveHistory(home, a, b, c) {
  const latest = listRuns(home, c.id);
  const previous = listRuns(home, b.id);
  const retention = planRetention(home, {
    maxAgeDays: 30,
    maxWorkspaceBytes: Math.max(...latest.concat(previous).map((run) => run.bytes)),
    maxTotalBytes: 1024 * 1024,
  }, Date.parse(FINISH));

  // Each run fits by itself. Only the runs of A and C share a quota, so the older A run is selected.
  assert.deepEqual(retention.runs.map(({ workspaceId, runId, reason }) => [workspaceId, runId, reason]),
    [[a.id, "run-a", "workspace-size"]]);
  assert.deepEqual(workspaceLineage(home, c.id), [c.id, a.id]);
  assert.deepEqual(workspaceLineage(home, b.id), [b.id]);
  assert.deepEqual(latest.map((run) => run.runId), ["run-c", "run-a"]);
  assert.deepEqual(previous.map((run) => run.runId), ["run-b"]);
}

test("49: a second relink persists one owner for lineage, history and retention", (t) => {
  const { home, workspace } = fixture(t);
  const a = workspace("a");
  const b = workspace("b");
  const c = workspace("c");
  writeRun(home, a, "run-a");
  writeRun(home, b, "run-b", FINISH);
  writeRun(home, c, "run-c", FINISH);

  relinkWorkspace(a.id, b.path, { home });
  assert.deepEqual(workspaceLineage(home, b.id), [b.id, a.id]);
  assert.deepEqual(listRuns(home, b.id).map((run) => run.runId), ["run-b", "run-a"]);

  const stale = workspace("stale");
  const registry = readRegistry(home);
  registry.workspaces.find((entry) => entry.id === stale.id).linkedFrom = [a.id];
  writeJson(path.join(home, "workspaces.json"), registry);

  relinkWorkspace(a.id, c.path, { home });
  const entries = readRegistry(home).workspaces;
  assert.equal(entries.find((entry) => entry.id === a.id).relinkedTo, c.id);
  assert.deepEqual(entries.filter((entry) => entry.linkedFrom?.includes(a.id)).map((entry) => entry.id), [c.id]);
  assertExclusiveHistory(home, a, b, c);
});

test("49: a previously damaged registry follows the forward owner when it is read", (t) => {
  const { home, workspace } = fixture(t);
  const a = workspace("a");
  const b = workspace("b");
  const c = workspace("c");
  writeRun(home, a, "run-a");
  writeRun(home, b, "run-b", FINISH);
  writeRun(home, c, "run-c", FINISH);

  writeJson(path.join(home, "workspaces.json"), {
    schemaVersion: 1,
    workspaces: [{ ...a, relinkedTo: c.id }, { ...b, linkedFrom: [a.id] }, { ...c, linkedFrom: [a.id] }],
  });
  assertExclusiveHistory(home, a, b, c);
});

test("50: the orphan preview selects missing and relinked workspaces with distinct reasons", async (t) => {
  const { root, home, folder, workspace } = fixture(t);
  const missing = workspace("missing");
  fs.renameSync(missing.path, path.join(root, "moved-without-relink"));
  const relinked = workspace("former");
  relinkWorkspace(relinked.id, folder("replacement"), { home });
  const ordinary = workspace("ordinary");
  assert.ok(fs.existsSync(relinked.path));

  const labels = (entry, kind) => ({
    "org.jgates.managed": "true", "org.jgates.kind": kind,
    "org.jgates.workspace": entry.id, "org.jgates.version": VERSION,
  });
  const entries = [missing, relinked, ordinary];
  const volumes = entries.map((entry) => ({
    name: `${entry.name}-volume`, sizeBytes: 4096, labels: labels(entry, "sync"),
  }));
  const images = entries.map((entry, index) => ({
    id: `sha256:${String(index + 1).repeat(64)}`, name: `jgates-ext-${entry.name}`, tag: "v1",
    labels: labels(entry, "extension-image"), sizeBytes: 8192, sharedBytes: 0, built: true,
  }));
  const objects = { images, volumes, containers: [], networks: [] };
  const objectsFile = path.join(root, "objects.json");
  writeJson(objectsFile, objects);
  const runtime = path.join(root, "docker.cjs");
  fs.writeFileSync(runtime, [
    `process.env.FAKE_DOCKER_STATE = ${JSON.stringify(root)};`,
    `process.env.FAKE_DOCKER_LOG = ${JSON.stringify(path.join(root, "calls.jsonl"))};`,
    `require(${JSON.stringify(FAKE_DOCKER)});`,
  ].join("\n"));

  const plan = await planCleanup({
    home, mode: "clean", version: VERSION, scope: { orphans: true },
    env: { ...process.env, JGATES_CONTAINER_RUNTIME: runtime, JGATES_TOOLS_IMAGE: "jgates-tools:dev", JGATES_IMAGE_JSON: "" },
  });
  assert.equal(plan.engine.state, "ready");
  assert.deepEqual(JSON.parse(fs.readFileSync(objectsFile, "utf8")), objects);
  assert.deepEqual(plan.items.map(({ resource, id, workspace, action }) => [resource, id, workspace, action]).sort(), [
    ["image", images[0].id, missing.id, "remove"],
    ["image", images[1].id, relinked.id, "remove"],
    ["volume", volumes[0].name, missing.id, "remove"],
    ["volume", volumes[1].name, relinked.id, "remove"],
  ].sort());
  assert.deepEqual(plan.items.filter((item) => item.workspace === missing.id).map((item) => item.why),
    ["orphan-missing", "orphan-missing"]);
  assert.deepEqual(plan.items.filter((item) => item.workspace === relinked.id).map((item) => item.why),
    ["orphan-relinked", "orphan-relinked"]);
  for (const locale of ["en", "pt-BR"]) {
    const catalog = loadCatalog("cleanup", locale);
    const missingReason = catalog["cleanup_why_orphan-missing"];
    const relinkedReason = catalog["cleanup_why_orphan-relinked"];
    assert.ok(missingReason?.trim() && relinkedReason?.trim(), `${locale} explains both reasons`);
    assert.notEqual(missingReason, relinkedReason, `${locale} distinguishes the two reasons`);
    const lines = withLocale(locale, () => renderPlanLines(plan));
    assert.ok(lines.some((line) => line.includes(volumes[0].name) && line.includes(missingReason)));
    assert.ok(lines.some((line) => line.includes(volumes[1].name) && line.includes(relinkedReason)));
  }
});

test("50: both storage guides describe the missing-folder and relinked-workspace scope", () => {
  const orphanRule = (locale) => fs.readFileSync(new URL(`../../docs/jgates/storage.${locale}.md`, import.meta.url), "utf8")
    .split(/\r?\n/).find((line) => line.startsWith("- `--orphans`:"));
  assert.match(orphanRule("en"), /folder (?:is gone|is missing).*relinked/i);
  assert.match(orphanRule("pt-BR"), /pasta (?:sumiu|desapareceu|não existe).*re(?:ligad|vinculad|associad)/i);
});

test("51: a historical Results response retains the frozen plan and event-derived mascot checks after relink", async (t) => {
  const { root, home, workspace } = fixture(t);
  const original = workspace("original");
  const dir = writeRun(home, original, RUN_ID, START, { decision: "incomplete", complete: false, exitCode: 2 });
  writeJson(path.join(dir, "plan.json"), {
    kind: "jgates-plan", schemaVersion: 1, planHash: "frozen-plan-before-move", blockers: [],
    selection: { reduced: false },
    groups: {
      willRun: [{
        id: "ruff#lint", tool: "ruff", adapter: "ruff", label: "Frozen lint check", category: "quality",
        capabilities: ["lint"], state: { enabled: true, origin: "profile" }, command: { invocation: "ruff" },
        availability: { status: "available" }, reason: { message: "Selected by profile" },
      }],
      notApplicableOrDisabled: [], uncoveredRequirements: [],
    },
  });
  const event = {
    schemaVersion: 1, runId: RUN_ID, sequence: 1, type: "stage",
    data: { step: "ruff", stageId: "ruff#lint", state: "blocked", reason: "Archived lint event" },
  };
  fs.writeFileSync(path.join(dir, "events.jsonl"), JSON.stringify(event) + "\n");
  const route = resultRoutes.find(({ method, path }) => method === "GET" && path === "/api/results/:runId");
  const get = (entry) => route.handler({
    params: { runId: RUN_ID }, server: { home, workspace: entry, projectDir: entry.path },
  });

  const before = await get(original);
  assert.equal(before.status, 200);
  assert.equal(before.json.mascots.planHash, "frozen-plan-before-move");
  assert.equal(before.json.mascots.evidenceUnavailable, false);
  assert.equal(before.json.mascots.revision, `1:${FINISH}:final`);
  const quality = before.json.mascots.domains.find((domain) => domain.domain === "quality");
  assert.deepEqual(quality.progress, { completed: 1, total: 1 });
  assert.deepEqual(quality.checks.map(({ id, label, status, reason }) => [id, label, status, reason]),
    [["ruff#lint", "Frozen lint check", "blocked", "Archived lint event"]]);

  const moved = path.join(root, "moved");
  fs.renameSync(original.path, moved);
  const target = relinkWorkspace(original.id, moved, { home });
  const after = await get(target);
  assert.equal(after.status, 200);
  assert.equal(after.json.result.runId, RUN_ID);
  assert.equal(after.json.result.decision, "incomplete");
  assert.equal(after.json.result.workspace.id, original.id);
  assert.deepEqual(after.json.mascots, before.json.mascots);
});
