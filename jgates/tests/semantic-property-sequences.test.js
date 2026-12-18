// Sequence properties of property reasoning (core/semantic-modules/property/sequences.ts) and the Trace section that
// shows them (core/semantic-evidence/sections/properties.ts). Run through the real executor with a scripted model (no
// tokens): this proves the request, the host checks, the joins and what the section shows, not that a model obeys or that
// a sequence happens at run time (nothing here runs a sequence).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..");
const FIX = (name) => pathToFileURL(path.join(ROOT, "tests", "v2", "fixtures", name)).href;
const H = await import(FIX("complementary-b/helpers.mjs"));
const { load, setupWorkspace, answer, read, filesRead, lineOf, recorder, runModule, readJson } = H;
const property = await load("core/semantic-modules/property/index.js");
const sequences = await load("core/semantic-modules/property/sequences.js");
const regressions = await load("core/regressions/index.js");
const { buildSemanticPlan, executeSemanticRun } = await load("core/semantic/index.js");
const { workspaceId } = await load("core/ids/index.js");
const { reviewEvidence } = await load("core/semantic-evidence/build.js");
const { EVIDENCE_SECTIONS } = await load("core/semantic-evidence/registry.js");
const questions = await load("core/semantic-modules/general-review/questions/index.js");

// ---- fixtures -----------------------------------------------------------------------------------------------------

// A bounded work queue: completing and then cancelling one job releases its slot twice (the duplicate cancellation).
const QUEUE_BAD = [
  "// A bounded work queue: an admitted job holds one slot until it completes or is cancelled.",
  "exports.createQueue = (capacity) => ({ capacity, used: 0, jobs: new Map() });",
  "exports.admit = (queue, id) => {",
  "  if (queue.used >= queue.capacity) return false;",
  "  queue.used++;",
  '  queue.jobs.set(id, { state: "running" });',
  "  return true;",
  "};",
  "exports.complete = (queue, id) => {",
  "  const job = queue.jobs.get(id);",
  '  job.state = "done";',
  "  queue.used--;",
  "};",
  "exports.cancel = (queue, id) => {",
  "  const job = queue.jobs.get(id);",
  '  job.state = "cancelled";',
  "  queue.used--;",
  "};",
  "",
].join("\n");
// The guarded implementation: a job that is no longer running releases nothing.
const QUEUE_GOOD = QUEUE_BAD.replace(/(  const job = queue\.jobs\.get\(id\);\n)/g, '$1  if (job.state !== "running") return;\n');

const LEDGER = [
  "// Transfers between accounts, keyed by request id; a rollback undoes an applied transfer once.",
  "const applied = new Map();",
  "exports.transfer = (accounts, request) => {",
  "  if (applied.has(request.id)) return applied.get(request.id);",
  "  accounts[request.from] -= request.amount;",
  "  accounts[request.to] += request.amount;",
  '  applied.set(request.id, { ...request, state: "applied" });',
  "  return applied.get(request.id);",
  "};",
  "exports.rollback = (accounts, id) => {",
  "  const t = applied.get(id);",
  '  if (!t || t.state !== "applied") return false;',
  "  accounts[t.from] += t.amount;",
  "  accounts[t.to] -= t.amount;",
  '  t.state = "rolled-back";',
  "  return true;",
  "};",
  "",
].join("\n");

const SELECTION = [
  "// The committed selection of a view, versioned: a late response never replaces a newer one.",
  "exports.commit = (view, response) => {",
  "  if (response.version <= view.version) return false;",
  "  view.version = response.version;",
  "  view.selection = response.selection;",
  "  return true;",
  "};",
  "",
].join("\n");

const QUEUE_TEST_NAME = "queue-slot-release.test.mjs";
const QUEUE_TEST = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { createRequire } from "node:module";',
  "",
  "const require = createRequire(import.meta.url);",
  'const q = require("../../src/queue.js");',
  "",
  'test("a job completed and then cancelled releases its slot once", () => {',
  "  const queue = q.createQueue(2);",
  '  q.admit(queue, "j1");',
  '  q.complete(queue, "j1");',
  '  q.cancel(queue, "j1");',
  "  assert.equal(queue.used, 0, `used is ${queue.used} after one job released its slot`);",
  "});",
  "",
  'test("a job completed once releases its slot once", () => {',
  "  const queue = q.createQueue(2);",
  '  q.admit(queue, "j1");',
  '  q.complete(queue, "j1");',
  "  assert.equal(queue.used, 0);",
  "});",
  "",
].join("\n");
const BARRIERS = ["after complete(j1) returns", "before cancel(j1) reads the job"];

