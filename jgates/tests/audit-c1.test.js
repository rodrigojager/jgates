import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  load, loadGate, readJson, recordingScript, runInvestigation, setupWorkspace, usage,
} from "../../tests/v2/fixtures/semantic-executor/helpers.mjs";

const { runSemanticReview } = await load("adapters/semantic-gate/index.js");
const { providerToolBackend } = await load("core/semantic-executor/backends.js");
const { BudgetMeter, estimateTokens } = await load("core/semantic-executor/budget.js");
const { readSemanticRun } = await load("core/semantic/index.js");
const { semanticReportOf } = await load("server/routes/semantic-views.js");

const sourcePath = "src/app.js";
const scope = { mode: "selected", subjects: [{ kind: "path", value: "src" }] };
const cleanAnswer = JSON.stringify({ summary: "Read the selected source.", examined: [sourcePath], candidates: [] });

function workspace(t, options) {
  const ws = setupWorkspace("jg-audit-c1", { [sourcePath]: "export const answer = 42;\n" }, options);
  t.after(ws.cleanup);
  return ws;
}

function setOneSecondTimeout(ws) {
  const file = path.join(ws.dir, "jgates.yml");
  const yaml = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, yaml.replace("timeoutSeconds: 60", "timeoutSeconds: 1"));
}

function fakeAgent(ws, { inputTokens = 1200, outputTokens = 150, turns } = {}) {
  const script = path.join(ws.root, "agent.mjs");
  const reply = {
    type: "result",
    subtype: "success",
    is_error: false,
    result: cleanAnswer,
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    ...(turns === undefined ? {} : { num_turns: turns }),
  };
  fs.writeFileSync(script, [
    'if (process.argv.includes("--version")) {',
    '  console.log("2.1.9 (Claude Code)");',
    '  process.exit(0);',
    '}',
    'for await (const chunk of process.stdin) {}',
    `console.log(${JSON.stringify(JSON.stringify(reply))});`,
  ].join("\n"));
  return { command: process.execPath, prefixArgs: [script] };
}

function usageReport(ws, run) {
  const view = readSemanticRun(ws.home, run.plan.workspace.id, run.result.runId);
  assert.ok(view, "the run's report must be readable");
  return semanticReportOf(view).usage;
}

test("15: a delayed tool-loop turn observes abort at the deadline and its late answer is never recorded", async (t) => {
  const ws = workspace(t);
  setOneSecondTimeout(ws);
  const { signal: parent } = new AbortController();
  const attempts = [];
  let lateReply;
  const run = await runInvestigation(ws, {
    scope,
    signal: parent,
    script(request) {
      const attempt = {
        aborted: false,
        estimatedInput: estimateTokens(request.system.length + request.messages[0].text.length),
      };
      attempts.push(attempt);
      request.signal?.addEventListener("abort", () => { attempt.aborted = true; }, { once: true });
      // This transport still delivers an answer after observing abort.
      lateReply = delay(1500, {
        text: "late answer",
        toolCalls: [{ name: "read_file", arguments: { path: sourcePath } }],
        usage: usage(8000, 1000),
      });
      return lateReply;
    },
  });
  await lateReply;
  assert.equal(attempts.length, 1);
  const [attempt] = attempts;
  assert.equal(attempt.aborted, true);
  assert.equal(parent.aborted, false);
  assert.equal(run.outcome.state, "timeout");
  assert.equal(run.result.complete, false);
  const context = run.investigation.stages[0].contexts[0];
  assert.equal(context.status, "timeout");
  assert.match(context.error, /timed out|timeout|no answer within|tempo limite/i);
  assert.equal(context.artifact, null);
  const { entries } = readJson(path.join(run.result.runDir, context.transcript));
  assert.deepEqual(entries.map((entry) => entry.role), ["system", "user"]);
  const recorded = run.investigation.usage;
  assert.equal(recorded.calls, 1);
  assert.equal(recorded.tokens.input, attempt.estimatedInput);
  assert.equal(recorded.tokens.output, 0);
  assert.equal(recorded.tokens.reported, false);
});

