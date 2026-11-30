import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { migrationDriftAdapter } from "../dist/adapters/migration-drift/index.js";
import { performanceAdapter } from "../dist/adapters/performance/index.js";
import { playwrightAdapter } from "../dist/adapters/playwright/index.js";
import { buildAgentContext, DATA_BEGIN, DATA_END } from "../dist/core/agent-context/index.js";
import { computeDecision } from "../dist/core/contract/index.js";
import { findingLines, findingMetrics, finalizeFindings, resultSummary } from "../dist/core/results/index.js";
import { setLocale, translator, withLocale } from "../dist/i18n/index.js";

setLocale("en");
const RUN_ID = "run_20261026T100000Z_0a1b2c3d";
const NOW = new Date("2026-11-28T12:00:00Z");
const VERSION = "1.0.0";
const WAIVER = { source: "cli", reason: "Accepted occurrence in the audit fixture", expires: "2027-11-28" };
const FULL_REPORT = `jgates report ${RUN_ID} --format json`;
const messages = translator("services-checks", "en");
const reportMessages = translator("run", "en");
const coveredRule = "squawk.adding-required-field";
const uncoveredRule = "squawk.prefer-robust-stmts";
const coveredFile = "e2e/accepted.spec.ts";
const uncoveredFile = "e2e/uncovered.spec.ts";
const uncoveredMessage = "Uncovered occurrence must block approval";

function resultFixture(overrides) {
  return {
    schemaVersion: 1,
    runId: RUN_ID,
    tool: "jgates",
    version: VERSION,
    startedAt: "2026-10-26T10:00:00.000Z",
    finishedAt: "2026-10-26T10:00:05.000Z",
    workspace: { id: "ws_x", path: "/tmp/x" },
    runDir: "/tmp/x/run",
    selection: { adapter: "plan", options: {}, overrides: [], profile: "minimal", scope: "workspace" },
    artifacts: { result: "result.json", logs: [], outputs: [] },
    ...overrides,
  };
}

// Replay the native report at the same command boundary as the adapter integration tests.
async function replay(t, adapter, { tool, capability, contract, report, reportFile, exitCode }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-d8-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const workspacePath = path.join(root, "workspace");
  const runDir = path.join(root, "run");
  const logsDir = path.join(runDir, "logs");
  const outputsDir = path.join(runDir, "outputs");
  const id = adapter.manifest.id;
  const outDir = path.join(outputsDir, id, tool);
  fs.mkdirSync(workspacePath);
  fs.mkdirSync(logsDir, { recursive: true });
  const standIn = path.join(root, "replay.cjs");
  fs.writeFileSync(standIn, [
    'const fs = require("node:fs");',
    `const report = ${JSON.stringify(JSON.stringify(report))};`,
    reportFile
      ? `fs.writeFileSync(${JSON.stringify(path.join(outDir, reportFile))}, report);`
      : "fs.writeFileSync(1, report);",
    `process.exitCode = ${exitCode};`,
  ].join("\n"));
  const item = {
    id: `${tool}#${capability}`, tool, adapter: id, label: tool,
    capabilities: [capability], requirement: "required", reason: { message: "Required audit fixture" },
    availability: { status: "available" }, limits: { timeoutSeconds: 15 }, versions: { toolVersion: VERSION },
  };
  const invocation = {
    id: tool, adapter: id, contract,
    command: { executable: process.execPath, args: [standIn], cwd: "{workspace}", env: {} },
  };
  const plan = { invocations: [invocation], groups: { willRun: [item] } };
  const context = { workspacePath, runDir, logsDir, outputsDir, env: process.env };
  return adapter.run(context, plan, tool);
}

function entries(count, position) {
  const records = Array.from({ length: position === undefined ? count : count - 1 }, (_, index) => ({
    number: index + 1,
    uncovered: false,
  }));
  if (position !== undefined) records.splice(position - 1, 0, { number: count, uncovered: true });
  return records;
}

const squawk = {
  name: "Squawk",
  rule: uncoveredRule,
  waiver: { ...WAIVER, rule: coveredRule },
  extraWaiver: { ...WAIVER, rule: uncoveredRule },
  run(t, records) {
    return replay(t, migrationDriftAdapter, {
      tool: "squawk", capability: "migration", contract: { framework: "squawk" }, exitCode: 1,
      report: records.map(({ number, uncovered }) => ({
        file: "migrations/change.sql", line: number - 1, column: 0, level: "Warning",
        rule_name: (uncovered ? uncoveredRule : coveredRule).replace("squawk.", ""),
        message: uncovered ? uncoveredMessage : `Accepted warning ${number}`,
      })),
    });
  },
  assertReport(output, count) {
    assert.equal(output.stages[0].reason, messages("migration_reason_sql", { version: VERSION, count, blocking: count }));
  },
};

