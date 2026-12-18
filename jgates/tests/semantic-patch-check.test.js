import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { load, setupWorkspace } from "../../tests/v2/fixtures/semantic-executor/helpers.mjs";

// The deterministic check of a repair (core/regressions/patch-check.ts, use case 17, acceptance S3). One review, run
// once with a scripted reviewer that counts its calls, proposes a test of an expired-token defect: the asserting case,
// one valid case (control) and one delayed-completion case (stress). Three repairs are commits of the workspace: a
// blanket refusal, a repair that lets a stale completion through, and the complete repair. The test runner is a seam
// that replays the recorded run of whichever version of src/session.js the isolated copy holds, as a container would.
// Shown here: only the complete repair closes; the same repair with its control not run does not close; a missing tree,
// an interrupted run and a changed dependency stay unknown with their reason; the working tree, the proposal and the
// review's decision are unchanged; no model is ever called. Real containers belong to the Docker suite.

const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist");
const MAIN = path.join(DIST, "cli", "main.js");
const { buildSemanticPlan, executeSemanticRun } = await load("core/semantic/index.js");
const { proposalsFile, PROPOSALS_FILE, sha256, attemptsOf } = await load("core/regressions/index.js");
const { checkPatch, patchOutcome, PATCH_WORK_DIR } = await load("core/regressions/patch-check.js");
const { reviewEvidence } = await load("core/semantic-evidence/build.js");
const { workspaceId } = await load("core/ids/index.js");
const { setLocale } = await load("i18n/index.js");

setLocale("en");

const ASSERTION = "rejects an expired token";
const CONTROL = "accepts a valid token";
const STRESS = "drops a completion that arrives after expiry";
const FAILURE = "expired token accepted";
const TEST_FILE = "session-expiry.test.mjs";
const TEST_BODY = `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { accept } from "../../src/session.js";\ntest(${JSON.stringify(ASSERTION)}, () => assert.equal(accept({ expired: true }), false, ${JSON.stringify(FAILURE)}));\ntest(${JSON.stringify(CONTROL)}, () => assert.equal(accept({ expired: false }), true));\ntest(${JSON.stringify(STRESS)}, async () => assert.equal(await accept({ expired: false, lateBy: 10 }), false));\n`;
const EXPECTED = { failure: FAILURE, assertion: ASSERTION, controls: [CONTROL], stress: [{ kind: "delayed-completion", name: STRESS }] };

/** The versions of the code under review: the marker on the first line is what the replaying runner reads. */
const SESSION = {
  defect: "// variant: defect\nexport const accept = () => true;\n",
  refusal: "// variant: refusal\nexport const accept = () => false;\n",
  stale: "// variant: stale\nexport const accept = (t) => !t.expired;\n",
  complete: "// variant: complete\nexport const accept = (t) => !t.expired && !t.lateBy;\n",
};

const IMAGE = `sha256:${"a".repeat(64)}`;
const placement = { mode: "container", image: IMAGE, name: "jgates-test-fake", network: "none", readOnlyTree: true, readOnlyRoot: true, user: "1000:1000", limits: { memoryMb: 1024, cpus: 1, pids: 256, tmpfsMb: 64, timeoutSeconds: 60 }, dependencies: [] };
const fakeEnvironment = async ({ env, workspace: ws, run }) => ({
  ok: true,
  environment: { env, runtime: { ok: true, mode: "container", image: IMAGE, reference: "jgates-tools:dev", engine: { runtime: "none", runnerOptions: {} } }, labels: { version: "test", workspace: ws, run }, dependencies: [] },
});

const passed = (name) => ({ name, status: "passed", failure: null });
const failed = (name, message) => ({ name, status: "failed", failure: { message, kind: "assertion" } });
const skipped = (name) => ({ name, status: "skipped", failure: null });

/** The recorded run of the test on each version: what the runner's report named. */
const RECORDED = {
  defect: [failed(ASSERTION, `${FAILURE}: true !== false`), passed(CONTROL), failed(STRESS, "true !== false")],
  refusal: [passed(ASSERTION), failed(CONTROL, "false !== true"), passed(STRESS)],
  stale: [passed(ASSERTION), passed(CONTROL), failed(STRESS, "true !== false")],
  complete: [passed(ASSERTION), passed(CONTROL), passed(STRESS)],
};

