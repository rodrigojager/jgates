import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { EXIT_USAGE } from "../dist/cli/output.js";
import { registerWorkspace } from "../dist/core/home/index.js";
import { buildPlan } from "../dist/core/plan/index.js";
import { addConnection, setProvider } from "../dist/core/providers/index.js";
import { executeRun } from "../dist/core/run/index.js";
import { buildGatePlan, executeSequence, EXIT_INCOMPLETE, EXIT_NOT_READY, listSequences } from "../dist/core/sequence/index.js";
import { getLocale, setLocale } from "../dist/i18n/index.js";
import { startServer } from "../dist/server/index.js";

const MAIN = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
const BOTH = ["quality", "semantic"];
const HASH = /^sha256:[0-9a-f]{64}$/;
const CONNECTION = "audit-b8";
const KEY_ENV = "JGATES_AUDIT_B8_FIXTURE_KEY";

function fixture(t, { template = null, late = null } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-b8-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const project = path.join(root, "project");
  const home = path.join(root, "home");
  const put = (file, text) => {
    const location = path.join(project, file);
    fs.mkdirSync(path.dirname(location), { recursive: true });
    fs.writeFileSync(location, text);
  };
  const image = path.join(root, "image.json");
  fs.writeFileSync(image, JSON.stringify({ jgatesVersion: VERSION, tools: { jscpd: "3.5.0" } }));
  const settings = {
    JGATES_HOME: home,
    SEMANTIC_GATE_HOME: path.join(root, "preferences"),
    JGATES_CONTAINER_RUNTIME: path.join(root, "no-engine"),
    JGATES_IMAGE_JSON: image,
    JGATES_LOCALE: "en",
    JGATES_NO_CACHE: "1",
    JGATES_POLICY_DIR: "",
    JGATES_POLICY_SHA256: "",
    JGATES_JSCPD: "",
    NO_COLOR: "1",
    [KEY_ENV]: "synthetic-test-value",
  };
  const original = Object.entries(settings).map(([key, value]) => {
    const previous = process.env[key];
    process.env[key] = value;
    return [key, previous];
  });
  const locale = getLocale();
  setLocale("en");
  t.after(() => {
    for (const [key, previous] of original) {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
    setLocale(locale);
  });
  put("jgates.yml", [
    "schemaVersion: 1",
    "selection: { profile: audit }",
    "templates:",
    "  - id: audit",
    "    source: .jgates/templates/audit.yml",
    "    activation: always",
    ...(template ? ["  - id: go-only", "    source: .jgates/templates/go.yml", "    activation: " + template] : []),
    "extensions:",
    "  semantic-gate:",
    "    provider: " + CONNECTION,
    "",
  ].join("\n"));
  if (late === "required") {
    put(".jgates/tools.yml", "schemaVersion: 1\ntools:\n  jscpd: { adapter: jscpd, enabled: true, capabilities: [duplication] }\n");
  }
  put(".jgates/templates/audit.yml", [
    "schemaVersion: 1",
    "id: audit",
    "config:",
    "  tools:",
    "    audit-check:",
    "      adapter: generic-command",
    "      enabled: true",
    "      capabilities: [lint]",
    "      command: " + JSON.stringify(process.execPath),
    "      args: " + JSON.stringify(["-e", "require('node:fs').writeFileSync(process.argv[1] + '/evidence.json', '{\"ok\":true}')", "{outputDir}"]),
    "      config:",
    "        effects: { readsCode: true, writesOutputs: true, mayChangeCode: false, executesProjectCode: false, usesNetwork: false }",
    "        evidence: { kind: json-file, file: evidence.json, schema: evidence.schema.json }",
    ...(late === "optional" ? ["    jscpd: { adapter: jscpd, enabled: true, capabilities: [duplication] }"] : []),
    "",
  ].join("\n"));
  put(".jgates/profiles.yml", [
    "schemaVersion: 1",
    "profiles:",
    "  audit:",
    "    label: Audit",
    "    checks:",
    '      "capability:lint": { enabled: true }',
    ...(late === "required" ? ['      "tool:jscpd": { enabled: true }'] : []),
    "",
  ].join("\n"));
  if (template) put(".jgates/templates/go.yml", "schemaVersion: 1\nid: go-only\nmatch:\n  languages: [go]\n");
  put("evidence.schema.json", JSON.stringify({ type: "object", required: ["ok"], properties: { ok: { const: true } } }));
  put("package.json", JSON.stringify({ name: "audit-b8", version: "1.0.0", private: true }));
  put("app.js", "exports.value = 42;\n");
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "fixture"]]) {
    const result = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: project, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  addConnection(CONNECTION, { baseUrl: "https://provider.example.test/v1", model: "reviewed-model", apiKeyEnv: KEY_ENV });
  return { root, project, home, changeModel: () => setProvider(CONNECTION, { model: "new-model" }) };
}

