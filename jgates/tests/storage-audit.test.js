import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { writeSelection } from "../dist/core/semantic/selection.js";
import { routes as semanticRoutes } from "../dist/server/routes/semantic-runs.js";
import { routes as storageRoutes } from "../dist/server/routes/storage.js";

const OPEN = "ws_1111111111111111";
const MISSING = "ws_2222222222222222";
const FORMER = "ws_3333333333333333";
const OLDEST = "ws_4444444444444444";
const FIRST = "sem_20200101T000000Z_aaaaaaaa";
const SECOND = "sem_20200101T000001Z_bbbbbbbb";
const TIME = "2020-01-01T00:00:00.000Z";
const VERSION = "2.0.0";
const FAKE = fileURLToPath(new URL("./docker/fake-docker.cjs", import.meta.url));
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const labels = (kind, workspace, run, version = VERSION) => ({
  "org.jgates.managed": "true", "org.jgates.kind": kind, "org.jgates.version": version,
  ...(workspace ? { "org.jgates.workspace": workspace } : {}),
  ...(run ? { "org.jgates.run": run } : {}),
});

async function call(routes, route, server, { body, params = {} } = {}) {
  const response = await routes.find((entry) => entry.path === route).handler({ body, params, server });
  assert.equal(response.status, 200);
  return response.json;
}

function machine(t, objects) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-storage-audit-"));
  const home = path.join(root, "home");
  const keys = path.join(root, "keys");
  const projectDir = path.join(root, "project");
  fs.mkdirSync(path.join(home, "workspaces"), { recursive: true });
  fs.mkdirSync(keys);
  fs.mkdirSync(projectDir);
  writeJson(path.join(keys, "secrets.json"), {});
  const entry = (id, target, links = {}) => ({ id, path: target, name: id, lastAccess: TIME, ...links });
  writeJson(path.join(home, "workspaces.json"), {
    schemaVersion: 1,
    workspaces: [
      entry(OPEN, projectDir),
      entry(MISSING, path.join(root, "missing"), { linkedFrom: [FORMER] }),
      entry(FORMER, path.join(root, "former"), { relinkedTo: MISSING, linkedFrom: [OLDEST] }),
      entry(OLDEST, path.join(root, "oldest"), { relinkedTo: FORMER }),
    ],
  });
  const runtime = path.join(root, "docker.cjs");
  const callsFile = path.join(root, "calls.jsonl");
  const objectsFile = path.join(root, "objects.json");
  if (objects) {
    writeJson(objectsFile, objects);
    fs.writeFileSync(runtime, [
      `process.env.FAKE_DOCKER_LOG = ${JSON.stringify(callsFile)};`,
      `process.env.FAKE_DOCKER_STATE = ${JSON.stringify(root)};`,
      `require(${JSON.stringify(FAKE)});`,
    ].join("\n"));
  }
  const env = { JGATES_CONTAINER_RUNTIME: runtime, JGATES_TOOLS_IMAGE: "jgates-tools:dev", JGATES_IMAGE_JSON: "", SEMANTIC_GATE_HOME: keys, JGATES_RETENTION_DAYS: "1" };
  const original = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const server = { home, workspace: { id: OPEN }, version: VERSION, projectDir, log() {} };
  const folder = (id) => path.join(home, "workspaces", id);
  return {
    home, keys, server, folder,
    storage: (route, body) => call(storageRoutes, `/api/storage${route}`, server, { body }),
    readObjects: () => JSON.parse(fs.readFileSync(objectsFile, "utf8")),
    writeObjects: (value) => writeJson(objectsFile, value),
    commands: () => fs.readFileSync(callsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line)),
  };
}

function runFile(workspaceFolder, category, id, { partial = false, marked = false } = {}) {
  const dir = path.join(workspaceFolder, category, id);
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, "result.json"), { startedAt: TIME, finishedAt: TIME, decision: "passed", complete: !partial, partial });
  if (marked) writeJson(path.join(dir, "marks.json"), { preserved: true, baseline: true });
  return dir;
}

