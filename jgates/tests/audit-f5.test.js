import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { RunCache, traceConfigs } from "../dist/core/cache/index.js";
import { translator } from "../dist/i18n/index.js";

const stepId = "lint";
const originDate = "2026-01-01T00:00:00.000Z";
const translate = translator("cache");
const modeKey = "JGATES_AUDIT_F5_MODE";

function cacheFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-f5-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const subject = { material: { tool: "test-linter" }, configs: [], blockers: [] };

  function run(runId) {
    const runDir = path.join(home, "workspaces", "audit-f5", "runs", runId);
    fs.mkdirSync(runDir, { recursive: true });
    const cache = new RunCache({
      home,
      workspaceId: "audit-f5",
      runId,
      runDir,
      root: workspace,
      inputsHash: "unchanged-inputs",
      inputsTraceable: true,
      version: "0.0.0-test",
      now: () => new Date(originDate),
    });
    return { cache, runDir, wrap: (execute) => cache.wrap(stepId, subject, execute) };
  }

  return { run, subject, workspace };
}

function outputOf(nativeStatus, logs = [], outputs = []) {
  return {
    stages: [{ id: stepId, state: "completed", interpreted: true, nativeStatus }],
    requirements: [{ id: stepId, required: true }],
    disabled: [],
    findings: [],
    metrics: [],
    logs,
    outputs,
  };
}

const environmentForms = [
  ["dotted process.env property (control)", `export default () => process.env.${modeKey};`],
  ["bracket lookup on process.env (control)", `export default () => process.env["${modeKey}"];`],
  ["bracket lookup on process", `export default () => process["env"].${modeKey};`],
  ["destructuring process.env (control)", `export default () => { const { ${modeKey} } = process.env; return ${modeKey}; };`],
  ["destructuring process", `export default () => { const { env } = process; return env.${modeKey}; };`],
  ["importing node:process", `import runtime from "node:process"; export default () => runtime.env.${modeKey};`],
  ["aliasing process", `const p = process; export default () => p.env.${modeKey};`],
];

for (const [form, source] of environmentForms) {
  test(`47: ${form} executes again after the environment changes`, async (t) => {
    const { run, subject, workspace } = cacheFixture(t);
    const file = "tool.config.mjs";
    const configPath = path.join(workspace, file);
    fs.writeFileSync(configPath, source);
    subject.configs.push(file);

    const previous = process.env[modeKey];
    t.after(() => {
      if (previous === undefined) delete process.env[modeKey];
      else process.env[modeKey] = previous;
    });
    const { default: readMode } = await import(pathToFileURL(configPath).href);
    let calls = 0;
    const execute = async () => {
      calls += 1;
      return outputOf(readMode());
    };

    process.env[modeKey] = "first-mode";
    const origin = run("origin");
    const first = await origin.wrap(execute);
    origin.cache.commit();

    process.env[modeKey] = "second-mode";
    const second = await run("next").wrap(execute);
    const trace = traceConfigs(workspace, subject.configs);
    assert.equal(calls, 2, "both runs must execute even though the config file is unchanged");
    assert.ok(trace.untraceable.some((item) => item.file === file && item.code === "ENVIRONMENT_DEPENDENT"));
    assert.equal(first.stages[0].nativeStatus, "first-mode");
    assert.equal(second.stages[0].nativeStatus, "second-mode");
    for (const { stages: [stage] } of [first, second]) {
      assert.equal(stage.cache.status, "uncacheable");
      assert.equal(stage.cache.code, "ENVIRONMENT_DEPENDENT");
      assert.equal(stage.cache.reason, translate("cache_reason_environment_dependent", { file }));
    }
  });
}