const notRun = (file, reason) => ({ executed: false, outcome: "not-run", code: null, exitCode: null, timedOut: false, durationMs: 1, tests: null, cases: null, file, output: "", reason, dependenciesMissing: false, missingPackage: null, collected: 0, container: placement });

/** A runner seam that replays the recorded run of the version the copy holds; `controlSkipped` replays it with the control skipped. */
function replayingRunner(seen, { controlSkipped = false, abort = null } = {}) {
  return async (_environment, fixture, file, options) => {
    const source = fs.readFileSync(path.join(fixture.dir, "src", "session.js"), "utf8");
    const variant = /variant: ([a-z]+)/.exec(source)?.[1] ?? "unknown";
    seen.push({ variant, dir: fixture.dir });
    if (abort && seen.length === abort.at) abort.controller.abort();
    if (options.signal?.aborted) return notRun(file, "the run was cancelled before the test finished");
    const cases = (RECORDED[variant] ?? []).map((c) => (controlSkipped && c.name === CONTROL ? skipped(CONTROL) : c));
    const fail = cases.filter((c) => c.status === "failed").length;
    return {
      executed: true, outcome: fail > 0 ? "failed" : "passed", code: null, exitCode: fail > 0 ? 1 : 0, timedOut: false, durationMs: 5,
      tests: { total: cases.length, pass: cases.filter((c) => c.status === "passed").length, fail, cancelled: 0 },
      cases, file, output: "", reason: null, dependenciesMissing: false, missingPackage: null, collected: cases.length, container: placement,
    };
  };
}

/** The scripted review: one call, one proposal linked to the confirmed occurrence C1. */
function reviewer(calls) {
  return async ({ runDir, plan }) => {
    calls.count += 1;
    const runId = path.basename(runDir);
    const doc = proposalsFile(runDir, "general-review", [
      { file: TEST_FILE, content: TEST_BODY, title: "An expired token is refused", rationale: "r", execution: null, expected: EXPECTED, origin: { stage: "hunt", candidate: "C1", candidateStatus: "confirmed", invariant: null, occurrence: `${runId}/C1` } },
    ]);
    const file = path.join(runDir, ...PROPOSALS_FILE.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, doc.content);
    const investigation = {
      candidates: [{ id: "C1", status: "confirmed", severity: "important", category: "correctness", title: "An expired token is accepted", path: "src/session.js", line: 2 }],
      artifacts: { module: [{ path: PROPOSALS_FILE, sha256: sha256(doc.content) }] },
    };
    fs.writeFileSync(path.join(runDir, "evidence", "investigation.json"), JSON.stringify(investigation));
    return {
      requested: true, state: "completed", separateFromDecision: true, provider: plan.settings.provider, model: plan.settings.model, scope: "full", limits: plan.settings.limits,
      cost: { reported: false, perCall: null, total: null }, calls: 1, conclusion: { status: "APPROVED", score: 90, findings: [] }, investigation,
    };
  };
}