test("15: the attached advisory passes an aborting signal to the provider", async (t) => {
  const ws = workspace(t);
  setOneSecondTimeout(ws);
  fs.appendFileSync(path.join(ws.dir, sourcePath), "export const changed = true;\n");
  const { signal: parent } = new AbortController();
  const signals = [];
  let aborted = false;
  let lateReply;
  const outcome = await runSemanticReview(ws.dir, { env: ws.env, signal: parent }, {
    callProvider(request) {
      signals.push(request.signal);
      request.signal?.addEventListener("abort", () => { aborted = true; }, { once: true });
      lateReply = delay(1500, { text: '{"status":"APPROVED","score":100}', raw: null });
      return lateReply;
    },
  });
  await lateReply;
  assert.equal(signals.length, 1);
  assert.ok(signals[0] instanceof AbortSignal);
  assert.notEqual(signals[0], parent);
  assert.equal(aborted, true);
  assert.equal(parent.aborted, false);
  assert.equal(outcome.state, "timeout");
  assert.match(outcome.reason, /timed out|timeout|no answer within|tempo limite/i);
  assert.equal(outcome.calls, 1);
  assert.ok(!outcome.conclusion || outcome.conclusion.status !== "APPROVED");
});

async function runBudgetedTurn(maxTokens) {
  const meter = new BudgetMeter(
    { maxCalls: 5, maxTokens, maxSeconds: 60 },
    { calls: 1, tokens: 4, seconds: 0 },
    () => 0,
  );
  const sent = [];
  const transcript = [];
  const backend = providerToolBackend({
    provider: "mock",
    model: "scripted-model",
    config: {},
    maxOutputTokens: 64,
    async callTurn(request) {
      sent.push(request.maxOutputTokens);
      return { text: "ok", toolCalls: [], usage: usage(8, 1) };
    },
  });
  const result = await backend.runContext({
    stage: { id: "hunt", role: "explore" },
    label: "hunt",
    system: "S".repeat(16),
    brief: "B".repeat(16),
    state: { stage: "hunt", label: "hunt", seen: new Set(), refused: [] },
    tools: { specs: () => [] },
    meter,
    maxTurns: 3,
    callTimeoutMs: 1000,
    signal: new AbortController().signal,
    transcript,
    onCall() {},
    now: () => new Date(0),
  });
  return { result, sent, transcript, recorded: meter.snapshot() };
}

test("16: a turn larger than the balance is not sent", async () => {
  // One token remains after reserving four. The input alone needs eight.
  const { result, sent, transcript, recorded } = await runBudgetedTurn(5);
  assert.deepEqual(sent, []);
  assert.equal(result.status, "budget");
  assert.equal(result.budget.dimension, "tokens");
  assert.match(result.budget.message, /token/i);
  assert.equal(result.text, null);
  assert.equal(result.turns, 0);
  assert.deepEqual(transcript.map((entry) => entry.role), ["system", "user"]);
  assert.equal(recorded.calls, 0);
  assert.equal(recorded.tokens.total, 0);
});

test("16: a turn exactly on the boundary is sent with the remaining allowance", async () => {
  // Nine tokens remain after reserving four. Eight are input and one is available for output.
  const { result, sent, recorded } = await runBudgetedTurn(13);
  assert.deepEqual(sent, [1]);
  assert.equal(result.status, "answered");
  assert.equal(result.text, "ok");
  assert.equal(result.budget, undefined);
  assert.deepEqual(result.tokens, { allowance: 9, estimatedInput: 8, hardCap: true, overrun: 0 });
  assert.equal(recorded.calls, 1);
  assert.equal(recorded.tokens.input, 8);
  assert.equal(recorded.tokens.output, 1);
  assert.equal(recorded.tokens.total, 9);
  assert.equal(recorded.tokens.reported, true);
  assert.equal(recorded.tokens.overrun, 0);
});

