import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverCompose } from "../dist/core/discovery/compose.js";
import { selectServices } from "../dist/core/services/selection.js";
import { routes } from "../dist/server/routes/services.js";

const ROOT = "jgates.yml";
const COMPOSE = "compose.yml";
const TOOLS = ".jgates/tools.yml";
const STACK = `services:
  api:
    image: example/api:1
    ports: ["8080"]
    depends_on: [db]
  db:
    image: postgres:16
  worker:
    image: example/worker:1
  extra:
    image: example/extra:1
    profiles: [debug]
`;
const application = {
  compose: [COMPOSE],
  roles: { api: "application", db: "unused", worker: "dependency", extra: "dependency" },
  target: { port: 8080 },
  profiles: [],
};

function project(t, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-services-audit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = { projectDir: path.join(dir, "project"), home: path.join(dir, "home"), serverDir: path.join(dir, "server"), workspace: { id: "ws_services_audit" }, version: "test", log() {} };
  const write = (file, text) => {
    const absolute = path.join(server.projectDir, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, text);
  };
  for (const [file, text] of Object.entries({ [ROOT]: "schemaVersion: 2\n", [COMPOSE]: STACK, ...files })) write(file, text);
  const read = (file) => fs.readFileSync(path.join(server.projectDir, file), "utf8");
  const call = (method, route = "/api/services", body) => routes.find((r) => r.method === method && r.path === route).handler({ body, server });
  const plan = () => selectServices({
    projectDir: server.projectDir,
    configDir: server.projectDir,
    items: [{ tool: "integration", adapter: "generic-command", capabilities: ["integration"] }],
    invocations: [],
    governed: false,
  });
  return { server, write, read, call, plan };
}

function save(fixture, input) {
  const { json: preview } = fixture.call("POST", "/api/services/preview", input);
  assert.equal(fixture.call("PUT", "/api/services", { ...input, revisions: preview.revisions }).status, 200);
  return preview;
}

test("form selection persists an independent dependency and filters inactive profiles", (t) => {
  const fixture = project(t);
  const inactive = save(fixture, application);
  assert.deepEqual(inactive.section.start, ["api", "worker"]);
  assert.deepEqual(fixture.plan().start, ["api", "db", "worker"]);
  save(fixture, { ...application, profiles: ["debug"] });
  assert.deepEqual(fixture.plan().start, ["api", "db", "extra", "worker"]);
});

test("automatic selection, no services, and no files are distinct", (t) => {
  const fixture = project(t, { [ROOT]: "schemaVersion: 2\nservices: {}\n" });
  assert.deepEqual(fixture.plan().start, ["api", "db", "worker"]);
  const unused = { compose: [COMPOSE], roles: Object.fromEntries(Object.keys(application.roles).map((name) => [name, "unused"])) };
  assert.deepEqual(save(fixture, unused).section.start, []);
  assert.deepEqual(fixture.plan().start, []);
  assert.deepEqual(save(fixture, { compose: [], roles: {} }).section.compose, []);
  assert.deepEqual(fixture.call("GET").json.selected, []);
  assert.deepEqual(fixture.plan().discovery.services, []);
});

test("saving unrelated settings keeps detected files and a manually selected profiled service", (t) => {
  const fixture = project(t, { [ROOT]: "schemaVersion: 2\nservices:\n  start: [extra]\n" });
  const { roles, selected } = fixture.call("GET").json;
  const input = { compose: selected, roles, automaticCompose: true, start: ["extra"], timeoutSeconds: 60 };
  const preview = save(fixture, input);
  assert.deepEqual(preview.section, { start: ["extra"], timeoutSeconds: 60 });
  assert.deepEqual(fixture.plan().start, ["extra"]);
});

test("automatic discovery refuses a new Compose override between preview and save", (t) => {
  const fixture = project(t, { [ROOT]: "schemaVersion: 2\nservices: {}\n" });
  const { roles, selected } = fixture.call("GET").json;
  const input = { compose: selected, roles, automaticCompose: true, start: null, timeoutSeconds: 60 };
  const { json: preview } = fixture.call("POST", "/api/services/preview", input);
  assert.deepEqual(preview.section, { timeoutSeconds: 60 });
  fixture.write("compose.test.yaml", STACK);
  assert.throws(() => fixture.call("PUT", "/api/services", { ...input, revisions: preview.revisions }), { code: "REVISION_CONFLICT" });
});

test("a failed tools write restores the root from the same review", (t) => {
  const initial = "schemaVersion: 1\ntools:\n  zap-api:\n    adapter: zap\n    target: https://old.example\n";
  const fixture = project(t, { [TOOLS]: initial });
  const root = fixture.read(ROOT);
  const input = { ...application, setTargets: true };
  const { json: preview } = fixture.call("POST", "/api/services/preview", input);
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (source, target) => {
    if (target === path.join(fixture.server.projectDir, TOOLS)) throw new Error("tools rename failed");
    return rename(source, target);
  });
  assert.throws(() => fixture.call("PUT", "/api/services", { ...input, revisions: preview.revisions }), /tools rename failed/);
  assert.equal(fixture.read(ROOT), root);
  assert.equal(fixture.read(TOOLS), initial);
});