async function withApi(f, check) {
  const workspace = registerWorkspace(f.project, { home: f.home });
  const server = await startServer({ projectDir: f.project, workspace, home: f.home, version: VERSION, port: 0 });
  const call = (method, endpoint, body) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = { "x-jgates-control": server.context.controlToken };
    if (data !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(data);
    }
    const request = http.request({ host: "127.0.0.1", port: server.context.port, path: endpoint, method, headers, agent: false }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => {
        try {
          resolve({ status: response.statusCode, body: JSON.parse(text), text });
        } catch (error) {
          reject(new Error(text, { cause: error }));
        }
      });
    });
    request.on("error", reject);
    request.end(data);
  });
  try {
    return await check(call, workspace);
  } finally {
    await server.close();
  }
}

function qualityPlan(f) {
  const result = buildPlan(f.project, { scope: "full", home: f.home, version: VERSION, compare: false });
  assert.equal(result.ok, true, JSON.stringify(result.error ?? result.errors));
  return result.plan;
}

function combinedPlan(f) {
  const plan = buildGatePlan({ workspacePath: f.project, home: f.home, version: VERSION, gates: BOTH, quality: { scope: "full" } });
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
  assert.match(plan.semanticSettingsHash, HASH);
  return plan;
}

function runSequence(f, plan, reviewedHash, runQuality) {
  return executeSequence({
    workspacePath: f.project,
    home: f.home,
    version: VERSION,
    plan,
    request: {
      quality: { source: "built", profile: null, scope: "full", paths: [], base: null, head: null, skip: [], only: [], templates: [] },
      semantic: { purpose: null, rigor: null, scope: plan.semanticRequest.scope, settingsHash: reviewedHash },
      manualAdvance: true,
      reuseQuality: false,
    },
    runQuality,
  });
}

test("12: the API refuses a stale Semantic review with an unchanged Quality plan", async (t) => {
  const f = fixture(t);
  await withApi(f, async (call, workspace) => {
    const selection = { scope: "full", gates: BOTH };
    const reviewed = await call("POST", "/api/sequence/plan", selection);
    assert.equal(reviewed.status, 200, reviewed.text);
    assert.equal(reviewed.body.plan.ready, true, reviewed.text);
    const { quality: { planHash }, semanticSettingsHash } = reviewed.body.plan;
    assert.match(semanticSettingsHash, HASH);
    f.changeModel();
    const current = await call("POST", "/api/sequence/plan", selection);
    assert.equal(current.status, 200, current.text);
    assert.equal(current.body.plan.ready, true, current.text);
    assert.equal(current.body.plan.quality.planHash, planHash);
    assert.notEqual(current.body.plan.semanticSettingsHash, semanticSettingsHash);
    const started = await call("POST", "/api/sequences", { ...selection, planHash, semanticSettingsHash });
    assert.equal(started.status, 409, started.text);
    assert.equal(started.body.code, "PLAN_CHANGED");
    assert.equal(started.body.changed, "semantic");
    assert.match(started.body.message, /semantic|ai review/i);
    assert.match([started.body.message, started.body.fix].join(" "), /review.*again|fresh preview/i);
    assert.deepEqual(listSequences(f.home, workspace.id), []);
  });
});

