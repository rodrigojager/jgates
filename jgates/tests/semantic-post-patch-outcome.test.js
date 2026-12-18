import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { load, setupWorkspace } from "../../tests/v2/fixtures/semantic-executor/helpers.mjs";
import { answer, filesRead, lineOf, read, recorder, runModule } from "../../tests/v2/fixtures/complementary-a/analyst.mjs";

// Post-patch validation measured against its claim (acceptance S3, the method part). The method runs, with a scripted
// model, on the same three repairs as the patch check (tests/semantic-patch-check.test.js): a blanket refusal, a repair
// that lets a stale completion through, and the complete repair of an expired-token defect. The reproducer it writes
// declares its asserting case, a valid-path control and a delayed-completion stress case. The runner and the test
// environment are seams that replay the recorded run of whichever version of src/session.js a fixture holds, as a
// container would; real containers belong to the Docker suite.
// Shown here: the method reaches the same three outcomes as the patch check (the same rule: only the complete repair
// closes, the first two cannot); a broken control is a regression candidate and a broken stress case a candidate; the
// claim (finding, assertion, snapshots, patch, test digest) is recorded with the finding the runs raised; both attempts
// of the reproducer are appended with origin "method" and that finding; the proposal is linked to it; and a patch check
// of that proposal on the same two commits derives the very same outcome without a model call.

const { postPatch } = await load("core/semantic-modules/index.js");
const { attemptsOf, readRunProposals, sha256, PROPOSALS_FILE } = await load("core/regressions/index.js");
const { checkPatch } = await load("core/regressions/patch-check.js");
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

/** The recorded run of the test on each version: what the runner's report named. */
const RECORDED = {
  defect: [failed(ASSERTION, `${FAILURE}: true !== false`), passed(CONTROL), failed(STRESS, "true !== false")],
  refusal: [passed(ASSERTION), failed(CONTROL, "false !== true"), passed(STRESS)],
  stale: [passed(ASSERTION), passed(CONTROL), failed(STRESS, "true !== false")],
  complete: [passed(ASSERTION), passed(CONTROL), passed(STRESS)],
};

/** A runner seam that replays the recorded run of the version the fixture holds. */
function replayingRunner(seen) {
  return async (_environment, fixture, file) => {
    const source = fs.readFileSync(path.join(fixture.dir, "src", "session.js"), "utf8");
    const variant = /variant: ([a-z]+)/.exec(source)?.[1] ?? "unknown";
    seen.push({ variant, file });
    const cases = RECORDED[variant] ?? [];
    const fail = cases.filter((c) => c.status === "failed").length;
    return {
      executed: true, outcome: fail > 0 ? "failed" : "passed", code: null, exitCode: fail > 0 ? 1 : 0, timedOut: false, durationMs: 5,
      tests: { total: cases.length, pass: cases.filter((c) => c.status === "passed").length, fail, cancelled: 0 },
      cases, file, output: "", reason: null, dependenciesMissing: false, missingPackage: null, collected: cases.length, container: placement,
    };
  };
}

/** The scripted analyst: it reads the changed file, writes the reproducer with its declared cases, and confirms what the host observed. */
function analyst() {
  return recorder((stage, request, turn, brief) => {
    if (stage === "reproducer") {
      if (turn === 0) return read(["src/session.js"]);
      const lines = filesRead(request)["src/session.js"];
      return answer({
        summary: "The patch changes when a session token is accepted.",
        defect: "an expired token is accepted",
        target: { path: "src/session.js", line: Math.max(1, lineOf(lines, /export const accept/)) },
        reproducer: { source: "proposed", name: TEST_FILE, content: TEST_BODY },
        expected: { failure: FAILURE, assertion: ASSERTION },
        controls: { valid_path: { name: CONTROL }, boundary: null, independent: null },
        stress: [{ kind: "delayed-completion", name: STRESS }],
        neighbours: [],
      });
    }
    if (stage === "assessment") {
      const p = /"path": "([^"]+)"/.exec(brief)?.[1] ?? "src/session.js";
      const id = /"candidateId": "([^"]+)"/.exec(brief)?.[1];
      if (turn === 0) return read([p]);
      return answer({ candidateId: id, confirmation: "confirmed", reason: "The execution records show the declared case failing and the code read explains it.", evidence: [{ path: p, line: 1, note: "read" }], cause: "patch" });
    }
    return { text: "" };
  });
}

