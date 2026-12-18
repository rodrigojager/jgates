import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The path questions of the general review's hunting (core/semantic-modules/general-review/questions/routes.ts,
// completion.ts, lifetime.ts) and the Trace section that shows them (core/semantic-evidence/sections/paths.ts). Run
// through the real executor with a scripted model (no tokens): this proves the request, the host checks, the joins and
// what the section shows, not that a model obeys or that the effects occur.

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..");
const helpers = await import(pathToFileURL(path.join(ROOT, "tests", "v2", "fixtures", "semantic-executor", "helpers.mjs")).href);
const { load, setupWorkspace, readJson } = helpers;
const { buildSemanticPlan, executeSemanticRun } = await load("core/semantic/index.js");
const { workspaceId } = await load("core/ids/index.js");
const { reviewEvidence } = await load("core/semantic-evidence/build.js");
const { EVIDENCE_SECTIONS } = await load("core/semantic-evidence/registry.js");
const questions = await load("core/semantic-modules/general-review/questions/index.js");

const DIMENSIONS = ["functional-correctness", "tests", "maintainability", "architecture", "performance-reliability", "security"];

// A primary gateway that may refuse, accept, time out or answer late beside a fallback; an event with two legitimate
// consumers (the control); a call that only admits a job, one that returns once the job was accepted while promising
// completion, and one that completes; and sessions whose identifier can be reused while a completion is pending.
const FILES = {
  "src/charge.js": [
    "/** Charges an order once. The primary may refuse, accept, time out or answer late; the fallback charges only after a refusal. */",
    "const sleep = (ms) => new Promise((r) => setTimeout(() => r({ timeout: true }), ms));",
    "exports.charge = async (order, primary, fallback, timeoutMs) => {",
    "  const answer = await Promise.race([primary.charge(order), sleep(timeoutMs)]);",
    "  if (answer.refused) return fallback.charge(order);",
    "  if (answer.timeout) return fallback.charge(order);",
    "  return answer;",
    "};",
    "exports.cancel = (order, primary) => primary.void(order);",
    "",
  ].join("\n"),
  "src/events.js": [
    "// order-placed is consumed by the mailer and by the ledger; both are meant to run.",
    'bus.on("order-placed", (order) => mailer.send(order));',
    'bus.on("order-placed", (order) => ledger.record(order));',
    "",
  ].join("\n"),
  "src/jobs.js": [
    "/** Runs the job to completion. Resolves only after the job ran. */",
    "exports.submit = async (queue, job) => {",
    "  queue.push(job);",
    "  return { ok: true };",
    "};",
    "/** Admits the job; resolves once it is in the queue and does not wait for it to run. */",
    "exports.enqueue = async (queue, job) => { queue.push(job); return { ok: true }; };",
    "exports.runNow = async (job) => {",
    "  const result = await job.run();",
    "  return { ok: true, result };",
    "};",
    "",
  ].join("\n"),
  "src/session.js": [
    "const pending = new Map();",
    "exports.open = (id, owner) => { pending.set(id, owner); };",
    "exports.dispose = (id) => { pending.delete(id); };",
    "exports.complete = (id, result) => { const owner = pending.get(id); if (owner) owner.result = result; };",
    "const timers = new Map();",
    "exports.watch = (id, owner) => { timers.set(id, setTimeout(() => owner.expire(), 1000)); };",
    "exports.unwatch = (id) => { clearTimeout(timers.get(id)); timers.delete(id); };",
    "",
  ].join("\n"),
};

const guarantee = (key, transition) => ({
  key,
  actor: "a caller",
  trigger: `${key} is invoked`,
  prior_state: "before the call",
  transition,
  outcome: "what the caller observes",
  forbidden: "a second or a lost effect",
  source: "inference",
  counterexample: "a run that breaks it",
  refuted_by: "a path that breaks it",
});
const GUARANTEES = [
  guarantee("charge-once", "the order is charged exactly once"),
  guarantee("order-placed-fanout", "every consumer of order-placed sees the order"),
  guarantee("job-completion", "submit resolves after the job ran"),
  guarantee("enqueue-admission", "enqueue resolves once the job is admitted"),
  guarantee("session-result", "a completion reaches only the session that started it"),
];