const ACTORS = ["user", "worker"];
const step = (actor, action, checkpoint = null) => ({ actor, action, checkpoint });
const holds = (property, initial, steps, expected, neighbour, source = "inference") => ({ property, initial_state: initial, actors: ACTORS, steps, expected, counterexample: null, valid_neighbour: { steps: neighbour, holds: true }, source, replay: { seed: null, barriers: [] } });

/** The queue invariant (exclusivity), argued from the lines the context read: violated without the running guard. */
function exclusivity(lines) {
  const guarded = lines.some((l) => l !== undefined && /job\.state !== "running"/.test(l));
  const acquire = lineOf(lines, /queue\.used\+\+/);
  const releases = lines.map((l, n) => (l !== undefined && /queue\.used--/.test(l) ? n : -1)).filter((n) => n > 0);
  const sequence = {
    property: "exclusivity",
    initial_state: "an empty queue of capacity 2 (used = 0); job id j1",
    actors: ACTORS,
    steps: [step("user", "admit(j1)", `src/queue.js:${acquire}`), step("worker", "complete(j1)", `src/queue.js:${releases[0]}`), step("user", "cancel(j1)", `src/queue.js:${releases[1]}`)],
    expected: "one admitted job has one terminal effect: its slot is released exactly once (used returns to 0)",
    counterexample: guarded
      ? null
      : {
          steps: [1, 2, 3],
          violation: "cancel after complete decrements used again: used = -1, the slot is released twice",
          kind: "observed",
          removals: [
            { step: 1, reason: "without admit no slot is held and nothing is released for j1" },
            { step: 2, reason: "cancel alone releases once" },
            { step: 3, reason: "complete alone releases once" },
          ],
        },
    valid_neighbour: { steps: [1, 2], holds: true },
    source: "contract",
    replay: { seed: null, barriers: BARRIERS },
  };
  return {
    id: "I1",
    kind: "lifecycle",
    target: { path: "src/queue.js", line: releases[1] },
    statement: "for every admitted job, any sequence of complete and cancel releases its slot at most once",
    domain: "sequences of admit, complete and cancel on one job id",
    status: guarded ? "holds" : "violated",
    severity: "important",
    sequence,
    test: { name: QUEUE_TEST_NAME, content: QUEUE_TEST },
    expected: { failure: "used is -1", assertion: "a job completed and then cancelled releases its slot once", controls: ["a job completed once releases its slot once"] },
  };
}