const playwright = {
  name: "Playwright",
  rule: "playwright.e2e-failed",
  waiver: { ...WAIVER, path: coveredFile },
  extraWaiver: { ...WAIVER, path: uncoveredFile },
  run(t, records) {
    return replay(t, playwrightAdapter, {
      tool: "playwright", capability: "e2e", contract: { runner: "playwright-test", report: "report.json" },
      exitCode: 1, reportFile: "report.json",
      report: {
        stats: { expected: 0, unexpected: records.length, flaky: 0, skipped: 0 },
        errors: [],
        suites: [{ specs: records.map(({ number, uncovered }) => ({
          title: `Checkout case ${number}`,
          file: uncovered ? uncoveredFile : coveredFile,
          line: number,
          tests: [{ status: "unexpected", results: [{ status: "failed", error: { message: uncovered ? uncoveredMessage : "Accepted failure" } }] }],
        })) }],
      },
    });
  },
  assertReport(output, count) {
    assert.equal(metric(output, "tests.e2e.failed"), count);
    assert.equal(metric(output, "tests.e2e.executed"), count);
    assert.equal(output.stages[0].reason, messages("e2e_reason", {
      tool: "Playwright Test", version: VERSION, target: "-", executed: count, failed: count, errors: 0, expectedFailures: 0, flaky: 0, skipped: 0,
    }));
  },
};

const metric = (result, id) => result.metrics?.find((entry) => entry.id === id)?.value;

function decide(output, waivers) {
  const finalized = finalizeFindings(output, waivers, NOW);
  const outcome = computeDecision({ ...output, stages: finalized.stages, resolved: true });
  return resultFixture({
    ...finalized, ...outcome, requirements: output.requirements,
    metrics: [...findingMetrics(finalized.findings, "workspace"), ...(output.metrics ?? [])],
  });
}

function assertDecision(result, blockers) {
  assert.equal(result.decision, blockers ? "failed" : "passed");
  assert.equal(result.exitCode, blockers ? 1 : 0);
  assert.equal(result.complete, true);
  assert.deepEqual(result.unsatisfied, []);
}

function assertCounts(output, result, { total, blockers, applied }) {
  assertDecision(result, blockers);
  assert.equal(output.stages[0].state, "completed");
  assert.equal(output.stages[0].findings, total);
  assert.equal(output.stages[0].blockingViolations, total);
  assert.equal(output.findings.length, total);
  assert.equal(result.stages[0].findings, total);
  assert.equal(result.stages[0].blockingViolations, blockers);
  assert.equal(result.blockingViolations, blockers);
  assert.equal(result.findings.length, total);
  assert.equal(result.findings.filter((f) => f.waived).length, total - blockers);
  assert.equal(result.findings.filter((f) => f.blocking).length, blockers);
  assert.equal(result.waivers.count, applied.length);
  assert.equal(result.waivers.findings, total - blockers);
  assert.deepEqual(result.waivers.applied.map((waiver) => waiver.findings), applied);
  assert.equal(metric(result, "findings.total"), total);
  assert.equal(metric(result, "findings.active"), blockers);
  assert.equal(metric(result, "findings.blocking"), blockers);
  const summary = blockers
    ? reportMessages("run_summary_failed", { count: blockers })
    : reportMessages("run_summary_passed_waivers", { waivers: applied.length, more: Number(total > applied.length), findings: total });
  assert.equal(resultSummary(result, reportMessages), summary);
}

function assertUncovered(result, rule, message) {
  const active = result.findings.filter((f) => !f.waived);
  assert.equal(active.length, 1);
  assert.equal(active[0].ruleId, rule);
  assert.equal(active[0].blockingReason, "blocking-tool");
  assert.ok(active[0].message.includes(message), active[0].message);
  assert.ok(findingLines(result, reportMessages).some((line) => line.includes(rule)));
}

