import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { getLocale, setLocale } from "../dist/i18n/index.js";
import { planInit, writeInit } from "../dist/core/init/index.js";
import { buildPlan } from "../dist/core/plan/index.js";
import { executeRun } from "../dist/core/run/index.js";
import { planDisabled, planSteps } from "../dist/core/run/plan-run.js";
import { forgetRunServices, runServices } from "../dist/core/runner/cancel.js";
import { servicesNetworkName } from "../dist/core/services/config.js";
import { createServicesRun } from "../dist/core/services/run.js";
import { planServices } from "../dist/core/services/plan.js";

const fakeDocker = fileURLToPath(new URL("./docker/fake-docker.cjs", import.meta.url));
const version = "test";
const workspace = "ws_0123456789abcdef";
const composeName = "compose.yaml";
const config = `services:
  compose: [${composeName}]
  timeoutSeconds: 30
`;
const target = "  target: { service: api, port: 8080, health: /ready }\n";
const stack = `services:
  api:
    image: example/api:1
    ports: ["8080:8080"]
  worker:
    image: example/worker:1
`;

const previousLocale = getLocale();
test.before(() => setLocale("en"));
test.after(() => setLocale(previousLocale));

function project(t, { compose = stack, health = false, initialize = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-g1-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const projectDir = path.join(dir, "project");
  const runDir = path.join(dir, "run");
  fs.mkdirSync(projectDir);
  fs.writeFileSync(path.join(projectDir, composeName), compose);
  if (!initialize) fs.writeFileSync(path.join(projectDir, "jgates.yml"), `schemaVersion: 2\n${config}${health ? target : ""}`);
  return { dir, projectDir, runDir };
}

// Only the instrumented Compose commands deviate from the shared fake engine.
function fakeEngine(fixture, { slowUp = false, downFailures = 0 } = {}) {
  const runtime = path.join(fixture.dir, "engine.cjs");
  const log = path.join(fixture.dir, "calls.jsonl");
  const resource = path.join(fixture.dir, "compose-resource");
  const env = {
    ...process.env,
    JGATES_HOME: path.join(fixture.dir, "home"),
    JGATES_CONTAINER_RUNTIME: runtime,
    JGATES_IMAGE_JSON: "",
    JGATES_TOOLS_IMAGE: "jgates-tools:dev",
    JGATES_NO_CACHE: "1",
    JGATES_LOCALE: "en",
  };
  fs.writeFileSync(runtime, `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const state = ${JSON.stringify(fixture.dir)};
const resource = ${JSON.stringify(resource)};
const pidFile = path.join(state, "compose-up.pid");
for (const key of Object.keys(process.env)) {
  if (key.startsWith("FAKE_DOCKER_")) delete process.env[key];
}
process.env.FAKE_DOCKER_LOG = ${JSON.stringify(log)};
process.env.FAKE_DOCKER_STATE = state;
process.env.FAKE_DOCKER_LABELS = ${JSON.stringify(JSON.stringify({ "org.jgates.version": version }))};
process.env.FAKE_DOCKER_COMPOSE_UP_EXIT = "0";
process.env.FAKE_DOCKER_COMPOSE_EXIT = "0";
const log = (entry) => fs.appendFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify(entry) + "\\n");

if (${slowUp} && args[0] === "compose" && args.includes("up")) {
  fs.writeFileSync(resource, "partially started");
  fs.writeFileSync(pidFile, String(process.pid));
  log(args);
  // A bounded fallback lets the baseline finish, while recording that abort did not stop it.
  setTimeout(() => {
    fs.writeFileSync(resource, "late resource");
    log(["fixture", "up-completed"]);
  }, 5000);
} else {
  if (args[0] === "compose" && args.includes("down")) {
    if (${slowUp}) {
      let alive = true;
      try {
        process.kill(Number(fs.readFileSync(pidFile, "utf8")), 0);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
        alive = false;
      }
      log(["fixture", alive ? "up-alive-at-down" : "up-exited-before-down"]);
    }
    const countsFile = path.join(state, "down-attempts");
    const attempt = fs.existsSync(countsFile) ? Number(fs.readFileSync(countsFile, "utf8")) + 1 : 1;
    fs.writeFileSync(countsFile, String(attempt));
    if (attempt <= ${downFailures}) {
      process.env.FAKE_DOCKER_COMPOSE_EXIT = "1";
      process.stderr.write("fixture refused compose down\\n");
    } else {
      fs.rmSync(resource, { force: true });
    }
  }
  require(${JSON.stringify(fakeDocker)});
}
`);
  const calls = () => fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
  return { env, calls, resource };
}

function servicePlan(fixture, names = ["api"]) {
  const items = names.map((name) => ({
    id: `check-${name}#dast`,
    tool: `check-${name}`,
    adapter: "zap",
    capabilities: ["dast"],
  }));
  const invocations = names.map((name) => ({
    id: `check-${name}`,
    contract: { target: `http://${name}:8080`, service: { name, port: 8080, path: "" } },
  }));
  return { projectDir: fixture.projectDir, configDir: fixture.projectDir, items, invocations, governed: false };
}

function servicesRun(t, fixture, engine, input, signal) {
  const runId = `run_${path.basename(fixture.dir)}`;
  const run = createServicesRun({
    ...input,
    plan: { groups: { willRun: input.items }, invocations: input.invocations },
    workspace, runId, runDir: fixture.runDir, version, env: engine.env, signal,
  });
  assert.ok(run, "the plan contains a service consumer");
  t.after(() => forgetRunServices(runId));
  return { run, runId };
}

const option = (args, flag) => args[args.indexOf(flag) + 1];
const composeCalls = (engine, command) => engine.calls().filter((args) => args[0] === "compose" && args.includes(command));

test("29: a service only on a named network is also on the default network in the override", async (t) => {
  const compose = stack.replace('    ports: ["8080:8080"]', '    ports: ["8080:8080"]\n    networks: [backend]')
    + "networks:\n  backend: {}\n";
  const fixture = project(t, { compose, health: true });
  const engine = fakeEngine(fixture);
  const { run } = servicesRun(t, fixture, engine, servicePlan(fixture));

  try {
    assert.equal((await run.phase.run()).details.status, "ready");
    const [up] = composeCalls(engine, "up");
    const files = up.filter((_, index) => up[index - 1] === "-f");
    assert.equal(files.length, 2);
    const original = parseDocument(fs.readFileSync(files[0], "utf8"));
    const override = parseDocument(fs.readFileSync(files[1], "utf8"));
    assert.deepEqual(override.errors, []);
    assert.deepEqual(original.getIn(["services", "api", "networks"], true).toJSON(), ["backend"]);
    assert.equal(override.hasIn(["services", "api", "networks", "backend"]), false, "the override leaves the named network to Compose");
    assert.equal(override.getIn(["services", "api", "ports"], true).tag, "!reset");
    const health = engine.calls().find((args) => args[0] === "run" && args.includes("http://api:8080/ready"));
    assert.ok(health, "the health helper uses the service DNS name");
    assert.equal(option(health, "--network"), servicesNetworkName(run.project));
    assert.equal(run.stepEnvironment("check-api")?.network, option(health, "--network"));
    assert.deepEqual(override.toJS().services.api.networks?.default, {});
  } finally {
    await run.teardown();
  }
});

test("29: a target with network_mode is reported in the plan and blocks only its consumers", async (t) => {
  const compose = stack.replace('    ports: ["8080:8080"]', "    network_mode: host");
  const fixture = project(t, { compose, health: true });
  const engine = fakeEngine(fixture);
  const input = servicePlan(fixture, ["api", "worker"]);
  const { run } = servicesRun(t, fixture, engine, input);
  const plan = planServices(input);
  const warnings = plan.warnings.filter((warning) => warning.code === "SERVICES_NETWORK_UNSUPPORTED");

  try {
    assert.equal((await run.phase.run()).ok, true);
    const [api, worker] = run.gate(input.items.map(({ tool }) => ({ id: tool })));
    assert.deepEqual(plan.services, ["api", "worker"]);
    assert.deepEqual(plan.blockers, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].message, /\bapi\b/i);
    assert.match(warnings[0].message, /\bhost\b/i);
    assert.deepEqual(api.preflight(), [{ code: "SERVICES_NOT_READY", message: warnings[0].message }]);
    assert.deepEqual(worker.preflight(), []);
    const [up] = composeCalls(engine, "up");
    const overrideFile = up.filter((_, index) => up[index - 1] === "-f").at(-1);
    const override = parseDocument(fs.readFileSync(overrideFile, "utf8")).toJS();
    assert.equal(override.services.api.networks, undefined);
    assert.equal(run.stepEnvironment("check-api"), null);
    assert.equal(run.stepEnvironment("check-worker")?.network, servicesNetworkName(run.project));
    assert.equal(engine.calls().some((args) => args[0] === "run" && args.includes("http://api:8080/ready")), false);
  } finally {
    await run.teardown();
  }
});