const ROUTES = [
  {
    key: "charge-primary-fallback",
    guarantee_key: "charge-once",
    effect: "the order is charged",
    actors: [
      { name: "charge", role: "trigger", path: "src/charge.js", line: 3 },
      { name: "primary.charge", role: "handler", path: "src/charge.js", line: 4 },
      { name: "fallback.charge after a refusal", role: "fallback", path: "src/charge.js", line: 5 },
      { name: "fallback.charge after a timeout", role: "fallback", path: "src/charge.js", line: 6 },
      { name: "cancel", role: "canceller", path: "src/charge.js", line: 9 },
    ],
    exclusive: true,
    findings: [
      { kind: "duplicate-effect", detail: "a primary that answers late after the timeout charged too, and the fallback charges again" },
      { kind: "none", detail: "" },
    ],
    boundary: "what the payment provider does with a voided charge is outside this repository",
  },
  {
    // The control: two legitimate consumers and no promise of exclusivity. A duplicate claimed here is left out.
    key: "order-placed-consumers",
    guarantee_key: "order-placed-fanout",
    effect: "the order-placed event is handled",
    actors: [
      { name: "mailer.send", role: "consumer", path: "src/events.js", line: 2 },
      { name: "ledger.record", role: "consumer", path: "src/events.js", line: 3 },
    ],
    exclusive: false,
    findings: [
      { kind: "duplicate-effect", detail: "two handlers run for one event" },
      { kind: "none", detail: "both consumers are meant to run" },
    ],
  },
  { key: "ghost-route", guarantee_key: "not-planned", effect: "x", actors: [{ name: "x", role: "handler", path: "src/charge.js", line: 1 }], exclusive: true, findings: [] },
  { key: "unread-route", guarantee_key: "charge-once", effect: "x", actors: [{ name: "x", role: "handler", path: "src/never.js", line: 1 }], exclusive: true, findings: [] },
];

const COMPLETION = [
  {
    key: "submit-accepted-then-failed",
    guarantee_key: "job-completion",
    points: [
      { stage: "created", signal: "the job object the caller passes", path: "src/jobs.js", line: 2 },
      { stage: "accepted", signal: "queue.push admits the job", path: "src/jobs.js", line: 3 },
      { stage: "accepted", signal: "ok: true is returned right after the push", path: "src/jobs.js", line: 4 },
    ],
    promised: "completed",
    premature: "ok: true is returned when the job was only admitted",
    recovery: "the caller must poll the job by id and resubmit when it failed",
  },
  {
    key: "run-now-completed",
    guarantee_key: "job-completion",
    points: [
      { stage: "executed", signal: "job.run() is awaited", path: "src/jobs.js", line: 9 },
      { stage: "completed", signal: "ok with the result", path: "src/jobs.js", line: 10 },
    ],
    promised: "completed",
  },
  {
    // An acknowledgement with the documented narrow meaning: admission is all it promises.
    key: "enqueue-admission-ack",
    guarantee_key: "enqueue-admission",
    points: [{ stage: "accepted", signal: "ok once the job is in the queue", path: "src/jobs.js", line: 7 }],
    promised: "accepted",
  },
  { key: "far-line", guarantee_key: "job-completion", points: [{ stage: "accepted", signal: "x", path: "src/jobs.js", line: 99 }], promised: "completed" },
  { key: "bad-promise", guarantee_key: "job-completion", points: [{ stage: "accepted", signal: "x", path: "src/jobs.js", line: 3 }], promised: "eventually" },
];

const LIFETIME = [
  {
    key: "session-reuse",
    guarantee_key: "session-result",
    owner: "a session registered under its id",
    states: ["created", "active", "disposed", "disposed", "reopened by another owner"],
    resources: [
      { kind: "callback", path: "src/session.js", line: 4 },
      { kind: "timer", path: "src/session.js", line: 6, released_at: "src/session.js:7" },
    ],
    reuse: { identity: "the session id", guard: null, effect: "A's late completion finds B under the same id and writes A's result into B" },
  },
  {
    key: "watch-timer",
    guarantee_key: "session-result",
    owner: "a watcher of an independent session",
    states: ["watching", "unwatched", "unwatched again", "watching"],
    resources: [{ kind: "timer", path: "src/session.js", line: 6, released_at: "src/session.js:7" }],
    reuse: { identity: "the session id of the timer map", guard: "unwatch clears the timer before the id is watched again", effect: null },
  },
  { key: "no-guard-no-effect", guarantee_key: "session-result", owner: "x", states: ["a"], resources: [], reuse: { identity: "the id" } },
  { key: "unread-resource", guarantee_key: "session-result", owner: "x", states: ["a"], resources: [{ kind: "handle", path: "src/never.js", line: 1 }] },
];

