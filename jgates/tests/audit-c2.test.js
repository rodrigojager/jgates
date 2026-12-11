import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  load, readJson, recordingScript, runInvestigation, setupWorkspace, usage,
} from "../../tests/v2/fixtures/semantic-executor/helpers.mjs";

const { buildSemanticPlan, executeSemanticRun, readSemanticRun } = await load("core/semantic/index.js");
const { INVESTIGATION_RECORD } = await load("core/semantic-executor/index.js");
const { SCOPE_RECORD_FILE, SCOPE_LEDGER_FILE } = await load("core/semantic-scope/index.js");
const { semanticReportOf } = await load("server/routes/semantic-views.js");
const { setLocale } = await load("i18n/index.js");

setLocale("en");

const APP = "src/app.js";
const UTIL = "src/util.js";
const SOURCES = {
  [APP]: "exports.answer = () => 42;\n",
  [UTIL]: "exports.twice = (n) => n * 2;\n",
};
const selected = (...paths) => ({ mode: "selected", subjects: paths.map((value) => ({ kind: "path", value })) });

function readScript(file) {
  return recordingScript({
    hunt: [
      { toolCalls: [{ name: "read_file", arguments: { path: file } }], usage: usage(10, 5) },
      { text: JSON.stringify({ summary: "Clean.", examined: [file] }), usage: usage(10, 5) },
    ],
  });
}

// A claim-only answer avoids the host excerpt that a candidate would add to a later validation brief.
const CLAIM_ONLY_CLI = `
  const fs = require("node:fs");
  const [record, ...args] = process.argv.slice(1);
  if (args.includes("--version")) {
    process.stdout.write("2.1.169 (Claude Code)\\n");
  } else {
    process.stdin.resume();
    process.stdin.on("end", () => {
      const files = fs.readdirSync("src").sort().map((name) => "src/" + name);
      fs.appendFileSync(record, JSON.stringify(files) + "\\n");
      const result = JSON.stringify({ summary: "Reviewed the application.", examined: ["src/app.js"] });
      process.stdout.write(JSON.stringify({
        type: "result", subtype: "success", is_error: false, result,
        usage: { input_tokens: 10, output_tokens: 5 },
      }));
    });
  }
`;

function claimOnlyCli(ws) {
  return {
    command: process.execPath,
    prefixArgs: ["--input-type=commonjs", "-e", CLAIM_ONLY_CLI, "--", path.join(ws.root, "agent-files.jsonl")],
  };
}

function reportOf(ws, plan, result) {
  const view = readSemanticRun(ws.home, plan.workspace.id, result.runId);
  assert.ok(view, "the Semantic result can be reopened");
  return semanticReportOf(view);
}

function assertPartialCoverage({ result, outcome, investigation }, basis) {
  const { coverage } = investigation;
  assert.equal(result.decision, "incomplete");
  assert.equal(result.exitCode, 2);
  assert.equal(outcome.conclusion.status, "INCOMPLETE");
  assert.match(outcome.reason, /no artifact declared.*src\/util\.js/);
  assert.equal(investigation.complete, false);
  assert.equal(coverage.basis, basis);
  assert.deepEqual([coverage.subjects, coverage.examined, coverage.notExamined], [2, 1, 1]);
  assert.deepEqual(coverage.gaps.map(({ path: file, code }) => [file, code]), [[UTIL, "NOT_EXAMINED"]]);
  assert.deepEqual(outcome.context.paths, [APP]);
}

test("18: two subjects are available to the tool loop, and only one is observed", async (t) => {
  const ws = setupWorkspace("jg-audit-c2-tools", SOURCES);
  t.after(ws.cleanup);
  const { script, requests } = readScript(APP);
  const run = await runInvestigation(ws, { scope: selected(APP, UTIL), script });

  assertPartialCoverage(run, "host-observed-reads");
  assert.match(requests[0].messages[0].text, /Subjects to examine \(2\):/);
  assert.match(JSON.stringify(requests[1].messages), /exports\.answer/);
  assert.deepEqual(run.investigation.coverage.evidence, { observed: 1, declared: 0, available: 1 });
  assert.deepEqual(
    [...run.investigation.coverage.files].sort((a, b) => a.path.localeCompare(b.path)),
    [{ path: APP, evidence: "observed" }, { path: UTIL, evidence: "available" }],
  );
});

