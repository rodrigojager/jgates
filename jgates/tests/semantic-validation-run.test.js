import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { load, setupWorkspace } from "../../tests/v2/fixtures/semantic-executor/helpers.mjs";

// The validation step of a review (core/regressions/validation-run.ts, R3): after the model stages and before the
// result, the proposals the validation option selects run on the tree the review judged. A scripted reviewer stands in
// for the model (it counts its calls and writes one proposal linked to a confirmed occurrence), and the test runner is
// a seam that records the copy it was given and answers as a container would. Shown here: no model call is added, the
// decision is the same when every validation fails, the copy is the reviewed target (also when the working tree moved
// on during the review), a dirty input that changed is skipped with its code, a comparison without a reference says so,
// a deadline already spent runs nothing, and a cancellation during the preparation, the test and the teardown each
// leaves one attempt and no folder behind. Real containers, limits and timeouts belong to tests/docker/semantic-validation.test.js.

const { buildSemanticPlan, executeSemanticRun } = await load("core/semantic/index.js");
const regressions = await load("core/regressions/index.js");
const { validationCandidatesOf, validationPlan } = await load("core/regressions/validation-plan.js");
const { setLocale } = await load("i18n/index.js");
const { proposalsFile, PROPOSALS_FILE, sha256, attemptsOf, treeManifest, runValidation, validationRunOf, VALIDATION_RECORD_FILE, VALIDATION_WORK_DIR, VALIDATION_TREE_CHANGED, VALIDATION_NO_REFERENCE, VALIDATION_CANCELLED } = regressions;

setLocale("en");

const TEST_FILE = "a-bound.test.mjs";
const TEST_REL = `.jgates/regressions/${TEST_FILE}`;
const TEST_BODY = 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { bound } from "../../src/a.js";\ntest("bound holds", () => assert.equal(bound(5), 3));\ntest("empty input", () => assert.equal(bound(0), 0));\n';
const EXPECTED = { failure: "Expected values to be strictly equal", assertion: "bound holds", controls: ["empty input"] };
const FILES = { "src/a.js": "export const bound = (n) => Math.min(n, 3);\n", "src/b.js": "export const other = 1;\n" };

/** A workspace (a Git repository with one commit) removed after the test. */
function workspace(t) {
  const ws = setupWorkspace("jgates-semval", FILES);
  t.after(ws.cleanup);
  return ws;
}

/** The scripted review: one call, one proposal linked to the confirmed occurrence C1, an approving verdict. */
function reviewer(calls, { during } = {}) {
  return async ({ runDir, plan }) => {
    calls.count += 1;
    const runId = path.basename(runDir);
    const doc = proposalsFile(runDir, "general-review", [
      { file: TEST_FILE, content: TEST_BODY, title: "The bound holds", rationale: "r", execution: null, expected: EXPECTED, origin: { stage: "hunt", candidate: "C1", candidateStatus: "confirmed", invariant: null, occurrence: `${runId}/C1` } },
    ]);
    const file = path.join(runDir, ...PROPOSALS_FILE.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, doc.content);
    const investigation = {
      candidates: [{ id: "C1", status: "confirmed", severity: "important", category: "correctness", title: "The bound is off", path: "src/a.js", line: 1 }],
      artifacts: { module: [{ path: PROPOSALS_FILE, sha256: sha256(doc.content) }] },
    };
    fs.writeFileSync(path.join(runDir, "evidence", "investigation.json"), JSON.stringify(investigation));
    during?.();
    return {
      requested: true,
      state: "completed",
      separateFromDecision: true,
      provider: plan.settings.provider,
      model: plan.settings.model,
      scope: "full",
      limits: plan.settings.limits,
      cost: { reported: false, perCall: null, total: null },
      calls: 1,
      conclusion: { status: "APPROVED", score: 90, findings: [] },
      investigation,
    };
  };
}

const IMAGE = `sha256:${"a".repeat(64)}`;
const fakeEnvironment = async ({ env, workspace: ws, run }) => ({
  ok: true,
  environment: { env, runtime: { ok: true, mode: "container", image: IMAGE, reference: "jgates-tools:dev", engine: { runtime: "none", runnerOptions: {} } }, labels: { version: "test", workspace: ws, run }, dependencies: [] },
});

/** Every file of a folder, relative with forward slashes. */
function listFiles(dir, rel = "") {
  const out = [];
  for (const name of fs.readdirSync(path.join(dir, rel))) {
    const child = rel === "" ? name : `${rel}/${name}`;
    if (fs.statSync(path.join(dir, child)).isDirectory()) out.push(...listFiles(dir, child));
    else out.push(child);
  }
  return out.sort();
}

