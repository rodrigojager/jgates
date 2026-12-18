import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The forward and backward traces of the general review's hunting and its Deep second look
// (core/semantic-modules/general-review/questions/traces.ts, revisit.ts), and what the Trace section shows of them
// (core/semantic-evidence/sections/paths.ts). Run through the real executor with a scripted model (no tokens): this
// proves the request, the host checks, the joins and what the section shows, not that a model obeys or that the turn
// limit is enforced.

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

// One shared writer: the API validates before it, the import reaches it directly, and the sync filters what it writes
// first (an equivalent guard). A worker admits a job behind a clean guard and cleans it up late.
const FILES = {
  "src/store.js": ["/** The one place a record is written. */", "exports.save = (db, record) => db.write(record);", ""].join("\n"),
  "src/validate.js": ["exports.validate = (record) => {", '  if (typeof record.email !== "string") throw new Error("invalid");', "  return record;", "};", ""].join("\n"),
  "src/api.js": [
    'const store = require("./store");',
    'const { validate } = require("./validate");',
    "exports.create = (db, input) => {",
    "  const record = validate(input);",
    "  return store.save(db, record);",
    "};",
    "",
  ].join("\n"),
  "src/import.js": ['const store = require("./store");', "exports.bulk = (db, rows) => rows.forEach((row) => store.save(db, row));", ""].join("\n"),
  "src/sync.js": [
    'const store = require("./store");',
    'const { validate } = require("./validate");',
    "exports.sync = (db, rows) => rows.map(validate).forEach((row) => store.save(db, row));",
    "",
  ].join("\n"),
  "src/worker.js": [
    "const running = new Map();",
    "exports.admit = (job) => {",
    '  if (!job.id || running.has(job.id)) return { ok: false };',
    "  running.set(job.id, job);",
    "  return { ok: true };",
    "};",
    "exports.finish = (job) => { setTimeout(() => running.delete(job.id), 0); };",
    "",
  ].join("\n"),
};
// Every subject, with the jgates.yml the workspace commits: a subject nobody reads goes to the coverage pass.
const ALL = [...Object.keys(FILES), "jgates.yml"];

const guarantee = (key, transition) => ({
  key,
  actor: "a caller",
  trigger: `${key} is invoked`,
  prior_state: "before the call",
  transition,
  outcome: "what the caller observes",
  forbidden: "an invalid record stored, or a job run twice",
  source: "inference",
  counterexample: "a run that breaks it",
  refuted_by: "a path that breaks it",
});
const GUARANTEES = [guarantee("valid-records", "only a validated record is written"), guarantee("job-once", "a job id runs once at a time")];

const forward = [
  { path: "src/api.js", line: 3, step: "create receives the input" },
  { path: "src/api.js", line: 4, step: "validate checks the email" },
  { path: "src/store.js", line: 2, step: "save writes the record" },
];
// The backward trace of the shared writer. `second` is the import (direct) or the sync (guarded).
function trace(second) {
  return {
    key: "save-producers",
    guarantee_key: "valid-records",
    forward: [...forward, { path: "vendor/sdk/client.js", line: 1, step: "the SDK serializes the record" }],
    backward: {
      effect: { path: "src/store.js", line: 2 },
      producers: [{ path: "src/api.js", line: 5, guarded: true, guard: "validate(input) at src/api.js:4" }, second, { path: "src/never.js", line: 1, guarded: false, guard: null }],
    },
    reconciled:
      second.guarded
        ? "Both callers validate before save: sync maps every row through validate, so the suspicion of an unvalidated write is disproved."
        : "create validates before save, but bulk reaches save directly with unvalidated rows.",
    unresolved: [{ link: "db.write in the database driver", reason: "outside this repository" }],
  };
}
const DIRECT = { path: "src/import.js", line: 2, guarded: false, guard: null };
const GUARDED = { path: "src/sync.js", line: 3, guarded: true, guard: "rows.map(validate) at src/sync.js:3" };

