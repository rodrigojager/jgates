// The attribution of a finding (core/semantic-contributor/attribution, use case 24, acceptance C3): what the change did
// to each finding, apart from its severity, with the location facts always beside it. Each of the seven categories is
// exercised: a test that passes on the base and reproduces on the target (introduced, demonstrated); a defect beside a
// documentation-only change claimed as introduced (indeterminate, with the contradiction); a newly exposed caller outside
// the diff (newly reachable); a guard removed in another file that makes untouched code fail (inferred, never
// inherited); a rename (moved); a severe inherited finding reproduced on both ends (kept apart and prominent); a nit
// (preference); a duplicate finding (counted once); a missing base (indeterminate, naming it); and coverage falling from
// 70% to 65% under an 80% minimum, shown as a five-point worsening from two recorded measurements while the ordinary
// Quality comparison and its verdict stay as they are. The contribution lists follow the attribution, and the challenge
// question checks its answer. Records are built in memory: nothing here runs a model.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(here, "..", "dist");
const load = (rel) => import(pathToFileURL(path.join(DIST, rel)).href);

const { ATTRIBUTIONS, attributionOf, locationFacts, qualityAttribution, thresholdsOf, adverseDelta } = await load("core/semantic-contributor/attribution.js");
const { CONTRIBUTION_LIST_OF } = await load("core/semantic-contributor/mode.js");
const { ATTRIBUTION_SECTION, attributionsOf } = await load("core/semantic-evidence/sections/attribution.js");
const { contributionOf } = await load("core/semantic-evidence/sections/contribution.js");
const { EVIDENCE_SECTIONS } = await load("core/semantic-evidence/registry.js");
const { evidenceOf } = await load("core/semantic-evidence/build.js");
const { REVIEW_QUESTIONS } = await load("core/semantic-modules/general-review/questions/index.js");
const { ATTRIBUTION_QUESTION } = await load("core/semantic-modules/general-review/questions/attribution.js");
const { classifyAgainstBase } = await load("core/results/against-base.js");

const I18N = path.resolve(here, "..", "src", "i18n");
const UI_SECTION = path.resolve(here, "..", "ui", "src", "screens", "semantic-results", "sections", "attribution");
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
/** The words of the attribution in one locale, filled as the catalogs are written (plural and plain parameters). */
function text(locale = "en") {
  const words = read(path.join(I18N, `evidence-attribution.${locale}.json`));
  const fill = (s, params = {}) =>
    s
      .replace(/\{(\w+), plural, one \{([^}]*)\} other \{([^}]*)\}\}/g, (_, name, one, other) => (Number(params[name]) === 1 ? one : other).replace(/#/g, String(params[name])))
      .replace(/\{(\w+)\}/g, (whole, name) => (name in params ? String(params[name]) : whole));
  return { t: (key, params) => (key in words ? fill(words[key], params) : key), tOr: (key, fallback) => (key in words ? words[key] : fallback), data: (s) => String(s).replace(/\s+/g, " ") };
}

const RUN = "sem_20261216T101500Z_ab12cd34";
const BASE = "b".repeat(40);
const HEAD = "c".repeat(40);
const QUALITY = "run_20261216T100000Z_qq11qq11";
const COVERAGE_STAGE = "jest#coverage";

/** The line facts the general review recorded for the change. */
const SUBJECTS = [
  { path: "src/limit.js", change: "modified", added_lines: "10-12", changed_functions: ["limit"], callers: [] },
  // A documentation-only change beside the defect of src/calc.js.
  { path: "README.md", change: "modified", added_lines: "3", changed_functions: [], callers: [] },
  // A new caller: its lines 3-7 now pass unchecked ids to the old code of src/legacy.js.
  { path: "src/api.js", change: "modified", added_lines: "3-7", changed_functions: ["handler"], callers: [] },
  // A guard removed from check(): src/parse.js, untouched, calls it.
  { path: "src/guard.js", change: "modified", added_lines: "", changed_functions: ["check"], callers: [{ name: "parse", path: "src/parse.js", line: 18 }] },
  { path: "src/new-name.js", change: "renamed", previous_path: "src/old-name.js", added_lines: "", changed_functions: [], callers: [] },
];