/** The other eight properties: supported examples that hold, and two reasoned rejections left unknown. */
const OTHERS = [
  {
    id: "I2",
    kind: "business-rule",
    target: { path: "src/ledger.js", line: 4 },
    statement: "retrying the same transfer request applies it once",
    domain: "repeated transfer calls with one request id",
    status: "holds",
    sequence: holds("idempotence", "accounts a = 10, b = 0; request r1 moves 5 from a to b", [step("user", "transfer(r1)", "src/ledger.js:4"), step("worker", "transfer(r1) again (retry)", "src/ledger.js:4")], "a = 5 and b = 5 after both calls", [1], "contract"),
  },
  {
    id: "I3",
    kind: "state",
    target: { path: "src/selection.js", line: 3 },
    statement: "a late response never supersedes a newer committed selection",
    domain: "responses committed out of order",
    status: "holds",
    sequence: holds("freshness", "view at version 1", [step("worker", "commit(response v3)"), step("worker", "commit(late response v2)", "src/selection.js:3")], "the view keeps version 3 and its selection", [1]),
  },
  {
    id: "I4",
    kind: "business-rule",
    target: { path: "src/ledger.js", line: 7 },
    statement: "a transfer under request r1 never mutates the record of request r2",
    domain: "transfers of two owners interleaved",
    status: "holds",
    sequence: holds("isolation", "r1 and r2 by two owners", [step("user", "transfer(r1)"), step("worker", "transfer(r2)"), step("user", "rollback(r1)")], "r2 stays applied with its amount", [1, 2]),
  },
  {
    id: "I5",
    kind: "lifecycle",
    target: { path: "src/queue.js", line: 4 },
    statement: "after an admit refused at capacity, completing a job makes the next admit possible",
    domain: "a full queue",
    status: "holds",
    sequence: holds("recoverability", "a queue of capacity 1 holding j1", [step("user", "admit(j2) refused"), step("worker", "complete(j1)"), step("user", "admit(j2)")], "the last admit succeeds", [2, 3]),
  },
  {
    id: "I6",
    kind: "business-rule",
    target: { path: "src/ledger.js", line: 13 },
    statement: "a transfer followed by its rollback preserves the total of the accounts",
    domain: "transfer and rollback pairs",
    status: "holds",
    sequence: holds("conservation", "a = 10, b = 0, total 10", [step("user", "transfer(r1, 5)"), step("user", "rollback(r1)"), step("user", "rollback(r1) again")], "the total stays 10 and a rollback applies once", [1, 2], "contract"),
  },
  {
    id: "I7",
    kind: "state",
    target: { path: "src/ledger.js", line: 12 },
    statement: "a rollback before its transfer has no effect",
    domain: "rollback and transfer in either order",
    status: "holds",
    sequence: holds("ordering", "no transfer applied", [step("user", "rollback(r1)"), step("user", "transfer(r1)")], "the rollback returns false and the transfer applies once", [2]),
  },
  {
    // A reasoned rejection: the property cannot be argued from what is in scope.
    id: "I8",
    kind: "state",
    target: { path: "src/ledger.js", line: 2 },
    statement: "a confirmed transfer survives reopening the ledger (rejected: the ledger is an in-memory Map and no durable store is in the readable scope)",
    domain: "transfer then process restart",
    status: "unknown",
    sequence: holds("persistence", "a fresh process", [step("user", "transfer(r1)"), step("worker", "restart and reopen the ledger")], "r1 is still applied", [1]),
  },
  {
    // A reasoned rejection: nothing in scope reads an earlier record format.
    id: "I9",
    kind: "state",
    target: { path: "src/ledger.js", line: 7 },
    statement: "a record written by the previous release keeps its meaning after an upgrade (rejected: no prior record format or upgrade path is in the readable scope)",
    domain: "records across releases",
    status: "unknown",
    sequence: holds("compatibility", "a record written by release 1", [step("worker", "upgrade to release 2"), step("user", "rollback(record)")], "the record is rolled back by its documented meaning", [1]),
  },
];

/** Bad sequences beside them: over the bounds, malformed, violated without steps; a single-input invariant; a missing subject. */
function edges() {
  const long = Array.from({ length: 13 }, (_, k) => step(k % 2 ? "worker" : "user", `admit(j${k})`));
  return [
    { id: "I10", kind: "lifecycle", target: { path: "src/queue.js", line: 3 }, statement: "a long admission run keeps used within capacity", domain: "13 admissions", status: "violated", sequence: { ...holds("exclusivity", "an empty queue", long, "used never exceeds capacity", [1]), counterexample: { steps: [1, 13], violation: "x", kind: "inferred" } } },
    { id: "I11", kind: "lifecycle", target: { path: "src/queue.js", line: 3 }, statement: "an unlisted actor", domain: "x", status: "holds", sequence: holds("ordering", "x", [step("user", "admit(j1)"), step("ghost", "cancel(j1)")], "x", [1]) },
    { id: "I12", kind: "lifecycle", target: { path: "src/queue.js", line: 14 }, statement: "cancel twice releases once", domain: "x", status: "violated", sequence: holds("exclusivity", "x", [step("user", "cancel(j1)"), step("user", "cancel(j1)")], "x", [1]) },
    { id: "I13", kind: "boundary", target: { path: "src/queue.js", line: 4 }, statement: "for every queue, admit never lets used exceed capacity", domain: "capacities >= 0", status: "holds" },
    { id: "I14", kind: "boundary", target: { path: "src/queue.js", line: 4 }, statement: "a single-input violation without its counterexample", domain: "x", status: "violated" },
    { id: "I15", kind: "lifecycle", target: { path: "src/missing.js", line: 1 }, statement: "a subject nobody read", domain: "x", status: "holds", sequence: holds("exclusivity", "x", [step("user", "a"), step("user", "b")], "x", [1]) },
    { id: "I16", kind: "lifecycle", target: { path: "src/queue.js", line: 3 }, statement: "a lifecycle invariant with no sequence", domain: "x", status: "holds" },
  ];
}

