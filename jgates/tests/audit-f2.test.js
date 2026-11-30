import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readReport } from "../dist/adapters/generic-command/report.js";
import { createRunDir, registerWorkspace } from "../dist/core/home/index.js";
import { anchorOf, assignFingerprints, compareWithBaseline, markBaselineState } from "../dist/core/results/index.js";
import { routes as historyRoutes } from "../dist/server/routes/history.js";
import { routes as resultRoutes } from "../dist/server/routes/results.js";

function fileFinding(file) {
  return {
    tool: "ruff", stageId: "ruff", ruleId: "E100", severity: "high", normalizedSeverity: "high",
    message: "Example finding", blocking: true, waived: false, location: { path: file, line: 1 },
  };
}

function compare(before, after) {
  const baseline = { runId: "baseline", findings: before, selection: { scope: "workspace" } };
  const comparison = compareWithBaseline(baseline, { ...baseline, findings: after });
  const marked = markBaselineState(after, baseline);
  return {
    kept: comparison.kept,
    new: comparison.new,
    resolved: comparison.resolved.map((finding) => finding.fingerprint),
    matchedBy: comparison.matchedBy,
    states: marked.map((finding) => finding.baselineState),
  };
}

test("40: equivalent relative paths match the same finding", () => {
  const spellings = ["./src/a.ts", "src\\a.ts", "src//a.ts"];
  const before = assignFingerprints([fileFinding("src/a.ts")]);
  for (const file of spellings) {
    const after = assignFingerprints([fileFinding(file)]);
    assert.equal(after[0].fingerprint, before[0].fingerprint, file);
    assert.deepEqual(compare(before, after), {
      kept: 1, new: 0, resolved: [], matchedBy: "fingerprint", states: ["unchanged"],
    }, file);
  }
});

test("40: different files and case-distinct paths remain separate", () => {
  const before = assignFingerprints([fileFinding("src/a.ts")]);
  for (const file of ["src/b.ts", "src/A.ts"]) {
    const after = assignFingerprints([fileFinding(file)]);
    assert.notEqual(after[0].fingerprint, before[0].fingerprint, file);
    assert.deepEqual(compare(before, after), {
      kept: 0, new: 1, resolved: [before[0].fingerprint], matchedBy: "fingerprint", states: ["new"],
    }, file);
  }
});

function scratchDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-f2-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function junitFinding(dir, name, message) {
  const file = name + ".xml";
  fs.writeFileSync(path.join(dir, file), [
    '<testsuite name="suite" tests="1" failures="1" errors="0" skipped="0">',
    '  <testcase classname="suite" name="' + name + '">',
    '    <failure message="' + message + '"/>',
    "  </testcase>",
    "</testsuite>",
  ].join("\n"));
  const report = readReport({ kind: "junit", file }, {
    tool: "project-tests", stageId: "project-tests", outDir: dir, workspacePath: dir, cwd: dir,
  });
  assert.equal(report.ok, true, report.reason);
  assert.equal(report.blocking, 1);
  assert.equal(report.findings.length, 1);
  const [finding] = report.findings;
  assert.equal(finding.location, undefined);
  assert.equal(finding.ruleId, "test-failed");
  assert.equal(finding.blockingReason, "blocking-tool");
  assert.ok(finding.message.endsWith("suite::" + name + ": " + message), finding.message);
  return finding;
}

test("56: replacing the failing JUnit test adds one finding and resolves one", (t) => {
  const dir = scratchDir(t);
  const checkout = junitFinding(dir, "test_checkout", "expected equality");
  const delivery = junitFinding(dir, "test_delivery", "expected equality");
  const before = assignFingerprints([checkout]);
  const after = assignFingerprints([delivery]);
  assert.equal(before[0].fingerprint, "jgf1:f602c70ddec7246ece2367d33838b260");
  assert.equal(after[0].fingerprint, before[0].fingerprint);
  assert.equal(before[0].nativeFingerprint, checkout.fingerprint);
  assert.equal(after[0].nativeFingerprint, delivery.fingerprint);
  assert.notEqual(before[0].nativeFingerprint, after[0].nativeFingerprint);
  assert.deepEqual(compare(before, after), {
    kept: 0, new: 1, resolved: [before[0].fingerprint], matchedBy: "identity", states: ["new"],
  });
  assert.equal(before[0].identity, "suite::test_checkout");
  assert.equal(after[0].identity, "suite::test_delivery");
});

test("56: rewording a failure keeps the same JUnit test by native identity", (t) => {
  const dir = scratchDir(t);
  const before = assignFingerprints([junitFinding(dir, "test_checkout", "expected equality")]);
  const after = assignFingerprints([junitFinding(dir, "test_checkout", "values differ")]);
  assert.notEqual(before[0].message, after[0].message);
  assert.deepEqual(compare(before, after), {
    kept: 1, new: 0, resolved: [], matchedBy: "identity", states: ["unchanged"],
  });
});

test("56: a legacy JUnit archive falls back to the waiver-compatible v1 fingerprint", (t) => {
  const dir = scratchDir(t);
  const { identity: _identity, ...legacy } = junitFinding(dir, "test_checkout", "expected equality");
  const before = assignFingerprints([legacy]);
  const after = assignFingerprints([junitFinding(dir, "test_delivery", "expected equality")]);
  assert.deepEqual(compare(before, after), {
    kept: 1, new: 0, resolved: [], matchedBy: "fingerprint", states: ["unchanged"],
  });
});

function anchoredFinding(file, lineText) {
  const finding = fileFinding(file);
  return { ...finding, anchor: anchorOf({ tool: finding.tool, ruleId: finding.ruleId, path: file, lineText, position: 0 }) };
}

