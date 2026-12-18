// The evidence labels of a proposed test (R4, core/regressions/observations): recorded runs of the cases of R4 are fed
// to labelsOf, and only the matching failure on a version said to hold the defect, then a pass on a version said not to,
// under the same conditions and with a control passing on both, is a proven regression. Also: the attempts file keeps
// whole lines when two processes append at once, and a last line that is not whole is ignored.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(here, "..", "dist");
const OBSERVATIONS_URL = pathToFileURL(path.join(DIST, "core", "regressions", "observations.js")).href;
const { OBSERVATIONS_FILE, appendAttempt, attemptsOf, labelsOf, proposalAttempts } = await import(OBSERVATIONS_URL);

const DIGEST = "a".repeat(64);
const OTHER_DIGEST = "b".repeat(64);
const RUN = "sem_20261216T101500Z_ab12cd34";
const ASSERTION = "the total applies the discount once";
const CONTROL = "the total of an empty cart is zero";
const FAILURE = "27 !== 30";

/** A test proposal with its declared expectation. */
function proposal(expected = { failure: FAILURE, assertion: ASSERTION, controls: [CONTROL] }, sha256 = DIGEST) {
  return {
    id: "P1",
    kind: "test",
    runner: "node-test",
    file: "discount.test.mjs",
    content: "-",
    sha256,
    title: "Discount applied once",
    rationale: "-",
    origin: { runId: RUN, method: "confirm-by-reproduction", stage: "reproducer", candidate: "C1", candidateStatus: "confirmed", invariant: null, occurrence: `${RUN}/C1` },
    execution: null,
    status: "proposed",
    expected,
  };
}

const passed = (name) => ({ name, status: "passed", failure: null });
const failed = (name, message, kind = "assertion") => ({ name, status: "failed", failure: { message, kind } });

/** A recorded run as the runner reports it. */
function run({ cases = [], outcome = null, executed = true, timedOut = false, code = null, missingPackage = null, output = "", cancelled = 0 } = {}) {
  const fail = cases.filter((c) => c.status === "failed").length;
  const pass = cases.filter((c) => c.status === "passed").length;
  return {
    executed,
    outcome: outcome ?? (!executed ? "not-run" : fail > 0 ? "failed" : cases.length > 0 ? "passed" : "error"),
    code,
    exitCode: executed ? (fail > 0 ? 1 : 0) : null,
    timedOut,
    durationMs: 10,
    tests: cases.length > 0 || cancelled > 0 ? { total: cases.length + cancelled, pass, fail, cancelled } : null,
    cases: cases.length > 0 ? cases : null,
    file: ".jgates/regressions/discount.test.mjs",
    output,
    reason: null,
    dependenciesMissing: false,
    missingPackage,
    collected: cases.length,
    container: { mode: "container", image: "sha256:tools", name: "jgates-test-x", network: "none", readOnlyTree: true, readOnlyRoot: true, user: "1000:1000", limits: { memoryMb: 1024, cpus: 1, pids: 256, tmpfsMb: 64, timeoutSeconds: 60 }, dependencies: [] },
  };
}

let counter = 0;
/** One attempt of the proposal; `claim` is what the asker states, `manifest` names the files the test could read. */
function attempt({ claim = null, role = "target", manifest = "m-head", digest = DIGEST, image = "sha256:tools", dependencies = "none", adaptedFrom = null, skipped = null, ...r } = {}) {
  counter += 1;
  return {
    schemaVersion: 1,
    attemptId: `att_${String(counter).padStart(16, "0")}`,
    at: "2026-12-16T10:00:00.000Z",
    proposal: `${RUN}/P1`,
    occurrence: `${RUN}/C1`,
    digest,
    adaptedFrom,
    tree: { role, commit: null, manifest },
    claim,
    recipe: "node:test",
    image,
    placement: "container",
    dependencies,
    run: run(r),
    origin: "request",
    skipped,
  };
}