test("30: cancelling a slow up stops the compose client before down runs", async (t) => {
  const fixture = project(t);
  const engine = fakeEngine(fixture, { slowUp: true });
  const controller = new AbortController();
  const { run } = servicesRun(t, fixture, engine, servicePlan(fixture), controller.signal);
  const startup = run.phase.run();
  let outcome;
  try {
    const deadline = Date.now() + 10_000;
    while (composeCalls(engine, "up").length === 0 && Date.now() < deadline) await delay(20);
    assert.equal(composeCalls(engine, "up").length, 1, "startup was in flight before abort");
  } finally {
    controller.abort("user cancelled");
    [outcome] = await Promise.all([startup, run.teardown()]);
  }
  assert.equal(outcome.details.status, "cancelled");

  const calls = engine.calls();
  const up = calls.findIndex((args) => args[0] === "compose" && args.includes("up"));
  const down = calls.findIndex((args) => args[0] === "compose" && args.includes("down"));
  const exited = calls.findIndex((args) => args[0] === "fixture" && args[1] === "up-exited-before-down");
  assert.ok(down > up && exited > up && exited < down, JSON.stringify(calls));
  assert.equal(calls.some((args) => args[0] === "fixture" && args[1] === "up-completed"), false);
  assert.equal(option(calls[down], "--project-name"), run.project);
  assert.equal(fs.existsSync(engine.resource), false, "teardown removed the partially started resource");
});