const CANDIDATE = { title: "a late completion reaches the reopened session", path: "src/session.js", line: 4, severity: "important", category: "functional-correctness", rationale: "complete looks the owner up by id only, so a disposed session's late result lands in the new one.", hypothesis: "", guarantee_key: "session-result" };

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

function reviewer({ huntBehavior, candidates = [], requests = [] }) {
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
      return answer({ summary: "Charges, events, jobs and sessions.", files_read: all, dimensions: DIMENSIONS.map((d) => ({ id: d, files: subjects, hypotheses: [`${d}: test it`] })), behavior: { guarantee: { guarantees: GUARANTEES } } });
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
      return answer({ candidateId: id, confirmation: "needs-validation", reason: "not settled", evidence: [] });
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
  return { ws, outcome, investigation: outcome.investigation, behavior, runId: path.basename(result.runDir) };
}

// The words of the copy, with a plain text helper: the keys and the data each line carries.
const plainText = { t: (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key), tOr: (key) => key, data: (s) => `«${s}»` };

test("the three path questions are asked of hunting only, and the Trace section is the primary one of its phase", () => {
  const ids = questions.REVIEW_QUESTIONS.map((q) => q.id);
  for (const id of ["routes", "completion", "lifetime"]) {
    const q = questions.REVIEW_QUESTIONS.find((x) => x.id === id);
    assert.ok(q, id);
    assert.ok(q.hunt, id);
    assert.equal(q.plan, undefined, id);
    assert.equal(q.challenge, undefined, id);
    assert.ok(ids.indexOf(id) > ids.indexOf("guarantee"), `${id} comes after the guarantee question`);
  }
  const section = EVIDENCE_SECTIONS.find((s) => s.id === "paths");
  assert.equal(section.phase, "trace");
  assert.equal(section.primary, true);
  assert.deepEqual(EVIDENCE_SECTIONS.filter((s) => s.phase === "trace" && s.primary).map((s) => s.id), ["paths"]);
});