const placement = { mode: "container", image: IMAGE, name: "jgates-test-fake", network: "none", readOnlyTree: true, readOnlyRoot: true, user: "1000:1000", limits: { memoryMb: 1024, cpus: 1, pids: 256, tmpfsMb: 64, timeoutSeconds: 60 }, dependencies: [] };

/** A runner seam: records the copy it was given and answers that the asserting case failed (every validation fails). */
function failingRunner(seen) {
  return async (_environment, fixture, file, options) => {
    seen.push({ dir: fixture.dir, files: listFiles(fixture.dir), options });
    if (options.signal?.aborted) {
      return { executed: false, outcome: "not-run", code: null, exitCode: null, timedOut: false, durationMs: 1, tests: null, cases: null, file, output: "", reason: "the run was cancelled before the test finished", dependenciesMissing: false, missingPackage: null, collected: 0, container: placement };
    }
    return {
      executed: true, outcome: "failed", code: null, exitCode: 1, timedOut: false, durationMs: 5,
      tests: { total: 2, pass: 1, fail: 1, cancelled: 0 },
      cases: [{ name: "bound holds", status: "failed", failure: { message: "Expected values to be strictly equal: 5 !== 3", kind: "assertion" } }, { name: "empty input", status: "passed", failure: null }],
      file, output: "not ok 1 - bound holds", reason: null, dependenciesMissing: false, missingPackage: null, collected: 2, container: placement,
    };
  };
}

/** One review of the workspace with the validation option set to `validation`. */
async function review(ws, { validation, calls, seen, during, signal, onPhase, onEvent }) {
  const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, rigor: "standard", options: { validation } });
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
  const events = [];
  const result = await executeSemanticRun({
    workspacePath: ws.dir,
    home: ws.home,
    env: ws.env,
    version: "0.0.0-test",
    plan,
    review: reviewer(calls, { during }),
    validation: { environment: fakeEnvironment, runTest: failingRunner(seen), ...(onPhase ? { onPhase } : {}) },
    onEvent: (e) => {
      events.push(e);
      onEvent?.(e);
    },
    ...(signal ? { signal } : {}),
  });
  return { result, events, runDir: result.runDir };
}

/** The tracked files of the workspace's HEAD, with their content, plus the proposal's test at its place. */
function targetManifest(ws, extra = []) {
  const listed = spawnSync("git", ["ls-files", "-z"], { cwd: ws.dir, encoding: "utf8", env: ws.env }).stdout.split("\0").filter(Boolean);
  const files = listed.map((p) => ({ path: p, content: fs.readFileSync(path.join(ws.dir, p)) }));
  return treeManifest([...files, ...extra, { path: TEST_REL, content: TEST_BODY }]);
}

test("every validation fails: the decision and the stages are those of the same review without validation, and no model call is added", async (t) => {
  const ws = workspace(t);
  const without = { count: 0 };
  const off = await review(ws, { validation: "generate", calls: without, seen: [] });
  const withCalls = { count: 0 };
  const seen = [];
  const on = await review(ws, { validation: "validate", calls: withCalls, seen });

  assert.equal(without.count, 1);
  assert.equal(withCalls.count, 1, "the validation step called no model");
  assert.equal(on.result.semanticRun.outcome.calls, off.result.semanticRun.outcome.calls);
  assert.equal(on.result.decision, off.result.decision);
  assert.equal(on.result.exitCode, off.result.exitCode);
  assert.deepEqual(on.result.stages.map((s) => [s.id, s.state]), off.result.stages.map((s) => [s.id, s.state]));

  // Generate only: proposals saved, nothing ran, the record says why.
  assert.deepEqual(attemptsOf(off.runDir), []);
  const offRecord = JSON.parse(fs.readFileSync(path.join(off.runDir, ...VALIDATION_RECORD_FILE.split("/")), "utf8"));
  assert.equal(offRecord.plan.mode, "generate");
  assert.equal(offRecord.plan.skipped[0].code, "VALIDATION_GENERATE_ONLY");

  // Validate: one attempt, failed, claimed defect-present (a confirmed occurrence), and the events of the step.
  const attempts = attemptsOf(on.runDir);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].origin, "review");
  assert.equal(attempts[0].claim, "defect-present");
  assert.equal(attempts[0].tree.role, "target");
  assert.equal(attempts[0].run.outcome, "failed");
  assert.equal(seen.length, 1);
  assert.ok(on.result.artifacts.outputs.includes(VALIDATION_RECORD_FILE));
  const types = on.events.map((e) => e.type);
  assert.ok(types.indexOf("validation-started") > types.indexOf("run-started"));
  assert.ok(types.indexOf("validation-ended") < types.indexOf("run-finished"), "validation ends before the result is written");
  assert.equal(on.events.filter((e) => e.type === "validation-observed").length, 1);
  assert.ok(!on.result.stages.some((s) => /validation/.test(s.id)), "validation is no stage");
});