for (const [form, source] of [
  ["process.cwd()", "export default { cwd: process.cwd() };"],
  ["a config without environment reads", 'export default { mode: "fixed" };'],
]) {
  test(`47: ${form} stays traceable and reuses the cached result`, async (t) => {
    const { run, subject, workspace } = cacheFixture(t);
    const file = "tool.config.mjs";
    fs.writeFileSync(path.join(workspace, file), source);
    subject.configs.push(file);
    const trace = traceConfigs(workspace, subject.configs);
    assert.deepEqual(trace.untraceable, []);
    assert.deepEqual(trace.files.map((entry) => entry.path), [file]);

    let calls = 0;
    const execute = async () => {
      calls += 1;
      return outputOf("clean");
    };
    const origin = run("origin");
    assert.equal((await origin.wrap(execute)).stages[0].cache.status, "executed");
    assert.equal(origin.cache.commit(), 1);
    const { stages: [stage] } = await run("next").wrap(execute);
    assert.equal(calls, 1);
    assert.equal(stage.cache.status, "reused");
    assert.equal(stage.cache.runId, "origin");
    assert.equal(stage.cache.at, originDate);
  });
}

const log = "logs/lint.log";
const report = "outputs/lint/report.json";
const supportingFile = "outputs/lint/details.txt";

function writeEvidence(runDir, content) {
  for (const file of [log, report, supportingFile]) {
    const target = path.join(runDir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file === report ? JSON.stringify({ result: content }) : content);
  }
  return outputOf(content, [log], [report]);
}

function assertEvidence(output, runDir, content) {
  assert.deepEqual(output.logs, [log]);
  assert.deepEqual(output.outputs, [report]);
  assert.equal(fs.readFileSync(path.join(runDir, log), "utf8"), content);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(runDir, report), "utf8")), { result: content });
  assert.equal(fs.readFileSync(path.join(runDir, supportingFile), "utf8"), content);
}

async function storeEvidence(run) {
  const origin = run("origin");
  const output = await origin.wrap(async () => writeEvidence(origin.runDir, "original evidence"));
  assert.equal(output.stages[0].cache.status, "executed");
  assert.equal(origin.cache.commit(), 1);
  return origin;
}

for (const [scenario, removeEvidence] of [
  ["the origin log is missing", (dir) => fs.unlinkSync(path.join(dir, log))],
  ["the origin run has expired", (dir) => fs.rmSync(dir, { recursive: true })],
]) {
  test(`48: ${scenario} and the stage reruns with EVIDENCE_LOST`, async (t) => {
    const { run } = cacheFixture(t);
    const origin = await storeEvidence(run);
    removeEvidence(origin.runDir);

    const next = run("next");
    let calls = 0;
    const output = await next.wrap(async () => {
      calls += 1;
      for (const file of [log, report, supportingFile]) {
        assert.equal(fs.existsSync(path.join(next.runDir, file)), false, `rejected hit copied ${file}`);
      }
      return writeEvidence(next.runDir, "fresh evidence");
    });
    assert.equal(calls, 1);
    const [stage] = output.stages;
    assert.equal(stage.state, "completed");
    assert.equal(stage.nativeStatus, "fresh evidence");
    assert.equal(stage.cache.status, "executed");
    assert.equal(stage.cache.code, "EVIDENCE_LOST");
    assert.equal(stage.cache.reason, translate("cache_reason_evidence_lost", { runId: "origin" }));
    assert.ok(stage.cache.reason.includes("origin"), "the reason identifies the run whose evidence was lost");
    assertEvidence(output, next.runDir, "fresh evidence");
  });
}

test("48: a hit with intact evidence reuses the origin and copies every artifact", async (t) => {
  const { run } = cacheFixture(t);
  await storeEvidence(run);
  const next = run("next");
  const output = await next.wrap(async () => assert.fail("a hit with intact evidence must not execute"));
  const [stage] = output.stages;
  assert.equal(stage.state, "completed");
  assert.equal(stage.nativeStatus, "original evidence");
  assert.equal(stage.cache.status, "reused");
  assert.equal(stage.cache.runId, "origin");
  assert.equal(stage.cache.at, originDate);
  assert.equal(stage.cache.reason, translate("cache_reused", { runId: "origin", at: originDate }));
  assertEvidence(output, next.runDir, "original evidence");
});
