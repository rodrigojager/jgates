import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { routes as templateRoutes } from "../dist/server/routes/templates.js";
import { routes as architectureRoutes } from "../dist/server/routes/architecture.js";
import { routes as executionRoutes } from "../dist/server/routes/execution.js";

const root = "jgates.yml";
const source = ".jgates/templates/project-check.yml";
const architecture = ".jgates/architecture.yml";
const registration = [
  "schemaVersion: 1",
  "templates:",
  "  - id: project-check",
  "    source: .jgates/templates/project-check.yml",
  "    activation: always",
  "",
].join("\n");
const template = [
  "schemaVersion: 1",
  "id: project-check",
  "label: Original check",
  "extends: [builtin:base]",
  "config:",
  "  tools:",
  "    project-check-check:",
  "      adapter: generic-command",
  "      enabled: true",
  "      capabilities: [unit, lint]",
  "      command: node",
  "      config:",
  "        support: partial",
  "",
].join("\n");

function project(t, files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jgates-reviewed-config-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const save = (file, text) => {
    const absolute = path.join(dir, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, text);
  };
  for (const [file, text] of Object.entries(files)) save(file, text);
  return {
    read: (file) => fs.readFileSync(path.join(dir, file), "utf8"),
    save,
    server: { projectDir: dir, policyMode: false, workspace: { id: "w", path: dir, name: "w" }, home: dir, log() {} },
  };
}

function request(routes, method, route, server, body = {}, params = {}) {
  return routes.find((entry) => entry.method === method && entry.path === route).handler({ server, body, params, query: {} }).json;
}

const conflict = { status: 409, code: "REVISION_CONFLICT" };
const form = { id: "project-check", label: "Renamed check", capability: "unit", command: ["node"] };

test("G-021 a reviewed label edit preserves the activation and changes only the label", (t) => {
  const { server, read } = project(t, { [root]: registration, [source]: template });
  const preview = request(templateRoutes, "POST", "/api/config/template-preview", server, { ...form, edit: true });
  assert.equal(preview.changed, true);
  assert.deepEqual(preview.files.map(({ file }) => file), [source]);
  const { id, ...fields } = form;
  const result = request(templateRoutes, "PUT", "/api/config/templates/:id", server, { ...fields, expectedRevisions: preview.revisions }, { id });
  assert.equal(result.templates.find((entry) => entry.id === id).activation, "always");
  assert.equal(read(root), registration);
  assert.equal(read(source), template.replace("Original check", "Renamed check"));
});

test("G-022 every file read by a template edit is revision-checked before save", async (t) => {
  for (const changed of [source, root]) {
    await t.test(changed, (subtest) => {
      const { server, read, save } = project(subtest, { [root]: registration, [source]: template });
      const preview = request(templateRoutes, "POST", "/api/config/template-preview", server, { ...form, edit: true });
      assert.deepEqual(Object.keys(preview.revisions).sort(), [source, root]);
      const external = read(changed) + "# External edit\n";
      save(changed, external);
      const { id, ...fields } = form;
      assert.throws(() => request(templateRoutes, "PUT", "/api/config/templates/:id", server, { ...fields, expectedRevisions: preview.revisions }, { id }), conflict);
      assert.equal(read(changed), external);
      const untouched = changed === source ? root : source;
      assert.equal(read(untouched), untouched === root ? registration : template);
    });
  }
});

test("G-022 template creation checks the reviewed absence of the destination", (t) => {
  const config = "schemaVersion: 1\n";
  const { server, save, read } = project(t, { [root]: config });
  const preview = request(templateRoutes, "POST", "/api/config/template-preview", server, form);
  assert.equal(preview.revisions[source], null);
  save(source, template);
  assert.throws(() => request(templateRoutes, "POST", "/api/config/templates", server, { ...form, expectedRevisions: preview.revisions }), conflict);
  assert.equal(read(root), config);
  assert.equal(read(source), template);
});

test("G-067 architecture creation rejects a file that appeared after review", (t) => {
  const { server, save, read } = project(t, { [root]: "schemaVersion: 1\n" });
  const form = { layers: [{ id: "domain", paths: ["src/domain/**"] }], rules: [], removeLayers: [], removeRules: [] };
  const review = request(architectureRoutes, "POST", "/api/config/architecture/preview", server, form);
  assert.equal(review.revision, null);
  const external = "schemaVersion: 1\narchitecture: {}\n# External architecture\n";
  save(architecture, external);
  assert.throws(() => request(architectureRoutes, "PUT", "/api/config/architecture", server, { ...form, expectedRevision: review.revision }), conflict);
  assert.equal(read(architecture), external);
});

test("G-057 execution refuses a stale preview even when the external edit makes it a no-op", (t) => {
  const { server, save, read } = project(t, { [root]: "schemaVersion: 1\n" });
  const changes = { concurrency: 3 };
  const preview = request(executionRoutes, "POST", "/api/config/execution/preview", server, { changes });
  const external = "schemaVersion: 1\nexecution:\n  concurrency: 3\n";
  save(root, external);
  assert.throws(() => request(executionRoutes, "PUT", "/api/config/execution", server, { changes, expectedRevision: preview.revision }), conflict);
  assert.equal(read(root), external);
});