const SUBJECTS = ["src/queue.js", "src/ledger.js", "src/selection.js"];

function analyst({ withOthers = true } = {}) {
  return recorder((stage, request, turn) => {
    if (stage === "invariants") {
      if (turn === 0) return read(SUBJECTS);
      const lines = filesRead(request)["src/queue.js"];
      return answer({ summary: "Queue, ledger and selection examined for sequence properties.", invariants: [exclusivity(lines), ...(withOthers ? [...OTHERS, ...edges()] : [])], uncovered: [] });
    }
    if (stage === "falsify") {
      if (turn === 0) return read(["src/queue.js"]);
      const lines = filesRead(request)["src/queue.js"];
      const releases = lines.map((l, n) => (l !== undefined && /queue\.used--/.test(l) ? n : -1)).filter((n) => n > 0);
      return answer({
        candidateId: request.contextLabel.split(":")[1],
        confirmation: "confirmed",
        reason: "complete and cancel both decrement used and neither checks the job's state, so the second terminal call releases the slot again.",
        evidence: releases.map((line) => ({ path: "src/queue.js", line, note: "queue.used--" })),
        counterexample_holds: true,
      });
    }
    return { text: "" };
  });
}

const plainText = { t: (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key), tOr: (key) => key, data: (s) => `«${s}»` };

// ---- the validator ------------------------------------------------------------------------------------------------

const ctx = { seen: new Set(["src/queue.js"]), baseRead: new Set(), candidate: null, readable: () => true, lines: () => 18 };
const sample = () => ({
  property: "exclusivity",
  initial_state: "an empty queue",
  actors: ["user", "worker"],
  steps: [step("user", "admit(j1)"), step("worker", "complete(j1)"), step("user", "cancel(j1)")],
  expected: "one release",
  counterexample: { steps: [1, 2, 3], violation: "two releases", kind: "inferred" },
  valid_neighbour: { steps: [1, 2], holds: true },
  source: "inference",
  replay: { seed: "42", barriers: ["after complete"] },
});