test("I3, I4 and I5: routes beside a fallback with a multi-consumer control, accepted-then-failed beside completed work, and a reused identifier, each with its lines", async () => {
  const requests = [];
  const script = reviewer({ requests, huntBehavior: { routes: { entries: ROUTES }, completion: { entries: COMPLETION }, lifetime: { entries: LIFETIME } }, candidates: [CANDIDATE] });
  const { ws, outcome, investigation, behavior, runId } = await run("rp-paths", script);
  try {
    assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
    // The path questions never decide completeness: the six dimensions do.
    assert.equal(investigation.complete, true, JSON.stringify(outcome.reason));

    const huntBrief = requests.find((r) => r.label === "hunting").brief;
    for (const id of ["routes", "completion", "lifetime"]) assert.match(huntBrief, new RegExp(`- ${id}: `), id);
    assert.doesNotMatch(requests.find((r) => r.label === "evidence-planning").brief, /- routes: /);

    // I3: the fallback route, with every actor at its line; a late answer after a timeout repeats the effect; the
    // boundary is recorded, not guessed. The multi-consumer control is not exclusive and yields no finding.
    assert.equal(behavior.hunt.routes.state, "answered");
    const routes = Object.fromEntries(behavior.hunt.routes.value.entries.map((e) => [e.key, e]));
    assert.deepEqual(Object.keys(routes), ["charge-primary-fallback", "order-placed-consumers"]);
    const charge = routes["charge-primary-fallback"];
    assert.deepEqual(charge.actors.map((a) => [a.role, a.path, a.line]), [["trigger", "src/charge.js", 3], ["handler", "src/charge.js", 4], ["fallback", "src/charge.js", 5], ["fallback", "src/charge.js", 6], ["canceller", "src/charge.js", 9]]);
    assert.equal(charge.exclusive, true);
    assert.deepEqual(charge.findings.map((f) => f.kind), ["duplicate-effect"]);
    assert.match(charge.boundary, /payment provider/);
    const control = routes["order-placed-consumers"];
    assert.equal(control.exclusive, false);
    assert.deepEqual(control.findings.map((f) => f.kind), ["none"]);
    const routeProblems = behavior.hunt.routes.problems.join("\n");
    assert.match(routeProblems, /not exclusive/);
    assert.match(routeProblems, /"not-planned" is not a guarantee of the plan/);
    assert.match(routeProblems, /src\/never\.js.*never read/);

    // I4: accepted-then-failed beside completed work, and an acknowledgement that promises only admission.
    const completion = Object.fromEntries(behavior.hunt.completion.value.entries.map((e) => [e.key, e]));
    assert.deepEqual(Object.keys(completion), ["submit-accepted-then-failed", "run-now-completed", "enqueue-admission-ack"]);
    assert.deepEqual(completion["submit-accepted-then-failed"].points.map((p) => [p.stage, p.line]), [["created", 2], ["accepted", 3], ["accepted", 4]]);
    assert.equal(completion["submit-accepted-then-failed"].promised, "completed");
    assert.match(completion["submit-accepted-then-failed"].premature, /only admitted/);
    assert.match(completion["submit-accepted-then-failed"].recovery, /resubmit/);
    assert.equal(completion["run-now-completed"].premature, null);
    assert.equal(completion["enqueue-admission-ack"].promised, "accepted");
    const completionProblems = behavior.hunt.completion.problems.join("\n");
    assert.match(completionProblems, /src\/jobs\.js:99 points to no line/);
    assert.match(completionProblems, /promised must be one of/);

    // I5: the disposed owner whose completion lands after its id is reused, with no guard and its adverse effect; an
    // independent owner with repeated cleanup and the guard that protects it.
    const lifetime = Object.fromEntries(behavior.hunt.lifetime.value.entries.map((e) => [e.key, e]));
    assert.deepEqual(Object.keys(lifetime), ["session-reuse", "watch-timer"]);
    const reuse = lifetime["session-reuse"];
    assert.deepEqual(reuse.states, ["created", "active", "disposed", "reopened by another owner"]);
    assert.deepEqual(reuse.resources.map((r) => [r.kind, r.line, r.released_at]), [["callback", 4, null], ["timer", 6, "src/session.js:7"]]);
    assert.equal(reuse.reuse.guard, null);
    assert.match(reuse.reuse.effect, /writes A's result into B/);
    assert.match(lifetime["watch-timer"].reuse.guard, /clears the timer/);
    const lifetimeProblems = behavior.hunt.lifetime.problems.join("\n");
    assert.match(lifetimeProblems, /guard or, when nothing guards it, the adverse effect/);
    assert.match(lifetimeProblems, /src\/never\.js.*never read/);

    // The Trace section shows each entry with its lines; the missing transition is derived from the points.
    const evidence = reviewEvidence(ws.home, workspaceId(ws.dir), { kind: "run", id: runId });
    const section = evidence.sections.paths;
    assert.ok(section, JSON.stringify(evidence.unavailable));
    const view = section.runs[0];
    const shownRoutes = Object.fromEntries(view.routes.map((r) => [r.key, r]));
    assert.deepEqual(shownRoutes["charge-primary-fallback"].actors.map((a) => a.line), [3, 4, 5, 6, 9]);
    assert.deepEqual(shownRoutes["order-placed-consumers"].findings.map((f) => f.kind), ["none"]);
    const shownCompletion = Object.fromEntries(view.completion.map((c) => [c.key, c]));
    assert.deepEqual(shownCompletion["submit-accepted-then-failed"].missing, { from: "accepted", to: "completed" });
    assert.equal(shownCompletion["run-now-completed"].missing, null);
    assert.equal(shownCompletion["enqueue-admission-ack"].missing, null);
    assert.equal(shownCompletion["enqueue-admission-ack"].premature, null);
    const shownLifetime = Object.fromEntries(view.lifetime.map((l) => [l.key, l]));
    assert.deepEqual(shownLifetime["session-reuse"].resources.map((r) => [r.kind, r.path, r.line, r.releasedAt]), [["callback", "src/session.js", 4, null], ["timer", "src/session.js", 6, "src/session.js:7"]]);
    // The counts of the path questions; the Trace section also counts the traces, the second look and the variants,
    // which this review did not answer, so each of those is zero.
    const PATH_COUNTS = { examined: 7, routes: 2, completion: 3, lifetime: 2, findings: 1, incomplete: 1, unreleased: 1, unguarded: 1, boundaries: 1, gaps: 1 + view.gaps.length };
    assert.deepEqual(Object.fromEntries(Object.keys(PATH_COUNTS).map((k) => [k, section.counts[k]])), PATH_COUNTS);
    assert.deepEqual(Object.entries(section.counts).filter(([k, v]) => !(k in PATH_COUNTS) && v !== 0), []);
    // Every entry the checks left out is a gap the reader sees; the other Trace questions, unanswered, are omitted.
    const PATH_QUESTIONS = ["routes", "completion", "lifetime"];
    const pathGaps = view.gaps.filter((g) => PATH_QUESTIONS.includes(g.question));
    assert.ok(pathGaps.length >= 6);
    assert.ok(pathGaps.every((g) => g.state === "left-out"), JSON.stringify(pathGaps));
    assert.ok(view.gaps.filter((g) => !PATH_QUESTIONS.includes(g.question)).every((g) => g.state === "omitted"), JSON.stringify(view.gaps));
    assert.equal(evidence.phases.trace.find((f) => f.key === "semev_paths_examined").count, 7);

    // The candidate that names the guarantee carries the path entries recorded for it.
    const candidate = investigation.candidates.find((c) => c.details.guarantee_key === "session-result");
    assert.ok(candidate);
    assert.deepEqual(evidence.byOccurrence.paths[`${runId}/${candidate.id}`], { guaranteeKey: "session-result", entries: [{ question: "lifetime", key: "session-reuse" }, { question: "lifetime", key: "watch-timer" }] });

    // The words of the copy say that the entries describe the code, and carry every line.
    const pathsSection = EVIDENCE_SECTIONS.find((s) => s.id === "paths");
    const concise = pathsSection.words(section, plainText, "concise");
    assert.ok(concise.includes("semev_paths_described"));
    const detailed = pathsSection.words(section, plainText, "detailed").join("\n");
    assert.match(detailed, /«src\/charge\.js:5»/);
    assert.match(detailed, /semev_paths_missing \{"from":"semev_paths_stage_accepted","to":"semev_paths_stage_completed"\}/);
    assert.match(detailed, /semev_paths_never_released/);
    assert.match(detailed, /semev_paths_effect «A's late completion/);
    assert.match(detailed, /semev_paths_boundary «what the payment provider/);
  } finally {
    ws.cleanup();
  }
});

test("hunting that answers none of the path questions leaves them as gaps, and the review is still complete", async () => {
  const script = reviewer({ huntBehavior: { routes: { entries: "every route" } } });
  const { ws, outcome, investigation, behavior, runId } = await run("rp-gaps", script);
  try {
    assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
    assert.equal(investigation.complete, true, JSON.stringify(outcome.reason));
    assert.equal(behavior.hunt.routes.state, "dropped");
    assert.match(behavior.hunt.routes.problem, /entries must be a list/);
    assert.equal(behavior.hunt.completion.state, "omitted");
    assert.equal(behavior.hunt.lifetime.state, "omitted");
    const section = reviewEvidence(ws.home, workspaceId(ws.dir), { kind: "run", id: runId }).sections.paths;
    assert.ok(section);
    assert.deepEqual(section.runs[0].gaps.map((g) => [g.question, g.state]), [["routes", "dropped"], ["completion", "omitted"], ["lifetime", "omitted"], ["traces", "omitted"], ["variants", "omitted"]]);
    assert.equal(section.counts.examined, 0);
  } finally {
    ws.cleanup();
  }
});