/** A workspace whose base commit holds the defect and whose head commit holds one repair; the method runs on that patch. */
async function validated(t, variant) {
  const ws = setupWorkspace(`jgates-ppo-${variant}`, { "src/session.js": SESSION.defect });
  t.after(ws.cleanup);
  const base = ws.git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(ws.dir, "src", "session.js"), SESSION[variant]);
  ws.git("commit", "-q", "-am", variant);
  const head = ws.git("rev-parse", "HEAD");
  const status = ws.git("status", "--porcelain");
  const seen = [];
  const model = analyst();
  const module = postPatch.postPatchModule({ runtime: async () => ({ ok: true, mode: "in-image" }), environment: fakeEnvironment, runTest: replayingRunner(seen) });
  const run = await runModule(ws, module, { script: model.script, scope: { mode: "incremental", base } });
  assert.equal(run.outcome.state, "completed", run.outcome.reason);
  assert.deepEqual(seen.map((s) => s.variant), ["defect", variant], "the reproducer ran once on each end of the patch");
  assert.equal(ws.git("status", "--porcelain"), status, "the working tree is never changed");
  const runDir = run.result.runDir;
  const runId = path.basename(runDir);
  const v = JSON.parse(fs.readFileSync(path.join(runDir, ...postPatch.VALIDATION_FILE.split("/")), "utf8"));
  return { ws, base, head, model, run, runDir, runId, v };
}

/** The claim, the attempts and the proposal all name the same finding; a patch check of the proposal derives the same outcome with no model call. */
async function assertBound(r, finding) {
  const { v, runDir, runId } = r;
  assert.deepEqual(Object.keys(v.claim).sort(), ["afterCommit", "assertion", "beforeCommit", "finding", "patchId", "testDigest"]);
  assert.equal(v.claim.finding, finding);
  assert.equal(v.claim.assertion, ASSERTION);
  assert.equal(v.claim.beforeCommit, r.base);
  assert.equal(v.claim.afterCommit, v.target.commit);
  assert.equal(v.claim.testDigest, sha256(TEST_BODY));
  assert.match(v.claim.patchId, /^[0-9a-f]{64}$/);
  assert.deepEqual(v.controls, { valid_path: { name: CONTROL }, boundary: null, independent: null });
  assert.deepEqual(v.stress, [{ kind: "delayed-completion", name: STRESS }]);

  // Both runs of the reproducer are attempts of the method, claimed as the patch says, bound to the finding.
  // The validation step (standard rigor validates a proposal linked to a blocking occurrence) adds its own attempts of
  // the proposal on the reviewed target, apart from the method's.
  const all = attemptsOf(runDir);
  const attempts = all.filter((a) => a.origin === "method");
  for (const a of all.filter((x) => x.origin !== "method")) assert.deepEqual([a.origin, a.tree.role, a.proposal], ["review", "target", `${runId}/P1`]);
  assert.deepEqual(attempts.map((a) => [a.tree.role, a.claim, a.origin, a.occurrence, a.digest, a.proposal]), [
    ["before", "defect-present", "method", finding, v.claim.testDigest, null],
    ["after", "defect-absent", "method", finding, v.claim.testDigest, null],
  ]);
  assert.equal(attempts[0].tree.commit, r.base);
  assert.ok(attempts.every((a) => a.tree.manifest !== ""), "each end records the snapshot it ran on");

  // The proposal is linked to the finding and carries the claim with its execution and the declared cases as expected.
  const { proposals } = readRunProposals(runDir, JSON.parse(fs.readFileSync(path.join(runDir, "evidence", "investigation.json"), "utf8")));
  assert.equal(proposals.length, 1);
  const [p] = proposals;
  assert.equal(p.origin.method, "post-patch-validation");
  assert.equal(p.origin.occurrence, finding);
  assert.deepEqual(p.execution.claim, v.claim);
  assert.deepEqual(p.expected, EXPECTED);
  assert.equal(p.sha256, v.claim.testDigest);
  assert.equal(v.proposal, p.id);

  // The section shows the method's own check of the proposal (its attempts) with the same outcome.
  const evidence = reviewEvidence(r.ws.home, workspaceId(r.ws.dir), { kind: "run", id: runId });
  const check = evidence.sections.patch?.checks.find((c) => c.ref === `${runId}/${p.id}`);
  assert.ok(check, "the patch section lists the method's check");
  assert.equal(check.before.origin, "method");
  assert.deepEqual(check.outcome, v.outcome);
  if (finding) assert.equal(evidence.byOccurrence.patch[finding].closes, v.outcome.closes);

  // One rule: the patch check of that proposal on the same two commits gives the same outcome, and calls no model.
  const calls = r.model.requests.length;
  const proposalBytes = fs.readFileSync(path.join(runDir, ...PROPOSALS_FILE.split("/")));
  const checked = await checkPatch({ ref: `${runId}/${p.id}`, before: r.base, after: r.head, home: r.ws.home, workspacePath: r.ws.dir, env: r.ws.env, environment: fakeEnvironment, runTest: replayingRunner([]) });
  assert.equal(checked.ok, true, JSON.stringify(checked));
  assert.deepEqual(checked.outcome, v.outcome);
  assert.equal(r.model.requests.length, calls, "the patch check never calls the model");
  assert.deepEqual(fs.readFileSync(path.join(runDir, ...PROPOSALS_FILE.split("/"))), proposalBytes, "the proposal is unchanged");
}