for (const spec of [squawk, playwright]) {
  for (const [total, position] of [[199, 1], [200, 1], [200, 200], [201, 1], [201, 200], [201, 201]]) {
    test(`108: ${spec.name} fails with an uncovered blocker at position ${position} of ${total}`, async (t) => {
      const output = await spec.run(t, entries(total, position));
      const result = decide(output, [spec.waiver]);
      assertCounts(output, result, { total, blockers: 1, applied: [total - 1] });
      spec.assertReport(output, total);
      assertUncovered(result, spec.rule, uncoveredMessage);
    });
  }

  test(`108: ${spec.name} passes with exactly 200 covered blockers`, async (t) => {
    const output = await spec.run(t, entries(200));
    assertCounts(output, decide(output, [spec.waiver]), { total: 200, blockers: 0, applied: [200] });
    spec.assertReport(output, 200);
  });

  test(`108: ${spec.name} records every waiver match when all 201 blockers are covered`, async (t) => {
    const output = await spec.run(t, entries(201, 201));
    assertCounts(output, decide(output, [spec.waiver, spec.extraWaiver]), { total: 201, blockers: 0, applied: [200, 1] });
    spec.assertReport(output, 201);
  });

  test(`108: ${spec.name} fails in either report order without a waiver`, async (t) => {
    const records = entries(201, 201);
    for (const order of [records, [...records].reverse()]) {
      const result = decide(await spec.run(t, order), []);
      assertDecision(result, 201);
      assert.equal(result.waivers.findings, 0);
    }
  });

  test(`108: ${spec.name} caps the text preview after counting the full result`, async (t) => {
    const result = decide(await spec.run(t, entries(201, 1)), []);
    const preview = findingLines(result, reportMessages);
    assert.ok(preview.includes(reportMessages("run_text_findings_title", { count: 201 })));
    assert.ok(preview.includes(reportMessages("run_text_findings_more", { count: 151, runId: RUN_ID })));
    assert.equal(preview.filter((line) => /^ {2}[a-f0-9]{12} {2}/.test(line)).length, 50);
  });
}

function replayBenchmarks(t, names) {
  return replay(t, performanceAdapter, {
    tool: "pytest-benchmark", capability: "performance", contract: { harness: "pytest-benchmark", budgets: { "bench_*": 5 } },
    exitCode: 0, reportFile: "benchmark.json",
    report: { benchmarks: names.map((fullname) => ({ fullname, stats: { mean: 0.010 } })) },
  });
}

test("108: performance keeps all 101 breaches for the decision and for waiver accounting", async (t) => {
  const names = Array.from({ length: 101 }, (_, index) => `bench_case_${index + 1}`);
  const last = names.at(-1);
  const nativeWaivers = async (cases) => {
    const output = await replayBenchmarks(t, cases);
    // Locationless breaches share a rule. The native fingerprint identifies the benchmark across report orders.
    return output.findings.map(({ fingerprint }) => ({ ...WAIVER, fingerprint }));
  };
  const covered = await nativeWaivers(names.slice(0, -1));
  const uncovered = await nativeWaivers([last]);
  assert.equal(covered.length, 100);
  assert.equal(uncovered.length, 1);
  assert.equal(new Set([...covered, ...uncovered].map((waiver) => waiver.fingerprint)).size, 101);
  for (const [position, order] of [[1, [...names].reverse()], [101, names]]) {
    await t.test(`108: performance fails with an uncovered breach at position ${position} of 101`, async (subtest) => {
      const output = await replayBenchmarks(subtest, order);
      const result = decide(output, covered);
      assertCounts(output, result, { total: 101, blockers: 1, applied: Array(100).fill(1) });
      assert.equal(metric(output, "performance.breaches"), 101);
      assert.equal(metric(output, "performance.benchmarks"), 101);
      assert.equal(output.stages[0].reason, messages("perf_reason", {
        harness: "pytest-benchmark", version: VERSION, count: 101, breaches: 101,
      }));
      assertUncovered(result, "performance.budget-exceeded", `The benchmark ${last} took 10 ms on average, over its budget of 5 ms`);
    });
  }
  await t.test("108: performance passes and records all 101 covered breaches", async (subtest) => {
    const output = await replayBenchmarks(subtest, names);
    assertCounts(output, decide(output, [...covered, ...uncovered]), { total: 101, blockers: 0, applied: Array(101).fill(1) });
  });
});

function stage(number, fields = {}) {
  return { id: `check-${number}#lint`, state: "completed", ...fields };
}

function finding(number, blocking = false) {
  return {
    stageId: "check-1#lint", tool: "audit-fixture", ruleId: `lint.case-${number}`,
    category: "lint", severity: "medium", normalizedSeverity: "medium", blocking, waived: false, informational: !blocking,
    location: { path: "src/example.js", line: number },
    message: blocking ? `Blocking finding ${number}` : `Informational finding ${number}`,
  };
}