const claimOf = (value) => ({ verdict: { behavior: { attribution: { state: "answered", value } } } });
const claim = (c, extra = {}) => claimOf({ claim: c, changed_precondition: extra.precondition ?? null, path: extra.path ?? [] });

/** One occurrence as core/semantic-evidence/occurrences gives it. */
function occurrence(id, { path: p, line, severity = "important", details = {}, matchKey = `jgo1:${id.padEnd(32, "0")}`, status = "confirmed", runId = RUN }) {
  return { ref: `${runId}/${id}`, runId, method: "general-review", candidateId: id, status, recordedStatus: status, severity, category: "functional-correctness", title: `Finding ${id}`, path: p, line, matchKey, details };
}

const OCCURRENCES = [
  occurrence("C1", { path: "src/limit.js", line: 11, severity: "blocking", details: claim("introduced") }),
  occurrence("C2", { path: "src/calc.js", line: 12, details: claim("introduced"), matchKey: "jgo1:dup00000000000000000000000000000" }),
  occurrence("C3", { path: "src/legacy.js", line: 40, details: claim("newly-reachable", { precondition: "handler now passes unchecked ids", path: [{ path: "src/api.js", line: 5 }] }) }),
  occurrence("C4", { path: "src/parse.js", line: 20, severity: "blocking", details: claim("inherited") }),
  occurrence("C5", { path: "src/new-name.js", line: 8 }),
  occurrence("C6", { path: "src/store.js", line: 30, severity: "blocking", details: claim("inherited") }),
  occurrence("C7", { path: "src/limit.js", line: 50, severity: "nit" }),
  // The same finding reported twice.
  occurrence("C8", { path: "src/calc.js", line: 12, details: claim("introduced"), matchKey: "jgo1:dup00000000000000000000000000000" }),
  occurrence("C9", { path: "src/limit.js", line: 11, status: "rejected" }),
];

/** A test proposal about an occurrence, and its attempts on the base (reference tree) and on the target. */
const proposal = (id, ref) => ({ id, kind: "test", sha256: `digest-${id}`, expected: { assertion: `case ${id}`, failure: "expected 100", controls: [] }, origin: { occurrence: ref } });
const attempt = (p, attemptId, role, outcome) => ({
  attemptId,
  digest: p.sha256,
  skipped: null,
  tree: { role, commit: role === "reference" ? BASE : HEAD, manifest: "" },
  run: { cases: [outcome === "passed" ? { name: p.expected.assertion, status: "passed" } : { name: p.expected.assertion, status: "failed", failure: { kind: "assertion", message: "expected 100 but got 10" } }] },
});
const P1 = proposal("P1", `${RUN}/C1`);
const P6 = proposal("P6", `${RUN}/C6`);
const ATTEMPTS = {
  P1: [attempt(P1, "A1", "reference", "passed"), attempt(P1, "A2", "target", "reproduced")],
  P6: [attempt(P6, "A3", "reference", "reproduced"), attempt(P6, "A4", "target", "reproduced")],
};

/** The coverage finding of the Quality run (its fingerprint does not hold the percent: the base comparison matches it). */
const coverageFinding = (message) => ({ stageId: COVERAGE_STAGE, tool: "jest", ruleId: "jest.coverage-below-minimum", category: "coverage", severity: "high", normalizedSeverity: "high", message, fingerprint: "fp-coverage", blocking: true, waived: false });
const coverageMetric = (value) => ({ id: "coverage.lines", label: "Line coverage", unit: "percent", value, measured: true, numerator: value, denominator: 100, scope: "entire-project", origin: "jest", basis: "lines" });

