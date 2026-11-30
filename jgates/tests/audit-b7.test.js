import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readRevision } from "../dist/core/codecs/yaml/index.js";
import { parseYamlText } from "../dist/core/config/load/yaml.js";
import { buildPlan } from "../dist/core/plan/index.js";
import { startServer } from "../dist/server/index.js";

const MAIN = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));
const ROOT = "jgates.yml";
const CONFIG = "schemaVersion: 1\nselection:\n  profile: builtin:minimal\n";
const PATH_DEFAULT = "  scope: paths\n  paths: [api]\n";
const CHOOSE = "/api/validations/choose";
const SELECTION = "/api/validations/selection";
const QUALITY = ["quality"];

function project(t, selection = "") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-b7-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const workspace = path.join(dir, "project");
  const home = path.join(dir, "home");
  for (const folder of ["api", "web"]) {
    fs.mkdirSync(path.join(workspace, folder), { recursive: true });
    fs.writeFileSync(path.join(workspace, folder, "index.js"), "export const ready = true;\n");
  }
  const config = path.join(workspace, ROOT);
  fs.writeFileSync(config, CONFIG + selection);
  return { dir, workspace, home, config };
}

function plan(fixture, ...args) {
  const result = spawnSync(process.execPath, [MAIN, "plan", "--cwd", fixture.workspace, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      JGATES_HOME: fixture.home,
      SEMANTIC_GATE_HOME: path.join(fixture.dir, "semantic"),
      JGATES_LOCALE: "en",
      JGATES_POLICY_DIR: "",
      JGATES_POLICY_SHA256: "",
      NO_COLOR: "1",
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

function jsonPlan(fixture, ...args) {
  const result = JSON.parse(plan(fixture, ...args, "--json"));
  assert.equal(result.status, "OK");
  return result.plan;
}

/** Authenticate against the same local routes the chooser uses, including HTTP body validation. */
async function selectionClient({ workspace, home }, fn) {
  const server = await startServer({
    projectDir: workspace,
    workspace: { id: "ws_audit_b7", path: workspace, name: "B7 fixture" },
    home,
    version: "0.0.0",
    port: 0,
  });
  try {
    const { baseUrl, bootstrap } = server.context;
    const { secret } = bootstrap.issue(() => {});
    const boot = await fetch(new URL(`session/bootstrap?token=${encodeURIComponent(secret)}`, baseUrl), {
      redirect: "manual",
    });
    const cookie = boot.headers.get("set-cookie")?.split(";")[0];
    await boot.text();
    assert.ok(cookie, "expected a local session cookie");
    const headers = { Cookie: cookie };
    const session = await fetch(new URL("/api/session", baseUrl), { headers });
    assert.equal(session.status, 200);
    const { csrfToken } = await session.json();
    const call = async (endpoint, body) => {
      const write = body === undefined ? {} : {
        method: "PUT",
        headers: { ...headers, "Content-Type": "application/json", Origin: new URL(baseUrl).origin, "X-JGates-CSRF": csrfToken },
        body: JSON.stringify(body),
      };
      const response = await fetch(new URL(endpoint, baseUrl), { headers, ...write });
      return { status: response.status, body: await response.json() };
    };
    await fn(call);
  } finally {
    await server.close();
  }
}

function assertStatus(response, status) {
  assert.equal(response.status, status, JSON.stringify(response.body));
}

test("08: a selection PUT without a revision preserves both folders on reopening Choose", async (t) => {
  await selectionClient(project(t), async (call) => {
    const selection = { gates: QUALITY, scope: "paths", paths: ["api", "web"] };
    assertStatus(await call(SELECTION, selection), 200);
    const reopened = await call(CHOOSE);
    assertStatus(reopened, 200);
    assert.deepEqual(reopened.body.saved.gates, selection.gates);
    assert.equal(reopened.body.saved.scope, "paths");
    assert.deepEqual(reopened.body.saved.paths, selection.paths);
  });
});

test("08: a fixed release base survives reload and omitting base restores automatic selection", async (t) => {
  const fixture = project(t);
  await selectionClient(fixture, async (call) => {
    const selection = { gates: QUALITY, scope: "changed" };
    const stored = () => parseYamlText(fs.readFileSync(fixture.config, "utf8"), ROOT).value.selection;
    assertStatus(await call(SELECTION, { ...selection, base: "release" }), 200);
    assert.equal(stored().base, "release");
    const fixed = await call(CHOOSE);
    assertStatus(fixed, 200);
    assert.equal(fixed.body.saved.scope, "changed");
    assert.equal(fixed.body.saved.base, "release");

    assertStatus(await call(SELECTION, selection), 200);
    assert.equal(Object.hasOwn(stored(), "base"), false);
    const automatic = await call(CHOOSE);
    assertStatus(automatic, 200);
    assert.equal(automatic.body.saved.scope, "changed");
    assert.equal(automatic.body.saved.base, null);
  });
});

test("08: two editors saving the displayed revision get one write and one revision conflict", async (t) => {
  const fixture = project(t);
  await selectionClient(fixture, async (call) => {
    const firstView = await call(CHOOSE);
    const secondView = await call(CHOOSE);
    assertStatus(firstView, 200);
    assertStatus(secondView, 200);
    const expectedRevision = firstView.body.saved.revision;
    assert.equal(expectedRevision, readRevision(fixture.config).hash);
    assert.equal(secondView.body.saved.revision, expectedRevision);

    assertStatus(await call(SELECTION, { gates: QUALITY, scope: "paths", paths: ["api"], expectedRevision }), 200);
    const first = readRevision(fixture.config);
    assert.notEqual(first.hash, expectedRevision);
    const stale = await call(SELECTION, { gates: QUALITY, scope: "paths", paths: ["web"], expectedRevision });
    assertStatus(stale, 409);
    assert.equal(stale.body.code, "REVISION_CONFLICT");
    assert.equal(stale.body.currentRevision, first.hash);
    assert.match(stale.body.message ?? stale.body.error?.message, /jgates\.yml/);
    assert.equal(readRevision(fixture.config).text, first.text);
    const reopened = await call(CHOOSE);
    assertStatus(reopened, 200);
    assert.deepEqual(reopened.body.saved.paths, ["api"]);
    assert.equal(reopened.body.saved.revision, first.hash);
  });
});

test("09: the chooser and flagless JSON plan resolve the same saved api target", async (t) => {
  const fixture = project(t);
  await selectionClient(fixture, async (call) => {
    assertStatus(await call(SELECTION, { gates: QUALITY, scope: "paths", paths: ["api"] }), 200);
    const choose = await call(CHOOSE);
    assertStatus(choose, 200);
    assert.equal(choose.body.saved.scope, "paths");
    assert.deepEqual(choose.body.saved.paths, ["api"]);
    const planned = jsonPlan(fixture);
    assert.equal(planned.scope.requested, choose.body.saved.scope);
    assert.deepEqual(planned.scope.paths, choose.body.saved.paths);
    assert.equal(planned.scope.origin?.from, "saved");
    assert.equal(planned.scope.origin.file, ROOT);
    assert.equal(planned.selection.request.scope, "paths");
    assert.deepEqual(planned.selection.request.paths, ["api"]);
  });
});

test("09: the terminal plan prints the effective api target and its saved origin", (t) => {
  const out = plan(project(t, PATH_DEFAULT));
  assert.match(out, /^(?=[^\r\n]*\bapi\b)(?=[^\r\n]*\b(?:paths|directory|folder)\b)(?=[^\r\n]*(?:\bsaved\b|jgates\.yml))[^\r\n]+$/im);
});

test("09: explicit full scope overrides the saved target and clears its folders", (t) => {
  const { scope } = jsonPlan(project(t, PATH_DEFAULT), "--scope", "full");
  assert.equal(scope.requested, "full");
  assert.deepEqual(scope.paths, []);
  assert.equal(scope.origin?.from, "call");
});

test("09: a path flag alone replaces the saved folders", (t) => {
  const { scope } = jsonPlan(project(t, PATH_DEFAULT), "--path", "web");
  assert.equal(scope.requested, "paths");
  assert.deepEqual(scope.paths, ["web"]);
  assert.equal(scope.origin?.from, "call");
});

test("09: an external policy ignores saved targets", (t) => {
  const fixture = project(t, PATH_DEFAULT);
  const configDir = path.join(fixture.dir, "policy");
  fs.mkdirSync(configDir);
  fs.writeFileSync(path.join(configDir, ROOT), CONFIG + "  scope: paths\n  paths: [web]\n");
  const result = buildPlan(fixture.workspace, { configDir, home: fixture.home, version: "0.0.0" });
  assert.ok(result.ok, JSON.stringify(result.error));
  assert.equal(result.plan.scope.requested, "full");
  assert.deepEqual(result.plan.scope.paths, []);
  assert.equal(result.plan.scope.origin?.from, "builtin");
});

test("09: without a saved target a flagless plan keeps the built-in full scope", (t) => {
  const { scope } = jsonPlan(project(t));
  assert.equal(scope.requested, "full");
  assert.deepEqual(scope.paths, []);
  assert.equal(scope.origin?.from, "builtin");
});