test("the last selected Compose file wins and a saved selection preserves that order", (t) => {
  const override = "infra/local-stack.yml";
  const fixture = project(t, { [override]: "services:\n  api:\n    image: example/override:2\n" });
  const files = [override, COMPOSE];
  assert.deepEqual(save(fixture, { ...application, compose: files }).section.compose, files);
  assert.deepEqual(fixture.call("GET").json.selected, files);
  const image = (order) => discoverCompose(fixture.server.projectDir, order).services.find((s) => s.name === "api")?.image;
  assert.equal(image(files), "example/api:1");
  assert.equal(image([...files].reverse()), "example/override:2");
});

test("a tools-only preview shows both targets and rejects stale or incomplete revisions before writing", (t) => {
  const initial = "schemaVersion: 1\ntools:\n  zap-api:\n    adapter: zap\n    target: https://old.example\n";
  const fixture = project(t, { [TOOLS]: initial });
  save(fixture, application);
  const root = fixture.read(ROOT);
  const input = { ...application, setTargets: true };
  const { json: preview } = fixture.call("POST", "/api/services/preview", input);
  assert.equal(preview.changed, true);
  assert.match(preview.diff, /\.jgates\/tools\.yml/);
  assert.doesNotMatch(preview.diff, /^--- a\/jgates\.yml/m);
  assert.deepEqual(preview.targets, [{ tool: "zap-api", before: "https://old.example", after: "service:api:8080" }]);
  assert.deepEqual(Object.keys(preview.revisions).sort(), [TOOLS, COMPOSE, ROOT].sort());
  const conflict = { status: 409, code: "REVISION_CONFLICT" };
  const put = (revisions) => fixture.call("PUT", "/api/services", { ...input, revisions });
  const { [TOOLS]: toolsRevision, ...incomplete } = preview.revisions;
  assert.ok(toolsRevision);
  assert.throws(() => put(incomplete), conflict);
  assert.throws(() => put({ ...preview.revisions, "extra.yml": null }), conflict);
  const edited = initial.replace("old.example", "new.example");
  fixture.write(TOOLS, edited);
  assert.throws(() => put(preview.revisions), conflict);
  assert.equal(fixture.read(TOOLS), edited);
  fixture.write(TOOLS, initial);
  fixture.write(COMPOSE, `${STACK}# changed after review\n`);
  assert.throws(() => put(preview.revisions), conflict);
  assert.equal(fixture.read(ROOT), root);
  assert.equal(fixture.read(TOOLS), initial);
  save(fixture, input);
  assert.equal(fixture.read(ROOT), root);
  assert.match(fixture.read(TOOLS), /target: service:api:8080/);
});

test("overlapping start-up attempts use separate projects and report failed cleanup", async (t) => {
  const fixture = project(t);
  const fake = fileURLToPath(new URL("./docker/fake-docker.cjs", import.meta.url));
  const engine = path.join(fixture.server.projectDir, "engine.cjs");
  fixture.write("engine.cjs", [
    'process.env.FAKE_DOCKER_COMPOSE_UP_EXIT = "0";',
    'process.env.FAKE_DOCKER_COMPOSE_EXIT = "1";',
    `process.env.FAKE_DOCKER_STATE = ${JSON.stringify(fixture.server.projectDir)};`,
    `require(${JSON.stringify(fake)});`,
  ].join("\n"));
  const previous = process.env.JGATES_CONTAINER_RUNTIME;
  process.env.JGATES_CONTAINER_RUNTIME = engine;
  t.after(() => {
    if (previous === undefined) delete process.env.JGATES_CONTAINER_RUNTIME;
    else process.env.JGATES_CONTAINER_RUNTIME = previous;
  });
  const input = { ...application, expectedServices: ["api", "db", "worker"] };
  const responses = await Promise.all([1, 2].map(() => fixture.call("POST", "/api/services/test", input)));
  const projects = [];
  for (const { json: { result } } of responses) {
    assert.equal(result.state, "ready");
    assert.equal(result.stopped, false);
    assert.deepEqual(result.services, input.expectedServices);
    const names = [...result.log.matchAll(/--project-name ([\w-]+)/g)].map((m) => m[1]);
    assert.equal(new Set(names).size, 1);
    assert.match(result.log, /down --volumes --remove-orphans --timeout 10[\s\S]*\[exit 1\]/);
    projects.push(names[0]);
  }
  assert.notEqual(projects[0], projects[1]);
  assert.equal(fs.readdirSync(path.join(fixture.server.serverDir, "services-test")).length, 2);
});