function handoff(stages, findings, required = [], locale = "en") {
  const requirements = required.map((id) => ({ id, required: true }));
  const outcome = computeDecision({ stages, requirements, resolved: true });
  return withLocale(locale, () => buildAgentContext(resultFixture({ ...outcome, requirements, findings, stages })));
}

function dataLines(context) {
  const lines = context.text.split("\n");
  return lines.slice(lines.indexOf(DATA_BEGIN) + 1, lines.indexOf(DATA_END));
}

function assertOmitted(context, category, counts, locale = "en") {
  const key = `agent_context_omitted_${category}`;
  const notice = translator("agent-context", locale)(key, counts);
  assert.notEqual(notice, key);
  for (const value of Object.values(counts)) assert.match(notice, new RegExp(`\\b${value}\\b`));
  assert.ok(context.text.includes(notice), `Expected the ${category} notice: ${notice}`);
  assert.ok(context.text.includes(FULL_REPORT));
}

test("67: reversing 51 findings and 101 stages keeps the only blocker and failed required stage visible", () => {
  const completed = Array.from({ length: 100 }, (_, index) => stage(index + 1, { blockingViolations: index === 0 ? 1 : 0 }));
  const failed = stage(101, { state: "error", reason: "Required linter report could not be read" });
  const stages = [...completed, failed];
  const findings = Array.from({ length: 51 }, (_, index) => finding(index + 1, index === 50));
  for (const [stageOrder, findingOrder] of [[stages, findings], [[...stages].reverse(), [...findings].reverse()]]) {
    const context = handoff(stageOrder, findingOrder, [failed.id]);
    const data = dataLines(context);
    assert.equal(context.decision, "failed");
    assert.equal(context.complete, false);
    const stageLines = data.filter((line) => /^- check-\d+#lint: /.test(line));
    assert.equal(stageLines.length, 100);
    assert.equal(stageLines[0], "- check-101#lint: error (Required linter report could not be read)");
    assert.equal(stageLines[1], "- check-1#lint: completed");
    const findingLines = data.filter((line) => line.startsWith("- [medium"));
    assert.equal(findingLines.length, 50);
    assert.equal(findingLines[0], "- [medium, blocking] lint.case-51 at src/example.js:51: Blocking finding 51");
    assertOmitted(context, "stages", { blocking: 0, other: 1 });
    assertOmitted(context, "findings", { blocking: 0, other: 1 });
  }
});

test("67: an overflow of blockers fills the 50 finding slots and reports both omitted counts with the full report command", () => {
  const findings = [finding(1), finding(2), ...Array.from({ length: 53 }, (_, index) => finding(index + 3, true))];
  for (const locale of ["en", "pt-BR"]) {
    const context = handoff([stage(1, { blockingViolations: 53 })], findings, [], locale);
    assert.equal(context.decision, "failed");
    assert.equal(context.complete, true);
    const rows = dataLines(context).filter((line) => /lint\.case-\d+/.test(line));
    assert.equal(rows.length, 50);
    assert.ok(rows.every((line) => line.includes("Blocking finding")));
    assertOmitted(context, "findings", { blocking: 3, other: 2 }, locale);
  }
});

test("67: stage-only overflow counts omitted blocking stages and gives the full report command", () => {
  const stages = Array.from({ length: 101 }, (_, index) => stage(index + 1, { blockingViolations: 1 }));
  // Isolate the stage cap with archived stage totals and no per-finding details.
  const context = handoff(stages, []);
  assert.equal(context.decision, "failed");
  assert.equal(context.complete, true);
  const rows = dataLines(context).filter((line) => /^- check-\d+#lint: /.test(line));
  assert.equal(rows.length, 100);
  assertOmitted(context, "stages", { blocking: 1, other: 0 });
});

test("67: a below-limit handoff still includes stage and finding details and the report command", () => {
  const context = handoff([stage(1)], [finding(1)]);
  assert.equal(context.schemaVersion, 1);
  assert.equal(context.runId, RUN_ID);
  assert.equal(context.decision, "passed");
  assert.equal(context.complete, true);
  assert.ok(dataLines(context).includes("- check-1#lint: completed"));
  assert.ok(dataLines(context).includes("- [medium] lint.case-1 at src/example.js:1: Informational finding 1"));
  assert.ok(context.text.includes(FULL_REPORT));
});