test("a blanket refusal fixes the negative example but breaks the valid request: a regression candidate, the repair stays open", async (t) => {
  const r = await validated(t, "refusal");
  const { v, run, runId } = r;
  assert.equal(v.outcome.original, "fixed");
  assert.equal(v.outcome.controls, "broken");
  assert.deepEqual(v.outcome.controlCases, { [CONTROL]: "broken" });
  assert.equal(v.outcome.closes, false, "the first attempt cannot close the full repair");
  assert.deepEqual([v.reproduced, v.fixed, v.closes, v.fixClaim], [true, true, false, "unconfirmed"]);
  const candidates = run.investigation.candidates;
  const control = candidates.find((c) => c.details?.claim === "control");
  assert.ok(control, JSON.stringify(candidates));
  assert.equal(control.details.kind, "regression", "a broken control is a regression candidate, as a broken neighbour");
  assert.equal(control.details.case, CONTROL);
  assert.equal(control.severity, "blocking");
  await assertBound(r, `${runId}/${control.id}`);
});

test("a repair that preserves the valid path but lets a stale completion through: a stress candidate, the repair stays open", async (t) => {
  const r = await validated(t, "stale");
  const { v, run, runId } = r;
  assert.equal(v.outcome.original, "fixed");
  assert.equal(v.outcome.controls, "hold");
  assert.deepEqual(v.outcome.stress, { [STRESS]: "broken" });
  assert.equal(v.outcome.closes, false, "the second attempt cannot close the full repair");
  assert.deepEqual([v.fixed, v.closes, v.fixClaim], [true, false, "unconfirmed"]);
  const stress = run.investigation.candidates.find((c) => c.details?.claim === "stress");
  assert.ok(stress, JSON.stringify(run.investigation.candidates));
  assert.deepEqual([stress.details.kind, stress.details.case, stress.details.stress_kind], ["stress", STRESS, "delayed-completion"]);
  assert.equal(run.investigation.candidates.some((c) => c.details?.claim === "control"), false, "the valid path holds");
  await assertBound(r, `${runId}/${stress.id}`);
});

test("the complete repair closes: no candidate, no open question, the claim has no finding", async (t) => {
  const r = await validated(t, "complete");
  const { v, run } = r;
  assert.equal(v.outcome.original, "fixed");
  assert.equal(v.outcome.controls, "hold");
  assert.deepEqual(v.outcome.stress, { [STRESS]: "hold" });
  assert.equal(v.outcome.closes, true);
  assert.deepEqual(v.outcome.open, []);
  assert.deepEqual([v.reproduced, v.fixed, v.closes, v.fixClaim, v.fixClaimReason], [true, true, true, "confirmed", null]);
  assert.equal(v.evidence.kind, "behavioral");
  assert.equal(run.investigation.candidates.length, 0, JSON.stringify(run.investigation.candidates));
  assert.equal(r.model.requests.filter((q) => q.contextLabel.startsWith("assessment")).length, 0, "nothing is left for the assessment to interpret");
  await assertBound(r, null);
});
