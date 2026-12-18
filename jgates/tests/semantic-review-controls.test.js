import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The controls of the general review's challenge (core/semantic-modules/general-review/questions/controls.ts), what the
// Controls section shows of them (core/semantic-evidence/sections/controls.ts), and how a reproduction of the finding
// carries them into its brief and its proposal's expected control cases (core/semantic-modules/reproduction).
//
// The scenario is a pool of capacity 16: item 16 is admitted, item 17 refused, one job is cancelled and one replacement
// admitted, and a late completion of the cancelled job frees a second slot. Every model answer is scripted through the
// real executor (no tokens); the reproducer's container run is replayed by the fake engine from a recording this test
// writes, so no test runs on the host. This proves the request, the host checks, the joins and what is shown, not that a
// model obeys.

const here = path.dirname(fileURLToPath(import.meta.url));
const R = await import(pathToFileURL(path.resolve(here, "..", "..", "tests", "v2", "fixtures", "reproduction", "helpers.mjs")).href);
const { load, answer, read, readJson } = R;
const { buildSemanticPlan, executeSemanticRun } = await load("core/semantic/index.js");
const { workspaceId } = await load("core/ids/index.js");
const { reviewEvidence } = await load("core/semantic-evidence/build.js");
const { EVIDENCE_SECTIONS } = await load("core/semantic-evidence/registry.js");
const { controlsOf, NO_VALID_NEIGHBOUR } = await load("core/semantic-evidence/controls.js");
const questions = await load("core/semantic-modules/general-review/questions/index.js");
const { reproduction } = await load("core/semantic-modules/index.js");
const { readRunProposals } = await load("core/regressions/proposals.js");

const DIMENSIONS = ["functional-correctness", "tests", "maintainability", "architecture", "performance-reliability", "security"];
const py = (...lines) => [...lines, ""].join("\n");

// Line 25: complete releases a slot even for a job cancel already released.
const SLOTS = py(
  "# Admission of jobs into a bounded pool.",
  "CAPACITY = 16",
  "",
  "",
  "class Slots:",
  "    def __init__(self, capacity=CAPACITY):",
  "        self.capacity = capacity",
  "        self.active = set()",
  "        self.used = 0",
  "",
  "    def admit(self, job):",
  "        if self.used >= self.capacity:",
  "            return False",
  "        self.active.add(job)",
  "        self.used += 1",
  "        return True",
  "",
  "    def cancel(self, job):",
  "        if job in self.active:",
  "            self.active.discard(job)",
  "            self.used -= 1",
  "",
  "    def complete(self, job):",
  "        self.active.discard(job)",
  "        self.used -= 1",
);
const FILES = { "src/slots.py": SLOTS, "requirements.txt": "six==1.16.0\n" };
const ALL = ["src/slots.py"];
// What the general review reads: every subject, with the jgates.yml the workspace commits (a subject nobody reads goes to the coverage pass).
const REVIEWED = [...Object.keys(FILES), "jgates.yml"];

const CONTROLS = {
  failing: {
    trigger: "job-0 is cancelled, a replacement is admitted, and job-0 then completes late",
    expected: "the late completion frees nothing: the pool stays at 16 and the next admission is refused",
    actual: { text: "complete decrements the count again, so a 17th job is admitted", kind: "observed" },
  },
  valid_neighbour: { case: "item 16 of an empty pool is admitted", holds: true, evidence: [{ path: "src/slots.py", line: 12 }, { path: "src/slots.py", line: 15 }] },
  boundary: { case: "item 17 is refused while 16 are active", holds: true },
  unaffected: { operation: "an independent pool admits its own jobs", holds: true },
  recovery: { after: "one job is cancelled", possible: true },
  missing: ["no caller shows how often late completions happen"],
};
// A confirmed verdict that shows no valid neighbour: it stands, and lists the neighbour as missing.
const NO_NEIGHBOUR = {
  failing: {
    trigger: "the same job is admitted twice",
    expected: "the second admission is refused or counts nothing",
    actual: { text: "admit adds it again and takes a second slot", kind: "inferred" },
  },
  valid_neighbour: null,
  boundary: null,
  unaffected: null,
  recovery: null,
  missing: [],
};