test("deletion previews count marked AI reviews across the lineage and require an unchanged inventory", async (t) => {
  const m = machine(t);
  const outside = runFile(m.folder(OPEN), "runs", "run_unrelated");
  const review = runFile(m.folder(OLDEST), "semantic-runs", FIRST, { marked: true });
  const queue = {
    schemaVersion: 1, selectionId: FIRST, createdAt: TIME, finishedAt: TIME,
    methods: [{ method: "review", runId: FIRST }, { method: "architecture", runId: SECOND }],
  };
  writeSelection(m.home, OLDEST, queue);
  const row = (await m.storage("")).workspaces.find((entry) => entry.id === MISSING);
  assert.deepEqual([row.runs, row.reviews, row.markedReviews], [0, 1, 1]);
  const initial = (await m.storage("/delete-artifacts", { id: MISSING })).preview;
  assert.deepEqual(initial.folders, [m.folder(OLDEST)]);
  assert.deepEqual(initial.aiReviews, [{ id: FIRST, workspaceId: OLDEST, marked: true }]);
  assert.equal(initial.bytes, row.bytes);
  assert.ok(fs.existsSync(review));
  const apply = (revision) => m.storage("/delete-artifacts", { id: MISSING, dryRun: false, confirm: MISSING, revision });
  await assert.rejects(apply(undefined), { code: "CONFIRMATION_REQUIRED" });
  runFile(m.folder(MISSING), "semantic-runs", SECOND, { partial: true });
  await assert.rejects(apply(initial.revision), { code: "ARTIFACTS_IN_USE" });
  runFile(m.folder(MISSING), "semantic-runs", SECOND);
  fs.mkdirSync(path.join(m.folder(MISSING), "runs", "run_new"), { recursive: true });
  await assert.rejects(apply(initial.revision), { code: "ARTIFACTS_IN_USE" });
  runFile(m.folder(MISSING), "runs", "run_new", { marked: true });
  await assert.rejects(apply(initial.revision), { code: "ARTIFACTS_CHANGED" });
  assert.ok(fs.existsSync(review));
  const updated = (await m.storage("/delete-artifacts", { id: MISSING })).preview;
  assert.deepEqual([updated.runs, updated.marked, updated.reviews, updated.markedReviews], [1, 1, 2, 1]);
  assert.deepEqual(updated.qualityRuns, [{ id: "run_new", workspaceId: MISSING, marked: true }]);
  const applied = await apply(updated.revision);
  assert.deepEqual(applied.removedFolders, [m.folder(MISSING), m.folder(OLDEST)]);
  assert.equal(applied.freedBytes, updated.bytes);
  assert.deepEqual(applied.skipped, []);
  assert.ok(!fs.existsSync(review) && fs.existsSync(outside));
});

test("a linked artifact folder cannot redirect workspace deletion outside the reviewed workspace", async (t) => {
  const m = machine(t);
  const outside = runFile(m.folder(OPEN), "runs", "run_unrelated");
  const review = runFile(m.folder(OLDEST), "semantic-runs", FIRST);
  const preview = (await m.storage("/delete-artifacts", { id: MISSING })).preview;
  fs.symlinkSync(m.folder(OPEN), m.folder(FORMER), "junction");
  await assert.rejects(m.storage("/delete-artifacts", { id: MISSING, dryRun: false, confirm: MISSING, revision: preview.revision }), { code: "DELETE_REFUSED" });
  assert.ok(fs.existsSync(outside) && fs.existsSync(review));
});

test("relinked workspaces resolve the queue and final report by queue or member ID", async (t) => {
  const m = machine(t);
  for (const id of [FIRST, SECOND]) runFile(m.folder(OLDEST), "semantic-runs", id);
  writeSelection(m.home, OLDEST, {
    schemaVersion: 1, selectionId: FIRST, createdAt: TIME, finishedAt: TIME,
    methods: [{ method: "review", runId: FIRST }, { method: "architecture", runId: SECOND }],
  });
  const server = { ...m.server, workspace: { id: MISSING } };
  const url = "/api/semantic/selections/:id";
  for (const id of [FIRST, SECOND]) {
    const options = { params: { id } };
    const { selection } = await call(semanticRoutes, url, server, options);
    assert.equal(selection.selectionId, FIRST);
    assert.deepEqual(selection.entries.map((entry) => entry.runId), [FIRST, SECOND]);
    const { report } = await call(semanticRoutes, `${url}/final-report`, server, options);
    assert.equal(report.kind, "selection");
    assert.deepEqual(report.reviews.map((review) => review.runId), [FIRST, SECOND]);
  }
  await assert.rejects(call(semanticRoutes, url, m.server, { params: { id: SECOND } }), { code: "SELECTION_NOT_FOUND" });
});

const image = (digit, version, workspace) => ({
  id: `sha256:${digit.repeat(64)}`, name: workspace ? "jgates-extension" : "jgates-tools", tag: version,
  labels: labels(workspace ? "extension-image" : "step", workspace, null, version),
  sizeBytes: 130e6, sharedBytes: 100e6, built: true,
});