/** A workspace whose history holds the defect and the three repairs (one commit each), reviewed once. */
async function reviewed(t) {
  const ws = setupWorkspace("jgates-patch", { "src/session.js": SESSION.defect });
  t.after(ws.cleanup);
  const commits = { defect: ws.git("rev-parse", "HEAD") };
  for (const variant of ["refusal", "stale", "complete"]) {
    fs.writeFileSync(path.join(ws.dir, "src", "session.js"), SESSION[variant]);
    ws.git("commit", "-q", "-am", variant);
    commits[variant] = ws.git("rev-parse", "HEAD");
  }
  const calls = { count: 0 };
  const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, rigor: "standard", options: { validation: "generate" } });
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
  const result = await executeSemanticRun({ workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test", plan, review: reviewer(calls) });
  assert.equal(calls.count, 1);
  const runId = path.basename(result.runDir);
  return { ws, commits, calls, result, runId, ref: `${runId}/P1` };
}

const check = (r, before, after, seams) => checkPatch({ ref: r.ref, before, after, home: r.ws.home, workspacePath: r.ws.dir, env: r.ws.env, environment: fakeEnvironment, ...seams });

test("three repairs: only the complete one closes, and no model is called", async (t) => {
  const r = await reviewed(t);
  const status = r.ws.git("status", "--porcelain");
  const proposals = fs.readFileSync(path.join(r.result.runDir, ...PROPOSALS_FILE.split("/")));
  const decision = JSON.parse(fs.readFileSync(path.join(r.result.runDir, "result.json"), "utf8")).decision;
  const seen = [];

  const refusal = await check(r, r.commits.defect, r.commits.refusal, { runTest: replayingRunner(seen) });
  assert.equal(refusal.ok, true);
  assert.equal(refusal.outcome.original, "fixed", "a blanket refusal fixes the negative example");
  assert.equal(refusal.outcome.controls, "broken", "but it breaks the valid request");
  assert.equal(refusal.outcome.closes, false);

  const stale = await check(r, r.commits.defect, r.commits.stale, { runTest: replayingRunner(seen) });
  assert.equal(stale.outcome.original, "fixed");
  assert.equal(stale.outcome.controls, "hold");
  assert.equal(stale.outcome.stress[STRESS], "broken", "a stale completion still gets through");
  assert.equal(stale.outcome.closes, false);

  const complete = await check(r, r.commits.defect, r.commits.complete, { runTest: replayingRunner(seen) });
  assert.equal(complete.outcome.original, "fixed");
  assert.equal(complete.outcome.controls, "hold");
  assert.deepEqual(complete.outcome.stress, { [STRESS]: "hold" });
  assert.equal(complete.outcome.closes, true);
  assert.deepEqual(complete.outcome.open, []);

  // Each end ran on its own revision, claimed as the check says, and both attempts are in the review's folder.
  assert.deepEqual(seen.map((s) => s.variant), ["defect", "refusal", "defect", "stale", "defect", "complete"]);
  const attempts = attemptsOf(r.result.runDir);
  assert.equal(attempts.length, 6);
  assert.deepEqual(attempts.map((a) => [a.tree.role, a.claim, a.origin]), [0, 1, 2].flatMap(() => [["before", "defect-present", "request"], ["after", "defect-absent", "request"]]));
  assert.equal(attempts[5].tree.commit, r.commits.complete);

  // Nothing changed but the observations: no model call, the same working tree, proposal and decision, no work folder.
  assert.equal(r.calls.count, 1, "the provider was never called");
  assert.equal(r.ws.git("status", "--porcelain"), status);
  assert.deepEqual(fs.readFileSync(path.join(r.result.runDir, ...PROPOSALS_FILE.split("/"))), proposals);
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.result.runDir, "result.json"), "utf8")).decision, decision);
  assert.equal(fs.existsSync(path.join(r.result.runDir, PATCH_WORK_DIR)), false);

  // The section shows the latest check (the complete repair) and counts it on the Verdict card and the finding.
  const evidence = reviewEvidence(r.ws.home, workspaceId(r.ws.dir), { kind: "run", id: r.runId });
  const patch = evidence.sections.patch;
  assert.equal(patch.checks.length, 1);
  assert.equal(patch.checks[0].checks, 3);
  assert.equal(patch.checks[0].outcome.closes, true);
  assert.deepEqual(evidence.phases.verdict.find((f) => f.key === "semev_patch_checks"), { mascot: "verdict", key: "semev_patch_checks", count: 1, of: 1 });
  assert.equal(evidence.byOccurrence.patch[`${r.runId}/C1`].closes, true);
});

test("the complete repair with its control not run does not close, and says which control is open", async (t) => {
  const r = await reviewed(t);
  const result = await check(r, r.commits.defect, r.commits.complete, { runTest: replayingRunner([], { controlSkipped: true }) });
  assert.equal(result.outcome.original, "fixed");
  assert.equal(result.outcome.controls, "not-run");
  assert.equal(result.outcome.closes, false);
  const open = result.outcome.open.find((q) => q.code === "control-not-run");
  assert.equal(open.subject, CONTROL);
  for (const field of ["question", "reason", "impact", "next"]) assert.match(open[field], /^semev_patch_open_control_not_run_/);
  assert.equal(r.calls.count, 1);
});

