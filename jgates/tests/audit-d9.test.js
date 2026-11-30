import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

process.env.JGATES_LOCALE = "en";
const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const load = (...parts) => import(pathToFileURL(path.join(dist, ...parts)).href);
const performance = await load("adapters", "performance", "index.js");
const { computeDecision } = await load("core", "contract", "index.js");
const { performanceAdapter } = performance;

const tool = "audit-performance";
const baselineFile = "baseline.json";
const search = "example.com/bench/BenchmarkSearch";
const scan = "example.com/bench/BenchmarkScan";
const retired = "example.com/bench/BenchmarkRetired";
const fastFile = "src/fast.bench.ts";
const slowFile = "src/slow.bench.ts";
const displayName = "suite > search";
const fastId = `${fastFile} :: ${displayName}`;
const slowId = `${slowFile} :: ${displayName}`;

function goOutput(searchNs, scanNs) {
  const lines = ["pkg: example.com/bench", `BenchmarkSearch-8 100 ${searchNs} ns/op`];
  if (scanNs !== undefined) lines.push(`BenchmarkScan-8 100 ${scanNs} ns/op`);
  return [...lines, "PASS", ""].join("\n");
}

function vitestFile(name, mean, task = "search") {
  return {
    name,
    status: "passed",
    assertionResults: [{
      fullName: "suite",
      status: "passed",
      benchmarks: [{ tasks: [{ name: task, latency: { mean } }] }],
    }],
  };
}

function workspace(t, { baseline, candidate, budgets, harness = "go-bench" } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-d9-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const workspacePath = path.join(root, "workspace");
  const runDir = path.join(root, "run");
  const outputsDir = path.join(runDir, "outputs");
  const logsDir = path.join(runDir, "logs");
  const env = { ...process.env, JGATES_IMAGE_JSON: path.join(root, "no-image.json") };
  fs.mkdirSync(workspacePath);
  fs.mkdirSync(logsDir, { recursive: true });
  const settings = { harness, maxRegressionPercent: 0 };
  const target = path.join(workspacePath, baselineFile);
  if (candidate !== undefined) fs.copyFileSync(candidate, target);
  if (baseline !== undefined) fs.writeFileSync(target, JSON.stringify(baseline));
  if (candidate !== undefined || baseline !== undefined) settings.baseline = baselineFile;
  if (budgets !== undefined) settings.budgets = budgets;

  const plan = performanceAdapter.plan({ dir: workspacePath, tool, config: { tools: { [tool]: settings } }, env });
  return { plan, context: { workspacePath, runDir, outputsDir, logsDir, env } };
}