test("56: native identity takes priority over a changed anchor", () => {
  const identity = "suite::test_checkout";
  const before = assignFingerprints([{ ...anchoredFinding("src/a.ts", "old line"), identity }]);
  const after = assignFingerprints([{ ...anchoredFinding("src/a.ts", "new line"), identity }]);
  assert.notEqual(before[0].anchor, after[0].anchor);
  assert.deepEqual(compare(before, after), {
    kept: 1, new: 0, resolved: [], matchedBy: "identity", states: ["unchanged"],
  });
});

test("56: a group with an incomplete identity inventory still uses its anchors", () => {
  const before = assignFingerprints([
    { ...anchoredFinding("src/a.ts", "first line"), identity: "suite::test_checkout" },
    anchoredFinding("src/a.ts", "other line"),
  ]);
  const after = assignFingerprints([{ ...anchoredFinding("src/a.ts", "first line"), identity: "suite::test_delivery" }]);
  assert.deepEqual(compare(before, after), {
    kept: 1, new: 0, resolved: [before[1].fingerprint], matchedBy: "anchor", states: ["unchanged"],
  });
});

test("56: matching reports mixed when groups use identity and fingerprint", () => {
  const before = assignFingerprints([
    fileFinding("src/a.ts"), { ...fileFinding("src/b.ts"), identity: "suite::test_checkout" },
  ]);
  const after = assignFingerprints([
    fileFinding("src/a.ts"), { ...fileFinding("src/b.ts"), identity: "suite::test_delivery" },
  ]);
  assert.deepEqual(compare(before, after), {
    kept: 1, new: 1, resolved: [before[1].fingerprint], matchedBy: "mixed", states: ["unchanged", "new"],
  });
});

const readResult = resultRoutes.find((route) => route.method === "GET" && route.path === "/api/results/:runId");
const readHistory = historyRoutes.find((route) => route.method === "GET" && route.path === "/api/history");

function archivedRun(t, { frozen = false, component } = {}) {
  const dir = scratchDir(t);
  const projectDir = path.join(dir, "project");
  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(projectDir, ".jgates"), { recursive: true });
  const setComponentPath = (root) => {
    fs.mkdirSync(path.join(projectDir, root), { recursive: true });
    fs.writeFileSync(path.join(projectDir, ".jgates", "workspace.yml"), [
      "schemaVersion: 1", "discovery:", "  mode: explicit", "components:",
      "  - id: root", "    path: .", "    language: python",
      "  - id: api", "    path: " + root, "    language: python", "",
    ].join("\n"));
  };
  setComponentPath("api");
  const workspace = registerWorkspace(projectDir, { home });
  const runId = "archived";
  const runDir = createRunDir(home, workspace.id, runId);
  const resultFile = path.join(runDir, "result.json");
  const finding = fileFinding("api/check.py");
  const document = JSON.stringify({
    schemaVersion: 1, runId, workspace, decision: "failed", complete: true, reduced: false, exitCode: 1,
    startedAt: "2026-01-01T00:00:00.000Z", stages: [], metrics: [], requirements: [],
    findings: assignFingerprints([component ? { ...finding, component } : finding]),
  });
  fs.writeFileSync(resultFile, document);
  if (frozen) {
    fs.writeFileSync(path.join(runDir, "plan.json"), JSON.stringify({
      schemaVersion: 1, kind: "jgates-plan", workspace,
      components: [{ id: "root", root: "." }, { id: "api", root: "api" }],
      groups: { willRun: [], notApplicableOrDisabled: [], uncoveredRequirements: [] },
      blockers: [],
      selection: { reduced: false },
    }));
  }
  const server = { projectDir, home, workspace };
  return {
    runId, resultFile, document, setComponentPath,
    async getResult() {
      const response = await readResult.handler({ params: { runId }, server });
      assert.equal(response.status, 200);
      assert.equal(response.json.result.runId, runId);
      assert.equal(response.json.result.decision, "failed");
      return response.json;
    },
    async runsFor(component) {
      const response = await readHistory.handler({ query: { component }, server });
      assert.equal(response.status, 200);
      return response.json.runs.map((run) => run.runId);
    },
  };
}

test("14: an archived run keeps its frozen component and filter membership after a move", async (t) => {
  const run = archivedRun(t, { frozen: true });
  const attribution = async () => ({
    component: (await run.getResult()).result.findings[0].component,
    apiRuns: await run.runsFor("api"),
    rootRuns: await run.runsFor("root"),
  });
  const expected = { component: "api", apiRuns: [run.runId], rootRuns: [] };
  assert.deepEqual(await attribution(), expected);
  run.setComponentPath("moved-api");
  assert.deepEqual(await attribution(), expected);
  assert.equal(fs.readFileSync(run.resultFile, "utf8"), run.document);
});

test("14: stored component attribution takes priority over the frozen plan", async (t) => {
  const run = archivedRun(t, { frozen: true, component: "original-api" });
  assert.equal((await run.getResult()).result.findings[0].component, "original-api");
  assert.deepEqual(await run.runsFor("original-api"), [run.runId]);
  assert.equal(fs.readFileSync(run.resultFile, "utf8"), run.document);
});

test("14: a legacy run labels component attribution from the current layout", async (t) => {
  const run = archivedRun(t);
  const response = await run.getResult();
  assert.equal(response.result.findings[0].component, "api");
  assert.equal(response.componentBasis, "current-layout");
  assert.equal(fs.readFileSync(run.resultFile, "utf8"), run.document);
});
