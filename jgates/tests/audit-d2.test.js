import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

process.env.JGATES_LOCALE = "en";

const { cargoTestAdapter, parseLlvmCovSummary } = await import("../dist/adapters/cargo-test/index.js");
const { parseCobertura } = await import("../dist/adapters/dotnet-test/normalize.js");
const { jestAdapter } = await import("../dist/adapters/jest/index.js");
const { mutationAdapter, parseMutmutOutput, parseStrykerReport } = await import("../dist/adapters/mutation/index.js");
const testCommon = await import("../dist/adapters/test-common/index.js");
const { vitestAdapter, parseLineCoverage } = await import("../dist/adapters/vitest/index.js");
const { buildAgentContext } = await import("../dist/core/agent-context/index.js");
const { computeDecision } = await import("../dist/core/contract/index.js");
const metrics = await import("../dist/core/results/metrics.js");

const istanbul = (covered, total) => JSON.stringify({ total: { lines: { covered, total } } });
const llvm = (...pairs) => JSON.stringify({
  data: pairs.map(([covered, count]) => ({ totals: { lines: { covered, count } } })),
});
const cobertura = (covered, total) => (
  '<coverage lines-covered="' + covered + '" lines-valid="' + total + '"></coverage>'
);
const mutmut = (stats) => JSON.stringify(stats);
const stryker = (...statuses) => JSON.stringify({
  schemaVersion: "1",
  files: { "calc.js": { mutants: statuses.map((status, id) => ({ id: String(id), status })) } },
});

const coverageContract = { coverage: { requested: true, collected: true }, minimumSource: "coverage.minimum" };
const auditScratch = fileURLToPath(new URL("../../../_work/00-tmp/", import.meta.url));