test("workspace cleanup covers stopped resources and volumes across the lineage and keeps live and unrelated resources", async (t) => {
  const extension = image("a", "1.0.0", OLDEST);
  const m = machine(t, {
    images: [extension, image("b", "dev")],
    containers: [
      { id: "old-container", name: "old-container", state: "exited", labels: labels("step", OLDEST, "run_old") },
      { id: "live-container", name: "live-container", state: "running", labels: labels("step", FORMER, "run_live") },
      { id: "unrelated", name: "unrelated", state: "exited", labels: labels("step", OPEN, "run_else") },
    ],
    networks: [
      { id: "old-network", name: "old-network", labels: labels("services", OLDEST, "run_old") },
      { id: "live-network", name: "live-network", labels: labels("services", FORMER, "run_live") },
    ],
    volumes: [
      { name: "old-volume", sizeBytes: 40e6, labels: labels("sync", OLDEST) },
      { name: "live-volume", sizeBytes: 20e6, labels: labels("sync", FORMER) },
      { name: "shared", sizeBytes: 60e6, labels: labels("deps") },
    ],
  });
  const row = (await m.storage("")).workspaces.find((entry) => entry.id === MISSING);
  assert.equal(row.engine.bytes, 60e6);
  const body = { mode: "clean", scope: { workspace: MISSING } };
  const withVolumes = m.readObjects();
  m.writeObjects({ ...withVolumes, volumes: [] });
  const withoutVolumes = await m.storage("/cleanup", body);
  assert.deepEqual(withoutVolumes.items.filter((item) => item.action === "remove").map((item) => item.resource).sort(), ["container", "image", "network"]);
  m.writeObjects(withVolumes);
  const preview = await m.storage("/cleanup", body);
  assert.deepEqual(preview.items.filter((item) => item.action === "skip").map((item) => item.id).sort(), ["live-container", "live-network", "live-volume"]);
  const keys = preview.items.filter((item) => item.action === "remove").map((item) => item.key);
  assert.deepEqual(keys.sort(), ["container:old-container", `image:${extension.id}`, "network:old-network", "volume:old-volume"]);
  assert.equal(preview.totals.removeBytes, 70e6);
  const result = await m.storage("/cleanup", { ...body, dryRun: false, confirm: "clean", items: [...keys, "container:unrelated", "volume:live-volume"] });
  assert.equal(result.applied.removed, 4);
  assert.equal(result.applied.freedBytes, preview.totals.removeBytes);
  assert.deepEqual(m.readObjects().volumes.map((volume) => volume.name), ["live-volume", "shared"]);
  assert.deepEqual(m.readObjects().containers.map((container) => container.id), ["live-container", "unrelated"]);
  assert.ok(m.commands().some((args) => JSON.stringify(args) === JSON.stringify(["container", "rm", "old-container"])));
});

test("tools cleanup selects one earlier version and reports only its estimated reclaimed bytes", async (t) => {
  const chosen = image("a", "1.0.0");
  const others = [image("b", "1.0.1"), image("c", "1.0.0", OLDEST), image("d", "dev")];
  const m = machine(t, { images: [chosen, ...others], containers: [], networks: [], volumes: [] });
  const body = { mode: "clean", scope: { toolsVersion: "1.0.0" } };
  const preview = await m.storage("/cleanup", body);
  assert.deepEqual(preview.items.map((item) => item.id), [chosen.id]);
  assert.equal(preview.totals.removeBytes, 30e6);
  const result = await m.storage("/cleanup", { ...body, dryRun: false, confirm: "clean", items: [`image:${chosen.id}`, ...others.map(({ id }) => `image:${id}`)] });
  assert.equal(result.applied.freedBytes, 30e6);
  assert.deepEqual(result.applied.lines.map((line) => line.id), [chosen.id]);
  assert.deepEqual(m.readObjects().images.map(({ id }) => id), others.map(({ id }) => id));
});

test("retention can preview and remove an eligible validation while the engine is offline", async (t) => {
  const m = machine(t);
  const old = runFile(m.folder(OPEN), "runs", "run_old");
  const marked = runFile(m.folder(OPEN), "runs", "run_marked", { marked: true });
  const report = await m.storage("");
  assert.equal(report.categories.engine.state, "unavailable");
  assert.equal(report.retention.wouldRemoveRuns, 1);
  assert.ok(report.retention.fromEnvironment.includes("JGATES_RETENTION_DAYS"));
  const body = { mode: "clean", scope: { runs: true } };
  const preview = await m.storage("/cleanup", body);
  assert.deepEqual(preview.items.map((item) => [item.resource, item.id]), [["run", old]]);
  assert.equal(preview.totals.removeBytes, report.retention.wouldFreeBytes);
  const result = await m.storage("/cleanup", { ...body, dryRun: false, confirm: "clean", items: preview.items.map((item) => item.key) });
  assert.equal(result.applied.freedBytes, preview.totals.removeBytes);
  assert.ok(!fs.existsSync(old) && fs.existsSync(marked));
});

test("uninstall reports both folders retained until all removable items were previewed", async (t) => {
  const volume = (name) => ({ name, sizeBytes: 20e6, labels: labels("deps") });
  const m = machine(t, { images: [], containers: [], networks: [], volumes: [volume("first")] });
  const body = { mode: "uninstall", includeKeyStore: true };
  const first = await m.storage("/cleanup", body);
  m.writeObjects({ ...m.readObjects(), volumes: [volume("first"), volume("new")] });
  const apply = (preview) => m.storage("/cleanup", { ...body, dryRun: false, confirm: "uninstall", items: preview.items.map((item) => item.key) });
  const partial = await apply(first);
  assert.deepEqual([partial.applied.homeRemoved, partial.applied.keyStoreRemoved], [false, false]);
  assert.ok(fs.existsSync(m.home) && fs.existsSync(path.join(m.keys, "secrets.json")));
  const updated = await m.storage("/cleanup", body);
  assert.deepEqual(updated.items.map((item) => item.id), ["new"]);
  const completed = await apply(updated);
  assert.deepEqual([completed.applied.homeRemoved, completed.applied.keyStoreRemoved], [true, true]);
  assert.ok(!fs.existsSync(m.home) && !fs.existsSync(path.join(m.keys, "secrets.json")));
});
