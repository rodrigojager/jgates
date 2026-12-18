import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Nearby variants in one investigation (core/semantic-modules/general-review/questions/variants.ts), how the search for
// variants went (core/semantic-evidence/variant-search.ts), the Trace section that shows them
// (core/semantic-evidence/sections/paths.ts) and the variant-analysis method seeded from the earlier review of its queue
// (core/semantic-modules/variant/index.ts). Run through the real executor with a scripted model (no tokens): this proves
// the request, the host checks, the joins and what is shown, not that a model obeys.

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..");
const helpers = await import(pathToFileURL(path.join(ROOT, "tests", "v2", "fixtures", "semantic-executor", "helpers.mjs")).href);
const { load, setupWorkspace, readJson } = helpers;
const { buildSemanticPlan, executeSemanticRun, writeSelection } = await load("core/semantic/index.js");
const { workspaceId } = await load("core/ids/index.js");
const { reviewEvidence } = await load("core/semantic-evidence/build.js");
const { EVIDENCE_SECTIONS } = await load("core/semantic-evidence/registry.js");
const questions = await load("core/semantic-modules/general-review/questions/index.js");

const DIMENSIONS = ["functional-correctness", "tests", "maintainability", "architecture", "performance-reliability", "security"];

// One missing cleanup at two entry points (HTTP and the command line), a third entry point with its own guard (a
// finally block), and a fourth the hunt never reads.
const entry = (name, comment) =>
  [
    'const feed = require("./feed");',
    `// ${comment}`,
    `exports.${name} = async (req, res) => {`,
    "  const sub = feed.subscribe((u) => res.write(u));",
    "  const ok = await req.validate();",
    "  if (!ok) return res.end();",
    "  await req.done;",
    "  sub.close();",
    "};",
    "",
  ].join("\n");
const FILES = {
  "src/feed.js": [
    "// A feed hands out subscriptions; each one keeps its listener until it is closed.",
    "const listeners = new Set();",
    "exports.subscribe = (fn) => { listeners.add(fn); return { close: () => listeners.delete(fn) }; };",
    "exports.size = () => listeners.size;",
    "",
  ].join("\n"),
  "src/http.js": entry("handle", "HTTP entry point: streams updates until the response ends."),
  "src/cli.js": entry("watch", "Command line entry point: prints updates until the command ends."),
  "src/admin.js": entry("inspect", "Admin entry point: shows updates to an operator."),
  "src/worker.js": [
    'const feed = require("./feed");',
    "// Worker entry point: the subscription is closed on every exit.",
    "exports.run = async (job) => {",
    "  const sub = feed.subscribe((u) => job.push(u));",
    "  try {",
    "    if (!(await job.validate())) return;",
    "    await job.done;",
    "  } finally {",
    "    sub.close();",
    "  }",
    "};",
    "",
  ].join("\n"),
};
const HUNTED = ["src/feed.js", "src/http.js", "src/cli.js", "src/worker.js"];
// Every subject, with the jgates.yml the workspace commits: a subject nobody reads goes to the coverage pass.
const ALL = [...Object.keys(FILES), "jgates.yml"];

const CANDIDATE = { title: "A subscription is left open when validation fails", path: "src/http.js", line: 6, severity: "important", category: "performance-reliability", rationale: "handle returns on a failed validation before sub.close(), so the listener stays in the feed.", hypothesis: "" };
const PRECONDITION = "a subscription opened before a validation step is not closed when that step fails";

const sibling = (p, line, varied, disposition, evidence, reason) => ({ path: p, line, varied, shared_premise: "opens a feed subscription before it validates", difference: `${p.split("/").pop()} is another entry point of the same feed`, disposition, evidence, reason });
const AFFECTED_CLI = sibling("src/cli.js", 6, "entry-point", "affected", [{ path: "src/cli.js", line: 4 }, { path: "src/cli.js", line: 6 }], "watch returns on a failed validation before sub.close()");
const GUARDED_WORKER = sibling("src/worker.js", 6, "entry-point", "guarded", [{ path: "src/worker.js", line: 9 }], "the finally block closes the subscription on every exit, the early return included");
// Evidence on a sibling the hunt did not read is never kept: nothing is credited for it.
const UNEXAMINED_ADMIN = sibling("src/admin.js", 6, "owner", "not-examined", [{ path: "src/admin.js", line: 6 }], "the turn limit ran out before it was read");