/** The Quality run attached to the review: its comparison against the base, as classifyAgainstBase leaves it. */
function qualityRun() {
  const stages = [
    { id: COVERAGE_STAGE, state: "completed", blockingViolations: 1, findings: 1 },
    { id: "eslint#lint", state: "completed", blockingViolations: 1, findings: 1 },
    { id: "semgrep#sast", state: "completed", blockingViolations: 0, findings: 1 },
  ];
  const findings = [
    coverageFinding("Line coverage 65% is below the 80% minimum"),
    { stageId: "eslint#lint", tool: "eslint", ruleId: "no-unused-vars", category: "lint", severity: "error", normalizedSeverity: "medium", message: "x is unused", fingerprint: "fp-lint", blocking: true, waived: false },
    { stageId: "semgrep#sast", tool: "semgrep", ruleId: "sql-injection", category: "security", severity: "warning", normalizedSeverity: "medium", message: "query built from input", fingerprint: "fp-sast", blocking: false, waived: false },
  ];
  const evaluation = {
    tools: [
      { stageId: COVERAGE_STAGE, state: "compared", reason: null },
      { stageId: "eslint#lint", state: "compared", reason: null },
      { stageId: "semgrep#sast", state: "unavailable", reason: "the base run of this stage could not be read" },
    ],
    findings: [coverageFinding("Line coverage 70% is below the 80% minimum")],
  };
  const classified = classifyAgainstBase(findings, stages, evaluation);
  const plan = { groups: { willRun: [{ id: COVERAGE_STAGE, tool: "jest" }, { id: "eslint#lint", tool: "eslint" }] }, invocations: [{ id: "jest", contract: { minimum: 80 } }, { id: "eslint", contract: {} }] };
  return {
    classified,
    evidence: {
      runId: QUALITY,
      result: { findings: classified.findings, stages: classified.stages, metrics: [coverageMetric(65)], decision: "failed", againstBase: null },
      base: { metrics: [coverageMetric(70)] },
      thresholds: thresholdsOf(plan),
    },
  };
}

const CONTRIBUTOR = [{ id: "assessment", value: "contributor" }];
/** A run of the report: an incremental scope against BASE (or with no resolved base), a Contributor assessment. */
function runView({ runId = RUN, baseCommit = BASE, quality = QUALITY, mode = "incremental" } = {}) {
  const resolution = { mode, spec: { resolved: { base: { ref: "main", commit: baseCommit }, target: { commit: HEAD } } }, impact: { changes: [], recommendedExpansion: [] } };
  return { runId, plan: { scope: { resolution }, effectiveOptions: CONTRIBUTOR }, result: { semanticRun: { effectiveOptions: CONTRIBUTOR, quality: quality ? { runId: quality } : null } } };
}

/** The context a section builds from, held in memory. */
function contextOf({ runs = [runView()], occurrences = OCCURRENCES, subjects = { [RUN]: SUBJECTS }, quality = {} } = {}) {
  return {
    home: "",
    workspaceId: "ws",
    report: { kind: "run", id: runs[0].runId },
    runs,
    occurrences,
    compareWith: null,
    comparison: () => null,
    investigationOf: (runId) => (subjects[runId] ? { applicability: { reviewChanges: { baseline: { ref: "main", commit: BASE }, subjects: subjects[runId], removedFiles: [] } } } : {}),
    readEvidence: () => null,
    scrub: (s) => s,
    proposalsOf: (runId) => (runId === RUN ? { state: "ok", proposals: [P1, P6] } : { state: "absent", proposals: [] }),
    evidenceLabelsOf: () => ({ labels: [], because: {} }),
    occurrenceOf: () => null,
    reproductionOf: () => null,
    attemptsOf: (_runId, p) => ATTEMPTS[p.id] ?? [],
    causeGroups: () => null,
    qualityOf: (id) => quality[id] ?? null,
  };
}

test("the question and the section are registered: one challenge question, one Verdict section", () => {
  assert.ok(REVIEW_QUESTIONS.includes(ATTRIBUTION_QUESTION));
  assert.equal(ATTRIBUTION_QUESTION.id, "attribution");
  assert.ok(ATTRIBUTION_QUESTION.challenge && !ATTRIBUTION_QUESTION.plan && !ATTRIBUTION_QUESTION.hunt);
  assert.ok(EVIDENCE_SECTIONS.includes(ATTRIBUTION_SECTION));
  assert.equal(ATTRIBUTION_SECTION.phase, "verdict");
  assert.equal(ATTRIBUTION_SECTION.primary, undefined, "the basis stays the section the Verdict card opens");
  assert.deepEqual([...ATTRIBUTIONS], ["introduced", "worsened", "newly-reachable", "inherited", "moved", "indeterminate", "preference"]);
});