test("16: an agent CLI overrun is reported and the run is incomplete", async (t) => {
  const ws = workspace(t, { provider: "claude-code" });
  const maxTokens = 10_000;
  const run = await runInvestigation(ws, {
    scope,
    budget: { maxTokens },
    agentCli: fakeAgent(ws, { inputTokens: 19_000, outputTokens: 1000 }),
  });
  const [stage] = run.investigation.stages;
  const [context] = stage.contexts;
  assert.equal(context.status, "answered");
  assert.equal(context.artifact.valid, true);
  assert.equal(run.investigation.usage.calls, 1);
  const tokens = run.investigation.usage.tokens;
  assert.equal(tokens.input, 19_000);
  assert.equal(tokens.output, 1000);
  assert.equal(tokens.reported, true);
  const allowance = maxTokens - run.investigation.budget.reserve.tokens;
  assert.equal(tokens.overrun, 20_000 - allowance);
  const limitation = stage.limitations.find((item) => item.code === "TOKEN_BUDGET_OVERRUN");
  assert.ok(limitation, "the stage must name the overrun");
  assert.match(limitation.message, /token/i);
  assert.equal(run.investigation.budget.exhausted.dimension, "tokens");
  assert.equal(run.outcome.conclusion.status, "INCOMPLETE");
  assert.match(run.outcome.reason, /token/i);
  assert.equal(run.result.decision, "incomplete");
  assert.equal(run.result.complete, false);
});

test("16: control — an answer inside the allowance stays answered and the run can complete", async (t) => {
  const ws = workspace(t, { provider: "claude-code" });
  const run = await runInvestigation(ws, {
    scope,
    budget: { maxTokens: 10_000 },
    agentCli: fakeAgent(ws),
  });
  assert.equal(run.investigation.stages[0].contexts[0].status, "answered");
  assert.equal(run.investigation.usage.tokens.total, 1350);
  assert.equal(run.investigation.budget.exhausted, null);
  assert.equal(run.outcome.conclusion.status, "APPROVED");
  assert.equal(run.result.decision, "passed");
  assert.equal(run.result.complete, true);
});

test("17: a three-turn provider loop reports three model calls", async (t) => {
  const ws = workspace(t);
  const read = { toolCalls: [{ name: "read_file", arguments: { path: sourcePath } }], usage: usage(10, 1) };
  const { script, requests } = recordingScript({ hunt: [read, read, { text: cleanAnswer, usage: usage(10, 1) }] });
  const run = await runInvestigation(ws, { scope, script });
  assert.equal(run.result.complete, true);
  assert.equal(requests.length, 3);
  assert.equal(run.investigation.usage.calls, 3);
  const units = { turns: 3, processes: 0, processTurns: 0, processesWithoutTurns: 0 };
  assert.deepEqual(run.investigation.usage.units, units);
  const report = usageReport(ws, run);
  assert.equal(report.calls, 3);
  assert.deepEqual(report.units, units);
});

for (const { title, turns, processTurns, processesWithoutTurns } of [
  { title: "reports three observed internal turns", turns: 3, processTurns: 3, processesWithoutTurns: 0 },
  { title: "reports unknown internal turns when telemetry is absent", processTurns: 0, processesWithoutTurns: 1 },
]) {
  test(`17: one agent CLI process ${title}`, async (t) => {
    const ws = workspace(t, { provider: "claude-code" });
    const run = await runInvestigation(ws, { scope, agentCli: fakeAgent(ws, { turns }) });
    assert.equal(run.result.complete, true);
    assert.equal(run.investigation.usage.calls, 1);
    const context = run.investigation.stages[0].contexts[0];
    const { entries } = readJson(path.join(run.result.runDir, context.transcript));
    const recordedCall = entries.find((entry) => entry.role === "assistant").usage;
    assert.equal(recordedCall.unit, "process");
    assert.equal(recordedCall.observedTurns, turns ?? null);
    const units = { turns: 0, processes: 1, processTurns, processesWithoutTurns };
    assert.deepEqual(run.investigation.usage.units, units);
    const report = usageReport(ws, run);
    assert.equal(report.calls, 1);
    assert.deepEqual(report.units, units);
  });
}

test("17: plain-text agent output has no observed turn count", async () => {
  const { parseAgentCliOutput } = await loadGate("providers.js");
  const parsed = parseAgentCliOutput("text", cleanAnswer);
  assert.equal(parsed.text, cleanAnswer);
  assert.equal(parsed.turns, null);
});