function reviewer(requests) {
  return (request) => {
    const brief = request.messages[0].text;
    requests.push({ label: request.contextLabel, brief });
    const [stage, id] = request.contextLabel.split(":");
    const turn = request.messages.filter((m) => m.role === "assistant").length;
    if (stage === "evidence-planning") {
      if (turn === 0) return read(REVIEWED);
      return answer({ summary: "A bounded pool.", files_read: REVIEWED, dimensions: DIMENSIONS.map((d) => ({ id: d, files: REVIEWED, hypotheses: [`${d}: test it`] })) });
    }
    if (stage === "hunting") {
      if (turn === 0) return read(REVIEWED);
      return answer({
        summary: "Read the pool.",
        dimensions: DIMENSIONS.map((d) => ({ id: d, state: "examined", reviewed_paths: REVIEWED, checks: [`checked ${d}`] })),
        candidates: [
          { title: "A late completion frees a second slot", path: "src/slots.py", line: 25, severity: "blocking", category: "functional-correctness", rationale: "complete decrements the count after cancel already did." },
          { title: "A job admitted twice takes two slots", path: "src/slots.py", line: 14, severity: "important", category: "functional-correctness", rationale: "admit never checks whether the job is active." },
        ],
        gaps: [],
      });
    }
    if (stage === "challenge") {
      if (turn === 0) return read(REVIEWED);
      if (id === "C1") return answer({ candidateId: id, confirmation: "needs-validation", reason: "The double release depends on the order of a cancel and a late completion.", evidence: [{ path: "src/slots.py", line: 25 }], behavior: { controls: CONTROLS } });
      return answer({ candidateId: id, confirmation: "confirmed", reason: "admit adds the job without checking it.", evidence: [{ path: "src/slots.py", line: 14 }], behavior: { controls: NO_NEIGHBOUR } });
    }
    return { text: "" };
  };
}

const REPRODUCER = {
  name: "test_slot_release.py",
  content: py(
    "# case: slot-release",
    "from src.slots import Slots",
    "",
    "",
    "def fill(slots, n, prefix='job'):",
    "    return [slots.admit(f'{prefix}-{i}') for i in range(n)]",
    "",
    "",
    "def test_late_completion_frees_no_second_slot():",
    "    slots = Slots(16)",
    "    fill(slots, 16)",
    "    slots.cancel('job-0')",
    "    assert slots.admit('replacement') is True",
    "    slots.complete('job-0')",
    "    assert slots.admit('extra') is False",
    "",
    "",
    "def test_item_16_is_admitted():",
    "    assert fill(Slots(16), 16) == [True] * 16",
    "",
    "",
    "def test_item_17_is_refused():",
    "    slots = Slots(16)",
    "    fill(slots, 16)",
    "    assert slots.admit('job-16') is False",
    "",
    "",
    "def test_independent_pool_stays_usable():",
    "    full, other = Slots(16), Slots(16)",
    "    fill(full, 16)",
    "    assert other.admit('own') is True",
    "",
    "",
    "def test_cancel_admits_one_replacement():",
    "    slots = Slots(16)",
    "    fill(slots, 16)",
    "    slots.cancel('job-0')",
    "    assert slots.admit('replacement') is True",
    "    assert slots.admit('another') is False",
  ),
};
const EXPECTED = {
  failure: "assert True is False",
  assertion: "test_late_completion_frees_no_second_slot",
  controls: ["test_item_16_is_admitted", "test_item_17_is_refused", "test_independent_pool_stays_usable", "test_cancel_admits_one_replacement"],
};
const RECORDING = {
  runs: [
    {
      id: "slot-release-fails",
      runner: "pytest",
      file: ".jgates/regressions/test_slot_release.py",
      dependencies: true,
      when: [{ path: ".jgates/regressions/test_slot_release.py", contains: "case: slot-release" }, { path: "src/slots.py", contains: "        self.used -= 1" }],
      stdout:
        "F....                                                                    [100%]\n=================================== FAILURES ===================================\n__________________ test_late_completion_frees_no_second_slot ___________________\n/workspace/.jgates/regressions/test_slot_release.py:15: in test_late_completion_frees_no_second_slot\n    assert slots.admit('extra') is False\nE   AssertionError: assert True is False\n=========================== short test summary info ============================\nFAILED .jgates/regressions/test_slot_release.py::test_late_completion_frees_no_second_slot - AssertionError: assert True is False\n1 failed, 4 passed in 0.05s\n",
      stderr: "",
      exitCode: 1,
    },
  ],
};