const VARIANTS = {
  entries: [
    { of: 1, precondition: PRECONDITION, siblings: [AFFECTED_CLI, GUARDED_WORKER, UNEXAMINED_ADMIN], search: "suggest-variant-analysis", suggestion: "the same open-before-validate shape appears at every entry point of the feed" },
    { of: 2, precondition: "no second candidate exists", siblings: [], search: "done", suggestion: null },
  ],
};

const read = (paths) => ({ toolCalls: paths.map((p) => ({ name: "read_file", arguments: { path: p } })) });
const answer = (value) => ({ text: JSON.stringify(value), usage: { inputTokens: 100, outputTokens: 50 } });

/**
 * The general review: the plan reads every file, the hunt reads all but admin.js and answers the variants question; the
 * challenge settles each candidate by its id (C1 the HTTP candidate, C2 its affected sibling).
 */
function reviewer({ variants, verdicts, labels }) {
  return (request) => {
    labels.push(request.contextLabel);
    const [stage, id] = request.contextLabel.split(":");
    const turn = request.messages.filter((m) => m.role === "assistant").length;
    if (stage === "evidence-planning") {
      if (turn === 0) return read(ALL);
      return answer({ summary: "Entry points of a feed.", files_read: ALL, dimensions: DIMENSIONS.map((d) => ({ id: d, files: ALL, hypotheses: [`${d}: test it`] })) });
    }
    if (stage === "hunting") {
      if (turn === 0) return read(HUNTED);
      return answer({
        summary: "Read the feed and three of its entry points.",
        dimensions: DIMENSIONS.map((d) => ({ id: d, state: "examined", reviewed_paths: HUNTED, checks: [`checked ${d}`] })),
        candidates: [CANDIDATE],
        gaps: [],
        behavior: { variants },
      });
    }
    if (stage === "challenge") {
      if (turn === 0) return read(HUNTED);
      const verdict = verdicts[id] ?? "needs-validation";
      const at = id === "C1" ? "src/http.js" : "src/cli.js";
      return answer({ candidateId: id, confirmation: verdict, reason: verdict === "rejected" ? "validate never fails for this route: the router validates first" : "the early return skips sub.close()", evidence: verdict === "needs-validation" ? [] : [{ path: at, line: 6, note: "early return" }] });
    }
    if (stage === "coverage") return answer({ summary: "nothing", files: [], candidates: [] });
    return { text: "" };
  };
}

/** Variant analysis: one seed reproduced at the HTTP entry point; the sweep finds the CLI sibling and the guarded worker. */
function analyst({ labels, briefs }) {
  return (request) => {
    labels.push(request.contextLabel);
    const [stage, id] = request.contextLabel.split(":");
    const turn = request.messages.filter((m) => m.role === "assistant").length;
    if (turn === 0) {
      briefs.push({ label: request.contextLabel, brief: request.messages[0].text });
      return read(ALL);
    }
    if (stage === "root-cause") {
      return answer({ summary: "A subscription opened before validation is not closed on its failure.", seeds: [{ seed_id: "S1", reproduced: true, root_cause: `this exists because ${PRECONDITION}`, exact_match: { path: "src/http.js", line: 6 }, axes: [{ id: "open-before-validate", description: "entry points that subscribe and then validate", constructs: ["feed.subscribe(", "validate()"], leads: ["src/cli.js", "src/worker.js", "src/admin.js"] }] }] });
    }
    if (stage === "sweep") {
      const variant = (p) => ({ title: `Same missing cleanup in ${p}`, path: p, line: 6, severity: "important", rationale: "subscribes and then returns on a failed validation", seed_id: "S1", axis: "open-before-validate", level: 1, missing_protection: "sub.close() on the early return" });
      return answer({ summary: "3 variant candidates.", axes: [{ id: "open-before-validate", state: "searched", patterns: [{ level: 0, pattern: "feed.subscribe(", matches: 4, noise: 0 }] }], candidates: [variant("src/worker.js"), variant("src/cli.js"), variant("src/admin.js")] });
    }
    if (stage === "triage") {
      if (id === "C1") return answer({ candidateId: id, confirmation: "rejected", reason: "the finally block closes it", evidence: [{ path: "src/worker.js", line: 9, note: "finally" }], safe_reason: "sub.close() in a finally block", reachable: true, controllable: false, unprotected: false, confidence: "high" });
      const p = id === "C2" ? "src/cli.js" : "src/admin.js";
      return answer({ candidateId: id, confirmation: "confirmed", reason: "returns before sub.close()", evidence: [{ path: p, line: 6, note: "early return" }], severity: "important", reachable: true, controllable: true, unprotected: true, confidence: "high" });
    }
    return { text: "" };
  };
}