const PRESENT = { claim: "defect-present", role: "before", manifest: "m-base" };
const ABSENT = { claim: "defect-absent", role: "after", manifest: "m-head" };
const matchingFailure = { ...PRESENT, cases: [failed(ASSERTION, `Expected values to be strictly equal:\n\n${FAILURE}`), passed(CONTROL)] };
const fixedPass = { ...ABSENT, cases: [passed(ASSERTION), passed(CONTROL)] };

test("only the matching failure, then a pass, with a control passing on both, is a proven regression", () => {
  const proven = labelsOf(proposal(), [attempt(matchingFailure), attempt(fixedPass)]);
  assert.deepEqual(proven.labels, ["generated", "executable", "passed", "reproduced", "regression-proven"]);
  assert.equal(proven.because["regression-proven"], "pair-with-control");
  assert.equal(proven.because.reproduced, "matching-failure");
  assert.equal(proven.because["not-proven"], undefined);
});

test("a constant assertion passing on both versions is passed, never reproduced or proven", () => {
  const constant = labelsOf(proposal(), [attempt({ ...PRESENT, cases: [passed(ASSERTION), passed(CONTROL)] }), attempt(fixedPass)]);
  assert.deepEqual(constant.labels, ["generated", "executable", "passed"]);
  assert.equal(constant.because["not-proven"], "no-matching-pair");
});

test("an unrelated failure on the defective version reproduces nothing", () => {
  const unrelated = labelsOf(proposal(), [attempt({ ...PRESENT, cases: [failed(ASSERTION, "Cannot read properties of undefined (reading 'items')", "error"), passed(CONTROL)] }), attempt(fixedPass)]);
  assert.deepEqual(unrelated.labels, ["generated", "executable", "passed"]);
  assert.equal(unrelated.because["not-proven"], "no-matching-pair");
  // An assertion that fails with another message is not the declared defect either.
  const otherMessage = labelsOf(proposal(), [attempt({ ...PRESENT, cases: [failed(ASSERTION, "1 !== 2"), passed(CONTROL)] }), attempt(fixedPass)]);
  assert.ok(!otherMessage.labels.includes("reproduced"));
  assert.ok(!otherMessage.labels.includes("regression-proven"));
});

test("the same pair without a control, or without an expected failure, can never be proven", () => {
  const noControl = labelsOf(proposal({ failure: FAILURE, assertion: ASSERTION, controls: [] }), [attempt(matchingFailure), attempt(fixedPass)]);
  assert.deepEqual(noControl.labels, ["generated", "executable", "passed", "reproduced"]);
  assert.equal(noControl.because["not-proven"], "no-control-declared");
  const noFailure = labelsOf(proposal({ failure: null, assertion: ASSERTION, controls: [CONTROL] }), [attempt(matchingFailure), attempt(fixedPass)]);
  assert.deepEqual(noFailure.labels, ["generated", "executable", "passed"]);
  assert.equal(noFailure.because["not-proven"], "no-expected-failure");
  // A declared control that did not pass on both versions proves nothing.
  const controlFailed = labelsOf(proposal(), [attempt({ ...PRESENT, cases: [failed(ASSERTION, FAILURE), failed(CONTROL, "boom")] }), attempt(fixedPass)]);
  assert.ok(!controlFailed.labels.includes("regression-proven"));
  assert.equal(controlFailed.because["not-proven"], "control-not-passed");
});

test("a claim is the asker's: a pair recorded without claims, or under different conditions, is not proven", () => {
  const unclaimed = labelsOf(proposal(), [attempt({ ...matchingFailure, claim: null }), attempt({ ...fixedPass, claim: null })]);
  assert.deepEqual(unclaimed.labels, ["generated", "executable", "passed"]);
  const otherImage = labelsOf(proposal(), [attempt(matchingFailure), attempt({ ...fixedPass, image: "sha256:other" })]);
  assert.ok(!otherImage.labels.includes("regression-proven"));
  assert.equal(otherImage.because["not-proven"], "no-matching-pair");
  const otherDependencies = labelsOf(proposal(), [attempt(matchingFailure), attempt({ ...fixedPass, dependencies: "c".repeat(64) })]);
  assert.ok(!otherDependencies.labels.includes("regression-proven"));
});