test("the challenge question is asked only of a change against a base, and its answer is checked", () => {
  const q = (incremental) => ({ rigor: "standard", incremental, assessment: "ordinary" });
  assert.equal(ATTRIBUTION_QUESTION.challenge.instructions(q(false)), null);
  assert.match(ATTRIBUTION_QUESTION.challenge.instructions(q(true)), /newly-reachable/);
  const ctx = { seen: new Set(["src/api.js", "src/legacy.js"]), lines: () => 100 };
  const problems = [];
  const value = ATTRIBUTION_QUESTION.challenge.check(
    { claim: "Newly-Reachable", changed_precondition: "  handler now passes unchecked ids ", path: [{ path: "src/api.js", line: 5 }, { path: "src/unread.js", line: 2 }, { path: "src/legacy.js" }] },
    ctx,
    problems,
  );
  assert.deepEqual(value, { claim: "newly-reachable", changed_precondition: "handler now passes unchecked ids", path: [{ path: "src/api.js", line: 5 }] });
  assert.equal(problems.length, 2, "a step this context never read and a step without its line are dropped with their problem");
  const refused = [];
  assert.equal(ATTRIBUTION_QUESTION.challenge.check({ claim: "caused-by-moon", path: [] }, ctx, refused), null);
  assert.match(refused[0], /claim must be one of/);
});

test("location facts are what the host knows: changed lines, changed and renamed files, changed code that reaches the finding", () => {
  const changes = { changes: SUBJECTS, removedFiles: [] };
  assert.deepEqual(locationFacts({ path: "src/limit.js", line: 11 }, changes), { inChangedLines: true, fileChanged: true, fileRenamed: false, callersChanged: [] });
  assert.deepEqual(locationFacts({ path: "src/calc.js", line: 12 }, changes), { inChangedLines: false, fileChanged: false, fileRenamed: false, callersChanged: [] }, "a documentation change reaches no code");
  assert.deepEqual(locationFacts({ path: "src/legacy.js", line: 40 }, changes, [{ path: "src/api.js", line: 5 }, { path: "src/api.js", line: 9 }]).callersChanged, ["src/api.js:5"], "only a claimed step in a changed line counts");
  assert.deepEqual(locationFacts({ path: "src/parse.js", line: 20 }, changes).callersChanged, ["src/guard.js (check)"]);
  assert.equal(locationFacts({ path: "src/new-name.js", line: 8 }, changes).fileRenamed, true);
  assert.equal(locationFacts({ path: "src/x.js", line: 1 }, null), null, "no change to check against");
});

