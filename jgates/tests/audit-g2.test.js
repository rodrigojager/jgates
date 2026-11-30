import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readVersion } from "../dist/cli/version.js";
import * as runner from "../dist/core/runner/index.js";
import { planInit, writeInit } from "../dist/core/init/index.js";
import { buildPlan } from "../dist/core/plan/index.js";
import { executeRun } from "../dist/core/run/index.js";
import { resultSummary } from "../dist/core/results/render.js";
import { routes as executionRoutes } from "../dist/server/routes/execution.js";
import { setLocale } from "../dist/i18n/index.js";

setLocale("en");

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeTool = path.join(here, "fixtures", "executables", "fake-tool.cjs");
const fakeDocker = path.join(here, "docker", "fake-docker.cjs");
const main = path.resolve(here, "../dist/cli/main.js");
const version = readVersion();
const mib = 1024 * 1024;

function sandbox(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-g2-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const workspace = path.join(dir, "workspace");
  const home = path.join(dir, "home");
  fs.mkdirSync(workspace);
  fs.mkdirSync(home);
  const env = {
    ...process.env,
    JGATES_HOME: home,
    JGATES_NO_CACHE: "1",
    JGATES_LOCALE: "en",
    JGATES_CONTAINER_RUNTIME: fakeDocker,
    JGATES_IMAGE_JSON: path.resolve(here, "../release/image-tools.json"),
    JGATES_KILL_GRACE_MS: "100",
    JGATES_MAX_LOG_BYTES: String(2 * mib),
  };
  return { dir, workspace, home, env };
}

function writeProject(s, rootSettings = "") {
  fs.writeFileSync(path.join(s.workspace, "sample.txt"), "checked text\n");
  writeInit(s.workspace, planInit(s.workspace, "minimal"));
  fs.writeFileSync(path.join(s.workspace, ".jgates", "tools.yml"),
    "schemaVersion: 1\ntools:\n  file-size:\n    adapter: file-size\n    capabilities: [file-size]\n    maxLines: 20\n");
  fs.appendFileSync(path.join(s.workspace, "jgates.yml"), rootSettings);
}

function planFor(s, only = ["tool:file-size"]) {
  const built = buildPlan(s.workspace, { only, scope: "full", env: s.env, home: s.home, compare: false, version });
  assert.equal(built.ok, true, JSON.stringify(built.errors ?? built.error));
  return built.plan;
}

function output(id, state) {
  return {
    stages: [{ id, state, ...(state === "completed" ? { interpreted: true, blockingViolations: 0 } : {}) }],
    requirements: [{ id, required: true }],
    disabled: [],
    findings: [],
    logs: [],
    outputs: [],
  };
}

function step(id, run) {
  return { id, skeleton: () => output(id, "pending"), run };
}

function runWithBudgets(t, overrides, steps, options = {}) {
  const s = sandbox(t);
  writeProject(s);
  const limits = { totalSeconds: null, memoryMegabytes: null, processes: null, logMegabytes: null, ...overrides };
  return executeRun({
    workspacePath: s.workspace, home: s.home, env: s.env, version, adapter: "fake", options: {},
    plan: { ...planFor(s), budgets: { ...limits, unbounded: [] } },
    phases: () => [],
    steps,
    summarize: resultSummary,
    ...options,
  });
}

function deadlineSteps(started) {
  return ({ workspacePath }) => ["slow", "following"].map((id) => step(id, async () => {
    started.push(id);
    const args = id === "slow"
      ? ["-e", "setTimeout(() => require(process.argv[1]), 1400)", fakeTool, "--fake-mode", "clean"]
      : [fakeTool, "--fake-mode", "clean"];
    const processResult = await runner.runSpec({ executable: process.execPath, args, cwd: workspacePath, timeoutMs: 5000 });
    return output(id, processResult.exitCode === 0 ? "completed" : "error");
  }));
}