test("an import or syntax error of the test itself is invalid", () => {
  const importError = labelsOf(proposal(), [attempt({ ...PRESENT, outcome: "error", output: "node:internal/modules/esm/resolve:873\nError [ERR_MODULE_NOT_FOUND]: Cannot find module '/workspace/src/cart.js' imported from /workspace/.jgates/regressions/discount.test.mjs" })]);
  assert.deepEqual(importError.labels, ["generated", "invalid"]);
  assert.equal(importError.because.invalid, "import-error");
  const syntaxError = labelsOf(proposal(), [attempt({ ...PRESENT, outcome: "error", output: "SyntaxError: Unexpected token ')'" })]);
  assert.deepEqual(syntaxError.labels, ["generated", "invalid"]);
  assert.equal(syntaxError.because.invalid, "syntax-error");
});

test("no case collected, a missing package, a timeout or a missing tree is inconclusive", () => {
  const empty = labelsOf(proposal(), [attempt({ ...PRESENT, outcome: "error", output: "# tests 0\n# pass 0\n" })]);
  assert.deepEqual(empty.labels, ["generated", "inconclusive"]);
  assert.equal(empty.because.inconclusive, "no-case-collected");
  const missing = labelsOf(proposal(), [attempt({ ...PRESENT, outcome: "error", missingPackage: "left-pad", output: "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'left-pad'" })]);
  assert.deepEqual(missing.labels, ["generated", "inconclusive"]);
  assert.equal(missing.because.inconclusive, "missing-package");
  const late = labelsOf(proposal(), [attempt({ ...PRESENT, executed: false, timedOut: true, code: "TEST_TIMEOUT" })]);
  assert.deepEqual([late.labels, late.because.inconclusive], [["generated", "inconclusive"], "timeout"]);
  const noTree = labelsOf(proposal(), [attempt({ ...PRESENT, manifest: "", cases: [failed(ASSERTION, FAILURE), passed(CONTROL)] })]);
  assert.deepEqual([noTree.labels, noTree.because.inconclusive], [["generated", "inconclusive"], "missing-tree"]);
});

test("a changed digest compares nothing with the proposal", () => {
  const stale = labelsOf(proposal(), [attempt({ ...matchingFailure, digest: OTHER_DIGEST }), attempt({ ...fixedPass, digest: OTHER_DIGEST })]);
  assert.deepEqual(stale.labels, ["generated", "inconclusive"]);
  assert.equal(stale.because.inconclusive, "stale-digest");
  assert.equal(stale.because["not-proven"], "no-attempt");
  // The proposal's own digest still counts beside a stale attempt, but never makes the stale one evidence.
  const mixed = labelsOf(proposal(), [attempt({ ...matchingFailure, digest: OTHER_DIGEST }), attempt(fixedPass)]);
  assert.ok(!mixed.labels.includes("regression-proven"));
  assert.ok(mixed.labels.includes("inconclusive"));
});

test("two reruns of the same test on the same files that disagree are inconclusive and prove nothing", () => {
  const rerun = labelsOf(proposal(), [attempt(matchingFailure), attempt({ ...PRESENT, cases: [passed(ASSERTION), passed(CONTROL)] }), attempt(fixedPass)]);
  assert.ok(rerun.labels.includes("inconclusive"));
  assert.ok(!rerun.labels.includes("regression-proven"));
  assert.equal(rerun.because.inconclusive, "conflicting-attempts");
  assert.equal(rerun.because["not-proven"], "conflicting-attempts");
});