test("each finding gets one attribution, demonstrated only by behavior, with its location facts beside it", () => {
  const ctx = contextOf();
  const by = attributionsOf(ctx);
  const of = (id) => by.get(`${RUN}/${id}`);
  assert.equal(by.has(`${RUN}/C9`), false, "a rejected candidate is no finding");

  // Introduced, demonstrated: the test passes on the base tree and reproduces on the target.
  assert.deepEqual([of("C1").attribution, of("C1").basis], ["introduced", "demonstrated"]);
  assert.deepEqual(of("C1").facts, ["claim:introduced", "passed-base:A1", "reproduced-target:A2"]);
  assert.equal(of("C1").location.inChangedLines, true);

  // A defect beside a documentation-only change, claimed as introduced: no changed line, no changed caller.
  assert.deepEqual([of("C2").attribution, of("C2").basis, of("C2").missing], ["indeterminate", "inferred", "attempt-both-trees"]);
  assert.ok(of("C2").facts.includes("contradiction:introduced"));
  assert.deepEqual(of("C2").location, { inChangedLines: false, fileChanged: false, fileRenamed: false, callersChanged: [] });

  // A newly exposed caller outside the diff: the path the challenge read runs through a changed line.
  assert.deepEqual([of("C3").attribution, of("C3").basis], ["newly-reachable", "inferred"]);
  assert.deepEqual(of("C3").location.callersChanged, ["src/api.js:5"]);
  assert.ok(of("C3").facts.includes("changed-precondition:handler now passes unchecked ids"));

  // A guard removed in another file makes untouched code fail: inferred, never inherited, whatever the claim says.
  assert.deepEqual([of("C4").attribution, of("C4").basis], ["newly-reachable", "inferred"]);
  assert.ok(of("C4").facts.includes("contradiction:inherited"));
  assert.equal(of("C4").location.inChangedLines, false);

  // A rename with the finding's line untouched.
  assert.deepEqual([of("C5").attribution, of("C5").basis], ["moved", "inferred"]);

  // Inherited, demonstrated: the test reproduces on both ends; it is serious, so it stays apart and prominent.
  assert.deepEqual([of("C6").attribution, of("C6").basis], ["inherited", "demonstrated"]);

  // A nit with no defect demonstrated.
  assert.deepEqual([of("C7").attribution, of("C7").basis], ["preference", "inferred"]);

  // The duplicate keeps its own attribution, names the first and is counted once.
  assert.equal(of("C8").duplicateOf, `${RUN}/C2`);
  assert.equal(of("C8").attribution, "indeterminate");
  assert.equal(of("C2").duplicateOf, null);
});

test("a missing base is indeterminate and names what is missing", () => {
  const noBase = contextOf({ runs: [runView({ baseCommit: "", quality: null })], subjects: {} });
  for (const f of attributionsOf(noBase).values()) {
    assert.equal(f.location, null);
    if (f.severity === "nit") continue;
    // A test on both ends still settles it; without one, the base is what is missing.
    if (f.basis === "demonstrated") continue;
    assert.deepEqual([f.attribution, f.missing], ["indeterminate", "base"], f.ref);
  }
  const noLines = contextOf({ runs: [runView({ quality: null })], subjects: {} });
  assert.equal(attributionsOf(noLines).get(`${RUN}/C2`).missing, "change-lines", "with a base but no line facts, the facts are what is missing");
  assert.deepEqual(attributionOf({ severity: "important" }, null, null, []), { attribution: "indeterminate", basis: "inferred", facts: [], missing: "base" });
});

test("coverage from 70% to 65% under an 80% minimum is a five-point worsening; the Quality comparison and verdict are unchanged", () => {
  const { classified, evidence } = qualityRun();
  // The ordinary comparison as it is: the coverage finding matched the base and is pre-existing; the stage without a base is incomplete.
  assert.deepEqual(classified.findings.map((f) => f.baseState), ["pre-existing", "new", "unknown"]);
  // ADR-0024: without the base, a stage with nothing blocking is still left incomplete, never approved.
  assert.equal(classified.stages.find((s) => s.id === "semgrep#sast").state, "blocked");
  const before = JSON.stringify(evidence.result);

  const entries = qualityAttribution(evidence.result, { base: evidence.base, thresholds: evidence.thresholds });
  assert.deepEqual(entries, [
    { stageId: COVERAGE_STAGE, findingId: "fp-coverage", attribution: "worsened", basis: "demonstrated", values: { base: 70, head: 65, threshold: 80, unit: "percent" }, missing: null },
    { stageId: "eslint#lint", findingId: "fp-lint", attribution: "introduced", basis: "demonstrated", values: null, missing: null },
    { stageId: "semgrep#sast", findingId: "fp-sast", attribution: "indeterminate", basis: "inferred", values: null, missing: "base" },
  ]);
  assert.equal(adverseDelta(entries[0].values), 5);
  assert.equal(JSON.stringify(evidence.result), before, "the attribution changes nothing of the result: findings, stages, decision");
  assert.equal(evidence.result.decision, "failed");

  // The base run exposes no measured value: indeterminate, naming the value.
  const unmeasured = qualityAttribution(evidence.result, { base: { metrics: [{ ...coverageMetric(0), value: undefined, measured: false }] }, thresholds: evidence.thresholds });
  assert.deepEqual([unmeasured[0].attribution, unmeasured[0].missing], ["indeterminate", "base-measurement:coverage.lines"]);
  // No threshold recorded for the stage: no direction to call it worse.
  assert.equal(qualityAttribution(evidence.result, { base: evidence.base, thresholds: {} })[0].missing, `threshold:${COVERAGE_STAGE}`);
  // A coverage that did not fall further stays inherited, with both values shown.
  const same = qualityAttribution(evidence.result, { base: { metrics: [coverageMetric(65)] }, thresholds: evidence.thresholds });
  assert.deepEqual([same[0].attribution, same[0].values], ["inherited", { base: 65, head: 65, threshold: 80, unit: "percent" }]);
});