async function runGeneral(ws, script, runId) {
  const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, methods: ["general-review"] });
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
  const result = await executeSemanticRun({ workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test", plan, cancelPollMs: 50, ...(runId ? { runId } : {}), investigation: { deps: { script } } });
  const behavior = readJson(path.join(result.runDir, "evidence", "general-review", "behavior.json"));
  return { result, outcome: result.semanticRun.outcome, investigation: result.semanticRun.outcome.investigation, behavior, runId: path.basename(result.runDir) };
}

const plainText = { t: (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key), tOr: (key) => key, data: (s) => `«${s}»` };
const section = EVIDENCE_SECTIONS.find((s) => s.id === "paths");
const runsIn = (dir) => fs.readdirSync(dir).filter((n) => n.startsWith("sem_"));

test("the variants question is asked of hunting only, after the questions whose answers it does not read", () => {
  const q = questions.REVIEW_QUESTIONS.find((x) => x.id === "variants");
  assert.ok(q);
  assert.ok(q.hunt);
  assert.equal(q.plan, undefined);
  assert.equal(q.challenge, undefined);
  const brief = q.hunt.instructions({ rigor: "standard", incremental: false, assessment: "ordinary" });
  assert.match(brief, /without naming the file/);
  assert.match(brief, /one dimension at a time/);
  assert.match(brief, /similar names alone support nothing/);
});

test("S2: one missing cleanup at two entry points shares a root-cause key, the guarded third path is disproved, and a path not examined is a suggestion only", async () => {
  const labels = [];
  const ws = setupWorkspace("rv-variants", FILES);
  try {
    const { outcome, investigation, behavior, runId } = await runGeneral(ws, reviewer({ variants: VARIANTS, verdicts: { C1: "confirmed", C2: "confirmed" }, labels }));
    assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));

    // Both affected paths are candidates, each challenged on its own, with one root-cause key.
    const byPath = Object.fromEntries(investigation.candidates.map((c) => [c.path, c]));
    assert.deepEqual(Object.keys(byPath).sort(), ["src/cli.js", "src/http.js"], "only the affected sibling becomes a candidate");
    const [first, second] = [byPath["src/http.js"], byPath["src/cli.js"]];
    assert.equal(first.id, "C1");
    assert.equal(second.id, "C2");
    assert.match(first.details.root_cause_key, /^rc-[0-9a-f]{16}$/);
    assert.equal(second.details.root_cause_key, first.details.root_cause_key);
    assert.deepEqual([first.status, second.status], ["confirmed", "confirmed"]);
    // One challenge context per candidate (each context reads, then answers: its label comes once per turn).
    assert.deepEqual([...new Set(labels.filter((l) => l.startsWith("challenge:")))].sort(), ["challenge:C1", "challenge:C2"]);
    assert.deepEqual(investigation.stages.find((s) => s.id === "challenge").contexts.map((c) => c.label).sort(), ["challenge:C1", "challenge:C2"]);

    // The answer as the host kept it: the entry with no candidate at its position is dropped; the guarded path keeps
    // its disproof; the sibling not examined keeps its reason and no evidence.
    const record = behavior.hunt.variants;
    assert.equal(record.state, "answered");
    assert.match(record.problems.join("\n"), /candidate 2 are dropped: there is no candidate kept at that position/);
    assert.equal(record.value.entries.length, 1);
    const [e] = record.value.entries;
    assert.equal(e.candidateId, "C1");
    assert.equal(e.standing, "kept");
    assert.equal(e.root_cause_key, first.details.root_cause_key);
    assert.deepEqual(e.siblings.map((s) => [s.path, s.disposition, s.varied]), [["src/cli.js", "affected", "entry-point"], ["src/worker.js", "guarded", "entry-point"], ["src/admin.js", "not-examined", "owner"]]);
    assert.deepEqual([e.siblings[0].candidateId, e.siblings[0].status], ["C2", "confirmed"]);
    assert.deepEqual(e.siblings[1].evidence, [{ path: "src/worker.js", line: 9 }]);
    assert.deepEqual(e.siblings[2].evidence, []);
    assert.match(e.siblings[2].reason, /turn limit/);

    // The occurrences of the two affected paths are candidates for one match; the Trace section shows both, the
    // disproof, the suggestion and that the variant-analysis method was not selected.
    const evidence = reviewEvidence(ws.home, workspaceId(ws.dir), { kind: "run", id: runId });
    const occ = Object.fromEntries(evidence.occurrences.map((o) => [o.path, o]));
    assert.equal(occ["src/cli.js"].matchKey, occ["src/http.js"].matchKey);
    const paths = evidence.sections.paths;
    const [view] = paths.runs[0].variants;
    assert.equal(view.ref, `${runId}/C1`);
    assert.equal(view.standing, "kept");
    assert.equal(view.searchState, "not-selected");
    assert.match(view.suggestion, /every entry point/);
    assert.deepEqual(view.siblings.map((s) => [s.path, s.disposition, s.ref]), [["src/cli.js", "affected", `${runId}/C2`], ["src/worker.js", "guarded", null], ["src/admin.js", "not-examined", null]]);
    assert.deepEqual([paths.counts.affected, paths.counts.guardedSiblings, paths.counts.notExamined, paths.counts.suggestions], [1, 1, 1, 1]);
    assert.deepEqual(evidence.byOccurrence.paths[`${runId}/C1`].variant, { role: "candidate", of: 1, rootCauseKey: first.details.root_cause_key, standing: "kept", searchState: "not-selected", siblings: 3 });
    assert.equal(evidence.byOccurrence.paths[`${runId}/C2`].variant.role, "sibling");
    assert.ok(evidence.phases.trace.some((f) => f.key === "semev_paths_variants_fact" && f.count === 1 && f.of === 3));
    const words = section.words(paths, plainText, "detailed").join("\n");
    assert.match(words, /semev_paths_disposition_guarded «src\/worker\.js:6»/);
    assert.match(words, /semev_paths_disposition_not_examined «src\/admin\.js:6»/);
    assert.match(words, /semev_paths_search_not_selected/);
  } finally {
    ws.cleanup();
  }
});