const COMPLETION = [
  {
    key: "admission-guard",
    guarantee_key: "job-once",
    points: [
      { stage: "accepted", signal: "ok: true once the id is registered", path: "src/worker.js", line: 5 },
      { stage: "completed", signal: "finish schedules the cleanup", path: "src/worker.js", line: 7 },
    ],
    promised: "accepted",
  },
];
const REVISIT = {
  of: "admission-guard",
  premise: "admit refuses an id that is already running, so a job cannot run twice",
  changed: "failure-timing",
  evidence: [
    { path: "src/worker.js", line: 3 },
    { path: "src/worker.js", line: 7 },
  ],
  conclusion: "defect",
  reason: "finish deletes the id in a later tick: a new job admitted with the same id before it runs is then removed, and a third admission runs beside it.",
};

const read = (paths) => ({ toolCalls: paths.map((p) => ({ name: "read_file", arguments: { path: p } })) });
const answer = (value) => ({ text: JSON.stringify(value), usage: { inputTokens: 100, outputTokens: 50 } });

function reviewer({ huntBehavior, requests }) {
  return (request) => {
    const brief = request.messages[0].text;
    requests.push({ label: request.contextLabel, brief });
    const [stage, id] = request.contextLabel.split(":");
    const turn = request.messages.filter((m) => m.role === "assistant").length;
    if (stage === "evidence-planning") {
      if (turn === 0) return read(ALL);
      return answer({ summary: "A shared writer and a worker.", files_read: ALL, dimensions: DIMENSIONS.map((d) => ({ id: d, files: ALL, hypotheses: [`${d}: test it`] })), behavior: { guarantee: { guarantees: GUARANTEES } } });
    }
    if (stage === "hunting") {
      if (turn === 0) return read(ALL);
      return answer({ summary: "Read every file.", dimensions: DIMENSIONS.map((d) => ({ id: d, state: "examined", reviewed_paths: ALL, checks: [`checked ${d}`] })), candidates: [], gaps: [], behavior: huntBehavior });
    }
    if (stage === "challenge") {
      if (turn === 0) return read(ALL);
      return answer({ candidateId: id, confirmation: "needs-validation", reason: "not settled", evidence: [] });
    }
    return { text: "" };
  };
}