test("the nine sequence properties, the bounds, and what makes a sequence malformed", () => {
  assert.deepEqual([...sequences.SEQUENCE_PROPERTIES], ["exclusivity", "idempotence", "freshness", "isolation", "recoverability", "persistence", "conservation", "ordering", "compatibility"]);
  assert.equal(sequences.MAX_SEQUENCE_STEPS, 12);
  assert.equal(sequences.MAX_SEQUENCE_ACTORS, 4);
  // The four existing target kinds are unchanged; lifecycle and state code are found beside them.
  assert.deepEqual([...property.TARGET_KINDS], ["boundary", "authorization", "parsing", "business-rule"]);
  assert.deepEqual([...property.SEQUENCE_TARGET_KINDS], ["lifecycle", "state"]);

  for (const p of sequences.SEQUENCE_PROPERTIES) {
    const problems = [];
    const out = sequences.checkSequence({ ...sample(), property: p }, ctx, problems);
    assert.equal(out.unknown, null, `${p}: ${problems.join("; ")}`);
    assert.equal(out.sequence.property, p);
  }

  // No sequence: a single-input invariant.
  assert.deepEqual(sequences.checkSequence(undefined, ctx, []), { sequence: null, unknown: null });
  assert.deepEqual(sequences.checkSequence(null, ctx, []), { sequence: null, unknown: null });

  // Minimal only when every step's removal is shown to remove the violation.
  const smallest = sequences.checkSequence(sample(), ctx, []).sequence;
  assert.equal(smallest.counterexample.minimal, false);
  const partial = sequences.checkSequence({ ...sample(), counterexample: { ...sample().counterexample, removals: [{ step: 1, reason: "a" }, { step: 2, reason: "b" }] } }, ctx, []).sequence;
  assert.equal(partial.counterexample.minimal, false);
  const minimal = sequences.checkSequence({ ...sample(), counterexample: { ...sample().counterexample, removals: [1, 2, 3].map((n) => ({ step: n, reason: "the violation goes" })) } }, ctx, []).sequence;
  assert.equal(minimal.counterexample.minimal, true);
  assert.deepEqual(minimal.replay, { seed: "42", barriers: ["after complete"] });

  // Over the bounds: never cut, recorded as unknown with the reason.
  const many = Array.from({ length: 13 }, (_, k) => step("user", `step ${k}`));
  const tooLong = sequences.checkSequence({ ...sample(), steps: many }, ctx, []);
  assert.equal(tooLong.sequence, null);
  assert.match(tooLong.unknown, /13 steps.*at most 12 steps and 4 actors.*not cut/);
  const crowd = sequences.checkSequence({ ...sample(), actors: ["a", "b", "c", "d", "e"] }, ctx, []);
  assert.match(crowd.unknown, /5 actors/);
  const twelve = sequences.checkSequence({ ...sample(), steps: Array.from({ length: 12 }, (_, k) => step("user", `step ${k}`)), counterexample: null }, ctx, []);
  assert.equal(twelve.unknown, null, "twelve steps are within the bounds");

  // Malformed: each recorded as unknown with what is wrong.
  const malformed = [
    [{ ...sample(), property: "liveness" }, /property must be one of/],
    [{ ...sample(), steps: [step("user", "admit(j1)")] }, /at least two steps/],
    [{ ...sample(), steps: [step("user", "a"), step("ghost", "b")] }, /actor that is not listed/],
    [{ ...sample(), valid_neighbour: { steps: [1, 2], holds: false } }, /valid_neighbour/],
    [{ ...sample(), valid_neighbour: undefined }, /valid_neighbour/],
    [{ ...sample(), valid_neighbour: { steps: [2, 1], holds: true } }, /valid_neighbour/],
    [{ ...sample(), counterexample: { steps: [1, 4], violation: "x", kind: "observed" } }, /counterexample needs/],
    [{ ...sample(), counterexample: { steps: [1, 2], violation: "x", kind: "observed" } }, /same steps as the counterexample/],
    [{ ...sample(), source: "rumour" }, /source must be one of/],
    [{ ...sample(), initial_state: "" }, /initial_state/],
    ["not an object", /not an object/],
  ];
  for (const [raw, re] of malformed) {
    const problems = [];
    const out = sequences.checkSequence(raw, ctx, problems);
    assert.equal(out.sequence, null);
    assert.match(out.unknown, re);
    assert.match(problems.join("\n"), /stays unknown/);
  }

  // A checkpoint in a file the context never read is dropped, the sequence kept.
  const problems = [];
  const unread = sequences.checkSequence({ ...sample(), steps: [step("user", "a", "src/other.js:3"), step("worker", "b", "src/queue.js:5"), step("user", "c")] }, ctx, problems);
  assert.deepEqual(unread.sequence.steps.map((s) => s.checkpoint), [null, "src/queue.js:5", null]);
  assert.match(problems.join("\n"), /src\/other\.js.*never read/);
});

test("the host finds lifecycle and state code as targets, and the Properties section sits in Trace without taking its primary place", () => {
  const files = { "src/queue.js": QUEUE_BAD, "src/session.js": ["exports.dispose = (s) => {", "  s.status = 'closed';", "};", ""].join("\n") };
  const facts = property.propertyFacts({ readableFiles: () => Object.keys(files), readFile: (p) => files[p] ?? null, runDir: path.join(ROOT, "no-such-run") });
  const byPath = Object.fromEntries(facts.targets.map((t) => [t.path, t.kinds]));
  assert.deepEqual(byPath["src/queue.js"], ["boundary", "lifecycle", "state"]);
  assert.deepEqual(byPath["src/session.js"], ["lifecycle", "state"]);
  const section = EVIDENCE_SECTIONS.find((s) => s.id === "properties");
  assert.equal(section.phase, "trace");
  assert.equal(section.primary, undefined);
  assert.deepEqual(EVIDENCE_SECTIONS.filter((s) => s.phase === "trace" && s.primary).map((s) => s.id), ["paths"]);
  const module = property.propertyReasoningModule();
  // 2: the sequence invariants; 3: each target's package, framework and import base (semantic-framework-defaults).
  assert.equal(module.version, "3");
  assert.deepEqual(module.stages.map((s) => s.id), ["invariants", "falsify"]);
});