test("18: the agent CLI stages both subjects, and one declaration earns credit without an observed read", async (t) => {
  const ws = setupWorkspace("jg-audit-c2-cli", SOURCES, { provider: "claude-code" });
  t.after(ws.cleanup);
  const run = await runInvestigation(ws, { scope: selected(APP, UTIL), agentCli: claimOnlyCli(ws) });

  assertPartialCoverage(run, "agent-cli-validated-claims");
  const calls = fs.readFileSync(path.join(ws.root, "agent-files.jsonl"), "utf8").trim().split("\n");
  assert.deepEqual(calls.map((line) => JSON.parse(line)), [[APP, UTIL]]);
  assert.deepEqual(run.investigation.coverage.evidence, { observed: 0, declared: 1, available: 1 });
  assert.deepEqual(
    [...run.investigation.coverage.files].sort((a, b) => a.path.localeCompare(b.path)),
    [{ path: APP, evidence: "declared" }, { path: UTIL, evidence: "available" }],
  );
});

test("18: the stored scope ledger and report carry observed and declared evidence", async (t) => {
  for (const [state, provider] of [["observed", "mock"], ["declared", "claude-code"]]) {
    const ws = setupWorkspace(`jg-audit-c2-ledger-${state}`, { [APP]: SOURCES[APP] }, { provider });
    t.after(ws.cleanup);
    const backend = state === "observed" ? { script: readScript(APP).script } : { agentCli: claimOnlyCli(ws) };
    const { plan, result, outcome } = await runInvestigation(ws, { scope: selected(APP), ...backend });

    assert.equal(result.decision, "passed", outcome.reason);
    assert.equal(result.complete, true);
    assert.equal(outcome.conclusion.status, "APPROVED");
    assert.deepEqual(outcome.context.evidence, [{ path: APP, state }]);
    const ledger = readJson(path.join(result.runDir, SCOPE_LEDGER_FILE));
    assert.deepEqual(ledger.units.map(({ id, state, reason, evidence }) => [id, state, reason.code, evidence]), [
      [APP, "clean", "EXAMINED_NO_FINDINGS", state],
    ]);
    const scope = readJson(path.join(result.runDir, SCOPE_RECORD_FILE));
    assert.deepEqual(scope.units.examined.map(({ id }) => id), [APP]);
    assert.match(scope.units.examined[0].reason, new RegExp(`\\b${state}\\b`, "i"));
    const report = reportOf(ws, plan, result);
    assert.deepEqual(report.units.examinedNow, [APP]);
    assert.equal(report.investigation.examined, 1);
    assert.deepEqual(report.investigation.evidence, { observed: 0, declared: 0, available: 0, [state]: 1 });
  }
});

test("QA-42: a strict exclusion also recorded as omitted produces one row with one reason", async (t) => {
  const excluded = "qa-excluded.mjs";
  const ws = setupWorkspace("jg-audit-c2-excluded", { ...SOURCES, [excluded]: "export const excluded = 1;\n" });
  t.after(ws.cleanup);
  fs.appendFileSync(path.join(ws.dir, APP), "// changed\n");
  fs.appendFileSync(path.join(ws.dir, excluded), "// excluded change\n");
  const scope = { mode: "incremental", base: "HEAD", dirty: "all", exclusions: [excluded] };
  const { plan, result } = await runInvestigation(ws, { scope, script: readScript(APP).script });
  const reason = `Excluded by ${excluded}.`;
  assert.deepEqual(plan.scope.resolution.exclusions.excluded.map((entry) => [entry.path, entry.reason.code]), [[excluded, "EXCLUDED"]]);
  assert.deepEqual(readJson(path.join(result.runDir, SCOPE_RECORD_FILE)).units.omitted, [{ id: excluded, reason }]);
  assert.deepEqual(reportOf(ws, plan, result).units.outOfScope.map(({ id, reason }) => ({ id, reason })), [
    { id: excluded, reason },
  ]);
});