async function run(prefix, { rigor, huntBehavior }) {
  const requests = [];
  const ws = setupWorkspace(prefix, FILES);
  const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, purpose: "general-review", rigor });
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
  assert.equal(plan.rigor, rigor);
  const result = await executeSemanticRun({ workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test", plan, cancelPollMs: 50, investigation: { deps: { script: reviewer({ huntBehavior, requests }) } } });
  const outcome = result.semanticRun.outcome;
  const behavior = readJson(path.join(result.runDir, "evidence", "general-review", "behavior.json"));
  const runId = path.basename(result.runDir);
  const evidence = reviewEvidence(ws.home, workspaceId(ws.dir), { kind: "run", id: runId });
  return { ws, plan, outcome, investigation: outcome.investigation, behavior, runId, requests, evidence };
}

const plainText = { t: (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key), tOr: (key) => key, data: (s) => `«${s}»` };
const huntBrief = (requests) => requests.find((r) => r.label === "hunting").brief;

test("traces and the second look are hunting questions, the second look after every question it can revisit", () => {
  const ids = questions.REVIEW_QUESTIONS.map((q) => q.id);
  for (const id of ["traces", "revisit"]) {
    const q = questions.REVIEW_QUESTIONS.find((x) => x.id === id);
    assert.ok(q?.hunt, id);
    assert.equal(q.plan, undefined, id);
    assert.equal(q.challenge, undefined, id);
  }
  for (const id of ["routes", "completion", "lifetime", "traces"]) assert.ok(ids.indexOf("revisit") > ids.indexOf(id), `revisit comes after ${id}`);
  const revisit = questions.REVIEW_QUESTIONS.find((q) => q.id === "revisit");
  for (const rigor of ["quick", "standard"]) assert.equal(revisit.hunt.instructions({ rigor, incremental: false, assessment: "ordinary" }), null, rigor);
  assert.match(revisit.hunt.instructions({ rigor: "deep", incremental: false, assessment: "ordinary" }), /Second look, inside this context/);
});

test("I7: the backward trace names the caller that validates and the one that reaches the writer directly; nothing unread is credited", async () => {
  const { ws, outcome, investigation, behavior, requests, evidence } = await run("rt-direct", { rigor: "standard", huntBehavior: { traces: { entries: [trace(DIRECT)] } } });
  try {
    assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
    assert.equal(investigation.complete, true, JSON.stringify(outcome.reason));
    assert.match(huntBrief(requests), /- traces: /);
    // At standard rigor the second look is not asked: not in the brief, not in the record.
    assert.doesNotMatch(huntBrief(requests), /- revisit: /);
    assert.equal(behavior.hunt.revisit, undefined);

    assert.equal(behavior.hunt.traces.state, "answered");
    const [entry] = behavior.hunt.traces.value.entries;
    assert.deepEqual(entry.forward.map((s) => [s.path, s.line]), [["src/api.js", 3], ["src/api.js", 4], ["src/store.js", 2]]);
    assert.deepEqual(entry.backward.effect, { path: "src/store.js", line: 2 });
    assert.deepEqual(entry.backward.producers.map((p) => [p.path, p.guarded, p.guard]), [["src/api.js", true, "validate(input) at src/api.js:4"], ["src/import.js", false, null]]);
    assert.match(entry.reconciled, /bulk reaches save directly/);
    // A step and a producer that cite code this context never read are not credited: they become links not followed.
    assert.deepEqual(entry.unresolved.map((u) => u.reason), ["outside this repository", "not read in this review", "not read in this review"]);
    assert.match(entry.unresolved[1].link, /vendor\/sdk\/client\.js/);
    assert.match(entry.unresolved[2].link, /src\/never\.js/);
    const problems = behavior.hunt.traces.problems.join("\n");
    assert.match(problems, /vendor\/sdk\/client\.js.*never read/);
    assert.match(problems, /src\/never\.js.*never read/);

    const section = evidence.sections.paths;
    assert.ok(section, JSON.stringify(evidence.unavailable));
    const [view] = section.runs[0].traces;
    assert.deepEqual(view.producers.map((p) => [p.path, p.line, p.guarded]), [["src/api.js", 5, true], ["src/import.js", 2, false]]);
    assert.ok(!JSON.stringify(view.forward).includes("vendor/"), "an unread location is never shown as read");
    assert.equal(section.counts.traces, 1);
    assert.equal(section.counts.unguardedProducers, 1);
    assert.equal(section.counts.unresolved, 3);
    assert.equal(section.runs[0].revisitAsked, false);
    assert.equal(evidence.phases.trace.some((f) => f.key === "semev_paths_revisited"), false, "no second-look fact where it was not asked");

    const words = EVIDENCE_SECTIONS.find((s) => s.id === "paths").words(section, plainText, "detailed").join("\n");
    assert.match(words, /semev_paths_producer «src\/import\.js:2»: semev_paths_unguarded/);
    assert.match(words, /semev_paths_guarded_by «validate\(input\) at src\/api\.js:4»/);
    assert.match(words, /semev_paths_unresolved «db\.write in the database driver»: «outside this repository»/);
  } finally {
    ws.cleanup();
  }
});

test("I7: when the second caller already has an equivalent guard, the trace records the disproof", async () => {
  const { ws, behavior, evidence } = await run("rt-guarded", { rigor: "standard", huntBehavior: { traces: { entries: [trace(GUARDED)] } } });
  try {
    const [entry] = behavior.hunt.traces.value.entries;
    assert.deepEqual(entry.backward.producers.map((p) => [p.path, p.guarded]), [["src/api.js", true], ["src/sync.js", true]]);
    assert.match(entry.backward.producers[1].guard, /rows\.map\(validate\)/);
    assert.match(entry.reconciled, /disproved/);
    assert.equal(evidence.sections.paths.counts.unguardedProducers, 0);
  } finally {
    ws.cleanup();
  }
});

test("I6: at deep rigor the second look is recorded inside the same hunt, with the same calls and stages as standard", async () => {
  const huntBehavior = { completion: { entries: COMPLETION }, traces: { entries: [trace(DIRECT)] }, revisit: REVISIT };
  const standard = await run("rt-std", { rigor: "standard", huntBehavior });
  const deep = await run("rt-deep", { rigor: "deep", huntBehavior });
  try {
    for (const r of [standard, deep]) {
      assert.equal(r.outcome.state, "completed", JSON.stringify(r.outcome.reason));
      assert.equal(r.investigation.complete, true);
    }
    // No call, context or stage is added: the same script costs the same provider calls at both rigors.
    assert.equal(deep.requests.length, standard.requests.length);
    assert.equal(deep.investigation.usage.calls, standard.investigation.usage.calls);
    assert.deepEqual(deep.requests.map((r) => r.label), standard.requests.map((r) => r.label));
    assert.equal(deep.requests.filter((r) => r.label === "hunting").length, 2, "one hunting context, two turns");
    assert.deepEqual(deep.investigation.stages.map((s) => [s.id, s.state]), standard.investigation.stages.map((s) => [s.id, s.state]));
    assert.deepEqual(deep.plan.methods.map((m) => m.id), standard.plan.methods.map((m) => m.id));

    // Standard: not asked, so an answer given anyway is not recorded.
    assert.doesNotMatch(huntBrief(standard.requests), /- revisit: /);
    assert.equal(standard.behavior.hunt.revisit, undefined);

    // Deep: asked inside the hunting brief, and recorded with its premise, change, evidence and conclusion.
    assert.match(huntBrief(deep.requests), /- revisit: Second look, inside this context/);
    assert.equal(deep.behavior.hunt.revisit.state, "answered");
    const value = deep.behavior.hunt.revisit.value;
    assert.equal(value.of, "admission-guard");
    assert.equal(value.changed, "failure-timing");
    assert.equal(value.conclusion, "defect");
    assert.deepEqual(value.evidence, [{ path: "src/worker.js", line: 3 }, { path: "src/worker.js", line: 7 }]);

    const section = deep.evidence.sections.paths;
    const rv = section.runs[0].revisit;
    assert.equal(rv.kind, "revisited");
    assert.equal(rv.question, "completion");
    assert.match(rv.premise, /refuses an id/);
    assert.equal(section.counts.revisited, 1);
    assert.deepEqual(deep.evidence.phases.trace.find((f) => f.key === "semev_paths_revisited"), { mascot: "trace", key: "semev_paths_revisited", count: 1, of: 1 });
    const words = EVIDENCE_SECTIONS.find((s) => s.id === "paths").words(section, plainText, "detailed").join("\n");
    assert.match(words, /semev_paths_revisit \{"of":"admission-guard","changed":"semev_paths_changed_failure_timing","conclusion":"semev_paths_conclusion_defect"\}/);
  } finally {
    standard.ws.cleanup();
    deep.ws.cleanup();
  }
});

test("I6: a deep hunt that ends without the second look records it as omitted; one that names no recorded entry is dropped", async () => {
  const omitted = await run("rt-omit", { rigor: "deep", huntBehavior: { completion: { entries: COMPLETION } } });
  const unknown = await run("rt-unknown", { rigor: "deep", huntBehavior: { completion: { entries: COMPLETION }, revisit: { ...REVISIT, of: "never-recorded" } } });
  const none = await run("rt-none", { rigor: "deep", huntBehavior: { completion: { entries: COMPLETION }, revisit: { none: "no-eligible-path", reason: "every recorded path already has a finding" } } });
  try {
    // Omitted is what happened: no budget reason is invented, and the review stays complete.
    assert.equal(omitted.investigation.complete, true);
    assert.deepEqual(omitted.behavior.hunt.revisit, { state: "omitted" });
    const section = omitted.evidence.sections.paths;
    assert.equal(section.runs[0].revisitAsked, true);
    assert.equal(section.runs[0].revisit, null);
    assert.ok(section.runs[0].gaps.some((g) => g.question === "revisit" && g.state === "omitted" && g.problem === null));
    assert.deepEqual(omitted.evidence.phases.trace.find((f) => f.key === "semev_paths_revisited"), { mascot: "trace", key: "semev_paths_revisited", count: 0, of: 1 });

    assert.equal(unknown.behavior.hunt.revisit.state, "dropped");
    assert.match(unknown.behavior.hunt.revisit.problem, /"never-recorded" is not the key of an entry/);
    assert.equal(unknown.evidence.sections.paths.runs[0].revisit, null);

    assert.equal(none.behavior.hunt.revisit.state, "answered");
    assert.deepEqual(none.evidence.sections.paths.runs[0].revisit, { kind: "none", reason: "every recorded path already has a finding" });
  } finally {
    omitted.ws.cleanup();
    unknown.ws.cleanup();
    none.ws.cleanup();
  }
});