// ---- the method, end to end with a scripted model ------------------------------------------------------------------

test("duplicate cancellation: the minimal trace that releases a queue slot twice beside the valid one that releases it once, every property exercised, bad sequences left unknown", async () => {
  const ws = setupWorkspace("seq-queue", { "src/queue.js": QUEUE_BAD, "src/ledger.js": LEDGER, "src/selection.js": SELECTION });
  try {
    const model = analyst();
    const { result, outcome, investigation } = await runModule(ws, property.propertyReasoningModule(), { script: model.script });
    assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
    const brief = model.requests.find((r) => r.contextLabel === "invariants").messages[0].text;
    assert.match(brief, /Sequence properties \(exclusivity, idempotence, freshness, isolation, recoverability, persistence, conservation, ordering, compatibility\)/);
    assert.match(brief, /at most 12 steps and 4 actors/);

    const doc = readJson(path.join(result.runDir, property.INVARIANTS_FILE));
    const byId = Object.fromEntries(doc.invariants.map((i) => [i.id, i]));

    // The violated exclusivity: the minimal counterexample, its valid neighbour, the checkpoints read, the source.
    const i1 = byId.I1;
    assert.equal(i1.status, "violated");
    assert.equal(i1.sequence.property, "exclusivity");
    assert.deepEqual(i1.sequence.steps.map((s) => s.action), ["admit(j1)", "complete(j1)", "cancel(j1)"]);
    assert.deepEqual(i1.sequence.steps.map((s) => s.checkpoint), ["src/queue.js:5", "src/queue.js:12", "src/queue.js:17"]);
    assert.deepEqual(i1.sequence.counterexample, { steps: [1, 2, 3], violation: "cancel after complete decrements used again: used = -1, the slot is released twice", kind: "observed", minimal: true });
    assert.deepEqual(i1.sequence.valid_neighbour, { steps: [1, 2], holds: true });
    assert.equal(i1.sequence.source, "contract");
    assert.equal(i1.counterexample, null, "a sequence needs no single-input counterexample");

    // The violation enters the existing challenge path and is confirmed in a fresh context, which saw the sequence.
    const [c] = investigation.candidates;
    assert.equal(investigation.candidates.length, 1, "only the exclusivity violation is a candidate");
    assert.equal(c.status, "confirmed");
    assert.equal(c.details.property, "exclusivity");
    assert.deepEqual(c.details.sequence.counterexample.steps, [1, 2, 3]);
    assert.match(c.rationale, /Sequence counterexample \(exclusivity, observed, minimal\).*1\. user: admit\(j1\); 2\. worker: complete\(j1\); 3\. user: cancel\(j1\).*Valid neighbour: 1\. user: admit\(j1\); 2\. worker: complete\(j1\)/);
    const falsifyBrief = model.requests.find((r) => r.contextLabel.startsWith("falsify")).messages[0].text;
    assert.match(falsifyBrief, /The operation sequence of this invariant/);
    assert.match(falsifyBrief, /before cancel\(j1\) reads the job/);

    // Every property is exercised: seven supported examples that hold, two reasoned rejections left unknown.
    const shown = Object.fromEntries(doc.invariants.filter((i) => i.sequence).map((i) => [i.sequence.property, i]));
    for (const p of sequences.SEQUENCE_PROPERTIES) assert.ok(shown[p], p);
    for (const p of ["idempotence", "freshness", "isolation", "recoverability", "conservation", "ordering"]) assert.equal(shown[p].status, "holds", p);
    for (const p of ["persistence", "compatibility"]) {
      assert.equal(shown[p].status, "unknown", p);
      assert.match(shown[p].statement, /rejected: /, p);
    }

    // Over the bounds, malformed, and violated without counterexample steps: unknown, with the reason; nothing cut.
    assert.equal(byId.I10.status, "unknown");
    assert.equal(byId.I10.sequence, null);
    assert.match(byId.I10.unknown_reason, /13 steps.*not cut/);
    assert.equal(byId.I11.status, "unknown");
    assert.match(byId.I11.unknown_reason, /malformed: step 2 names an actor that is not listed/);
    assert.equal(byId.I12.status, "unknown");
    assert.match(byId.I12.unknown_reason, /without a sequence counterexample/);
    assert.ok(byId.I12.sequence, "the sequence of a downgraded invariant is kept");

    // A single-input invariant of the existing kinds is unchanged: no sequence, the old counterexample rule.
    assert.equal(byId.I13.status, "holds");
    assert.equal(byId.I13.sequence, null);
    assert.equal(byId.I13.unknown_reason, null);
    assert.equal(byId.I14.status, "unknown", "a single-input violation still needs its input counterexample");
    assert.equal(byId.I14.unknown_reason, null);
    // A missing subject and a lifecycle invariant with no sequence are dropped.
    assert.equal(byId.I15, undefined);
    assert.equal(byId.I16, undefined);
    const problems = JSON.stringify(investigation);
    assert.match(problems, /src\/missing\.js.*never read/);
    assert.match(problems, /a lifecycle invariant ranges over an operation sequence and needs one/);

    // The proposal keeps the replay barriers, about the confirmed finding, and is never executed by the method.
    const proposals = regressions.readRunProposals(result.runDir).proposals;
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].file, QUEUE_TEST_NAME);
    assert.deepEqual(proposals[0].replay, { seed: null, barriers: BARRIERS });
    assert.equal(proposals[0].origin.occurrence, `${result.runId}/${c.id}`);
    assert.equal(proposals[0].execution, null);

    // The Trace section shows both traces, the bad sequences as unknown with their reasons, and the finding's row.
    const evidence = reviewEvidence(ws.home, workspaceId(ws.dir), { kind: "run", id: result.runId });
    const section = evidence.sections.properties;
    assert.ok(section, JSON.stringify(evidence.unavailable));
    const view = Object.fromEntries(section.runs[0].invariants.map((i) => [i.id, i]));
    assert.deepEqual(view.I1.sequence.counterexample.steps, [1, 2, 3]);
    assert.equal(view.I1.sequence.counterexample.minimal, true);
    assert.deepEqual(view.I1.sequence.neighbour, [1, 2]);
    assert.deepEqual(view.I1.sequence.replay.barriers, BARRIERS);
    assert.equal(view.I1.candidate, `${result.runId}/${c.id}`);
    assert.equal(view.I1.proposal, `${result.runId}/P1`);
    assert.match(view.I10.unknownReason, /not cut/);
    assert.match(view.I11.unknownReason, /malformed/);
    assert.equal(section.counts.stated, doc.invariants.length);
    assert.equal(section.counts.rejected, 3);
    assert.equal(section.counts.minimal, 1);
    assert.deepEqual(evidence.phases.trace.find((f) => f.key === "semev_properties_stated"), { mascot: "trace", key: "semev_properties_stated", count: doc.invariants.length });
    assert.deepEqual(evidence.byOccurrence.properties[`${result.runId}/${c.id}`], { invariantId: "I1", property: "exclusivity", statement: i1.statement, steps: [1, 2, 3], kind: "observed", minimal: true });

    // The words of the copy: both traces with their steps; repository and model text escaped.
    const words = EVIDENCE_SECTIONS.find((s) => s.id === "properties").words(section, plainText, "detailed").join("\n");
    assert.match(words, /semev_properties_counterexample_minimal \{"steps":"1, 2, 3"\}/);
    assert.match(words, /semev_properties_neighbour \{"steps":"1, 2"\}/);
    assert.match(words, /«cancel\(j1\)»/);
    assert.match(words, /semev_properties_replay «after complete\(j1\) returns; before cancel\(j1\) reads the job»/);
  } finally {
    ws.cleanup();
  }
});