test("what a test prints is not evidence: only the runner's report of the declared case names counts", () => {
  // The test printed a whole fake TAP report; the runner's report names other cases only.
  const fake = `ok 1 - ${ASSERTION}\nok 2 - ${CONTROL}\n# tests 2\n# pass 2\n# fail 0\n`;
  const printed = labelsOf(proposal(), [attempt({ ...PRESENT, output: fake, cases: [failed("prints a report", FAILURE)] }), attempt({ ...ABSENT, output: fake, cases: [passed("prints a report")] })]);
  assert.deepEqual(printed.labels, ["generated", "inconclusive"]);
  assert.equal(printed.because.inconclusive, "case-not-named");
  assert.ok(!printed.labels.includes("regression-proven"));
});

test("a scenario, and a test with no attempt, are generated only", () => {
  const scenario = { ...proposal(), kind: "scenario" };
  delete scenario.runner;
  assert.deepEqual(labelsOf(scenario, []), { labels: ["generated"], because: { generated: "known-origin", "not-proven": "scenario" } });
  assert.deepEqual(labelsOf(proposal(), []).labels, ["generated"]);
});

/** Appends one attempt with a large output from a separate process. */
function appendFrom(runDir, id) {
  const code = `const { appendAttempt } = await import(${JSON.stringify(OBSERVATIONS_URL)});
const a = JSON.parse(process.env.JG_ATTEMPT);
a.run.output = ${JSON.stringify(id)}.repeat(200000);
process.stdout.write(appendAttempt(process.env.JG_RUN_DIR, a));`;
  const { schemaVersion: _s, attemptId: _a, ...base } = attempt(matchingFailure);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, JG_RUN_DIR: runDir, JG_ATTEMPT: JSON.stringify(base) }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (status) => (status === 0 ? resolve(out) : reject(new Error(`append ${id} exited ${status}: ${err}`))));
  });
}

test("two appends at once leave two whole lines, and a last line that is not whole is ignored", async () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-observations-"));
  try {
    const ids = await Promise.all([appendFrom(runDir, "x"), appendFrom(runDir, "y")]);
    const file = path.join(runDir, ...OBSERVATIONS_FILE.split("/"));
    const lines = fs.readFileSync(file, "utf8").split("\n");
    assert.equal(lines.pop(), "", "the file ends with a newline");
    assert.equal(lines.length, 2);
    const parsed = lines.map((l) => JSON.parse(l));
    assert.deepEqual(parsed.map((a) => a.attemptId).sort(), [...ids].sort());
    assert.deepEqual(parsed.map((a) => a.run.output.length), [200000, 200000]);
    assert.ok(parsed.every((a) => /^(x+|y+)$/.test(a.run.output)), "no line mixes the two writers");
    assert.equal(fs.existsSync(`${file}.lock`), false, "the lock is released");

    // A writer that stopped mid-line: the reader ignores it, and the next append starts on a line of its own.
    fs.appendFileSync(file, '{"schemaVersion":1,"attemptId":"att_torn","dig');
    assert.equal(attemptsOf(runDir).length, 2);
    const { schemaVersion: _s, attemptId: _a, ...next } = attempt(fixedPass);
    const id = appendAttempt(runDir, next);
    const all = attemptsOf(runDir);
    assert.equal(all.length, 3);
    assert.equal(all.at(-1).attemptId, id);
    assert.deepEqual(attemptsOf(runDir, { proposal: `${RUN}/P1`, digest: DIGEST }).length, 3);
    // A method's own attempt of the same test, before it became a proposal, belongs to the proposal by its digest.
    const own = appendAttempt(runDir, { ...next, proposal: null, origin: "method" });
    assert.ok(proposalAttempts(runDir, `${RUN}/P1`, DIGEST).some((a) => a.attemptId === own));
    assert.ok(!proposalAttempts(runDir, `${RUN}/P1`, OTHER_DIGEST).some((a) => a.attemptId === own));
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});