test("the section counts each attribution once, keeps a serious inherited finding prominent, and words it in both locales", () => {
  const { evidence: quality } = qualityRun();
  const ctx = contextOf({ quality: { [QUALITY]: quality } });
  const evidence = evidenceOf(ctx, [ATTRIBUTION_SECTION]);
  assert.deepEqual(evidence.unavailable, []);
  const data = evidence.sections.attribution;
  assert.deepEqual(data.counts, { introduced: 2, worsened: 1, "newly-reachable": 2, inherited: 1, moved: 1, indeterminate: 2, preference: 1 });
  assert.equal(data.total, 10);
  assert.equal(data.demonstrated, 4);
  assert.deepEqual(data.inheritedSerious, [`${RUN}/C6`]);
  assert.deepEqual(evidence.phases.verdict, [{ mascot: "verdict", key: "semev_attribution_fact", count: 4, of: 10 }]);
  const row = evidence.byOccurrence.attribution[`${RUN}/C4`];
  assert.deepEqual(Object.keys(row).sort(), ["attribution", "basis", "duplicateOf", "facts", "location", "missing"]);
  assert.equal(row.location.callersChanged[0], "src/guard.js (check)", "the location facts travel with the finding");

  for (const locale of ["en", "pt-BR"]) {
    const words = ATTRIBUTION_SECTION.words(data, text(locale), "detailed").join("\n");
    assert.doesNotMatch(words, /semev_attribution_/, `${locale}: every key is worded`);
    assert.match(words, new RegExp(`${RUN}/C6`));
  }
  const en = ATTRIBUTION_SECTION.words(data, text("en"), "concise").join("\n");
  assert.match(en, /Base 70 percent, target 65 percent, threshold 80 percent: 5 percent further from the threshold\./);
  assert.match(en, /advisory: the Quality verdict and its comparison against the base stay as they are/);
  assert.match(en, /Serious findings inherited from the base .*C6/);
  assert.match(en, /The claim \(Introduced\) contradicts|To settle it: a test that runs on the base and on the target/);
});

test("the contribution lists follow the attribution", () => {
  const ctx = contextOf();
  const lists = contributionOf(ctx);
  const ref = (id) => `${RUN}/${id}`;
  assert.deepEqual(lists.related, [ref("C1"), ref("C3"), ref("C4")]);
  assert.deepEqual(lists.unattributed, [ref("C2"), ref("C5"), ref("C6"), ref("C8")]);
  assert.deepEqual(lists.optional, [ref("C7")]);
  for (const a of ATTRIBUTIONS) assert.ok(["related", "unattributed", "optional"].includes(CONTRIBUTION_LIST_OF[a]), a);
});

test("every catalog of the attribution exists in English and Portuguese with the same keys", () => {
  const keys = (file) => Object.keys(read(file)).sort();
  assert.deepEqual(keys(path.join(I18N, "evidence-attribution.en.json")), keys(path.join(I18N, "evidence-attribution.pt-BR.json")));
  assert.deepEqual(keys(path.join(UI_SECTION, "messages.en.json")), keys(path.join(UI_SECTION, "messages.pt-BR.json")));
  const words = read(path.join(I18N, "evidence-attribution.en.json"));
  for (const a of ATTRIBUTIONS) assert.ok(`semev_attribution_label_${a.replace(/-/g, "_")}` in words, a);
});