test("QA-42: an older omitted unit and a method-focus gap produce one row with both reasons", (t) => {
  const ws = setupWorkspace("jg-audit-c2-older-report", {});
  t.after(ws.cleanup);
  const file = "web.config";
  const omission = "The review did not receive this file.";
  const gap = { code: "OUT_OF_METHOD_FOCUS", path: file, reason: "outside what this method examines (insecure defaults)" };
  fs.mkdirSync(path.dirname(path.join(ws.home, INVESTIGATION_RECORD)), { recursive: true });
  fs.writeFileSync(path.join(ws.home, INVESTIGATION_RECORD), JSON.stringify({ coverage: { gaps: [gap] } }));
  fs.writeFileSync(path.join(ws.home, SCOPE_RECORD_FILE), JSON.stringify({ units: { omitted: [{ id: file, reason: omission }] } }));

  const report = semanticReportOf({ dir: ws.home, result: null, plan: null });
  assert.deepEqual(report.units.outOfScope, [
    { id: file, code: gap.code, reason: `${omission}; ${gap.reason}` },
  ]);
});

test("QA-42: a deletion-only comparison without an exclusion has zero out-of-scope rows", async (t) => {
  const ws = setupWorkspace("jg-audit-c2-deletion", { [APP]: SOURCES[APP] });
  t.after(ws.cleanup);
  fs.unlinkSync(path.join(ws.dir, APP));
  const { script } = recordingScript({ hunt: [{ text: JSON.stringify({ summary: "The file was removed.", examined: [] }), usage: usage(10, 5) }] });
  const scope = { mode: "incremental", base: "HEAD", dirty: "all" };
  const { plan, result } = await runInvestigation(ws, { scope, script });
  assert.deepEqual(plan.scope.resolution.subjects.map(({ path: file, change }) => [file, change]), [[APP, "removed"]]);
  assert.deepEqual(reportOf(ws, plan, result).units.outOfScope, []);
});

test("QA-44: a zero-call budget leaves one selected manifest unresolved within scope and withholds approval", async (t) => {
  const manifest = "package.json";
  const ws = setupWorkspace("jg-audit-c2-zero", { [manifest]: '{"name":"sample"}\n' });
  t.after(ws.cleanup);
  const plan = buildSemanticPlan({
    workspacePath: ws.dir, home: ws.home, env: ws.env,
    purpose: "general-review", scope: selected(manifest), budget: { maxCalls: 0 },
  });
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
  assert.equal(plan.budget.maxCalls, 0);
  const { script, requests } = recordingScript({});
  const result = await executeSemanticRun({
    workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test",
    plan, investigation: { deps: { script } },
  });
  const { outcome } = result.semanticRun;
  assert.deepEqual(requests, []);
  assert.equal(result.decision, "incomplete");
  assert.equal(result.complete, false);
  assert.equal(result.exitCode, 2);
  assert.equal(outcome.state, "budget-exhausted");
  assert.equal(outcome.conclusion.status, "INCOMPLETE");
  assert.match(outcome.reason, /2 exploration call\(s\) and 1 reserved validation call\(s\); 0 and 0 available/);

  const report = reportOf(ws, plan, result);
  assert.deepEqual(report.explanation, { kind: "budget", dimension: "calls", stage: "evidence-planning", pending: 0 });
  assert.equal(report.usage.calls, 0);
  assert.deepEqual([report.usage.tokens.input, report.usage.tokens.output], [0, 0]);
  assert.deepEqual([report.scope.subjects, report.scope.toExamine, report.scope.covered], [1, 1, 0]);
  assert.deepEqual(report.units.unresolved, [{ id: manifest, reason: "The review did not complete." }]);
  assert.deepEqual(report.units.outOfScope, []);
  const ledger = readJson(path.join(result.runDir, SCOPE_LEDGER_FILE));
  assert.deepEqual(ledger.units.map(({ id, state, reason }) => [id, state, reason.code]), [[manifest, "unresolved", "REVIEW_INCOMPLETE"]]);
  const scope = readJson(path.join(result.runDir, SCOPE_RECORD_FILE));
  assert.deepEqual(scope.units.effective.map(({ id }) => id), [manifest]);
  assert.deepEqual(scope.units.examined, []);
  assert.deepEqual(scope.units.omitted, []);
});