test("32: totalSeconds stops the running step as timeout and blocks the rest with cause budget", async (t) => {
  const started = [];
  const result = await runWithBudgets(t, { totalSeconds: 1 }, deadlineSteps(started));
  assert.deepEqual(started, ["slow"]);
  assert.equal(result.decision, "incomplete");
  assert.equal(result.exitCode, 2);
  assert.equal(result.complete, false);
  assert.equal(result.stopped.cause, "budget");
  assert.equal(result.stopped.stepId, "slow");
  assert.equal(result.budgets.totalExceeded, true);
  assert.equal(result.budgets.limits.totalSeconds, 1);
  const [running, later] = result.stages;
  assert.equal(running.id, "slow");
  assert.equal(running.state, "timeout");
  assert.equal(running.execution.reasonCode, "RUN_BUDGET_EXCEEDED");
  assert.match(running.reason, /^(?=.*\bbudget\b)(?=.*\b1\b)/i);
  assert.equal(later.id, "following");
  assert.equal(later.state, "blocked");
  assert.equal(later.execution.notRun.cause, "budget");
  assert.match(later.reason, /^(?=.*\bbudget\b)(?=.*\b1\b)/i);
  assert.match(result.summary, /budget/i);
});

test("32: the same steps complete when there is no run deadline", async (t) => {
  const started = [];
  const result = await runWithBudgets(t, {}, deadlineSteps(started));
  assert.deepEqual(started, ["slow", "following"]);
  assert.deepEqual(result.stages.map((stage) => stage.state), ["completed", "completed"]);
  assert.equal(result.decision, "passed");
  assert.equal(result.exitCode, 0);
});

test("32: a user cancel during a deadline run stays cancelled", async (t) => {
  const controller = new AbortController();
  const started = [];
  const result = await runWithBudgets(t, { totalSeconds: 20 }, deadlineSteps(started), {
    signal: controller.signal,
    onEvent: (event) => {
      if (event.type === "process-started") setImmediate(() => controller.abort());
    },
  });
  assert.deepEqual(started, ["slow"]);
  assert.equal(result.decision, "cancelled");
  assert.equal(result.exitCode, 130);
  assert.deepEqual(result.stages.map((stage) => stage.state), ["cancelled", "cancelled"]);
  assert.notEqual(result.stages[0].execution.reasonCode, "RUN_BUDGET_EXCEEDED");
  assert.notEqual(result.stopped?.cause, "budget");
  assert.notEqual(result.budgets?.totalExceeded, true);
});

async function stepContainer(t, ceiling, exitCode = 0) {
  const s = sandbox(t);
  const log = path.join(s.dir, "calls.jsonl");
  const env = {
    ...s.env,
    JGATES_IMAGE_JSON: path.join(s.dir, "no-image.json"),
    JGATES_TOOLS_IMAGE: "jgates-tools:dev",
    FAKE_DOCKER_LOG: log,
    FAKE_DOCKER_STATE: s.dir,
    FAKE_DOCKER_LABELS: JSON.stringify({ "org.jgates.version": version }),
    FAKE_DOCKER_EXIT: String(exitCode),
  };
  const runnerOptions = {
    parentEnv: env,
    envAllowlist: [...runner.DEFAULT_ENV_ALLOWLIST, "FAKE_DOCKER_LOG", "FAKE_DOCKER_STATE", "FAKE_DOCKER_LABELS", "FAKE_DOCKER_EXIT"],
  };
  const launcher = runner.createStepLauncher({
    workspaceId: "ws_0123456789abcdef", runId: "run-g2", runDir: s.dir, projectDir: s.workspace,
    version, env, engine: { runtime: fakeDocker, runnerOptions },
  });
  assert.ok(launcher);
  const result = await runner.executeSteps([step("container-check", async () => {
    const processResult = await runner.runSpec({ executable: "mytool", args: [], cwd: s.workspace }, runnerOptions);
    return output("container-check", processResult.exitCode === 0 ? "completed" : "error");
  })], { launcher, ceiling });
  const runs = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    .filter(([command]) => command === "run");
  assert.equal(runs.length, 1);
  return { args: runs[0], stage: result.reports[0].output.stages[0] };
}

function assertContainerLimits(args, memory, pids) {
  for (const [flag, value] of [["--memory", memory], ["--memory-swap", memory], ["--pids-limit", pids]]) {
    const index = args.indexOf(flag);
    assert.ok(index > 0, flag);
    assert.equal(args[index + 1], value, flag);
  }
}