async function runAdapter(t, adapter, capabilities, prepare) {
  const scratch = fs.existsSync(auditScratch) ? auditScratch : os.tmpdir();
  const root = fs.mkdtempSync(path.join(scratch, "jgates-audit-d2-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const workspacePath = path.join(root, "workspace");
  const runDir = path.join(root, "run");
  const outputsDir = path.join(runDir, "outputs");
  const logsDir = path.join(runDir, "logs");
  for (const dir of [workspacePath, outputsDir, logsDir]) fs.mkdirSync(dir, { recursive: true });

  const tool = adapter.manifest.id;
  const outDir = path.join(outputsDir, tool, tool);
  const { args, contract } = prepare({ workspacePath, runDir, outDir });
  const plan = {
    invocations: [{
      adapter: tool, id: tool, contract,
      command: { cwd: workspacePath, executable: process.execPath, args, env: {} },
    }],
    groups: {
      willRun: capabilities.map((capability) => ({
        adapter: tool, tool, id: tool + "#" + capability, label: capability,
        capabilities: [capability], requirement: "required",
        reason: { message: "Required by the ratio audit" },
        availability: { status: "available" },
        limits: { timeoutSeconds: 20 }, versions: { toolVersion: null },
      })),
    },
  };
  const env = Object.fromEntries(["PATH", "SystemRoot", "WINDIR"].flatMap((key) =>
    process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  const output = await adapter.run({ workspacePath, runDir, outputsDir, logsDir, env }, plan, tool);
  return { ...output, ...computeDecision({ ...output, resolved: true }), runId: "audit-d2", selection: {} };
}

function writeArtifact(file, body) {
  return "fs.mkdirSync(" + JSON.stringify(path.dirname(file)) + ", { recursive: true });\n"
    + "fs.writeFileSync(" + JSON.stringify(file) + ", " + JSON.stringify(body) + ");\n";
}

function runCargo(t, coverage, minimum = null) {
  return runAdapter(t, cargoTestAdapter, ["unit", "coverage"], ({ outDir }) => {
    const report = path.join(outDir, "llvm-cov.json");
    const stdout = "running 1 test\ntest tests::adds ... ok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n";
    return {
      args: ["-e", 'const fs = require("node:fs");\n' + writeArtifact(report, coverage) + "process.stdout.write(" + JSON.stringify(stdout) + ");"],
      contract: { ...coverageContract, report, minimum },
    };
  });
}

function runNodeCoverage(t, adapter, coverage, minimum = null) {
  const tool = adapter.manifest.id;
  return runAdapter(t, adapter, ["unit", "coverage"], ({ workspacePath, outDir }) => {
    const results = {
      success: true, numTotalTests: 1, numPassedTests: 1, numFailedTests: 0,
      testResults: [{
        name: path.join(workspacePath, "calc.test.js"), status: "passed",
        assertionResults: [{ title: "adds two numbers", status: "passed" }],
      }],
    };
    const script = 'const fs = require("node:fs");\n'
      + writeArtifact(path.join(outDir, tool + ".json"), JSON.stringify(results))
      + writeArtifact(path.join(outDir, "coverage", "coverage-summary.json"), coverage);
    return {
      args: ["-e", script, "--", tool === "vitest" ? "--coverage.enabled=true" : "--coverage"],
      contract: { ...coverageContract, minimum },
    };
  });
}

function runMutmut(t, stats, minimum) {
  return runAdapter(t, mutationAdapter, ["mutation"], ({ workspacePath, runDir }) => {
    // The adapter invokes the same executable with run, results and export-cicd-stats in its isolated copy.
    fs.writeFileSync(path.join(workspacePath, "run"), "");
    fs.writeFileSync(path.join(workspacePath, "results"), "");
    fs.writeFileSync(path.join(workspacePath, "export-cicd-stats"),
      'const fs = require("node:fs");\n' + writeArtifact(path.join("mutants", "mutmut-cicd-stats.json"), mutmut(stats)));
    return {
      args: ["run"],
      contract: {
        engine: "mutmut", source: workspacePath, workDir: path.join(runDir, "mutation-copy"),
        minimum, minimumSource: "tools.minimumScore",
      },
    };
  });
}

function runStryker(t, statuses, minimum) {
  return runAdapter(t, mutationAdapter, ["mutation"], ({ workspacePath, runDir }) => {
    const report = path.join("reports", "mutation", "mutation.json");
    return {
      args: ["-e", 'const fs = require("node:fs");\n' + writeArtifact(report, stryker(...statuses))],
      contract: {
        engine: "stryker", source: workspacePath, workDir: path.join(runDir, "mutation-copy"),
        minimum, minimumSource: "tools.minimumScore",
      },
    };
  });
}

function assertDecision(result, decision, exitCode) {
  assert.equal(result.decision, decision, JSON.stringify(result.stages));
  assert.equal(result.exitCode, exitCode);
  assert.equal(result.complete, decision !== "incomplete");
}

function resultStage(result, capability) {
  const stage = result.stages.find((s) => s.id.endsWith("#" + capability));
  assert.ok(stage, "missing " + capability + " stage");
  assert.equal(stage.state, "completed", stage.reason);
  return stage;
}

function resultMetric(result, id) {
  const metric = result.metrics?.find((m) => m.id === id);
  assert.ok(metric, "missing " + id + " metric");
  return metric;
}

function assertMeasured(result, id, numerator, denominator, value) {
  const metric = resultMetric(result, id);
  assert.notEqual(metric.measured, false);
  assert.equal(metric.numerator, numerator);
  assert.equal(metric.denominator, denominator);
  assert.equal(metric.value, value);
}

function assertUnmeasured(result, id) {
  const metric = resultMetric(result, id);
  assert.equal(metric.measured, false);
  assert.equal(metric.value, undefined);
}

test("60: Cargo measures 8/10 as 80% and satisfies a required 80% minimum", async (t) => {
  const result = await runCargo(t, llvm([8, 10]), 80);
  assertDecision(result, "passed", 0);
  assertMeasured(result, "coverage.lines", 8, 10, 80);
  assert.match(resultStage(result, "coverage").reason, /80%.*8 of 10/);
});

for (const [artifact, read] of [
  ["Istanbul total.lines", () => parseLineCoverage(istanbul(12, 10))],
  ["LLVM data[0]", () => parseLlvmCovSummary(llvm([12, 10]))],
  ["Cobertura file index", () => parseCobertura([cobertura(12, 10)])],
]) {
  test("60: " + artifact + " rejects 12/10 and identifies the artifact", () => {
    const result = read();
    assert.equal(result.ok, false);
    assert.match(result.problem, /12.*10/);
    assert.match(result.problem, {
      "Istanbul total.lines": /total\.lines/i,
      "LLVM data[0]": /data\[0\]/i,
      "Cobertura file index": /cobertura.*\b(?:0|1)\b/i,
    }[artifact]);
  });
}

test("60: multi-file Cobertura rejects a bad pair even when the aggregate is plausible", () => {
  const result = parseCobertura([cobertura(8, 10), cobertura(12, 10)]);
  assert.equal(result.ok, false);
  assert.match(result.problem, /cobertura.*\b(?:1|2)\b.*12.*10/i);
});

for (const [name, pairs, artifact] of [
  ["a 12/10 report", [[12, 10]], /data\[0\]/],
  ["a second bad entry whose aggregate would be 100%", [[8, 10], [12, 10]], /data\[1\]/],
]) {
  test("60: required Cargo coverage is incomplete for " + name, async (t) => {
    const result = await runCargo(t, llvm(...pairs), 100);
    assertDecision(result, "incomplete", 2);
    const stage = resultStage(result, "coverage");
    assert.equal(stage.interpreted, false);
    assert.match(stage.reason, /could not be read/i);
    assert.match(stage.reason, artifact);
    assert.match(stage.reason, /12.*10/);
    assertUnmeasured(result, "coverage.lines");
    assert.deepEqual(result.findings, []);
  });
}

test("60: the shared count validator rejects nonfinite, fractional, negative and contradictory pairs", () => {
  for (const [numerator, denominator] of [[NaN, 10], [0, Infinity], [-1, 10], [0, -1], [1.5, 10], [1, 10.5], [12, 10]]) {
    const problem = metrics.validateRatioCounts(numerator, denominator);
    assert.equal(typeof problem, "string");
    assert.ok(problem.length > 0);
    assert.deepEqual(metrics.compareRatio(numerator, denominator, null), { status: "invalid", problem });
  }
  assert.equal(metrics.validateRatioCounts(8, 10), null);
  assert.equal(metrics.validateRatioCounts(0, 0), null);
  assert.throws(() => metrics.ratioMetric({ numerator: 12, denominator: 10 }), RangeError);
});

const thresholds = [
  { numerator: 49_999, denominator: 50_000, minimum: 100, display: 99.99, meets: false },
  { numerator: 50_000, denominator: 50_000, minimum: 100, display: 100, meets: true },
  { numerator: 199, denominator: 200, minimum: 99.5, display: 99.5, meets: true },
  { numerator: 1_989, denominator: 2_000, minimum: 99.5, display: 99.45, meets: false },
  { numerator: 198_999, denominator: 200_000, minimum: 99.5, display: 99.5, meets: false },
];

for (const [name, run, stage, metric, rule] of [
  ["Cargo coverage", (t, n, d, min) => runCargo(t, llvm([n, d]), min),
    "coverage", "coverage.lines", "cargo-test.coverage-below-minimum"],
  ["Jest coverage", (t, n, d, min) => runNodeCoverage(t, jestAdapter, istanbul(n, d), min),
    "coverage", "coverage.lines", "jest.coverage-below-minimum"],
  ["mutmut score", (t, n, d, min) => runMutmut(t, { total: d, killed: n, survived: d - n }, min),
    "mutation", "mutation.score", "mutation.score-below-minimum"],
]) {
  for (const { numerator, denominator, minimum, display, meets } of thresholds) {
    test("61: " + name + " " + numerator + "/" + denominator + " against " + minimum + "% " + (meets ? "passes" : "fails"), async (t) => {
      const result = await run(t, numerator, denominator, minimum);
      assertDecision(result, meets ? "passed" : "failed", meets ? 0 : 1);
      assert.equal(resultStage(result, stage).blockingViolations ?? 0, meets ? 0 : 1);
      assertMeasured(result, metric, numerator, denominator, display);
      const findings = result.findings.filter((finding) => finding.blocking);
      assert.deepEqual(findings.map((finding) => finding.ruleId), meets ? [] : [rule]);
      if (!meets) {
        assert.match(findings[0].message.replace(/,/g, ""), new RegExp(numerator + " of " + denominator));
        assert.match(findings[0].message, /below the minimum/i);
      }
    });
  }
}

test("61: the 4999/5000 Cargo control remains below 100%", async (t) => {
  const result = await runCargo(t, llvm([4_999, 5_000]), 100);
  assertDecision(result, "failed", 1);
  assertMeasured(result, "coverage.lines", 4_999, 5_000, 99.98);
});

test("61: display rounding never reaches 0 or 100 prematurely", () => {
  assert.equal(metrics.ratioMetric({ numerator: 49_999, denominator: 50_000 }).value, 99.99);
  assert.equal(metrics.ratioMetric({ numerator: 1, denominator: 50_000 }).value, 0.01);
  assert.equal(metrics.displayPercent(49_999, 50_000), 99.99);
  assert.equal(metrics.displayPercent(1, 50_000), 0.01);
});

test("61: exact comparisons handle minimums, maximums and absent limits independently of display", () => {
  for (const { numerator, denominator, minimum, display, meets } of thresholds) {
    assert.deepEqual(metrics.compareRatio(numerator, denominator, { percent: minimum, direction: "atLeast" }),
      { status: "measured", numerator, denominator, percent: display, meets });
  }
  const limit = { percent: 99.5, direction: "atMost" };
  assert.equal(metrics.compareRatio(199, 200, limit).meets, true);
  assert.equal(metrics.compareRatio(198_999, 200_000, limit).meets, true);
  assert.equal(metrics.compareRatio(199_001, 200_000, limit).meets, false);
  assert.equal(metrics.compareRatio(199, 200, null).meets, null);
});

for (const [tool, run] of [
  ["Cargo", (t, n, d) => runCargo(t, llvm([n, d]))],
  ["Vitest", (t, n, d) => runNodeCoverage(t, vitestAdapter, istanbul(n, d))],
]) {
  test("63: " + tool + " 0/0 leaves required coverage incomplete and tells the agent it was not measured", async (t) => {
    const result = await run(t, 0, 0);
    assert.notEqual(resultStage(result, "unit").interpreted, false);
    assertDecision(result, "incomplete", 2);
    const stage = resultStage(result, "coverage");
    assert.equal(stage.interpreted, false);
    assert.match(stage.reason, /not measured/i);
    assertUnmeasured(result, "coverage.lines");
    assert.match(buildAgentContext(result).text, /^- coverage\.lines: not measured\b/m);
  });

  for (const [covered, display] of [[0, 0], [10, 100]]) {
    test("63: " + tool + " reports " + covered + "/10 as measured " + display + "%", async (t) => {
      const result = await run(t, covered, 10);
      assertDecision(result, "passed", 0);
      assert.notEqual(resultStage(result, "coverage").interpreted, false);
      assertMeasured(result, "coverage.lines", covered, 10, display);
      assert.ok(buildAgentContext(result).text.split("\n").includes("- coverage.lines: " + display + "% (" + covered + "/10)"));
    });
  }
}

test("63: zero denominator has no ratio, while zero covered lines can be measured", () => {
  assert.throws(() => metrics.ratioMetric({ numerator: 0, denominator: 0 }), RangeError);
  const limit = { percent: 1, direction: "atLeast" };
  assert.deepEqual(metrics.compareRatio(0, 0, limit), { status: "unmeasured" });
  assert.deepEqual(metrics.compareRatio(0, 10, limit),
    { status: "measured", numerator: 0, denominator: 10, percent: 0, meets: false });
});

test("63: the shared coverage judge distinguishes missing, invalid, empty and measured evidence", () => {
  const { judgeCoverage } = testCommon;
  const reading = (covered, total) => ({ ok: true, covered, total, basis: "lines", format: "test report" });
  assert.equal(judgeCoverage(null, null).kind, "unreadable");
  assert.deepEqual(judgeCoverage({ ok: false, problem: "coverage-summary.json was not written" }, null),
    { kind: "unreadable", problem: "coverage-summary.json was not written" });
  const invalid = judgeCoverage(reading(12, 10), 100);
  assert.equal(invalid.kind, "invalid");
  assert.match(invalid.problem, /12.*10/);
  assert.deepEqual(judgeCoverage(reading(0, 0), 100), { kind: "unmeasured" });
  assert.deepEqual(judgeCoverage(reading(0, 10), null), { kind: "measured", covered: 0, total: 10, percent: 0, below: null });
  assert.deepEqual(judgeCoverage(reading(49_999, 50_000), 100),
    { kind: "measured", covered: 49_999, total: 50_000, percent: 99.99, below: true });
});

test("66: one killed out of ten reported mutants cannot approve a required 100% score", async (t) => {
  const stats = { total: 10, killed: 1, survived: 0 };
  const result = await runMutmut(t, stats, 100);
  assertDecision(result, "incomplete", 2);
  const stage = resultStage(result, "mutation");
  assert.equal(stage.interpreted, false);
  assert.match(stage.reason, /account|missing|unexplained/i);
  for (const count of [1, 10]) assert.match(stage.reason, new RegExp("\\b" + count + "\\b"));
  assertUnmeasured(result, "mutation.score");
  assert.deepEqual(result.findings.filter((finding) => finding.blocking), []);

  const reading = parseMutmutOutput(mutmut(stats), "");
  assert.equal(reading.total, 10);
  assert.equal(reading.killed, 1);
  assert.equal(reading.survived, 0);
  assert.equal(reading.accounting.complete, false);
  assert.ok(reading.accounting.missing);
  assert.equal(reading.score, null);
});

test("66: the mutation_accounting_incomplete reason is catalogued in English and Brazilian Portuguese", () => {
  for (const locale of ["en", "pt-BR"]) {
    const url = new URL("../src/i18n/mutation." + locale + ".json", import.meta.url);
    const { mutation_accounting_incomplete: message } = JSON.parse(fs.readFileSync(url, "utf8"));
    assert.equal(typeof message, "string", locale);
    assert.ok(message.trim(), locale);
  }
});

test("66: complete mutmut stats report 1/10 as 10% and satisfy an exact 10% minimum", async (t) => {
  const stats = { total: 10, killed: 1, survived: 9 };
  const result = await runMutmut(t, stats, 10);
  assertDecision(result, "passed", 0);
  assertMeasured(result, "mutation.score", 1, 10, 10);
});

test("66: mutmut reconciles all terminal count fields with the reported total", () => {
  const reading = parseMutmutOutput(mutmut({
    total: 10, killed: 1, survived: 1, segfault: 1, timeout: 1, no_tests: 2, suspicious: 1, skipped: 3,
  }), "");
  assert.deepEqual(reading.accounting, { complete: true, missing: null });
  assert.equal(reading.detected, 3);
  assert.equal(reading.valid, 7);
  assert.equal(reading.excluded, 3);
  assert.equal(reading.score, 42.86);
});

test("66: mutmut accounting is incomplete when the category counts exceed the reported total", () => {
  const reading = parseMutmutOutput(mutmut({ total: 10, killed: 2, survived: 9 }), "");
  assert.equal(reading.total, 10);
  assert.equal(reading.killed, 2);
  assert.equal(reading.survived, 9);
  assert.equal(reading.accounting.complete, false);
  assert.ok(reading.accounting.missing);
  assert.equal(reading.score, null);
});

test("66: legitimately skipped mutmut mutants reconcile the total without changing the denominator", async (t) => {
  const stats = { total: 10, killed: 1, survived: 4, skipped: 5 };
  const result = await runMutmut(t, stats, 20);
  assertDecision(result, "passed", 0);
  assertMeasured(result, "mutation.score", 1, 5, 20);
  const reading = parseMutmutOutput(mutmut(stats), "");
  assert.equal(reading.excluded, 5);
  assert.deepEqual(reading.accounting, { complete: true, missing: null });
});

for (const key of ["not_checked", "check_was_interrupted_by_user"]) {
  test("66: mutmut " + key + " is unfinished even when the reported total reconciles", () => {
    const reading = parseMutmutOutput(mutmut({ total: 10, killed: 1, survived: 0, [key]: 9 }), "");
    assert.equal(reading.ok, true);
    assert.equal(reading.total, 10);
    assert.equal(reading.killed, 1);
    assert.equal(reading.unfinished, 9);
    assert.equal(reading.accounting.complete, false);
    assert.ok(reading.accounting.missing);
    assert.equal(reading.score, null);
  });
}
test("66: Stryker accounts for all known terminal statuses and excludes legitimate non-scoring mutants", () => {
  const reading = parseStrykerReport(stryker("Killed", "Timeout", "Survived", "NoCoverage", "Ignored", "CompileError", "RuntimeError"));
  assert.equal(reading.ok, true);
  assert.equal(reading.detected, 2);
  assert.equal(reading.valid, 4);
  assert.equal(reading.excluded, 3);
  assert.equal(reading.score, 50);
  assert.deepEqual(reading.accounting, { complete: true, missing: null });
});

for (const [status, counter] of [["Pending", "unfinished"], ["UnrecognizedStatus", "unknown"]]) {
  test("66: Stryker " + status + " makes accounting and the required gate incomplete without losing the raw counts", async (t) => {
    const result = await runStryker(t, ["Killed", status], 100);
    assertDecision(result, "incomplete", 2);
    assert.equal(resultStage(result, "mutation").interpreted, false);
    assertUnmeasured(result, "mutation.score");

    const reading = parseStrykerReport(stryker("Killed", status));
    assert.equal(reading.ok, true);
    assert.equal(reading.killed, 1);
    assert.equal(reading.excluded, 0);
    assert.equal(reading[counter], 1);
    assert.equal(reading.accounting.complete, false);
    assert.ok(reading.accounting.missing);
    assert.equal(reading.score, null);
  });
}