test("a guarded implementation: the sequence holds, no finding, and its preventive test still keeps the replay barriers", async () => {
  const ws = setupWorkspace("seq-guarded", { "src/queue.js": QUEUE_GOOD, "src/ledger.js": LEDGER, "src/selection.js": SELECTION });
  try {
    const model = analyst({ withOthers: false });
    const { result, outcome, investigation } = await runModule(ws, property.propertyReasoningModule(), { script: model.script });
    assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
    assert.deepEqual(investigation.candidates, []);
    assert.ok(!model.requests.some((r) => r.contextLabel.startsWith("falsify")), "nothing to challenge");
    const doc = readJson(path.join(result.runDir, property.INVARIANTS_FILE));
    const [i1] = doc.invariants;
    assert.equal(i1.status, "holds");
    assert.equal(i1.sequence.counterexample, null);
    assert.deepEqual(i1.sequence.valid_neighbour, { steps: [1, 2], holds: true });
    const proposals = regressions.readRunProposals(result.runDir).proposals;
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].origin.candidate, null, "a preventive test is about no finding");
    assert.deepEqual(proposals[0].replay, { seed: null, barriers: BARRIERS });
    assert.equal(proposals[0].execution, null);
    const section = reviewEvidence(ws.home, workspaceId(ws.dir), { kind: "run", id: result.runId }).sections.properties;
    assert.equal(section.counts.holds, 1);
    assert.equal(section.runs[0].invariants[0].sequence.counterexample, null);
  } finally {
    ws.cleanup();
  }
});

