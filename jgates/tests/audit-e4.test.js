import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { routes } from "../dist/server/routes/architecture.js";

const route = routes.find(({ method, path }) => method === "GET" && path === "/api/config/architecture");
const workspaceId = `ws_${"4".repeat(16)}`;
const runStart = Date.UTC(2026, 10, 28);
const startedAt = (index) => new Date(runStart + index * 60_000).toISOString();

function archive(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-e4-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const projectDir = path.join(root, "project");
  const runs = path.join(home, "workspaces", workspaceId, "runs");
  fs.mkdirSync(projectDir);
  fs.mkdirSync(runs, { recursive: true });
  return { server: { home, projectDir, workspace: { id: workspaceId }, log: () => {} }, runs };
}

function writeRun(runs, runId, index) {
  const dir = path.join(runs, runId);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify({ startedAt: startedAt(index) }));
  return dir;
}

function writeInstance(run, tool, instance, artifact, ini) {
  const dir = path.join(run, "outputs", tool, instance);
  fs.mkdirSync(dir, { recursive: true });
  if (artifact !== undefined) fs.writeFileSync(path.join(dir, "coverage.json"), JSON.stringify(artifact));
  if (ini !== undefined) fs.writeFileSync(path.join(dir, "importlinter.ini"), ini);
}

async function getEvidence(server) {
  const { status, json } = await route.handler({ server });
  assert.equal(status, 200);
  assert.equal(json.status, "OK");
  return json.evidence;
}

function partialCoverage(extractor, sample) {
  return {
    status: "partial",
    extractor,
    nodes: 9,
    edges: 7,
    unresolved: 2,
    unresolvedSample: [sample],
    reasons: [{ code: "unresolved-dependencies", count: 2, message: "2 dependencies could not be resolved" }],
  };
}

function completeCoverage(extractor) {
  return { status: "complete", extractor, nodes: 1, edges: 0, unresolved: 0, unresolvedSample: [], reasons: [] };
}

function envelope(coverage) {
  const verified = coverage.status === "complete";
  return {
    state: verified ? "passed" : "incomplete",
    verified,
    reason: verified ? null : coverage.reasons[0].message,
    coverage,
    rules: [],
  };
}

function assertMeasurements(row, expected) {
  const { status, extractor, nodes, edges, unresolved, sample, reasons } = row;
  const { unresolvedSample, ...measurements } = expected;
  assert.deepEqual({ status, extractor, nodes, edges, unresolved, sample, reasons }, { ...measurements, sample: unresolvedSample });
}

for (const { tool, sample } of [
  { tool: "import-linter", sample: { from: "domain/model.py", specifier: "shared.missing", reason: "module not found" } },
  { tool: "dependency-cruiser", sample: { from: "src/domain/model.ts", specifier: "@shared/missing", reason: "alias unresolved" } },
]) {
  test(`84: ${tool} partial coverage is returned as archived`, async (t) => {
    const { runs, server } = archive(t);
    const run = writeRun(runs, "run_architecture", 0);
    const coverage = partialCoverage(tool, sample);
    const artifact = envelope(coverage);
    writeInstance(run, tool, "domain", tool === "import-linter" ? { ...artifact, skippedRules: [] } : artifact);

    const evidence = await getEvidence(server);
    assert.equal(evidence.runId, "run_architecture");
    assert.equal(evidence.coverage.length, 1);
    const [row] = evidence.coverage;
    assertMeasurements(row, coverage);
    assert.equal(row.tool, tool);
    assert.equal(row.shape, "envelope");
    assert.equal(row.state, "incomplete");
    assert.equal(row.verified, false);
  });
}

test("84: a complete graph preserves measured zero counts", async (t) => {
  const { runs, server } = archive(t);
  const run = writeRun(runs, "run_complete", 0);
  const tool = "dependency-cruiser";
  const coverage = completeCoverage(tool);
  writeInstance(run, tool, "web", { ...envelope(coverage), schemaVersion: 1, tool, instance: "web" });

  const evidence = await getEvidence(server);
  assert.equal(evidence.coverage.length, 1);
  const [row] = evidence.coverage;
  assertMeasurements(row, coverage);
  assert.equal(row.shape, "current");
  assert.equal(row.state, "passed");
  assert.equal(row.verified, true);
});

test("84: damaged coverage names the invalid field and exposes null counts", async (t) => {
  const { runs, server } = archive(t);
  const run = writeRun(runs, "run_damaged", 0);
  const tool = "import-linter";
  const artifact = envelope({ ...completeCoverage(tool), nodes: -1 });
  writeInstance(run, tool, "domain", artifact);

  const evidence = await getEvidence(server);
  assert.equal(evidence.runId, "run_damaged");
  assert.equal(evidence.coverage.length, 1);
  const [{ problem, problemDetail, nodes, edges, unresolved }] = evidence.coverage;
  assert.equal(problem, "malformed");
  assert.match(problemDetail, /\bnodes\b/i);
  assert.deepEqual({ nodes, edges, unresolved }, { nodes: null, edges: null, unresolved: null });
});

