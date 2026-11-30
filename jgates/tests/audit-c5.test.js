import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { answer, load, read, recorder, runModule, setupWorkspace } from "../../tests/v2/fixtures/complementary-a/analyst.mjs";
import { readJson } from "../../tests/v2/fixtures/semantic-executor/helpers.mjs";

const { differentialReviewModule, DIFFERENTIAL_FILE } = await load("core/semantic-modules/differential/index.js");
const { SCOPE_RECORD_FILE } = await load("core/semantic-scope/index.js");
const { setLocale } = await load("i18n/index.js");

setLocale("en");

const REMOVED = "src/legacy.mjs";
const MODIFIED = "src/current.mjs";
const BASE_LINES = [
  "export const legacyValue = 10;",
  ...Array.from({ length: 80 }, (_, index) => `// legacy base line ${index + 1}`),
  "export const legacyEnd = 20;",
];
const PENDING_REASON = "The analysis did not finish assessing the removal.";

async function review(t, { removedState, removedRisk = "HIGH", modify = false, baseText = BASE_LINES.join("\n") + "\n", context } = {}) {
  const ws = setupWorkspace("jg-audit-c5", {
    [REMOVED]: baseText,
    [MODIFIED]: "export const currentValue = 1;\n",
  });
  t.after(ws.cleanup);
  const base = ws.git("rev-parse", "HEAD");
  const changed = [];
  if (removedState) {
    ws.git("rm", "--", REMOVED);
    changed.push(REMOVED);
  }
  if (modify) {
    fs.writeFileSync(path.join(ws.dir, MODIFIED), "export const currentValue = 2;\n");
    changed.push(MODIFIED);
  }
  ws.git("commit", "-q", "-am", "Update the source files");
  const target = ws.git("rev-parse", "HEAD");

  const model = recorder((stage, _request, turn) => {
    if (modify && turn === 0 && (stage === "triage" || stage === "analysis")) {
      return read([MODIFIED]);
    }
    if (stage === "triage") {
      return answer({
        summary: "Review each changed file.",
        files: changed.map((file) => ({ path: file, risk: file === REMOVED ? removedRisk : "HIGH", reason: "Assess the behavior change.", hypotheses: [] })),
      });
    }
    assert.equal(stage, "analysis");
    // A file rated LOW by the triage is not due for the analysis, which then does not report it.
    const analyzed = changed.filter((file) => !(file === REMOVED && removedRisk === "LOW"));
    return answer({
      summary: "Assess the changed behavior.",
      files: analyzed.map((file) => {
        const state = file === REMOVED ? removedState : "analyzed";
        return {
          path: file,
          state,
          callers_checked: [],
          tests: [],
          notes: state === "analyzed" ? [file === REMOVED ? "The child no longer exports the legacy value." : "The current value changed from 1 to 2."] : [],
          ...(state === "pending" ? { reason: PENDING_REASON } : {}),
        };
      }),
      candidates: [],
    });
  });

  const { result, outcome, investigation } = await runModule(ws, differentialReviewModule(), {
    script: model.script,
    scope: { mode: "incremental", base, target, ...(context ? { context } : {}) },
  });
  const scope = readJson(path.join(result.runDir, SCOPE_RECORD_FILE));
  const differential = readJson(path.join(result.runDir, DIFFERENTIAL_FILE));
  return { result, outcome, investigation, scope, differential, base, requests: model.requests };
}

function assertCoverage(reviewed, subjects, examined) {
  const { coverage } = reviewed.investigation;
  assert.deepEqual(
    { subjects: coverage.subjects, examined: coverage.examined, notExamined: coverage.notExamined },
    { subjects, examined: examined.length, notExamined: subjects - examined.length },
  );
  assert.deepEqual(reviewed.scope.units.examined.map(({ id }) => id), examined);
  assert.deepEqual(reviewed.scope.units.reused, []);
}

function assertDecision({ result, outcome, investigation }, decision, complete, exitCode, status) {
  assert.deepEqual({ decision: result.decision, complete: result.complete, exitCode: result.exitCode }, { decision, complete, exitCode }, outcome.reason ?? "Unexpected differential review decision");
  assert.equal(outcome.conclusion.status, status);
  assert.equal(investigation.complete, complete);
}

function assertDeletionGap({ investigation }) {
  const gap = investigation.coverage.gaps.find(({ code, path }) => code === "NOT_EXAMINED" && path === REMOVED);
  assert.equal(gap?.reason, "deleted file: not examined from the base revision");
}

function assertPendingGap({ investigation }) {
  const gap = investigation.coverage.gaps.find(({ code, path }) => code === "CHANGE_NOT_ANALYZED" && path === REMOVED);
  assert.equal(gap?.reason, PENDING_REASON);
}