test("a sibling whose first candidate was rejected is marked as such, and an affected claim without evidence is kept as not examined", async () => {
  const labels = [];
  const ws = setupWorkspace("rv-variants-rejected", FILES);
  try {
    const unsupported = sibling("src/admin.js", 6, "owner", "affected", [], "it looks the same by name");
    const variants = { entries: [{ of: 1, precondition: PRECONDITION, siblings: [AFFECTED_CLI, unsupported], search: "done", suggestion: null }] };
    const { behavior, investigation, runId } = await runGeneral(ws, reviewer({ variants, verdicts: { C1: "rejected", C2: "confirmed" }, labels }));
    const [e] = behavior.hunt.variants.value.entries;
    assert.equal(e.standing, "rejected-candidate");
    assert.deepEqual(e.siblings.map((s) => [s.path, s.disposition]), [["src/cli.js", "affected"], ["src/admin.js", "not-examined"]]);
    assert.match(e.siblings[1].reason, /claimed affected without evidence/);
    assert.match(behavior.hunt.variants.problems.join("\n"), /src\/admin\.js was claimed affected without evidence/);
    assert.deepEqual(investigation.candidates.map((c) => c.path), ["src/http.js", "src/cli.js"], "an unsupported claim never becomes a candidate");

    const paths = reviewEvidence(ws.home, workspaceId(ws.dir), { kind: "run", id: runId }).sections.paths;
    const [view] = paths.runs[0].variants;
    assert.equal(view.standing, "rejected-candidate");
    assert.equal(view.searchState, "swept");
    const words = section.words(paths, plainText, "detailed").join("\n");
    assert.match(words, /semev_paths_standing_rejected_candidate/);
  } finally {
    ws.cleanup();
  }
});