test("84: missing coverage keeps its instance visible with null counts", async (t) => {
  const { runs, server } = archive(t);
  const run = writeRun(runs, "run_missing", 0);
  writeInstance(run, "import-linter", "domain", undefined, "[importlinter]\nroot_package = domain\n");

  const evidence = await getEvidence(server);
  assert.equal(evidence.runId, "run_missing");
  assert.equal(evidence.coverage.length, 1);
  const [{ tool, instance, problem, nodes, edges, unresolved }] = evidence.coverage;
  assert.deepEqual({ tool, instance, problem, nodes, edges, unresolved }, {
    tool: "import-linter", instance: "domain", problem: "missing", nodes: null, edges: null, unresolved: null,
  });
});

test("84: legacy flat coverage retains its measurements and is identified", async (t) => {
  const { runs, server } = archive(t);
  const run = writeRun(runs, "run_legacy", 0);
  const tool = "import-linter";
  const coverage = partialCoverage(tool, { from: "legacy/api.py", specifier: "old_contract" });
  writeInstance(run, tool, "legacy", coverage);

  const evidence = await getEvidence(server);
  assert.equal(evidence.coverage.length, 1);
  const [row] = evidence.coverage;
  assertMeasurements(row, coverage);
  assert.equal(row.shape, "legacy-flat");
});

test("85: each instance keeps its own coverage and generated INI in stable order", async (t) => {
  const tool = "import-linter";
  const instances = [
    { id: "alpha", nodes: 3, text: "[importlinter]\nroot_package = alpha\n" },
    { id: "beta", nodes: 8, text: "[importlinter]\nroot_package = beta\n" },
  ];
  const { runs, server } = archive(t);
  const forward = writeRun(runs, "run_forward", 0);
  for (const { id, nodes, text } of instances) {
    writeInstance(forward, tool, id, envelope({ ...completeCoverage(tool), nodes }), text);
  }
  const first = await getEvidence(server);

  const reverse = writeRun(runs, "run_reverse", 1);
  for (const { id, nodes, text } of [...instances].reverse()) {
    writeInstance(reverse, tool, id, envelope({ ...completeCoverage(tool), nodes }), text);
  }
  // Some filesystems enumerate alphabetically regardless of creation order.
  const reverseToolDir = path.join(reverse, "outputs", tool);
  const readdir = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (dir, options) => {
    const entries = readdir(dir, options);
    if (dir !== reverseToolDir) return entries;
    const name = (entry) => typeof entry === "string" ? entry : entry.name;
    return entries.sort((a, b) => name(b).localeCompare(name(a)));
  });
  const second = await getEvidence(server);

  assert.equal(first.runId, "run_forward");
  assert.equal(second.runId, "run_reverse");
  for (const { coverage, generated } of [first, second]) {
    assert.deepEqual(coverage.map(({ tool, instance, nodes }) => ({ tool, instance, nodes })),
      instances.map(({ id, nodes }) => ({ tool, instance: id, nodes })));
    assert.deepEqual(generated, instances.map(({ id, text }) => ({
      tool, instance: id, file: `outputs/${tool}/${id}/importlinter.ini`, format: "ini", text, truncated: false,
    })));
  }
});

for (const newerRuns of [14, 15, 40]) {
  test(`86: the latest architecture evidence is found behind ${newerRuns} newer runs`, async (t) => {
    const { runs, server } = archive(t);
    const tool = "import-linter";
    const artifact = envelope(completeCoverage(tool));
    const text = "[importlinter]\nroot_package = latest\n";
    const older = writeRun(runs, "run_older_architecture", 0);
    writeInstance(older, tool, "older", artifact, "[importlinter]\nroot_package = older\n");
    const latest = writeRun(runs, "run_latest_architecture", 1);
    writeInstance(latest, tool, "latest", artifact, text);
    for (let index = 0; index < newerRuns; index += 1) writeRun(runs, `run_unrelated_${index}`, index + 2);

    const evidence = await getEvidence(server);
    assert.equal(evidence.runId, "run_latest_architecture");
    assert.equal(evidence.startedAt, startedAt(1));
    assert.equal(evidence.coverage.length, 1);
    assert.deepEqual(evidence.generated.map(({ text }) => text), [text]);
  });
}

test("86: an empty history keeps the empty evidence state", async (t) => {
  const { server } = archive(t);
  assert.deepEqual(await getEvidence(server), { runId: null, startedAt: null, coverage: [], generated: [] });
});