function reproducer(requests) {
  return (request) => {
    const brief = request.messages[0].text;
    requests.push({ label: request.contextLabel, brief });
    const [stage, id] = request.contextLabel.split(":");
    const turn = request.messages.filter((m) => m.role === "assistant").length;
    if (turn === 0) return read(ALL);
    if (stage === "reproducer") return answer({ summary: "One reproducer with its controls.", defect: "a late completion frees a second slot", test: REPRODUCER, expected: EXPECTED });
    if (stage === "assessment") return answer({ candidateId: id, cause: "defect", reason: "The extra admission is the double release the finding describes.", evidence: [{ path: "src/slots.py", line: 25, note: "the second decrement" }] });
    return { text: "" };
  };
}

const plainText = { t: (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key), tOr: (key) => key, data: (s) => `«${s}»` };

test("controls is a challenge question whose instructions never carry the example of a review", () => {
  const ids = questions.REVIEW_QUESTIONS.map((q) => q.id);
  assert.ok(ids.includes("controls"));
  const q = questions.REVIEW_QUESTIONS.find((x) => x.id === "controls");
  assert.ok(q.challenge);
  assert.equal(q.plan, undefined);
  assert.equal(q.hunt, undefined);
  const text = q.challenge.instructions({ rigor: "standard", incremental: false, assessment: "ordinary" });
  assert.match(text, /valid_neighbour/);
  assert.match(text, /refuses everything/);
  assert.doesNotMatch(text, /\b1[67]\b|capacity|queue/i, "the scenario of this test is not part of the review criteria");
});