test("32: memoryMegabytes and processes cap the step container's memory and PID limits", async (t) => {
  const { args, stage } = await stepContainer(t, { memoryMb: 64, pids: 16 }, 137);
  assertContainerLimits(args, "64m", "16");
  assert.equal(stage.state, "error");
  assert.equal(stage.execution.reasonCode, "STEP_MEMORY_LIMIT");
  assert.match(stage.reason, /memory limit \(64 MB\)/i);
});

test("32: a step container without a budget keeps the default limits", async (t) => {
  const { args, stage } = await stepContainer(t);
  assertContainerLimits(args, "4096m", "1024");
  assert.equal(stage.state, "completed");
});

test("32: ceilings above the defaults do not raise step container limits", async (t) => {
  const { args, stage } = await stepContainer(t, { memoryMb: 8192, pids: 2048 });
  assertContainerLimits(args, "4096m", "1024");
  assert.equal(stage.state, "completed");
});

test("32: logMegabytes caps cumulative disk output while the adapter receives the whole output", async (t) => {
  const bytesPerStep = 700_000;
  const logs = [];
  const captures = [];
  const result = await runWithBudgets(t, { logMegabytes: 1 }, ({ workspacePath, runDir }) =>
    ["first", "second"].map((id) => step(id, async () => {
      const stderrFile = path.join(runDir, `${id}.stderr.log`);
      logs.push(stderrFile);
      const capture = await runner.runSpec({
        executable: process.execPath, args: [fakeTool, "--fake-mode", `flood:${bytesPerStep}`],
        cwd: workspacePath, stderrFile,
      });
      captures.push(capture);
      return output(id, capture.exitCode === 0 && capture.stdout === "[]\n" ? "completed" : "error");
    })),
  );
  assert.equal(result.decision, "passed");
  assert.equal(captures.length, 2);
  for (const capture of captures) {
    assert.equal(capture.stderrBytes, bytesPerStep);
    assert.equal(Buffer.byteLength(capture.stderr), bytesPerStep);
    assert.equal(capture.truncated, false);
  }
  const [first, second] = logs.map((file) => fs.readFileSync(file, "utf8"));
  const marker = "[jgates] output truncated: the run's log budget of 1 MB was reached";
  assert.ok(first.includes(captures[0].stderr));
  assert.ok(second.includes(marker), "the truncated file explains the run budget");
  const secondPayload = second.slice(second.indexOf("\n---\n") + "\n---\n".length).match(/^x+/)?.[0];
  assert.equal(secondPayload, captures[1].stderr.slice(0, mib - bytesPerStep));
  assert.deepEqual(result.budgets.log, { keptBytes: mib, droppedBytes: 2 * bytesPerStep - mib, reached: true });
  assert.match(result.summary, /output truncated at the 1 MB run log limit/i);
});