test("the working tree is the end after the repair when no revision is named, and it is only read", async (t) => {
  const r = await reviewed(t);
  fs.writeFileSync(path.join(r.ws.dir, "src", "session.js"), SESSION.stale);
  const status = r.ws.git("status", "--porcelain");
  const seen = [];
  const result = await check(r, r.commits.defect, null, { runTest: replayingRunner(seen) });
  assert.deepEqual(seen.map((s) => s.variant), ["defect", "stale"]);
  assert.equal(result.after.commit, null);
  assert.equal(result.outcome.closes, false);
  assert.equal(r.ws.git("status", "--porcelain"), status);
  assert.equal(fs.readFileSync(path.join(r.ws.dir, "src", "session.js"), "utf8"), SESSION.stale);
});

test("an interrupted run stays unknown with its reason", async (t) => {
  const r = await reviewed(t);
  const controller = new AbortController();
  const result = await check(r, r.commits.defect, r.commits.complete, { runTest: replayingRunner([], { abort: { at: 1, controller } }), signal: controller.signal });
  assert.equal(result.ok, true);
  assert.equal(result.outcome.original, "unknown");
  assert.equal(result.outcome.because, "interrupted");
  assert.equal(result.outcome.closes, false);
  assert.equal(result.outcome.open[0].code, "interrupted");
  assert.equal(attemptsOf(r.result.runDir).length, 2, "the interrupted check still leaves both attempts");
});

test("a missing tree and a changed dependency stay unknown with their reason", async (t) => {
  const r = await reviewed(t);
  const complete = await check(r, r.commits.defect, r.commits.complete, { runTest: replayingRunner([]) });
  const proposal = JSON.parse(fs.readFileSync(path.join(r.result.runDir, ...PROPOSALS_FILE.split("/")), "utf8")).proposals[0];
  const before = complete.records.before.attempt;
  const after = complete.records.after.attempt;
  assert.equal(patchOutcome(proposal, [before, after]).closes, true);

  // The tree after the repair could not be built: the attempt was skipped and its manifest is empty.
  const noTree = { ...after, attemptId: "att_notree", tree: { ...after.tree, manifest: "" }, skipped: { code: "VALIDATION_TREE_UNAVAILABLE", reason: "the tree could not be materialized" }, run: { ...after.run, executed: false, outcome: "not-run", cases: null, collected: 0 } };
  const missing = patchOutcome(proposal, [before, noTree]);
  assert.equal(missing.original, "unknown");
  assert.equal(missing.because, "missing-tree");
  assert.equal(missing.closes, false);
  assert.match(missing.open[0].detail, /VALIDATION_TREE_UNAVAILABLE/);

  // Only one end: unknown too.
  assert.equal(patchOutcome(proposal, [before]).because, "missing-attempt");

  // The two ends ran with different dependencies: a change of result cannot be tied to the repair.
  const otherDeps = { ...after, attemptId: "att_deps", dependencies: "f".repeat(64) };
  const changed = patchOutcome(proposal, [before, otherDeps]);
  assert.equal(changed.original, "unknown");
  assert.equal(changed.because, "dependency-changed");
  assert.equal(changed.closes, false);
  assert.equal(r.calls.count, 1);
});

test("the CLI refuses a check without --before and a revision that names no commit, running nothing", async (t) => {
  const r = await reviewed(t);
  const cli = (...args) => spawnSync(process.execPath, [MAIN, "regressions", ...args, "--cwd", r.ws.dir], { encoding: "utf8", env: { ...r.ws.env, JGATES_LOCALE: "en", NO_COLOR: "1" } });
  const missing = cli("check-patch", r.ref, "--json");
  assert.equal(missing.status, 3, missing.stderr);
  assert.match(missing.stdout + missing.stderr, /MISSING_BEFORE/);
  const unknown = cli("check-patch", r.ref, "--before", "no-such-branch", "--json");
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stdout + unknown.stderr, /VALIDATION_REVISION_UNKNOWN/);
  assert.deepEqual(attemptsOf(r.result.runDir), []);
});
