import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The behavioral questions of the general review (core/semantic-modules/general-review/questions): a falsifiable
// guarantee per changed behavior with the source of its expectation, and the failure classes selected for it, asked in
// the planning, hunting and challenge stages and recorded under each artifact's `behavior` key. Run through the real
// executor with a scripted model (no tokens): this proves the request, the host checks, the joins and what the Atlas
// section shows, not that a model obeys.

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..");
const helpers = await import(pathToFileURL(path.join(ROOT, "tests", "v2", "fixtures", "semantic-executor", "helpers.mjs")).href);
const { load, setupWorkspace, readJson } = helpers;
const modules = await load("core/semantic-modules/index.js");
const { buildSemanticPlan, executeSemanticRun } = await load("core/semantic/index.js");
const { workspaceId } = await load("core/ids/index.js");
const { reviewEvidence } = await load("core/semantic-evidence/build.js");
const gr = modules.generalReview;
const questions = await load("core/semantic-modules/general-review/questions/index.js");

const DIMENSIONS = ["functional-correctness", "tests", "maintainability", "architecture", "performance-reliability", "security"];

// Two calls that look alike: one promises only that the job was admitted to the queue, the other that it finished and
// was stored. Both return success right after the push, which contradicts only the second contract. A pure conversion
// whose comment does not say how it rounds is the ambiguous contract.
const FILES = {
  "src/queue.js": [
    "/** Admits the job to the queue. Resolves once the job is admitted; it does not wait for the job to run. */",
    "exports.enqueue = async (queue, job) => {",
    "  queue.push(job);",
    "  return { ok: true };",
    "};",
    "",
  ].join("\n"),
  "src/jobs.js": [
    "/** Runs the job to durable completion. Resolves only after the result is stored. */",
    "exports.submit = async (queue, job) => {",
    "  queue.push(job);",
    "  return { ok: true };",
    "};",
    "",
  ].join("\n"),
  "src/jobs.test.js": ['const { submit } = require("./jobs");', "// submit resolves with ok once the job is done", "submit([], { id: 1 }).then((r) => console.assert(r.ok));", ""].join("\n"),
  "src/convert.js": ["/** Converts a price to cents. */", "exports.toCents = (text) => Math.round(Number(text) * 100);", ""].join("\n"),
};

const GUARANTEES = [
  {
    key: "enqueue-admission",
    actor: "a caller with a job",
    trigger: "enqueue(queue, job)",
    prior_state: "the job is not in the queue",
    transition: "the job is admitted to the queue",
    outcome: "the promise resolves with ok once the job is in the queue",
    forbidden: "resolving ok while the job is not in the queue",
    source: "contract",
    source_ref: { path: "src/queue.js", line: 1 },
    counterexample: "a full queue that refuses the push while enqueue still resolves ok",
    refuted_by: "a path where push fails and the result is still ok",
  },
  {
    key: "submit-completion",
    actor: "a caller with a job",
    trigger: "submit(queue, job)",
    prior_state: "the job has not run",
    transition: "the job runs and its result is stored",
    outcome: "the promise resolves with ok only after the result is stored",
    forbidden: "resolving ok while the job is only admitted",
    source: "contract",
    source_ref: { path: "src/jobs.js", line: 1 },
    counterexample: "submit resolves before the job runs",
    refuted_by: "code that stores the result before returning",
  },
  {
    key: "submit-ok-tested",
    actor: "the test",
    trigger: "submit([], { id: 1 })",
    prior_state: "an empty queue",
    transition: "the job completes",
    outcome: "the result has ok",
    forbidden: "a result without ok",
    source: "test",
    source_ref: { path: "src/jobs.test.js", line: 3 },
    counterexample: "a rejected promise",
    refuted_by: "a run where the promise rejects",
  },
  {
    key: "to-cents",
    actor: "a caller with a price text",
    trigger: "toCents(text)",
    prior_state: "a decimal price as text",
    transition: "the price is converted to whole cents",
    outcome: "an integer number of cents",
    forbidden: "a fractional or NaN result",
    source: "inference",
    uncertainty: "the comment does not say whether a fraction of a cent rounds or truncates",
    counterexample: "toCents('1.005') yields 100 or 101 depending on the reading",
    refuted_by: "a caller or test that fixes the rounding rule",
  },
];