test("S2: the same queue with and without the variant method makes the calls of the selected methods only, the variant method seeded from the earlier review of that queue", async () => {
  const ws = setupWorkspace("rv-variants-queue", FILES);
  try {
    const wsId = workspaceId(ws.dir);
    // Without the method: the general review alone. It suggests variant analysis, which stays off.
    const alone = [];
    const without = await runGeneral(ws, reviewer({ variants: VARIANTS, verdicts: { C1: "confirmed", C2: "confirmed" }, labels: alone }));
    assert.deepEqual([...new Set(alone.map((l) => l.split(":")[0]))].sort(), ["challenge", "evidence-planning", "hunting"]);
    assert.equal(reviewEvidence(ws.home, wsId, { kind: "run", id: without.runId }).sections.paths.runs[0].variants[0].searchState, "not-selected");

    // With the method: a queue of the general review and variant analysis.
    const first = "sem_20261216T100000Z_aaaa0001";
    const second = "sem_20261216T100001Z_aaaa0002";
    writeSelection(ws.home, wsId, { schemaVersion: 1, selectionId: first, createdAt: "2026-12-16T10:00:00.000Z", methods: [{ method: "general-review", runId: first }, { method: "variant-analysis", runId: second }] });
    const general = [];
    await runGeneral(ws, reviewer({ variants: VARIANTS, verdicts: { C1: "confirmed", C2: "confirmed" }, labels: general }), first);
    assert.deepEqual([...general].sort(), [...alone].sort(), "the general review makes the same calls in the queue");

    const variant = [];
    const briefs = [];
    const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, methods: ["variant-analysis"] });
    assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
    const result = await executeSemanticRun({ workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test", plan, cancelPollMs: 50, runId: second, investigation: { deps: { script: analyst({ labels: variant, briefs }) } } });
    const inv = result.semanticRun.outcome.investigation;
    assert.equal(inv.module.id, "variant-analysis");
    assert.deepEqual([...new Set(variant.map((l) => l.split(":")[0]))], ["root-cause", "sweep", "triage"]);
    // Seeded from the queue's general review only, not from the review that ran alone before it; the two affected
    // paths share a root cause, so they are one seed.
    assert.deepEqual(inv.applicability.seeds.map((s) => [s.source.runId, s.source.candidateId, s.path]), [[first, "C1", "src/http.js"]]);
    assert.doesNotMatch(briefs.find((b) => b.label === "root-cause").brief, new RegExp(without.runId));
    const variants = Object.fromEntries(inv.candidates.map((c) => [c.path, c.status]));
    assert.deepEqual(variants, { "src/worker.js": "rejected", "src/cli.js": "confirmed", "src/admin.js": "confirmed" });

    // The queue's report says the method ran for the finding; no review was added beyond the ones selected.
    const report = reviewEvidence(ws.home, wsId, { kind: "selection", id: first });
    assert.deepEqual(report.runs, [first, second]);
    const view = report.sections.paths.runs.find((r) => r.runId === first).variants[0];
    assert.equal(view.searchState, "ran");
    assert.deepEqual(runsIn(path.dirname(result.runDir)).sort(), [without.runId, first, second].sort());
  } finally {
    ws.cleanup();
  }
});