// ---- with property reasoning off --------------------------------------------------------------------------------

const DIMENSIONS = ["functional-correctness", "tests", "maintainability", "architecture", "performance-reliability", "security"];

// Every subject of the general review, with the jgates.yml the workspace commits (a subject nobody reads goes to the coverage pass).
const REVIEWED = [...SUBJECTS, "jgates.yml"];

function reviewer(requests) {
  return (request) => {
    requests.push({ label: request.contextLabel, brief: request.messages[0].text });
    const stage = request.contextLabel.split(":")[0];
    const turn = request.messages.filter((m) => m.role === "assistant").length;
    if (stage === "evidence-planning") {
      if (turn === 0) return read(REVIEWED);
      return answer({ summary: "Queue, ledger and selection.", files_read: REVIEWED, dimensions: DIMENSIONS.map((d) => ({ id: d, files: REVIEWED, hypotheses: [`${d}: test it`] })) });
    }
    if (stage === "hunting") {
      if (turn === 0) return read(REVIEWED);
      return answer({ summary: "Read every file.", dimensions: DIMENSIONS.map((d) => ({ id: d, state: "examined", reviewed_paths: REVIEWED, checks: [`checked ${d}`] })), candidates: [], gaps: [] });
    }
    return { text: "" };
  };
}

test("with property reasoning off, the general review still asks its behavioral questions and runs nothing of this method", async () => {
  const ws = setupWorkspace("seq-off", { "src/queue.js": QUEUE_BAD, "src/ledger.js": LEDGER, "src/selection.js": SELECTION });
  try {
    const requests = [];
    const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, purpose: "general-review" });
    assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
    const result = await executeSemanticRun({ workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test", plan, cancelPollMs: 50, investigation: { deps: { script: reviewer(requests) } } });
    assert.equal(result.semanticRun.outcome.state, "completed", JSON.stringify(result.semanticRun.outcome.reason));
    assert.ok(!requests.some((r) => /^(invariants|falsify)(:|$)/.test(r.label)), "no context of property reasoning");
    const planning = requests.find((r) => r.label === "evidence-planning").brief;
    const hunting = requests.find((r) => r.label === "hunting").brief;
    // The questions a standard full review asks, worded as each stage's brief words them.
    const asked = { rigor: "standard", incremental: false, assessment: "ordinary" };
    let count = 0;
    for (const q of questions.REVIEW_QUESTIONS) {
      if (q.plan?.instructions(asked)) assert.match(planning, new RegExp(`- ${q.id}: `), `planning asks ${q.id}`), count++;
      if (q.hunt?.instructions(asked)) assert.match(hunting, new RegExp(`- ${q.id}: `), `hunting asks ${q.id}`), count++;
    }
    assert.ok(count > 0, "the review asked behavioral questions");
    assert.ok(fs.existsSync(path.join(result.runDir, "evidence", "general-review", "behavior.json")));
    assert.ok(!fs.existsSync(path.join(result.runDir, property.INVARIANTS_FILE)));
    const evidence = reviewEvidence(ws.home, workspaceId(ws.dir), { kind: "run", id: path.basename(result.runDir) });
    assert.equal(evidence.sections.properties, undefined);
    assert.ok(!evidence.unavailable.some((u) => u.id === "properties"));
  } finally {
    ws.cleanup();
  }
});