const downError = /stopping the compose services failed|fixture refused compose down/;

test("31: a failed down stays pending and is retried", async (t) => {
  const fixture = project(t);
  const engine = fakeEngine(fixture, { downFailures: 1 });
  const { run, runId } = servicesRun(t, fixture, engine, servicePlan(fixture));

  assert.equal((await run.phase.run()).details.status, "ready");
  const registered = runServices(runId);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].project, run.project);
  const failed = await run.teardown();
  assert.equal(run.status(), "teardown-failed");
  assert.deepEqual(runServices(runId), registered);
  assert.equal(failed.ok, false);
  assert.match(failed.error, downError);
  assert.equal(composeCalls(engine, "down").length, 1);

  assert.deepEqual(await run.teardown(), { ok: true });
  assert.deepEqual(runServices(runId), []);
  assert.deepEqual(await run.teardown(), { ok: true });
  const attempts = composeCalls(engine, "down");
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1], attempts[0], "retry uses the original project and Compose files");
  assert.deepEqual(attempts[1].slice(-5), ["down", "--volumes", "--remove-orphans", "--timeout", "10"]);
});

async function runIntegration(t, downFailures) {
  const fixture = project(t, { initialize: true });
  const { projectDir } = fixture;
  const engine = fakeEngine(fixture, { downFailures });
  const templates = path.join(projectDir, ".jgates", "templates");
  fs.mkdirSync(templates, { recursive: true });
  fs.writeFileSync(path.join(projectDir, "check.js"), "process.exit(0);\n");
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: projectDir }).status, 0);
  writeInit(projectDir, planInit(projectDir, "minimal"));
  fs.writeFileSync(path.join(templates, "integ.yml"), `schemaVersion: 1
id: integ
extends: [builtin:base]
config:
  tools:
    integ:
      adapter: generic-command
      enabled: true
      capabilities: [integration]
      command: ${JSON.stringify(process.execPath)}
      args: ["{workspace}/check.js"]
      config:
        effects: { readsCode: true, writesOutputs: false, mayChangeCode: false, executesProjectCode: true, usesNetwork: false }
        evidence: { kind: exit-code }
`);
  fs.appendFileSync(path.join(projectDir, "jgates.yml"), `  - id: integ
    source: .jgates/templates/integ.yml
    activation: always
${config}`);
  assert.equal(spawnSync("git", ["add", "-A"], { cwd: projectDir }).status, 0);
  const home = engine.env.JGATES_HOME;
  const built = buildPlan(projectDir, { only: ["tool:integ"], env: engine.env, home, compare: false, version });
  assert.equal(built.ok, true, JSON.stringify(built.errors ?? built.error));
  const plan = built.plan;
  const events = [];
  const result = await executeRun({
    workspacePath: projectDir,
    home,
    version,
    adapter: "quality-bridge",
    options: { planHash: plan.planHash, planSource: "built", profile: "minimal", scope: "full" },
    plan,
    steps: (context) => planSteps(context, plan),
    disabled: planDisabled(plan),
    env: engine.env,
    cache: false,
    onEvent: (event) => events.push(event),
  });
  t.after(() => forgetRunServices(result.runId));
  const persisted = JSON.parse(fs.readFileSync(path.join(result.runDir, "result.json"), "utf8"));
  assert.deepEqual(result.stages.filter((stage) => stage.execution?.step === "integ").map((stage) => stage.state), ["completed"]);
  const finished = events.filter((event) => event.type === "phase-finished" && event.data.phase === "services-down");
  assert.equal(finished.length, 1);
  return { result, persisted, event: finished[0].data, attempts: composeCalls(engine, "down") };
}