test("32: the plan and CLI name the in-process check and Compose service as unbounded", (t) => {
  const s = sandbox(t);
  // Planner probes filter the environment, so give the fake engine its settings in the runtime wrapper.
  const runtime = path.join(s.dir, "docker.cjs");
  fs.writeFileSync(runtime, [
    `process.env.FAKE_DOCKER_STATE = ${JSON.stringify(s.dir)};`,
    `process.env.FAKE_DOCKER_LABELS = ${JSON.stringify(JSON.stringify({ "org.jgates.version": version }))};`,
    `require(${JSON.stringify(fakeDocker)});`,
  ].join("\n"));
  Object.assign(s.env, {
    JGATES_CONTAINER_RUNTIME: runtime,
    JGATES_IMAGE_JSON: path.join(s.dir, "no-image.json"),
    JGATES_TOOLS_IMAGE: "jgates-tools:dev",
  });
  writeProject(s, [
    "  - id: integration-check",
    "    source: .jgates/templates/integration.yml",
    "    activation: always",
    "execution:",
    "  budgets:",
    "    memoryMegabytes: 64",
    "    processes: 16",
    "services:",
    "  compose: [compose.yaml]",
    "  start: [db]",
    "",
  ].join("\n"));
  fs.writeFileSync(path.join(s.workspace, "compose.yaml"), "services:\n  db:\n    image: postgres:16-alpine\n");
  fs.mkdirSync(path.join(s.workspace, ".jgates", "templates"), { recursive: true });
  fs.writeFileSync(path.join(s.workspace, ".jgates", "templates", "integration.yml"), [
    "schemaVersion: 1",
    "id: integration-check",
    "label: Integration check",
    "extends: [builtin:base]",
    "config:",
    "  tools:",
    "    integration-check:",
    "      adapter: generic-command",
    "      enabled: true",
    "      capabilities: [integration]",
    `      command: ${JSON.stringify(process.execPath)}`,
    "      args: ['{workspace}/sample.txt']",
    "      config:",
    "        effects: { readsCode: true, writesOutputs: false, mayChangeCode: false, executesProjectCode: true, usesNetwork: false }",
    "        evidence: { kind: exit-code }",
    "",
  ].join("\n"));
  const only = ["tool:file-size", "tool:integration-check"];
  const plan = planFor(s, only);
  const item = plan.groups.willRun.find((entry) => entry.tool === "file-size");
  assert.ok(item, "the in-process check is selected to run");
  assert.equal(item.runtime.name, "native");
  assert.deepEqual(plan.inputs.container.services, ["db"]);
  assert.equal(plan.budgets.memoryMegabytes, 64);
  assert.equal(plan.budgets.processes, 16);
  const warnings = plan.warnings.filter((entry) => entry.code === "BUDGET_NOT_ENFORCED");
  const cli = spawnSync(process.execPath, [main, "plan", "--cwd", s.workspace, "--scope", "full",
    ...only.flatMap((selector) => ["--only", selector])], { env: s.env, encoding: "utf8", timeout: 30_000 });
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  for (const subject of [item.id, "service:db"]) {
    const entry = plan.budgets.unbounded.find((candidate) => candidate.subject === subject);
    assert.ok(entry, subject);
    assert.deepEqual([...entry.budgets].sort(), ["memoryMegabytes", "processes"]);
    assert.match(entry.reason, /\S/);
    assert.ok(warnings.some((warning) => warning.message.includes(subject)), subject);
    assert.ok(cli.stdout.split("\n").some((line) => line.includes("BUDGET_NOT_ENFORCED") && line.includes(subject)), subject);
  }
});

function executionFields(s) {
  const route = executionRoutes.find((entry) => entry.method === "GET" && entry.path === "/api/config/execution");
  const response = route.handler({ server: {
    projectDir: s.workspace, policyMode: false, home: s.home,
    workspace: { id: "w", path: s.workspace, name: "w" }, log() {},
  } });
  assert.equal(response.status, 200);
  return new Map(response.json.fields.map((field) => [field.key, field]));
}

test("32: GET /api/config/execution reports all four configured budgets as applied", (t) => {
  const s = sandbox(t);
  writeProject(s, "execution:\n  budgets:\n    totalSeconds: 2\n    memoryMegabytes: 64\n    processes: 16\n    logMegabytes: 1\n");
  const fields = executionFields(s);
  for (const [name, value] of Object.entries({ totalSeconds: 2, memoryMegabytes: 64, processes: 16, logMegabytes: 1 })) {
    const field = fields.get(`budgets.${name}`);
    assert.equal(field.value, value, name);
    assert.equal(field.explicit, true, name);
    assert.equal(field.applied, true, name);
  }
});

test("QA-37: the unset time limit reports the same inherited 1800 seconds as the plan", (t) => {
  const s = sandbox(t);
  writeProject(s);
  const field = executionFields(s).get("timeoutSeconds");
  assert.equal(field.applied, true);
  assert.equal(field.explicit, false);
  assert.equal(field.origin.layer, "defaults");
  assert.equal(field.default, 1800);
  assert.equal(field.value, 1800);
  const check = planFor(s).groups.willRun.find((entry) => entry.tool === "file-size");
  assert.ok(check);
  assert.equal(check.limits.timeoutSeconds, field.value);
});
