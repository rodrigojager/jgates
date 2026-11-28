import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

// Tools area: a tool's own time limit takes part in the plan (and in the limits the tool page shows), the generic
// command is not offered as a catalogue instance, and rename and remove move or drop the "tested" record.

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", "dist");
const FIXTURES = path.join(here, "fixtures", "file-size");
const load = (...parts) => import(pathToFileURL(path.join(dist, ...parts)).href);
const { planInit, writeInit } = await load("core", "init", "index.js");
const { buildPlan } = await load("core", "plan", "index.js");
const { renderExecution } = await load("core", "tools", "execution.js");
const { toolCatalog } = await load("core", "tools", "catalog.js");
const { routes } = await load("server", "routes", "tools.js");

const made = [];
const tmp = (prefix) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(dir);
  return dir;
};
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const home = tmp("jgates-taf-home-");
const env = { ...process.env, JGATES_HOME: home, JGATES_NO_CACHE: "1", NO_COLOR: "1", JGATES_LOCALE: "en" };

/** A workspace with the file-size instance; `own` is the instance's own time limit (null: none) and 77 the global one. */
function workspace(own) {
  const dir = tmp("jgates-taf-");
  fs.cpSync(path.join(FIXTURES, "bad"), dir, { recursive: true });
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: dir }).status, 0);
  writeInit(dir, planInit(dir, "minimal"));
  fs.appendFileSync(path.join(dir, "jgates.yml"), "\nexecution:\n  timeoutSeconds: 77\n");
  const limit = own === null ? "" : `    timeoutSeconds: ${own}\n`;
  fs.writeFileSync(path.join(dir, ".jgates", "tools.yml"), `schemaVersion: 1\ntools:\n  file-size:\n    adapter: file-size\n    capabilities: [file-size]\n    maxLines: 20\n${limit}`);
  return dir;
}

function itemOf(dir) {
  const built = buildPlan(dir, { only: ["tool:file-size"], env, home, compare: false, version: "test" });
  assert.equal(built.ok, true, JSON.stringify(built.errors ?? built.error));
  const item = built.plan.groups.willRun.find((i) => i.id === "file-size#file-size");
  assert.ok(item, "file-size#file-size is in the plan");
  return { item, hash: built.plan.planHash };
}

test("C-045: the instance's own timeoutSeconds is the limit of its plan item; without it the global one applies", () => {
  const own = itemOf(workspace(123));
  const global = itemOf(workspace(null));
  assert.equal(own.item.limits.timeoutSeconds, 123);
  assert.equal(global.item.limits.timeoutSeconds, 77);
  assert.notEqual(own.hash, global.hash, "the limit is part of the hashed plan");
});

test("C-045: the tool page's limits come from the same order and say where the value comes from", () => {
  const own = renderExecution(workspace(123), "file-size", env);
  const global = renderExecution(workspace(null), "file-size", env);
  if (own?.planned) {
    assert.equal(own.limits.timeoutSeconds, 123);
    assert.equal(own.limits.origin.timeoutSeconds, "tool");
    assert.equal(global.limits.timeoutSeconds, 77);
    assert.equal(global.limits.origin.timeoutSeconds, "configuration");
  } else {
    // An adapter with no process of its own has no limits to show (the page says so).
    assert.equal(own.limits, null);
  }
});

test("C-046: the generic command is not offered as a catalogue instance", () => {
  const catalog = toolCatalog();
  assert.equal(catalog.find((a) => a.adapter === "generic-command")?.instantiable, false);
  assert.ok(catalog.some((a) => a.instantiable), "other adapters stay instantiable");
});

test("G-020: reviewing a saved own tool again writes nothing; the replacement lands only on the next save", () => {
  const dir = workspace(null);
  const server = { projectDir: dir, policyMode: false, workspace: { id: "w", path: dir, name: "w" }, home, log() {} };
  const route = (p) => routes.find((r) => r.method === "POST" && r.path === p);
  // A save carries the file revisions its preview answered (the reviewed-save contract of the route).
  const reviewAndSave = (request) => {
    const preview = route("/api/tools/custom/preview").handler({ params: {}, query: {}, body: request, server });
    route("/api/tools/custom/save").handler({ params: {}, query: {}, body: { ...request, revisions: preview.json.revisions }, server });
  };
  const body = { id: "acme-lint", command: "acme-lint", args: [], report: { format: "exit-code" }, capabilities: ["lint"], network: false, install: [] };
  reviewAndSave(body);
  const toolsFile = path.join(dir, ".jgates", "tools.yml");
  const saved = fs.readFileSync(toolsFile, "utf8");
  assert.match(saved, /acme-lint:/);

  const changed = { ...body, command: "acme-lint-2", replace: true };
  const preview = route("/api/tools/custom/preview").handler({ params: {}, query: {}, body: changed, server });
  assert.equal(preview.json.plan.id, "acme-lint");
  assert.equal(fs.readFileSync(toolsFile, "utf8"), saved, "the preview does not touch tools.yml");

  route("/api/tools/custom/save").handler({ params: {}, query: {}, body: { ...changed, revisions: preview.json.revisions }, server });
  assert.match(fs.readFileSync(toolsFile, "utf8"), /command: acme-lint-2/);
});

test("C-059: rename moves the tested record to the new id and remove drops it", () => {
  const dir = workspace(null);
  const data = tmp("jgates-taf-data-");
  const server = { projectDir: dir, policyMode: false, workspace: { id: "w", path: dir, name: "w" }, home: data, log() {} };
  const route = (method, p) => routes.find((r) => r.method === method && r.path === p);
  const recordFile = path.join(data, "workspaces", "w", "own-tools-tested.json");
  const stamp = "2026-01-01T00:00:00.000Z";
  fs.mkdirSync(path.dirname(recordFile), { recursive: true });
  fs.writeFileSync(recordFile, JSON.stringify({ "file-size": stamp }));
  const read = () => JSON.parse(fs.readFileSync(recordFile, "utf8"));

  const renamed = route("PUT", "/api/tools/:instance").handler({ params: { instance: "file-size" }, query: {}, body: { name: "size-check" }, server });
  assert.equal(renamed.json.renamed.id, "size-check");
  assert.deepEqual(read(), { "size-check": stamp });

  route("DELETE", "/api/tools/:instance").handler({ params: { instance: "size-check" }, query: {}, server });
  assert.deepEqual(read(), {});
});