test("the copy a test runs on is the reviewed target: the working tree when it still is, the reviewed commit when it moved on", async (t) => {
  const ws = workspace(t);
  const seen = [];
  const same = await review(ws, { validation: "validate", calls: { count: 0 }, seen });
  const [attempt] = attemptsOf(same.runDir);
  assert.equal(attempt.tree.manifest, targetManifest(ws));
  assert.equal(attempt.tree.commit, ws.git("rev-parse", "HEAD"));
  assert.deepEqual(seen[0].files, [TEST_REL, "jgates.yml", "src/a.js", "src/b.js"].sort());

  // A file appears during the review: the working tree is no longer the target, so the commit is materialized.
  const moved = [];
  const later = await review(ws, { validation: "validate", calls: { count: 0 }, seen: moved, during: () => fs.writeFileSync(path.join(ws.dir, "src", "extra.js"), "export const extra = 1;\n") });
  const [second] = attemptsOf(later.runDir);
  assert.equal(second.tree.manifest, targetManifest(ws));
  assert.ok(!moved[0].files.includes("src/extra.js"), "a file the review never saw is not in the copy");
  assert.equal(fs.existsSync(path.join(later.runDir, VALIDATION_WORK_DIR)), false);
});

test("a dirty input that changed since the review is skipped with VALIDATION_TREE_CHANGED and nothing runs on another tree", async (t) => {
  const ws = workspace(t);
  fs.writeFileSync(path.join(ws.dir, "src", "a.js"), "export const bound = (n) => Math.min(n, 4);\n");
  const seen = [];
  const run = await review(ws, { validation: "validate", calls: { count: 0 }, seen, during: () => fs.writeFileSync(path.join(ws.dir, "src", "a.js"), "export const bound = (n) => n;\n") });
  const attempts = attemptsOf(run.runDir);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].skipped?.code, VALIDATION_TREE_CHANGED);
  assert.equal(attempts[0].run.executed, false);
  assert.equal(seen.length, 0, "no test ran");
  assert.equal(run.result.decision, "passed");
});

test("compare without a reference: the target runs and the reference attempt says the comparison was not possible", async (t) => {
  const ws = workspace(t);
  const seen = [];
  const run = await review(ws, { validation: "compare", calls: { count: 0 }, seen });
  const attempts = attemptsOf(run.runDir);
  assert.deepEqual(attempts.map((a) => a.tree.role), ["target", "reference"]);
  assert.equal(attempts[0].run.outcome, "failed");
  assert.equal(attempts[1].skipped?.code, VALIDATION_NO_REFERENCE);
  assert.equal(attempts[1].claim, null);
  assert.equal(seen.length, 1);
});

test("a deadline already spent runs nothing: the attempt is skipped with the budget code, never positive", async (t) => {
  const ws = workspace(t);
  const first = await review(ws, { validation: "generate", calls: { count: 0 }, seen: [] });
  const candidates = validationCandidatesOf(first.runDir, () => ({ status: "confirmed", severity: "important" }));
  const plan = validationPlan({ mode: "validate", rigor: "standard", candidates });
  const seen = [];
  const attempts = await runValidation(plan, { run: validationRunOf(first.runDir, ws.dir), home: ws.home, env: ws.env, candidates, deadlineMs: 0, environment: fakeEnvironment, runTest: failingRunner(seen) });
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].skipped?.code, "RUN_BUDGET_EXCEEDED");
  assert.equal(seen.length, 0);
  assert.equal(fs.existsSync(path.join(first.runDir, VALIDATION_WORK_DIR)), false);
});

for (const phase of ["prepare", "test", "teardown"]) {
  test(`a cancellation during the ${phase} leaves one attempt, no folder behind, and the review's decision`, async (t) => {
    const ws = workspace(t);
    const caller = new AbortController();
    const seen = [];
    const run = await review(ws, { validation: "validate", calls: { count: 0 }, seen, signal: caller.signal, onPhase: (p) => (p === phase ? caller.abort("cancel") : undefined) });
    const attempts = attemptsOf(run.runDir);
    assert.equal(attempts.length, 1);
    if (phase === "prepare") {
      assert.equal(attempts[0].skipped?.code, VALIDATION_CANCELLED);
      assert.equal(seen.length, 0);
    } else if (phase === "test") {
      assert.equal(attempts[0].run.executed, false);
      assert.match(attempts[0].run.reason ?? "", /cancelled/);
    } else {
      assert.equal(attempts[0].run.outcome, "failed");
    }
    for (const s of seen) assert.equal(fs.existsSync(s.dir), false, "the copy is removed");
    assert.equal(fs.existsSync(path.join(run.runDir, VALIDATION_WORK_DIR)), false);
    assert.equal(run.result.decision, "passed");
  });
}
