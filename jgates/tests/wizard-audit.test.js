import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverWorkspace, loadWorkspaceSettings } from "../dist/core/discovery/index.js";
import { workspaceDir } from "../dist/core/home/index.js";
import { routes } from "../dist/server/routes/setup.js";

function wizard(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-wizard-audit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = { projectDir: path.join(dir, "project"), home: path.join(dir, "home"), workspace: { id: "ws_wizard_audit" }, version: "test", policyMode: false, log() {} };
  const write = (absolute, text) => {
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, text);
  };
  const file = (name, text) => write(path.join(server.projectDir, name), text);
  const state = (step, options = {}) => write(path.join(workspaceDir(server.home, server.workspace.id), "setup.json"), JSON.stringify({
    schemaVersion: 1, step, done: ["docker", "tools"], ...options,
  }));
  const call = (method, route, body) => routes.find((r) => r.method === method && r.path === `/api/setup${route}`).handler({ body, query: {}, server });
  const advance = (step, body) => call("POST", "/advance", { step, ...body });
  return { server, file, state, call, advance };
}

test("setup displays a configured custom Compose file and only removes services on explicit disable", async (t) => {
  const fixture = wizard(t);
  const custom = "infra/local-stack.yml";
  const root = `schemaVersion: 2\nextends: [.jgates/profiles.yml]\nselection: {profile: minimal}\nservices:\n  compose: [${custom}]\n  start: [db]\n`;
  fixture.file("jgates.yml", root);
  fixture.file(".jgates/profiles.yml", "schemaVersion: 1\nprofiles:\n  minimal:\n    label: Minimal\n");
  fixture.file(custom, "services:\n  db:\n    image: postgres:16\n");
  fixture.state("project", { choices: { services: { use: false, compose: [] } }, completed: true });
  const reopened = fixture.call("POST", "/reopen", { step: "project" }).json;
  assert.equal(reopened.setup.choices.services, null);
  const project = fixture.call("GET", "/project").json;
  assert.equal(project.servicesDefault, true);
  assert.deepEqual(project.compose.files, [custom]);
  assert.deepEqual(project.compose.services.map((service) => service.name), ["db"]);
  await fixture.advance("project");
  await fixture.advance("profile");
  const readRoot = () => fs.readFileSync(path.join(fixture.server.projectDir, "jgates.yml"), "utf8");
  assert.equal(readRoot(), root);
  fixture.state("profile", { done: ["docker", "tools", "project"], choices: { services: { use: false, compose: [] } } });
  await fixture.advance("profile");
  assert.equal(readRoot(), root);
  fixture.call("PUT", "", { step: "project" });
  await fixture.advance("project", { services: { use: false } });
  await fixture.advance("profile");
  assert.doesNotMatch(readRoot(), /^services:/m);
});

test("a saved dependency queue with a missing job resumes in retry state", (t) => {
  const fixture = wizard(t);
  fixture.state("dependencies", { dependencies: "queued", jobs: { pull: "job_missing" } });
  const { setup } = fixture.call("GET", "").json;
  assert.equal(setup.step, "dependencies");
  assert.equal(setup.dependencies, "retry");
  assert.deepEqual(setup.jobs.pull, { id: "job_missing", known: false, state: "unknown" });
});

test("clearing a detected framework persists through subsequent discovery", async (t) => {
  const fixture = wizard(t);
  fixture.file("package.json", '{"name":"web","dependencies":{"next":"15.0.0"}}\n');
  const discover = () => discoverWorkspace(fixture.server.projectDir).inventory.classifications.find((c) => c.componentRoot === ".");
  const original = discover();
  assert.equal(original.framework, "next");
  fixture.state("project");
  await fixture.advance("project", { components: [{ id: original.id, framework: null }] });
  assert.equal(loadWorkspaceSettings(fixture.server.projectDir).settings.components[0].framework, "none");
  assert.equal(discover().framework, null);
  fixture.call("PUT", "", { step: "project" });
  await fixture.advance("project", { components: [{ id: original.id, language: "python", framework: null }] });
  assert.equal(discover().language, "python");
  assert.equal(discover().framework, null);
});
