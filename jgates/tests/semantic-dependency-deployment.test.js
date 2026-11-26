import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { load, setupWorkspace, readJson } from "../../tests/v2/fixtures/semantic-executor/helpers.mjs";

const { buildSemanticPlan, executeSemanticRun, readSemanticRun } = await load("core/semantic/index.js");
const { semanticReportOf } = await load("server/routes/semantic-views.js");
const INPUT = ".jgates/dependency-deployment.json";
const REPORT = "evidence/dependency-deployment/assessment.json";
const FILES = {
  [INPUT]: JSON.stringify({
    schemaVersion: 1,
    advisories: [{ id: "CVE-2021-23337", package: "lodash", version: "4.17.15" }],
    services: [
      { name: "api", recipe: "api/Dockerfile", buildTarget: "production" },
      { name: "worker", recipe: "worker/Dockerfile" },
    ],
  }),
  "package-lock.json": '{ "packages": { "node_modules/lodash": { "version": "4.17.15" } } }\n',
  "api/Dockerfile": "FROM scratch AS production\nCOPY node_modules/lodash /app/lodash\n",
  "worker/Dockerfile": "FROM scratch\nCOPY worker-static /app\n",
};

function assessment(key, service, status, quote) {
  return {
    key, status, reason: `The ${service} production recipe was examined.`,
    evidence: [
      { role: "dependency", path: "package-lock.json", line: 1, quote: FILES["package-lock.json"].trim() },
      { role: "deployment", path: `${service}/Dockerfile`, line: 2, quote },
    ],
  };
}
const api = assessment("A1-S1", "api", "included", "COPY node_modules/lodash /app/lodash");
const worker = assessment("A1-S2", "worker", "excluded", "COPY worker-static /app");

async function run(ws, { scope = null, verification = [api, worker], reads = Object.keys(FILES) } = {}) {
  const requests = [];
  const script = (request) => {
    requests.push(request);
    if (!request.messages.some((m) => m.role === "assistant")) {
      return { toolCalls: reads.map((p) => ({ name: "read_file", arguments: { path: p } })) };
    }
    return {
      text: JSON.stringify({ assessments: request.contextLabel.startsWith("deployment-verification") ? verification : [api, worker] }),
      usage: { inputTokens: 100, outputTokens: 30 },
    };
  };
  const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, scope, methods: ["dependency-deployment"] });
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
  assert.deepEqual(plan.methods.map((m) => m.id), ["dependency-deployment"]);
  const result = await executeSemanticRun({
    workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test", plan,
    cancelPollMs: 50, investigation: { deps: { script } },
  });
  return { plan, result, outcome: result.semanticRun.outcome, requests, report: readJson(path.join(result.runDir, REPORT)) };
}

test("deployment context distinguishes service builds sharing a lockfile at the reviewed commit", async () => {
  const ws = setupWorkspace("dependency-deployment", FILES);
  try {
    const base = ws.git("rev-parse", "HEAD");
    fs.appendFileSync(path.join(ws.dir, "api", "Dockerfile"), "# candidate build\n");
    ws.git("add", "-A");
    ws.git("commit", "-qm", "candidate");
    const commit = ws.git("rev-parse", "HEAD");
    fs.writeFileSync(path.join(ws.dir, "api", "Dockerfile"), "FROM scratch\nCOPY something-else /app\n");
    const { plan, result, outcome, requests, report } = await run(ws, {
      scope: { mode: "incremental", base, target: commit, context: { allow: [INPUT, "package-lock.json", "worker/Dockerfile"] } },
    });
    assert.deepEqual(report.assessments.map((a) => [a.service.name, a.status]), [["api", "included"], ["worker", "excluded"]]);
    assert.equal(report.target.commit, commit);
    assert.deepEqual(report.assessments[0].verification.evidence[1], { role: "deployment", path: "api/Dockerfile", line: 2 });
    const verify = requests.find((r) => r.contextLabel.startsWith("deployment-verification"));
    assert.ok(verify);
    assert.ok(!JSON.stringify(verify.messages).includes(api.reason), "verification starts without the first assessment");
    assert.equal(outcome.investigation.complete, true);
    assert.ok(result.artifacts.outputs.includes(REPORT));
    const view = readSemanticRun(ws.home, plan.workspace.id, result.runId);
    assert.ok(view);
    assert.deepEqual(semanticReportOf(view).dependencyDeployment.assessments.map((a) => a.status), ["included", "excluded"]);
  } finally {
    ws.cleanup();
  }
});

test("missing quoted evidence and disagreeing assessments are explicitly incomplete", async () => {
  const ws = setupWorkspace("dependency-deployment-incomplete", FILES);
  try {
    const { result, outcome, report } = await run(ws, {
      scope: { mode: "selected", subjects: Object.keys(FILES).map((value) => ({ kind: "path", value })) },
      verification: [
        assessment("A1-S1", "api", "included", "COPY invented-path /app/lodash"),
        { ...worker, status: "build-only" },
      ],
    });
    assert.deepEqual(report.assessments.map((a) => a.status), ["unknown", "unknown"]);
    assert.equal(report.assessments[0].verification.status, "unknown");
    assert.match(report.assessments[1].reason, /different conclusions/);
    assert.equal(outcome.investigation.complete, false);
    assert.equal(result.complete, false);
    assert.equal(result.decision, "incomplete");
    assert.match(outcome.investigation.methodIncomplete, /2 of 2/);
  } finally {
    ws.cleanup();
  }
});

test("the deployment plan is unavailable without a readable build recipe", async () => {
  const ws = setupWorkspace("dependency-deployment-no-recipe", { [INPUT]: FILES[INPUT] });
  try {
    const plan = buildSemanticPlan({
      workspacePath: ws.dir, home: ws.home, env: ws.env, methods: ["dependency-deployment"],
    });
    assert.equal(plan.methods[0].applicability.code, "DEPENDENCY_DEPLOYMENT_NO_RECIPE");
    const result = await executeSemanticRun({
      workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test", plan,
      cancelPollMs: 50, investigation: { deps: { script: () => assert.fail("the method must not send an inference request") } },
    });
    assert.equal(result.semanticRun.outcome.state, "unavailable");
    assert.equal(result.semanticRun.outcome.code, "METHOD_NOT_APPLICABLE");
    assert.equal(result.semanticRun.outcome.calls, 0);
  } finally {
    ws.cleanup();
  }
});