test("I8: the challenge records each control of a finding; a verdict without a valid neighbour stands and lists it as missing; a reproduction carries the controls into its brief and its proposal", async () => {
  const { ws } = await R.reproductionWorkspace("rc-controls", { files: FILES, candidates: null });
  const recordings = path.join(ws.root, "controls-recordings.json");
  fs.writeFileSync(recordings, JSON.stringify(RECORDING, null, 2));
  // The engine client passes only an allowlist of variables, so the replaying engine gets these recordings through
  // its own wrapper, as reproductionWorkspace gave it the default ones.
  Object.assign(ws.env, R.containerEnv(ws, { engine: R.ENGINE, env: { JGATES_RUNNER_RECORDINGS: recordings } }));
  try {
    // ---- the review ----------------------------------------------------------------------------------------------
    const requests = [];
    const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, purpose: "general-review", rigor: "standard" });
    assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
    const result = await executeSemanticRun({ workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test", plan, cancelPollMs: 50, investigation: { deps: { script: reviewer(requests) } } });
    const outcome = result.semanticRun.outcome;
    assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
    const runId = path.basename(result.runDir);
    const byId = Object.fromEntries(outcome.investigation.candidates.map((c) => [c.id, c]));
    assert.equal(byId.C1.status, "needs-validation");
    assert.equal(byId.C2.status, "confirmed", "a confirmed verdict without a neighbour is kept: the controls never decide it");

    const challengeBrief = requests.find((r) => r.label === "challenge:C1").brief;
    assert.match(challengeBrief, /- controls: Record the controls of this candidate/);

    // Each control is recorded with the finding, the failing scenario's parts apart.
    const c1 = controlsOf({ details: byId.C1.details });
    assert.deepEqual(c1.failing, CONTROLS.failing);
    assert.deepEqual(c1.valid_neighbour, CONTROLS.valid_neighbour);
    assert.deepEqual(c1.boundary, CONTROLS.boundary);
    assert.deepEqual(c1.unaffected, CONTROLS.unaffected);
    assert.deepEqual(c1.recovery, CONTROLS.recovery);
    assert.deepEqual(c1.missing, CONTROLS.missing);
    const behavior = readJson(path.join(result.runDir, "evidence", "general-review", "behavior.json"));
    assert.equal(behavior.challenge.C1.controls.state, "answered");

    // No neighbour: the verdict stands, and the neighbour is listed as missing.
    const c2 = controlsOf({ details: byId.C2.details });
    assert.equal(c2.valid_neighbour, null);
    assert.deepEqual(c2.missing, [NO_VALID_NEIGHBOUR]);
    assert.equal(c2.failing.actual.kind, "inferred");

    // The section: every finding with its controls, the weaker proof said, and the Verdict fact.
    const evidence = reviewEvidence(ws.home, workspaceId(ws.dir), { kind: "run", id: runId });
    const section = evidence.sections.controls;
    assert.ok(section, JSON.stringify(evidence.unavailable));
    assert.deepEqual(section.counts, { findings: 2, preserved: 1, noNeighbour: 1, observed: 1 });
    assert.deepEqual(section.findings.map((f) => [f.candidateId, f.weaker]), [["C1", false], ["C2", true]]);
    assert.deepEqual(evidence.byOccurrence.controls[`${runId}/C1`].valid_neighbour, CONTROLS.valid_neighbour);
    assert.deepEqual(evidence.byOccurrence.controls[`${runId}/C2`].missing, [NO_VALID_NEIGHBOUR]);
    assert.deepEqual(evidence.phases.verdict.find((f) => f.key === "semev_controls_preserved"), { mascot: "verdict", key: "semev_controls_preserved", count: 1, of: 2 });
    const words = EVIDENCE_SECTIONS.find((s) => s.id === "controls").words(section, plainText, "detailed").join("\n");
    assert.match(words, /semev_controls_case_boundary: «item 17 is refused while 16 are active»: semev_controls_holds/);
    assert.match(words, /semev_controls_case_valid_neighbour: «item 16 of an empty pool is admitted»: semev_controls_holds \[«src\/slots\.py:12», «src\/slots\.py:15»\]/);
    assert.match(words, /semev_controls_missing \{"missing":"semev_controls_no_neighbour"\}/);
    assert.match(words, /semev_controls_weaker/);
    const concise = EVIDENCE_SECTIONS.find((s) => s.id === "controls").words(section, plainText, "concise").join("\n");
    assert.doesNotMatch(concise, /semev_controls_case_boundary/);

    // ---- the reproduction of the needs-validation finding ------------------------------------------------------
    const reproRequests = [];
    const { value, attempts } = await R.withoutHostTests(R.ENGINE, () => R.runReproduction(ws, reproduction.confirmByReproductionModule(), { script: reproducer(reproRequests) }));
    assert.deepEqual(attempts, [], "no test process started on the host");
    assert.equal(value.outcome.state, "completed", JSON.stringify(value.outcome.reason));
    const inv = value.investigation;
    assert.equal(inv.applicability.seedRun.runId, runId);
    assert.deepEqual(inv.applicability.findings.map((f) => f.candidateId), ["C1"], "only the needs-validation finding is reproduced");

    const reproBrief = reproRequests.find((r) => r.label.startsWith("reproducer:")).brief;
    assert.match(reproBrief, /Controls the earlier challenge recorded for this finding/);
    assert.match(reproBrief, /item 16 of an empty pool is admitted/);
    assert.match(reproBrief, /an independent pool admits its own jobs/);
    assert.match(reproBrief, /one named control case per control above \(valid_neighbour, boundary, unaffected, recovery\)/);
    assert.match(reproBrief, /refuses everything must fail the valid neighbour's case/);

    const doc = readJson(path.join(value.result.runDir, reproduction.REPRODUCTION_FILE));
    assert.deepEqual(doc.findings.map((f) => [f.finding.candidateId, f.outcome]), [["C1", "reproduced"]]);
    const proposals = readRunProposals(value.result.runDir);
    assert.equal(proposals.state, "ok");
    const [proposal] = proposals.proposals;
    assert.equal(proposal.kind, "test");
    assert.equal(proposal.origin.occurrence, `${runId}/C1`);
    assert.deepEqual(proposal.expected, EXPECTED, "the control case names are the proposal's expected controls");
  } finally {
    ws.cleanup();
  }
});