test("12: the sequence child stops at preflight before either gate when the reviewed settings differ", async (t) => {
  const f = fixture(t);
  const reviewedHash = combinedPlan(f).semanticSettingsHash;
  f.changeModel();
  const current = combinedPlan(f);
  assert.notEqual(current.semanticSettingsHash, reviewedHash);
  let qualityStarts = 0;
  const result = await runSequence(f, current, reviewedHash, async () => {
    qualityStarts++;
    return { error: { code: "TEST_QUALITY_STARTED", message: "Quality started with stale settings.", exitCode: 1 } };
  });
  assert.equal(qualityStarts, 0);
  assert.equal(result.exitCode, EXIT_NOT_READY);
  assert.equal(result.record.status, "stopped");
  assert.equal(result.record.reason.code, "SEMANTIC_SETTINGS_CHANGED");
  assert.match(result.record.reason.message, /Semantic settings changed.*review the plan again/i);
  assert.equal(result.details.preflight.length, 1);
  assert.equal(result.details.preflight[0].code, "SEMANTIC_SETTINGS_CHANGED");
  assert.deepEqual(result.record.runs, []);
});

for (const changeDuringQuality of [false, true]) {
  const description = changeDuringQuality ? "pauses at transition if Semantic settings change during Quality" : "starts Quality and reaches the manual advance when settings are unchanged";
  test("12: a reviewed sequence " + description, async (t) => {
    const f = fixture(t);
    const plan = combinedPlan(f);
    let qualityStarts = 0;
    const outcome = await runSequence(f, plan, plan.semanticSettingsHash, async ({ plan: quality }) => {
      qualityStarts++;
      const run = await executeRun({
        workspacePath: f.project,
        home: f.home,
        version: VERSION,
        adapter: "audit-check",
        options: {},
        cache: false,
        waivers: [],
        runFiles: { "plan.json": JSON.stringify(quality) },
        execute: async () => ({
          stages: [{ id: "audit-check", state: "completed", blockingViolations: 0 }],
          requirements: [{ id: "audit-check", required: true }],
          disabled: [], findings: [], logs: [], outputs: [],
        }),
      });
      assert.equal(run.decision, "passed");
      assert.equal(run.complete, true);
      if (changeDuringQuality) f.changeModel();
      return run;
    });
    assert.equal(qualityStarts, 1);
    assert.equal(outcome.exitCode, EXIT_INCOMPLETE);
    assert.equal(outcome.record.status, changeDuringQuality ? "paused" : "awaiting-advancement");
    assert.equal(outcome.record.reason.code, changeDuringQuality ? "SEMANTIC_SETTINGS_CHANGED" : "AWAITING_ADVANCE");
    assert.match(outcome.record.reason.message, changeDuringQuality ? /Semantic settings changed/i : /advance/i);
    assert.equal(outcome.details.assessment.approved, !changeDuringQuality);
    assert.deepEqual(outcome.record.runs, [{ gate: "quality", runId: outcome.quality.runId }]);
    assert.equal(outcome.semantic, null);
  });
}

test("13: the planner marks a forced incompatible template as a hard stop", (t) => {
  const plan = qualityPlan(fixture(t, { template: "always" }));
  assert.equal(plan.incompatibilities.length, 1);
  const [incompatibility] = plan.incompatibilities;
  assert.equal(incompatibility.template, "go-only");
  assert.equal(incompatibility.activation, "ALWAYS");
  assert.match(incompatibility.message, /go-only/);
  assert.equal(plan.approvable, false);
  const blockers = plan.blockers.filter((blocker) => blocker.code === "TEMPLATE_INCOMPATIBLE");
  assert.equal(blockers.length, 1);
  assert.equal(blockers[0].message, incompatibility.message);
});

test("13: POST /api/runs refuses the reviewed plan with the incompatible-template reason", async (t) => {
  const f = fixture(t, { template: "always" });
  await withApi(f, async (call) => {
    const prepared = await call("POST", "/api/plans", { scope: "full" });
    assert.equal(prepared.status, 201, prepared.text);
    const started = await call("POST", "/api/runs", { planHash: prepared.body.planHash });
    assert.equal(started.status, 422, started.text);
    assert.equal(started.body.code, "PLAN_NOT_APPROVABLE");
    assert.match(started.body.message, /go-only/);
    assert.deepEqual(started.body.blockers.map((blocker) => blocker.code), ["TEMPLATE_INCOMPATIBLE"]);
    assert.equal(started.body.blockers[0].message, prepared.body.plan.incompatibilities[0].message);
  });
});