const CLASSES = [
  {
    guarantee_key: "enqueue-admission",
    selected: [
      { class: "completion-recovery", reason: "a refused push could leave the caller believing the job is pending" },
      { class: "retry-duplication", reason: "a caller retrying after a lost answer could admit the job twice" },
      { class: "concurrency-ordering", reason: "two producers push to the same queue" },
    ],
    omitted: [
      { class: "authority-trust", reason: "who may enqueue matters but this review did not follow it", kind: "not-examined" },
      { class: "delivery-evidence", reason: "nothing this review can read shows the shipped package", kind: "unsupported" },
    ],
  },
  {
    guarantee_key: "to-cents",
    selected: [{ class: "inputs-outputs", reason: "a decimal text is encoded as whole cents" }],
    omitted: [{ class: "concurrency-ordering", reason: "a pure conversion has no shared state", kind: "not-relevant" }],
  },
];

const read = (paths) => ({ toolCalls: paths.map((p) => ({ name: "read_file", arguments: { path: p } })) });
const answer = (value) => ({ text: JSON.stringify(value), usage: { inputTokens: 100, outputTokens: 50 } });
function listed(brief, heading) {
  const at = brief.indexOf(heading);
  if (at < 0) return [];
  const out = [];
  for (const l of brief.slice(at).split("\n").slice(1)) {
    const m = /^ {2}- (.+)$/.exec(l);
    if (!m) break;
    out.push(m[1]);
  }
  return out;
}

const CANDIDATES = [
  { title: "submit resolves when the job is only admitted", path: "src/jobs.js", line: 4, severity: "important", category: "functional-correctness", rationale: "The contract promises durable completion, but the call returns ok right after the push.", hypothesis: "", guarantee_key: "submit-completion" },
  { title: "enqueue ignores a refused push", path: "src/queue.js", line: 3, severity: "suggestion", category: "performance-reliability", rationale: "A bounded queue could refuse the push and the call would still say ok.", hypothesis: "", guarantee_key: "enqueue-admission" },
  { title: "toCents accepts empty text", path: "src/convert.js", line: 2, severity: "nit", category: "functional-correctness", rationale: "Number('') is 0, so an empty price becomes zero cents.", hypothesis: "", guarantee_key: "made-up-key" },
];

/**
 * A scripted reviewer. `planBehavior` and `huntBehavior` are the behavior objects it answers with (undefined leaves the
 * key out); `candidates` are the hunting candidates; the challenge answers per candidate come from `challenge`.
 */
function reviewer({ planBehavior, huntBehavior, candidates = [], challenge = {}, requests = [] }) {
  return (request) => {
    const brief = request.messages[0].text;
    requests.push({ label: request.contextLabel, brief });
    const [stage, id] = request.contextLabel.split(":");
    const turn = request.messages.filter((m) => m.role === "assistant").length;
    const subjects = listed(brief, "Subjects to examine");
    // Every subject, with the jgates.yml the workspace commits: a subject nobody reads goes to the coverage pass.
    const all = [...Object.keys(FILES), "jgates.yml"];
    if (stage === "evidence-planning") {
      if (turn === 0) return read(all);
      return answer({ summary: "Two queue calls, their test and a price conversion.", files_read: all, dimensions: DIMENSIONS.map((d) => ({ id: d, files: subjects, hypotheses: [`${d}: test it`] })), ...(planBehavior === undefined ? {} : { behavior: planBehavior }) });
    }
    if (stage === "hunting") {
      if (turn === 0) return read(all);
      return answer({
        summary: "Read every file.",
        dimensions: DIMENSIONS.map((d) => ({ id: d, state: "examined", reviewed_paths: all, checks: [`checked ${d}`] })),
        candidates,
        gaps: [],
        ...(huntBehavior === undefined ? {} : { behavior: huntBehavior }),
      });
    }
    if (stage === "challenge") {
      if (turn === 0) return read(all);
      const scripted = challenge[id] ?? { confirmation: "needs-validation", reason: "not settled", evidence: [] };
      return answer({ candidateId: id, ...scripted });
    }
    return { text: "" };
  };
}