// Keep the real planner contract and replay the harness at its planned command boundary.
async function execute(fixture, { stdout = "", files } = {}) {
  const { context, plan } = fixture;
  assert.equal(plan.availability.status, "available", plan.availability.reason);
  const outDir = path.join(context.outputsDir, "performance", tool);
  const source = [`process.stdout.write(${JSON.stringify(stdout)});`];
  if (files) {
    const report = JSON.stringify({ testResults: files });
    source.push(`require("node:fs").writeFileSync(${JSON.stringify(path.join(outDir, "bench.json"))}, ${JSON.stringify(report)});`);
  }
  const item = {
    id: `${tool}#performance`,
    tool,
    adapter: "performance",
    label: plan.label,
    requirement: "required",
    reason: { message: "Required performance comparison" },
    availability: plan.availability,
    versions: { toolVersion: plan.toolVersion },
    limits: { timeoutSeconds: 10 },
  };
  const invocation = {
    id: tool,
    adapter: "performance",
    contract: plan.contract,
    command: { ...plan.command, executable: process.execPath, args: ["-e", source.join("\n")], env: {} },
  };
  const output = await performanceAdapter.run(context, {
    groups: { willRun: [item] },
    invocations: [invocation],
  }, tool);
  const decision = computeDecision({ ...output, resolved: true });
  return { output, decision, candidate: path.join(outDir, "baseline-candidate.json"), comparison: path.join(outDir, "comparison.json") };
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const metric = (run, id) => run.output.metrics?.find((entry) => entry.id === `performance.${id}`);

function assertCompleted(run, decision, interpreted, blockingViolations = 0) {
  assert.equal(run.decision.decision, decision, JSON.stringify(run.output.stages));
  assert.equal(run.decision.exitCode, { passed: 0, failed: 1, incomplete: 2 }[decision]);
  assert.equal(run.decision.complete, interpreted);
  assert.equal(run.decision.blockingViolations, blockingViolations);
  assert.equal(run.output.stages.length, 1);
  const [stage] = run.output.stages;
  assert.equal(stage.state, "completed");
  // Omitted interpreted is the existing decision contract for a successfully read report.
  assert.equal(interpreted ? stage.interpreted !== false : stage.interpreted, interpreted);
  return stage.reason;
}

function assertComparison(run, { compared, added = [], retired = [], unusable = [], ambiguous = [] }) {
  const count = metric(run, "comparisons");
  assert.equal(count?.value, compared);
  assert.equal(count.unit, "count");
  const { compared: recorded, added: newNames, retired: retiredNames, unusable: badNames, ambiguous: ambiguousNames, ...inventories } =
    readJson(run.comparison);
  assert.equal(recorded, compared);
  assert.deepEqual([...newNames].sort(), [...added].sort());
  assert.deepEqual([...retiredNames].sort(), [...retired].sort());
  assert.deepEqual([...badNames].sort(), [...unusable].sort());
  assert.deepEqual([...ambiguousNames].sort(), [...ambiguous].sort());
  return JSON.stringify(inventories);
}

test("92: planning refuses an empty baseline and explains why zeros are unusable", (t) => {
  const { plan } = workspace(t, { baseline: {} });
  assert.equal(plan.availability.status, "unavailable");
  assert.ok(plan.availability.reason.includes(baselineFile));
  assert.match(plan.availability.reason, /empty|no usable/i);
  assert.match(plan.availability.reason, /zero/i);
});

test("92: a previously planned empty baseline cannot produce approval at runtime", async (t) => {
  const fixture = workspace(t, { baseline: { [search]: 1 } });
  // A plan produced before the planning guard could already contain an empty baseline.
  fixture.plan.contract = { ...fixture.plan.contract, baseline: {} };
  const run = await execute(fixture, { stdout: goOutput(1_000_000) });
  const reason = assertCompleted(run, "incomplete", false);
  assert.match(reason, /compar/i);
  assert.ok(reason.includes(search));
  assertComparison(run, { compared: 0, added: [search] });
});

test("92: disjoint inventories leave a required comparison incomplete", async (t) => {
  const run = await execute(workspace(t, { baseline: { [retired]: 1 } }), { stdout: goOutput(1_000_000) });
  const reason = assertCompleted(run, "incomplete", false);
  assert.match(reason, /compar/i);
  assert.ok(reason.includes(retired));
  assert.ok(reason.includes(search));
  assert.equal(metric(run, "benchmarks")?.value, 1);
  assert.equal(metric(run, "breaches")?.value, 0);
  const inventories = assertComparison(run, { compared: 0, retired: [retired], added: [search] });
  assert.ok(inventories.includes(JSON.stringify(retired)));
  assert.ok(inventories.includes(JSON.stringify(search)));
});

test("92: partial overlap passes with one comparison and reports both inventory changes", async (t) => {
  const run = await execute(workspace(t, { baseline: { benchmarks: { [search]: 1, [retired]: 3 } } }), {
    stdout: goOutput(1_000_000, 2_000_000),
  });
  const reason = assertCompleted(run, "passed", true);
  assert.ok(reason.includes(retired));
  assert.ok(reason.includes(scan));
  const inventories = assertComparison(run, { compared: 1, retired: [retired], added: [scan] });
  assert.ok(inventories.includes(JSON.stringify(retired)));
  assert.ok(inventories.includes(JSON.stringify(scan)));
  assert.equal(inventories.split(JSON.stringify(search)).length - 1, 2, "both inventories retain the shared name");
});

test("92: full overlap passes with evidence for both comparisons", async (t) => {
  const run = await execute(workspace(t, { baseline: { [search]: 1, [scan]: 2 } }), {
    stdout: goOutput(1_000_000, 2_000_000),
  });
  assertCompleted(run, "passed", true);
  assert.deepEqual(run.output.findings, []);
  assertComparison(run, { compared: 2 });
});

test("92: a satisfied budget cannot substitute for a disjoint baseline", async (t) => {
  const run = await execute(workspace(t, { baseline: { [retired]: 1 }, budgets: { "*BenchmarkSearch": 1 } }), {
    stdout: goOutput(1_000_000),
  });
  assertCompleted(run, "incomplete", false);
  assert.deepEqual(run.output.findings, []);
  assertComparison(run, { compared: 0, retired: [retired], added: [search] });
});

test("92: a budget breach still fails beside a disjoint baseline", async (t) => {
  const run = await execute(workspace(t, { baseline: { [retired]: 1 }, budgets: { "*BenchmarkSearch": 0.5 } }), {
    stdout: goOutput(1_000_000),
  });
  assertCompleted(run, "failed", false, 1);
  assertComparison(run, { compared: 0, retired: [retired], added: [search] });
  assert.equal(metric(run, "breaches")?.value, 1);
  assert.deepEqual(run.output.findings.map(({ ruleId, message, blocking }) => ({ ruleId, message, blocking })), [{
    ruleId: "performance.budget-exceeded",
    message: `The benchmark ${search} took 1 ms on average, over its budget of 0.5 ms (*BenchmarkSearch).`,
    blocking: true,
  }]);
});

test("92: a negative stored measurement remains an invalid baseline (control)", (t) => {
  const { plan } = workspace(t, { baseline: { [search]: -1 } });
  assert.deepEqual(plan.availability, {
    status: "unavailable",
    reason: `The baseline file ${baselineFile} is not a JSON object of benchmark names and mean times in milliseconds.`,
  });
});

test("92: a budget-only gate still passes at its limit and fails above it (control)", async (t) => {
  const budgets = { "*BenchmarkSearch": 1 };
  const within = await execute(workspace(t, { budgets }), { stdout: goOutput(1_000_000) });
  assertCompleted(within, "passed", true);
  assert.deepEqual(within.output.findings, []);
  const over = await execute(workspace(t, { budgets }), { stdout: goOutput(2_000_000) });
  assertCompleted(over, "failed", true, 1);
  assert.deepEqual(over.output.findings.map(({ ruleId }) => ruleId), ["performance.budget-exceeded"]);
});

test("93: the Go parser retains a positive 0.4 ns/op reading (control)", () => {
  assert.deepEqual(performance.parseGoBench(goOutput(0.4)), {
    ok: true,
    benchmarks: [{ name: search, meanMs: 0.4 / 1_000_000 }],
  });
});

test("93: the candidate and machine-readable metric round-trip the full mean", async (t) => {
  const run = await execute(workspace(t, { budgets: { [search]: 1 } }), { stdout: goOutput(0.4) });
  assertCompleted(run, "passed", true);
  assert.deepEqual(readJson(run.candidate), { benchmarks: { [search]: 0.4 / 1_000_000 } });
  const mean = metric(run, `mean.${search}`);
  assert.equal(mean?.unit, "ms");
  assert.equal(mean.value, 0.4 / 1_000_000);
});

test("93: reusing the emitted candidate at 0% rejects a slower 1 ms reading", async (t) => {
  const first = await execute(workspace(t, { budgets: { [search]: 1 } }), { stdout: goOutput(0.4) });
  const run = await execute(workspace(t, { candidate: first.candidate }), { stdout: goOutput(1_000_000) });
  assertCompleted(run, "failed", true, 1);
  assertComparison(run, { compared: 1 });
  assert.equal(metric(run, "breaches")?.value, 1);
  const [finding] = run.output.findings;
  assert.equal(finding.ruleId, "performance.regression");
  assert.equal(finding.blocking, true);
  assert.match(finding.message, /1 ms.*0%/);
  assert.ok(finding.message.includes(search));
  assert.ok(finding.message.includes(baselineFile));
});

test("93: a genuine zero is preserved and an equal stored zero is diagnosed as unusable", async (t) => {
  const first = await execute(workspace(t, { budgets: { [search]: 3, [scan]: 3 } }), {
    stdout: goOutput(0, 2_000_000),
  });
  assert.deepEqual(readJson(first.candidate), { benchmarks: { [search]: 0, [scan]: 2 } });
  assert.equal(metric(first, `mean.${search}`)?.value, 0);
  const run = await execute(workspace(t, { candidate: first.candidate }), { stdout: goOutput(0) });
  const reason = assertCompleted(run, "incomplete", false);
  assert.ok(reason.includes(search));
  assert.match(reason, /zero|unusable/i);
  assertComparison(run, { compared: 0, retired: [scan], unusable: [search] });
});

test("93: planning diagnoses an old rounded candidate with no positive mean", (t) => {
  const { plan } = workspace(t, { baseline: { benchmarks: { [search]: 0 } } });
  assert.equal(plan.availability.status, "unavailable");
  assert.ok(plan.availability.reason.includes(baselineFile));
  assert.match(plan.availability.reason, /zero/i);
});

test("94: same-named Vitest readings keep both file keys and metrics in either report order", async (t) => {
  const fast = vitestFile(`/workspace/${fastFile}`, 1);
  const slow = vitestFile("src\\slow.bench.ts", 10);
  for (const files of [[fast, slow], [slow, fast]]) {
    const run = await execute(workspace(t, { harness: "vitest-bench", budgets: { [displayName]: 10 } }), { files });
    assertCompleted(run, "passed", true);
    assert.equal(metric(run, "benchmarks")?.value, 2);
    assert.deepEqual(readJson(run.candidate), { benchmarks: { [fastId]: 1, [slowId]: 10 } });
    for (const [id, mean] of [[fastId, 1], [slowId, 10]]) {
      const entry = metric(run, `mean.${id}`);
      assert.equal(entry?.value, mean);
      assert.equal(entry.label, displayName);
    }
  }
});

test("94: a regression in either identically titled benchmark names its own file", async (t) => {
  const harness = "vitest-bench";
  const first = await execute(workspace(t, { harness, budgets: { [displayName]: 10 } }), {
    files: [vitestFile(fastFile, 1), vitestFile(slowFile, 10)],
  });
  for (const [fastMean, slowMean, regressedFile, otherFile] of [
    [5, 10, fastFile, slowFile],
    [1, 11, slowFile, fastFile],
  ]) {
    const run = await execute(workspace(t, { harness, candidate: first.candidate }), {
      files: [vitestFile(slowFile, slowMean), vitestFile(fastFile, fastMean)],
    });
    assertCompleted(run, "failed", true, 1);
    assertComparison(run, { compared: 2 });
    assert.equal(run.output.findings.length, 1);
    const [finding] = run.output.findings;
    assert.equal(finding.ruleId, "performance.regression");
    assert.equal(finding.blocking, true);
    assert.ok(finding.message.includes(displayName));
    const attribution = `${finding.message} ${finding.location?.path ?? ""}`;
    assert.ok(attribution.includes(regressedFile), attribution);
    assert.ok(!attribution.includes(otherFile), attribution);
  }
});

test("94: duplicate IDs are diagnosed before a candidate is written", async (t) => {
  const run = await execute(workspace(t, { harness: "vitest-bench", budgets: { [displayName]: 10 } }), {
    files: [vitestFile(`/workspace/${fastFile}`, 1), vitestFile(fastFile, 2)],
  });
  const reason = assertCompleted(run, "incomplete", false);
  assert.match(reason, /duplicate/i);
  assert.ok(reason.includes(fastId));
  assert.equal(fs.existsSync(run.candidate), false);
});

test("94: an ambiguous legacy title does not supply comparisons to two files", async (t) => {
  const run = await execute(workspace(t, { harness: "vitest-bench", baseline: { [displayName]: 10 } }), {
    files: [vitestFile(fastFile, 1), vitestFile(slowFile, 10)],
  });
  const reason = assertCompleted(run, "incomplete", false);
  assert.match(reason, /ambiguous/i);
  assert.ok(reason.includes(displayName));
  assert.equal(metric(run, "comparisons")?.value, 0);
  const comparison = readJson(run.comparison);
  assert.equal(comparison.compared, 0);
  assert.ok(comparison.ambiguous.includes(displayName) ||
    [fastId, slowId].every((id) => comparison.ambiguous.includes(id)), JSON.stringify(comparison));
});

test("94: distinct titles still pass with an unambiguous legacy baseline (control)", async (t) => {
  const run = await execute(workspace(t, {
    harness: "vitest-bench",
    baseline: { [displayName]: 1, "suite > scan": 10 },
  }), {
    files: [vitestFile(fastFile, 1), vitestFile(slowFile, 10, "scan")],
  });
  assertCompleted(run, "passed", true);
  assert.deepEqual(run.output.findings, []);
});

test("94: the older Vitest files format retains the normalized path when present", () => {
  const report = { files: [{
    name: "/workspace/src\\fast.bench.ts",
    groups: [{ fullName: "suite", benchmarks: [{ name: "search", mean: 1 }] }],
  }] };
  assert.deepEqual(performance.parseVitestBench(JSON.stringify(report), "/workspace"), {
    ok: true,
    benchmarks: [{ name: displayName, meanMs: 1, file: fastFile }],
  });
});

test("94: both Vitest parser formats keep the existing shape when no file is reported (control)", () => {
  const reports = [
    { files: [{ groups: [{ fullName: "suite", benchmarks: [{ name: "search", mean: 1 }] }] }] },
    { testResults: [vitestFile(undefined, 1)] },
  ];
  for (const report of reports) {
    assert.deepEqual(performance.parseVitestBench(JSON.stringify(report), "/workspace"), {
      ok: true,
      benchmarks: [{ name: displayName, meanMs: 1 }],
    });
  }
});