test("13: jgates run exits with EXIT_USAGE before executing the API-reviewed incompatible plan", async (t) => {
  const f = fixture(t, { template: "always" });
  const plan = await withApi(f, async (call) => {
    const prepared = await call("POST", "/api/plans", { scope: "full" });
    assert.equal(prepared.status, 201, prepared.text);
    return prepared.body.plan;
  });
  const file = path.join(f.root, "reviewed-plan.json");
  fs.writeFileSync(file, JSON.stringify(plan));
  const run = spawnSync(process.execPath, [MAIN, "run", "--gates", "quality", "--plan", file, "--json", "--no-interactive"], { cwd: f.project, encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, EXIT_USAGE, run.stdout + run.stderr);
  const body = JSON.parse(run.stdout);
  assert.equal(body.code, "PLAN_NOT_APPROVABLE");
  assert.equal(body.executed, false);
  assert.match(body.message, /go-only/);
  assert.deepEqual(body.blockers.map((blocker) => blocker.code), ["TEMPLATE_INCOMPATIBLE"]);
  assert.equal(body.blockers[0].message, plan.incompatibilities[0].message);
});

test("13: a required project tool with an unsupported version is a hard stop", (t) => {
  const plan = qualityPlan(fixture(t, { late: "required" }));
  const late = plan.groups.willRun.find((item) => item.tool === "jscpd");
  assert.ok(late);
  assert.equal(late.requirement, "required");
  assert.equal(late.availability.code, "VERSION_OUT_OF_RANGE");
  assert.ok(late.includedBy.some((entry) => entry.kind === "project"));
  assert.equal(plan.approvable, false);
  const blocker = plan.blockers.find((entry) => entry.code === "VERSION_OUT_OF_RANGE" && entry.items.includes(late.id));
  assert.ok(blocker);
  assert.match(blocker.message, /jscpd/i);
  assert.match(blocker.message, /3\.5\.0/);
});

for (const [description, options] of [
  ["an incompatible template that is not forced", { template: "manual" }],
  ["an unavailable late tool that the project does not require", { late: "optional" }],
]) {
  test("13: the API still starts with " + description, async (t) => {
    const f = fixture(t, options);
    await withApi(f, async (call) => {
      const prepared = await call("POST", "/api/plans", { scope: "full" });
      assert.equal(prepared.status, 201, prepared.text);
      const { plan, planHash } = prepared.body;
      assert.equal(plan.approvable, true, JSON.stringify(plan.blockers));
      if (options.template) {
        assert.deepEqual(plan.incompatibilities, []);
        assert.ok(plan.templates.inactive.some((template) => template.id === "go-only"));
      } else {
        const late = plan.groups.willRun.find((item) => item.tool === "jscpd");
        assert.equal(late?.availability.code, "VERSION_OUT_OF_RANGE");
        assert.ok(plan.warnings.some((warning) => warning.code === "TOOL_UNAVAILABLE" && warning.message === late.availability.reason));
      }
      const started = await call("POST", "/api/runs", { planHash });
      assert.equal(started.status, 202, started.text);
      assert.equal(started.body.run.planHash, planHash);
      const deadline = Date.now() + 120_000;
      let job = started.body.run;
      while (job.state === "running" && Date.now() < deadline) {
        await delay(50);
        const current = await call("GET", "/api/runs/" + started.body.run.id);
        assert.equal(current.status, 200, current.text);
        job = current.body.run;
      }
      assert.equal(job.state, "finished", JSON.stringify(job));
      if (options.late) {
        assert.equal(job.decision, "incomplete");
        const late = plan.groups.willRun.find((item) => item.tool === "jscpd");
        const stage = job.result.stages.find((item) => item.id === late.id);
        assert.equal(stage?.state, "blocked");
        assert.equal(stage.reason, late.availability.reason);
      }
    });
  });
}