test("QA-35: a deletion examined from its base revision is credited 1 of 1 and can approve", async (t) => {
  const reviewed = await review(t, { removedState: "analyzed" });

  assertCoverage(reviewed, 1, [REMOVED]);
  assertDecision(reviewed, "passed", true, 0, "APPROVED");
  assert.deepEqual(reviewed.outcome.context.evidence.find(({ path }) => path === REMOVED), { path: REMOVED, state: "observed" });
  assert.equal(reviewed.differential.baseline.commit, reviewed.base);
  assert.equal(reviewed.differential.changes.find(({ path }) => path === REMOVED)?.truncated, false);
  assert.equal(reviewed.differential.analysis.find(({ path }) => path === REMOVED)?.state, "analyzed");
  for (const stage of ["triage", "analysis"]) {
    const brief = reviewed.requests.find(({ contextLabel }) => contextLabel === stage)?.messages[0].text;
    assert.ok(brief, `missing ${stage} brief`);
    for (const line of BASE_LINES) {
      assert.ok(brief.includes(line), `${stage} brief lacks base text: ${line}`);
    }
  }
  assert.ok(reviewed.investigation.coverage.gaps.every(({ path }) => path !== REMOVED));
});

test("QA-35: a deletion left pending has a named gap and cannot approve at 0 of 1", async (t) => {
  const reviewed = await review(t, { removedState: "pending" });

  assertDecision(reviewed, "incomplete", false, 2, "INCOMPLETE");
  assertCoverage(reviewed, 1, []);
  assertDeletionGap(reviewed);
  assertPendingGap(reviewed);
});

test("QA-35: reading a modified file cannot approve a mixed change with a pending deletion", async (t) => {
  const reviewed = await review(t, { removedState: "pending", modify: true });

  assertDecision(reviewed, "incomplete", false, 2, "INCOMPLETE");
  assertCoverage(reviewed, 2, [MODIFIED]);
  assertDeletionGap(reviewed);
  assertPendingGap(reviewed);
  assert.ok(reviewed.investigation.coverage.gaps.every(({ path }) => path !== MODIFIED));
});

test("QA-35: a deleted base file over maxBytes is a named gap even when claimed analyzed", async (t) => {
  const baseText = 'export const label = "café";\n';
  const maxBytes = Buffer.byteLength(baseText, "utf8") - 1;
  const reviewed = await review(t, { removedState: "analyzed", baseText, context: { policy: "bounded", maxBytes } });

  assertDecision(reviewed, "incomplete", false, 2, "INCOMPLETE");
  assertCoverage(reviewed, 1, []);
  assertDeletionGap(reviewed);
  assert.equal(reviewed.differential.changes.find(({ path }) => path === REMOVED)?.truncated, true);
});

test("R1: a deletion rated LOW by the triage and not analyzed is credited from its delivered base", async (t) => {
  const reviewed = await review(t, { removedState: "analyzed", removedRisk: "LOW" });

  assertDecision(reviewed, "passed", true, 0, "APPROVED");
  assertCoverage(reviewed, 1, [REMOVED]);
  assert.deepEqual(reviewed.differential.triage.map(({ path, risk, assigned }) => [path, risk, assigned]), [[REMOVED, "LOW", "model"]]);
  assert.equal(reviewed.differential.analysis.some(({ path }) => path === REMOVED), false);
  assert.ok(reviewed.investigation.coverage.gaps.every(({ path }) => path !== REMOVED));
});

test("R1: a deletion rated LOW whose base was never delivered stays uncredited", async (t) => {
  const baseText = 'export const label = "café";\n';
  const maxBytes = Buffer.byteLength(baseText, "utf8") - 1;
  const reviewed = await review(t, { removedState: "analyzed", removedRisk: "LOW", baseText, context: { policy: "bounded", maxBytes } });

  assertDecision(reviewed, "incomplete", false, 2, "INCOMPLETE");
  assertCoverage(reviewed, 1, []);
  assertDeletionGap(reviewed);
  assert.equal(reviewed.differential.changes.find(({ path }) => path === REMOVED)?.truncated, true);
  assert.deepEqual(reviewed.differential.triage.map(({ path, risk, assigned }) => [path, risk, assigned]), [[REMOVED, "HIGH", "host"]]);
});

test("QA-35: differential review still credits a modified file when there are no deletions", async (t) => {
  const reviewed = await review(t, { modify: true });

  assertDecision(reviewed, "passed", true, 0, "APPROVED");
  assertCoverage(reviewed, 1, [MODIFIED]);
  assert.deepEqual(reviewed.differential.changes.map(({ change, path }) => [change, path]), [["modified", MODIFIED]]);
  assert.ok(reviewed.investigation.coverage.gaps.every(({ path }) => path !== MODIFIED));
});