async function run(prefix, script) {
  const ws = setupWorkspace(prefix, FILES);
  const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, purpose: "general-review" });
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
  const result = await executeSemanticRun({ workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test", plan, cancelPollMs: 50, investigation: { deps: { script } } });
  const outcome = result.semanticRun.outcome;
  const behavior = readJson(path.join(result.runDir, "evidence", "general-review", "behavior.json"));
  const runId = path.basename(result.runDir);
  return { ws, result, outcome, investigation: outcome.investigation, behavior, runId };
}

test("the registry holds the guarantee and the classes questions, and the module version moved to 5 once", () => {
  // The guarantee and the classes come first: every later question reads their answers in the same artifact.
  assert.deepEqual(questions.REVIEW_QUESTIONS.map((q) => q.id).slice(0, 2), ["guarantee", "classes"]);
  const module = gr.generalReviewModule();
  assert.equal(module.version, "5");
  assert.deepEqual(module.stages.map((s) => s.id), ["evidence-planning", "hunting", "coverage-pass", "challenge"]);
  for (const id of ["evidence-planning", "hunting", "challenge"]) assert.match(module.stages.find((s) => s.id === id).artifact.shape, /"behavior": \{"guarantee"/, id);
  assert.equal(module.stages.find((s) => s.id === "challenge").artifact.kind, "custom");
});

test("I1 and I2: two similar APIs, the source of each guarantee, an uncertain contract, classes per behavior and two challenges stored under their candidates", async () => {
  const requests = [];
  const script = reviewer({
    requests,
    planBehavior: { guarantee: { guarantees: GUARANTEES }, classes: { selections: CLASSES } },
    huntBehavior: {
      guarantee: {
        results: [
          { guarantee_key: "enqueue-admission", result: "clean", note: "the push happens before ok is returned", ref: { path: "src/queue.js", line: 3 } },
          { guarantee_key: "submit-completion", result: "issue", note: "ok is returned after the push, before any run", ref: { path: "src/jobs.js", line: 4 } },
          { guarantee_key: "to-cents", result: "missing-evidence", note: "no caller fixes the rounding rule" },
        ],
      },
    },
    candidates: CANDIDATES,
    challenge: {
      C1: { confirmation: "confirmed", reason: "ok is returned before the job runs.", evidence: [{ path: "src/jobs.js", line: 4, note: "returns right after the push" }], behavior: { guarantee: { guarantee_key: "submit-completion", outcome: "violated", reason: "success at admission contradicts durable completion" } } },
      C2: { confirmation: "rejected", reason: "An array push cannot refuse the job.", evidence: [{ path: "src/queue.js", line: 3, note: "a plain array push" }], behavior: { guarantee: { guarantee_key: "enqueue-admission", outcome: "upheld", reason: "admission is all this call promises" } } },
      C3: { confirmation: "needs-validation", reason: "Depends on what callers pass.", evidence: [] },
    },
  });
  const { ws, outcome, investigation, behavior, runId } = await run("rq-two-apis", script);
  try {
    assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
    assert.equal(behavior.kind, "semantic-general-review-behavior");
    assert.equal(behavior.schemaVersion, 1);

    // The plan was asked both questions and its brief carried them.
    const planBrief = requests.find((r) => r.label === "evidence-planning").brief;
    assert.match(planBrief, /Behavior questions of this stage/);
    assert.match(planBrief, /- guarantee: /);
    assert.match(planBrief, /- classes: /);

    // The source of each guarantee is kept; the two similar APIs promise different transitions.
    assert.equal(behavior.plan.guarantee.state, "answered");
    const g = Object.fromEntries(behavior.plan.guarantee.value.guarantees.map((x) => [x.key, x]));
    assert.equal(g["enqueue-admission"].source, "contract");
    assert.deepEqual(g["enqueue-admission"].source_ref, { path: "src/queue.js", line: 1 });
    assert.equal(g["submit-completion"].source, "contract");
    assert.deepEqual(g["submit-completion"].source_ref, { path: "src/jobs.js", line: 1 });
    assert.notEqual(g["enqueue-admission"].transition, g["submit-completion"].transition);
    assert.equal(g["submit-ok-tested"].source, "test");
    assert.equal(g["to-cents"].source, "inference");
    assert.equal(g["to-cents"].source_ref, null);
    // The ambiguous contract is an explicit uncertainty, not a silent choice.
    assert.match(g["to-cents"].uncertainty, /rounds or truncates/);
    assert.equal(g["submit-completion"].uncertainty, null);

    // Different classes for the queue and the pure conversion; unsupported and not-examined are different records.
    const sel = Object.fromEntries(behavior.plan.classes.value.selections.map((s) => [s.guarantee_key, s]));
    const queueClasses = sel["enqueue-admission"].selected.map((s) => s.class);
    const conversionClasses = sel["to-cents"].selected.map((s) => s.class);
    assert.deepEqual(queueClasses, ["completion-recovery", "retry-duplication", "concurrency-ordering"]);
    assert.deepEqual(conversionClasses, ["inputs-outputs"]);
    assert.ok(sel["enqueue-admission"].selected.every((s) => s.reason.length > 0));
    const kinds = Object.fromEntries(sel["enqueue-admission"].omitted.map((o) => [o.class, o.kind]));
    assert.equal(kinds["authority-trust"], "not-examined");
    assert.equal(kinds["delivery-evidence"], "unsupported");
    assert.equal(sel["to-cents"].omitted[0].kind, "not-relevant");
    // The required dimensions are still all there and decide completeness.
    assert.deepEqual([investigation.report.examined, investigation.report.pending], [6, 0]);
    assert.equal(investigation.complete, true, JSON.stringify(outcome.reason));

    // Hunting answered per guarantee and each candidate names its guarantee; an unknown key is left out, not the candidate.
    assert.equal(behavior.hunt.guarantee.state, "answered");
    assert.deepEqual(behavior.hunt.guarantee.value.results.map((r) => [r.guarantee_key, r.result]), [["enqueue-admission", "clean"], ["submit-completion", "issue"], ["to-cents", "missing-evidence"]]);
    const cands = Object.fromEntries(investigation.candidates.map((c) => [c.id, c]));
    assert.equal(cands.C1.details.guarantee_key, "submit-completion");
    assert.equal(cands.C2.details.guarantee_key, "enqueue-admission");
    assert.ok(cands.C3, "a candidate whose guarantee key is unknown is kept");
    assert.equal(cands.C3.details.guarantee_key, undefined);

    // The challenge brief names the candidate's guarantee; each challenge is stored under its own candidate.
    assert.match(requests.find((r) => r.label === "challenge:C1").brief, /"key": "submit-completion"/);
    assert.match(requests.find((r) => r.label === "challenge:C2").brief, /"key": "enqueue-admission"/);
    assert.doesNotMatch(requests.find((r) => r.label === "challenge:C3").brief, /The guarantee the candidate is said to break/);
    assert.equal(behavior.challenge.C1.guarantee.value.outcome, "violated");
    assert.equal(behavior.challenge.C2.guarantee.value.outcome, "upheld");
    assert.equal(behavior.challenge.C3.guarantee.state, "omitted");
    assert.equal(cands.C1.status, "confirmed");
    assert.equal(cands.C2.status, "rejected");
    // The executor keeps the challenge's extra fields with the candidate, under details.verdict.
    assert.equal(cands.C1.details.verdict.behavior.guarantee.value.outcome, "violated");
    assert.equal(cands.C1.details.dimension, "functional-correctness");

    // The Atlas section shows it: the source of each guarantee, the uncertainty, the classes and the challenges.
    const evidence = reviewEvidence(ws.home, workspaceId(ws.dir), { kind: "run", id: runId });
    const section = evidence.sections.plan;
    assert.ok(section, JSON.stringify(evidence.unavailable));
    const shown = Object.fromEntries(section.runs[0].guarantees.map((x) => [x.key, x]));
    assert.equal(shown["submit-completion"].source, "contract");
    assert.equal(shown["submit-ok-tested"].source, "test");
    assert.equal(shown["to-cents"].source, "inference");
    assert.ok(shown["to-cents"].uncertainty);
    assert.deepEqual(shown["submit-completion"].challenges.map((c) => [c.candidateId, c.outcome]), [["C1", "violated"]]);
    assert.deepEqual(shown["enqueue-admission"].challenges.map((c) => [c.candidateId, c.outcome]), [["C2", "upheld"]]);
    assert.equal(section.counts.guarantees, 4);
    assert.equal(section.counts.uncertain, 1);
    assert.equal(section.counts.unsupported, 1);
    assert.equal(section.counts.notExamined, 1);
    assert.deepEqual(evidence.phases.atlas.find((f) => f.key === "semev_plan_guarantees").count, 4);
    assert.deepEqual(evidence.phases.atlas.find((f) => f.key === "semev_plan_classes").count, 4);
    assert.equal(evidence.byOccurrence.plan[`${runId}/C1`].challenge, "violated");
    assert.equal(evidence.byOccurrence.plan[`${runId}/C3`], undefined);
  } finally {
    ws.cleanup();
  }
});

test("a malformed part is recorded as dropped and a missing one as omitted, and the review is still complete", async () => {
  const requests = [];
  const script = reviewer({
    requests,
    // The guarantee is fine; the classes are not a list; hunting answers nothing.
    planBehavior: { guarantee: { guarantees: GUARANTEES.slice(0, 2) }, classes: { selections: "every class" } },
    huntBehavior: undefined,
  });
  const { ws, outcome, investigation, behavior, runId } = await run("rq-malformed", script);
  try {
    assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
    assert.equal(investigation.complete, true, JSON.stringify(outcome.reason));
    assert.equal(behavior.plan.guarantee.state, "answered");
    assert.equal(behavior.plan.classes.state, "dropped");
    assert.match(behavior.plan.classes.problem, /selections must be a list/);
    assert.equal(behavior.hunt.guarantee.state, "omitted");
    assert.deepEqual(behavior.challenge, {});
    // The section shows the gap with the problem.
    const section = reviewEvidence(ws.home, workspaceId(ws.dir), { kind: "run", id: runId }).sections.plan;
    // The other questions of hunting are omitted too (hunting answers nothing); these two are the ones this file asks.
    const gaps = section.runs[0].gaps.map((g) => [g.stage, g.question, g.state]);
    assert.deepEqual(gaps.filter(([, q]) => q === "guarantee" || q === "classes"), [["plan", "classes", "dropped"], ["hunt", "guarantee", "omitted"]]);
    assert.ok(gaps.filter(([, q]) => q !== "guarantee" && q !== "classes").every(([stage, , state]) => stage === "hunt" && state === "omitted"), JSON.stringify(gaps));
  } finally {
    ws.cleanup();
  }
});

test("a reference the context never read drops the guarantee; a classes selection for a guarantee the plan did not state is dropped", async () => {
  const bad = { ...GUARANTEES[0], key: "ghost", source_ref: { path: "src/never.js", line: 1 } };
  const wrongLine = { ...GUARANTEES[1], key: "far-line", source_ref: { path: "src/jobs.js", line: 99 } };
  const noRef = { ...GUARANTEES[1], key: "no-ref", source_ref: undefined };
  const script = reviewer({
    planBehavior: { guarantee: { guarantees: [GUARANTEES[0], bad, wrongLine, noRef] }, classes: { selections: [CLASSES[0], { guarantee_key: "ghost", selected: [{ class: "inputs-outputs", reason: "x" }], omitted: [] }] } },
    huntBehavior: { guarantee: { results: [{ guarantee_key: "ghost", result: "clean", note: "n" }] } },
  });
  const { ws, outcome, behavior } = await run("rq-refs", script);
  try {
    assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
    assert.deepEqual(behavior.plan.guarantee.value.guarantees.map((x) => x.key), ["enqueue-admission"]);
    assert.ok(behavior.plan.guarantee.problems.some((p) => /never read/.test(p)));
    assert.ok(behavior.plan.guarantee.problems.some((p) => /no line/.test(p)));
    assert.ok(behavior.plan.guarantee.problems.some((p) => /needs the file and line/.test(p)));
    assert.deepEqual(behavior.plan.classes.value.selections.map((s) => s.guarantee_key), ["enqueue-admission"]);
    // A hunting result for a guarantee the plan did not keep leaves nothing usable: the part is dropped.
    assert.equal(behavior.hunt.guarantee.state, "dropped");
  } finally {
    ws.cleanup();
  }
});