test("31: the run result records a teardown that failed twice", async (t) => {
  const good = await runIntegration(t, 0);
  assert.equal(good.attempts.length, 1);
  assert.equal(good.event.status, "succeeded");
  assert.equal("servicesCleanup" in good.result, false);
  assert.equal("servicesCleanup" in good.persisted, false);
  assert.deepEqual(runServices(good.result.runId), []);

  const bad = await runIntegration(t, 2);
  assert.equal(bad.attempts.length, 2);
  assert.deepEqual(bad.attempts[1], bad.attempts[0]);
  assert.equal(bad.event.status, "failed");
  const projectName = option(bad.attempts[0], "--project-name");
  const files = bad.attempts[0].filter((_, index) => bad.attempts[0][index - 1] === "-f");
  assert.equal(files.length, 2);
  const cleanup = bad.result.servicesCleanup;
  assert.match(cleanup?.error ?? "", downError);
  assert.deepEqual(cleanup, { project: projectName, files, error: cleanup.error });
  assert.deepEqual(bad.persisted.servicesCleanup, cleanup);
  assert.equal(bad.event.error ?? bad.event.reason ?? bad.event.details?.error, cleanup.error);
  assert.deepEqual(runServices(bad.result.runId).map(({ project, files }) => ({ project, files })), [
    { project: projectName, files },
  ]);
  assert.equal(bad.result.decision, good.result.decision);
  assert.equal(bad.result.complete, good.result.complete);
  assert.equal(bad.result.exitCode, good.result.exitCode);
});
