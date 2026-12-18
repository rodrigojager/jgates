// The comparison of two reviews (core/semantic-evidence/compare, S5): 30 prior occurrences come out as 24 verified
// corrections, three persistent and three insufficiently reassessed, with four new occurrences introduced by the repair,
// five older problems found now and one of unknown origin; every prior occurrence has exactly one outcome. A renamed
// file's occurrence is matched once and adds nothing new; occurrences that share a key are paired only by location, and
// a tie (a duplicate fingerprint, a split group) is reported as ambiguous and left as insufficient reassessment. A
// rejection on code that did not change is withdrawn, not corrected; a later review with one method off cannot mark that
// method's findings fixed; a passing control is never enough. The section words and rows, the patch reader, a missing
// earlier report on the loader and on the command line, and the route's refusal of a bad name are checked as well.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(here, "..", "dist");
const MAIN = path.join(DIST, "cli", "main.js");
const load = (rel) => import(pathToFileURL(path.join(DIST, rel)).href);

const { compareReviews, loadReviewComparison, parseZeroContextPatch, parseReviewName, PRIOR_OUTCOMES, CURRENT_OUTCOMES } = await load("core/semantic-evidence/compare.js");
const { matchKeyOf } = await load("core/semantic-evidence/occurrences.js");
const { COMPARISON_SECTION, comparisonWords } = await load("core/semantic-evidence/sections/comparison.js");
const { EVIDENCE_SECTIONS } = await load("core/semantic-evidence/registry.js");
const compareRoutes = (await load("server/routes/semantic-compare.js")).routes;

const I18N = path.resolve(here, "..", "src", "i18n");
const catalog = (locale) => JSON.parse(fs.readFileSync(path.join(I18N, `evidence-comparison.${locale}.json`), "utf8"));
/** The words of the comparison in one locale, filled as the catalogs are written (plural and plain parameters). */
function text(locale = "en") {
  const words = catalog(locale);
  const fill = (s, params = {}) =>
    s
      .replace(/\{(\w+), plural, one \{([^}]*)\} other \{([^}]*)\}\}/g, (_, name, one, other) => (Number(params[name]) === 1 ? one : other).replace(/#/g, String(params[name])))
      .replace(/\{(\w+)\}/g, (whole, name) => (name in params ? String(params[name]) : whole));
  return { t: (key, params) => (key in words ? fill(words[key], params) : key), tOr: (key, fallback) => (key in words ? words[key] : fallback), data: (s) => String(s).replace(/\s+/g, " ") };
}

const EARLIER = "sem_20261201T101500Z_aaaaaaaa";
const LATER = "sem_20261216T101500Z_bbbbbbbb";
const GENERAL = "general-review";
const AUDIT = "security-audit";

/** One occurrence as core/semantic-evidence/occurrences gives it. */
function occ(runId, id, o = {}) {
  const category = o.category ?? "correctness";
  const filePath = o.path ?? `src/f${id}.ts`;
  const title = o.title ?? `Finding ${id}`;
  const details = o.details ?? {};
  const status = o.status ?? "confirmed";
  return { ref: `${runId}/${id}`, runId, method: o.method ?? GENERAL, candidateId: id, status, recordedStatus: status, severity: o.severity ?? "important", category, title, path: filePath, line: o.line === undefined ? 10 : o.line, matchKey: matchKeyOf({ category, path: filePath, title, details }), details };
}
const evidence = (runId, occurrences) => ({ schemaVersion: 1, report: { kind: "run", id: runId }, runs: [runId], sections: {}, unavailable: [], byOccurrence: {}, phases: {}, occurrences });

/** One side of a comparison: its facts and the paths behind them. */
function side(runId, o = {}) {
  const methods = o.methods ?? [GENERAL];
  const scope = o.scope ?? null;
  return {
    facts: {
      report: { kind: "run", id: runId },
      runs: [runId],
      startedAt: o.startedAt ?? (runId === EARLIER ? "2026-12-01T10:15:00Z" : "2026-12-16T10:15:00Z"),
      revision: o.revision ?? (runId === EARLIER ? "1111111111111111111111111111111111111111" : "2222222222222222222222222222222222222222"),
      dirty: false,
      base: null,
      methods,
      scope: { mode: "full", subjects: scope ? scope.length : 0, claim: "repository-applicable" },
      options: [{ id: "validation", value: "validate", origin: "default", locked: null, allowed: ["off", "generate", "validate", "compare"] }],
      coverage: { subjects: 10, examined: 10, notExamined: 0, complete: (o.incomplete ?? []).length === 0, incomplete: o.incomplete ?? [] },
    },
    repository: o.repository ?? "repo-1",
    scope: Object.fromEntries(methods.map((m) => [m, scope])),
    examined: o.examined ?? scope,
  };
}
const modified = (p, lines = [[5, 15]]) => ({ path: p, previousPath: null, change: "modified", contentChanged: true, lines });
const changesOf = (files) => ({ from: "1111111111111111111111111111111111111111", to: "2222222222222222222222222222222222222222", files });

/** Every prior occurrence has exactly one outcome, and the totals add up to the entries. */
function assertDisposed(result, priors) {
  const refs = result.prior.map((e) => e.ref);
  assert.equal(new Set(refs).size, refs.length, "no prior occurrence is listed twice");
  assert.deepEqual([...refs].sort(), priors.filter((p) => p.recordedStatus !== "rejected").map((p) => p.ref).sort(), "every prior occurrence has an outcome");
  for (const e of result.prior) assert.ok(PRIOR_OUTCOMES.includes(e.outcome), e.outcome);
  for (const e of result.current) assert.ok(CURRENT_OUTCOMES.includes(e.outcome), e.outcome);
  assert.equal(Object.values(result.totals.prior).reduce((a, b) => a + b, 0), result.prior.length);
  assert.equal(Object.values(result.totals.current).reduce((a, b) => a + b, 0), result.current.length);
  const matched = result.prior.map((e) => e.matched).filter(Boolean);
  assert.equal(new Set(matched).size, matched.length, "each later occurrence is consumed once");
  for (const c of result.current) assert.ok(!matched.includes(c.ref), "a matched occurrence is not new");
}

// ---- the acceptance case (S5) ---------------------------------------------------------------------------------------

function acceptance() {
  const priors = [];
  const laters = [];
  const files = [];
  const tests = {};
  const rejections = {};
  // 1-12: a test of the finding's own assertion reproduced before and passes on the changed code.
  for (let i = 1; i <= 12; i++) {
    const p = occ(EARLIER, `A${i}`, { path: `src/fixed/a${i}.ts` });
    priors.push(p);
    files.push(modified(p.path));
    tests[p.ref] = { reproduced: `attempt-before-${i}`, passes: `attempt-after-${i}` };
  }
  // 13-24: the later challenge rejected it with evidence it read, on code that changed.
  for (let i = 13; i <= 24; i++) {
    const p = occ(EARLIER, `B${i}`, { path: `src/fixed/b${i}.ts` });
    priors.push(p);
    files.push(modified(p.path));
    const l = occ(LATER, `R${i}`, { path: p.path, status: "rejected" });
    laters.push(l);
    rejections[l.ref] = "challenge (ctx-2)";
  }
  // 25-27: still reported.
  for (let i = 25; i <= 27; i++) {
    const p = occ(EARLIER, `P${i}`, { path: `src/kept/p${i}.ts` });
    priors.push(p);
    laters.push(occ(LATER, `K${i}`, { path: p.path }));
  }
  // 28: no match and nothing checked it; its passing control is not a check of the finding.
  const noMatch = occ(EARLIER, "N28", { path: "src/fixed/n28.ts" });
  priors.push(noMatch);
  files.push(modified(noMatch.path));
  tests[noMatch.ref] = { reproduced: null, passes: "attempt-control" };
  // 29: outside the later scope.
  const outside = occ(EARLIER, "S29", { path: "src/vendor/s29.ts" });
  priors.push(outside);
  files.push(modified(outside.path));
  tests[outside.ref] = { reproduced: "attempt-before-29", passes: "attempt-after-29" };
  // 30: the later run of its method did not finish.
  const unfinished = occ(EARLIER, "T30", { path: "src/fixed/t30.ts", method: AUDIT });
  priors.push(unfinished);
  files.push(modified(unfinished.path));
  tests[unfinished.ref] = { reproduced: "attempt-before-30", passes: "attempt-after-30" };
  // A candidate the earlier review rejected was never a finding.
  priors.push(occ(EARLIER, "X31", { status: "rejected" }));

  // New: four on lines the repair changed, five on unchanged lines, one with no line in a changed file.
  for (let i = 1; i <= 4; i++) laters.push(occ(LATER, `I${i}`, { path: `src/fixed/a${i}.ts`, category: "security", title: `New ${i}`, line: 8 }));
  for (let i = 1; i <= 5; i++) laters.push(occ(LATER, `E${i}`, { path: `src/old/e${i}.ts`, category: "security", title: `Old ${i}`, line: 3 }));
  laters.push(occ(LATER, "U1", { path: "src/fixed/a5.ts", category: "security", title: "No line", line: null }));

  const scope = [...new Set([...priors, ...laters].map((o) => o.path))].filter((p) => !p.startsWith("src/vendor/"));
  const all = [...scope, "src/vendor/s29.ts"];
  const facts = {
    earlier: side(EARLIER, { methods: [GENERAL, AUDIT], scope: all }),
    later: side(LATER, { methods: [GENERAL, AUDIT], scope, incomplete: [AUDIT] }),
    changes: changesOf(files),
    tests,
    rejections,
  };
  return { priors, laters, facts, result: compareReviews(evidence(EARLIER, priors), evidence(LATER, laters), facts) };
}

test("S5: 30 prior occurrences give 24 verified, 3 persistent, 3 insufficient; 4 introduced, 5 existing, 1 unknown", () => {
  const { priors, result } = acceptance();
  assert.equal(result.comparable.ok, true, JSON.stringify(result.comparable));
  assert.equal(result.totals.priorCount, 30);
  assert.equal(result.totals.prior["verified-correction"], 24);
  assert.equal(result.totals.prior.persistent, 3);
  assert.equal(result.totals.prior["insufficient-reassessment"], 3);
  assert.equal(result.totals.prior.withdrawn, 0);
  assert.equal(result.totals.current["introduced-by-repair"], 4);
  assert.equal(result.totals.current["existing-newly-found"], 5);
  assert.equal(result.totals.current["origin-unknown"], 1);
  assertDisposed(result, priors);
  const byRef = new Map(result.prior.map((e) => [e.ref, e]));
  assert.equal(byRef.get(`${EARLIER}/A1`).reason, "TEST_PASSES_NOW");
  assert.equal(byRef.get(`${EARLIER}/A1`).evidence, "attempt-after-1");
  assert.equal(byRef.get(`${EARLIER}/B13`).reason, "CHALLENGE_REJECTED_CHANGED");
  assert.equal(byRef.get(`${EARLIER}/B13`).matched, `${LATER}/R13`);
  assert.equal(byRef.get(`${EARLIER}/N28`).reason, "NO_MATCH", "a passing control is never enough");
  assert.equal(byRef.get(`${EARLIER}/S29`).reason, "SCOPE_NOT_COVERED");
  assert.equal(byRef.get(`${EARLIER}/T30`).reason, "METHOD_INCOMPLETE");
  assert.ok(!byRef.has(`${EARLIER}/X31`), "a rejected candidate is not a prior finding");
  const current = new Map(result.current.map((e) => [e.ref, e]));
  assert.equal(current.get(`${LATER}/I1`).reason, "LINES_CHANGED_BY_REPAIR");
  assert.equal(current.get(`${LATER}/E1`).reason, "LINES_UNCHANGED");
  assert.equal(current.get(`${LATER}/U1`).reason, "LINE_UNKNOWN");
  // Rejected later occurrences are evidence, never new problems.
  assert.ok(![...current.keys()].some((r) => r.includes("/R")));
  assert.ok(result.comparable.reasons.includes("INCOMPLETE_REVIEW"));
  assert.ok(result.comparable.reasons.includes("SCOPE_NARROWER"));
});

test("a new occurrence on changed lines of a file the earlier review did not examine has an unknown origin", () => {
  const later = [occ(LATER, "I1", { path: "src/new.ts", line: 4 }), occ(LATER, "I2", { path: "src/seen.ts", line: 40 })];
  const facts = {
    earlier: side(EARLIER, { scope: ["src/seen.ts"] }),
    later: side(LATER, { scope: ["src/new.ts", "src/seen.ts"] }),
    changes: changesOf([{ path: "src/new.ts", previousPath: null, change: "added", contentChanged: true, lines: null }, modified("src/seen.ts", [[1, 3]])]),
    tests: {},
    rejections: {},
  };
  const result = compareReviews(evidence(EARLIER, []), evidence(LATER, later), facts);
  const byRef = new Map(result.current.map((e) => [e.ref, e]));
  assert.equal(byRef.get(`${LATER}/I1`).outcome, "origin-unknown");
  assert.equal(byRef.get(`${LATER}/I1`).reason, "NOT_EXAMINED_EARLIER");
  // Line 40 is outside the changed lines 1-3: an older problem found now.
  assert.equal(byRef.get(`${LATER}/I2`).outcome, "existing-newly-found");
});

// ---- matching ---------------------------------------------------------------------------------------------------------

test("a renamed file's occurrence is matched once and does not inflate the new findings", () => {
  const prior = occ(EARLIER, "C1", { path: "src/old-name.ts", title: "Unchecked input" });
  const moved = occ(LATER, "C9", { path: "src/new-name.ts", title: "Unchecked input" });
  assert.notEqual(prior.matchKey, moved.matchKey, "the key follows the path when there is no durable key");
  const facts = {
    earlier: side(EARLIER, { scope: ["src/old-name.ts"] }),
    later: side(LATER, { scope: ["src/new-name.ts"] }),
    changes: changesOf([{ path: "src/new-name.ts", previousPath: "src/old-name.ts", change: "renamed", contentChanged: true, lines: [[2, 2]] }]),
    tests: {},
    rejections: {},
  };
  const result = compareReviews(evidence(EARLIER, [prior]), evidence(LATER, [moved]), facts);
  assert.equal(result.prior.length, 1);
  assert.equal(result.prior[0].outcome, "persistent");
  assert.equal(result.prior[0].matched, moved.ref);
  assert.equal(result.current.length, 0, "the moved occurrence is not new");
  assert.equal(result.totals.currentCount, 0);
  assertDisposed(result, [prior]);
});

test("occurrences with one key pair by location; a duplicate fingerprint or a split group is ambiguous and not reassessed", () => {
  const fp = (v) => ({ fingerprint: v });
  // fp-2: two and two at the same lines, paired by location.
  const kept = [occ(EARLIER, "D1", { path: "src/d.ts", line: 10, details: fp("fp-2") }), occ(EARLIER, "D2", { path: "src/d.ts", line: 20, details: fp("fp-2") })];
  const keptLater = [occ(LATER, "D1", { path: "src/d.ts", line: 20, details: fp("fp-2") }), occ(LATER, "D2", { path: "src/d.ts", line: 10, details: fp("fp-2") })];
  // fp-1: two and two, the code moved: no location decides.
  const dup = [occ(EARLIER, "F1", { path: "src/f.ts", line: 10, details: fp("fp-1") }), occ(EARLIER, "F2", { path: "src/f.ts", line: 20, details: fp("fp-1") })];
  const dupLater = [occ(LATER, "F1", { path: "src/f.ts", line: 40, details: fp("fp-1") }), occ(LATER, "F2", { path: "src/f.ts", line: 50, details: fp("fp-1") })];
  // fp-3: one prior split into two later ones.
  const split = [occ(EARLIER, "G1", { path: "src/g.ts", line: 10, details: fp("fp-3") })];
  const splitLater = [occ(LATER, "G1", { path: "src/g.ts", line: 11, details: fp("fp-3") }), occ(LATER, "G2", { path: "src/g.ts", line: 30, details: fp("fp-3") })];
  const priors = [...kept, ...dup, ...split];
  const laters = [...keptLater, ...dupLater, ...splitLater];
  const files = ["src/d.ts", "src/f.ts", "src/g.ts"];
  const facts = { earlier: side(EARLIER, { scope: files }), later: side(LATER, { scope: files }), changes: changesOf(files.map((p) => modified(p, [[1, 60]]))), tests: {}, rejections: {} };
  const result = compareReviews(evidence(EARLIER, priors), evidence(LATER, laters), facts);
  assertDisposed(result, priors);
  const byRef = new Map(result.prior.map((e) => [e.ref, e]));
  assert.equal(byRef.get(`${EARLIER}/D1`).matched, `${LATER}/D2`, "paired by the same line");
  assert.equal(byRef.get(`${EARLIER}/D2`).matched, `${LATER}/D1`);
  for (const id of ["F1", "F2", "G1"]) {
    assert.equal(byRef.get(`${EARLIER}/${id}`).outcome, "insufficient-reassessment");
    assert.equal(byRef.get(`${EARLIER}/${id}`).reason, "AMBIGUOUS");
    assert.equal(byRef.get(`${EARLIER}/${id}`).matched, null);
  }
  assert.equal(result.totals.ambiguous, 2);
  const groups = result.ambiguous.map((a) => ({ earlier: [...a.earlier].sort(), later: [...a.later].sort() }));
  assert.deepEqual(groups.find((g) => g.earlier.includes(`${EARLIER}/F1`)), { earlier: [`${EARLIER}/F1`, `${EARLIER}/F2`], later: [`${LATER}/F1`, `${LATER}/F2`] });
  assert.deepEqual(groups.find((g) => g.earlier.includes(`${EARLIER}/G1`)), { earlier: [`${EARLIER}/G1`], later: [`${LATER}/G1`, `${LATER}/G2`] });
  assert.equal(result.current.length, 0, "the occurrences of a tie are reported under ambiguous, not as new");
});

// ---- outcomes ---------------------------------------------------------------------------------------------------------

test("a rejection on code that did not change is withdrawn; a rejection without evidence and a test on unchanged code are not enough", () => {
  const withdrawn = occ(EARLIER, "W1", { path: "src/same.ts" });
  const bare = occ(EARLIER, "W2", { path: "src/same.ts", title: "Other claim" });
  const stale = occ(EARLIER, "W3", { path: "src/same.ts", title: "Third claim", category: "performance" });
  const laters = [occ(LATER, "W1", { path: "src/same.ts", status: "rejected" }), occ(LATER, "W2", { path: "src/same.ts", title: "Other claim", status: "rejected" })];
  const facts = {
    earlier: side(EARLIER, { scope: ["src/same.ts"] }),
    later: side(LATER, { scope: ["src/same.ts"] }),
    changes: changesOf([]),
    tests: { [stale.ref]: { reproduced: "attempt-before", passes: "attempt-after" } },
    rejections: { [`${LATER}/W1`]: "challenge (ctx-3)" },
  };
  const result = compareReviews(evidence(EARLIER, [withdrawn, bare, stale]), evidence(LATER, laters), facts);
  const byRef = new Map(result.prior.map((e) => [e.ref, e]));
  assert.equal(byRef.get(withdrawn.ref).outcome, "withdrawn");
  assert.equal(byRef.get(withdrawn.ref).reason, "CHALLENGE_REJECTED_UNCHANGED");
  assert.equal(byRef.get(withdrawn.ref).evidence, "challenge (ctx-3)");
  assert.equal(byRef.get(bare.ref).outcome, "insufficient-reassessment");
  assert.equal(byRef.get(bare.ref).reason, "NO_DIRECT_CHECK");
  assert.equal(byRef.get(stale.ref).reason, "TEST_PASSES_ON_UNCHANGED_CODE");
  assert.equal(result.totals.prior["verified-correction"], 0);
});

test("a lower severity is a partial improvement, an unresolved later finding is not reassessed", () => {
  const p1 = occ(EARLIER, "S1", { severity: "blocking" });
  const p2 = occ(EARLIER, "S2");
  const facts = { earlier: side(EARLIER, { scope: [p1.path, p2.path] }), later: side(LATER, { scope: [p1.path, p2.path] }), changes: changesOf([]), tests: {}, rejections: {} };
  const result = compareReviews(evidence(EARLIER, [p1, p2]), evidence(LATER, [occ(LATER, "S1", { severity: "suggestion" }), occ(LATER, "S2", { status: "unresolved" })]), facts);
  assert.equal(result.prior[0].outcome, "partially-improved");
  assert.equal(result.prior[1].reason, "LATER_UNRESOLVED");
});

test("a later review with one method off cannot mark that method's findings fixed", () => {
  const audit = [1, 2, 3].map((i) => occ(EARLIER, `M${i}`, { path: `src/m${i}.ts`, method: AUDIT }));
  const general = occ(EARLIER, "G1", { path: "src/g1.ts" });
  const priors = [...audit, general];
  const files = priors.map((p) => p.path);
  const tests = Object.fromEntries(priors.map((p) => [p.ref, { reproduced: "attempt-before", passes: "attempt-after" }]));
  const facts = {
    earlier: side(EARLIER, { methods: [GENERAL, AUDIT], scope: files }),
    later: side(LATER, { methods: [GENERAL], scope: files }),
    changes: changesOf(files.map((p) => modified(p))),
    tests,
    rejections: {},
  };
  const result = compareReviews(evidence(EARLIER, priors), evidence(LATER, []), facts);
  assertDisposed(result, priors);
  for (const p of audit) {
    const e = result.prior.find((x) => x.ref === p.ref);
    assert.equal(e.outcome, "insufficient-reassessment");
    assert.equal(e.reason, "METHOD_NOT_RUN");
  }
  assert.equal(result.prior.find((x) => x.ref === general.ref).outcome, "verified-correction");
  assert.ok(result.comparable.reasons.includes("METHODS_DIFFER"));
});

test("reviews of different repositories are not comparable: nothing is corrected and nothing is blamed", () => {
  const p = occ(EARLIER, "Z1");
  const facts = {
    earlier: side(EARLIER, { scope: [p.path] }),
    later: side(LATER, { scope: [p.path], repository: "repo-2" }),
    changes: changesOf([modified(p.path)]),
    tests: { [p.ref]: { reproduced: "a", passes: "b" } },
    rejections: {},
  };
  const result = compareReviews(evidence(EARLIER, [p]), evidence(LATER, [occ(LATER, "Z2", { path: p.path, category: "security", line: 8 })]), facts);
  assert.equal(result.comparable.ok, false);
  assert.ok(result.comparable.reasons.includes("DIFFERENT_REPOSITORY"));
  assert.equal(result.prior[0].reason, "NOT_COMPARABLE");
  assert.equal(result.current[0].outcome, "origin-unknown");
  // Unknown changes leave every reassessment open as well.
  const unknown = compareReviews(evidence(EARLIER, [p]), evidence(LATER, []), { ...facts, later: side(LATER, { scope: [p.path] }), changes: null });
  assert.equal(unknown.prior[0].reason, "CHANGES_UNKNOWN");
  assert.ok(unknown.comparable.reasons.includes("CHANGES_UNKNOWN"));
});

// ---- the patch reader ---------------------------------------------------------------------------------------------------

test("the changes of a zero-context patch: changed lines, renames with and without content, added and removed files", () => {
  const patch = [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1..2 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -3 +3,2 @@",
    "-x",
    "+y",
    "+z",
    "@@ -20,2 +21,0 @@",
    "-gone",
    "-gone",
    "diff --git a/src/old.ts b/src/new.ts",
    "similarity index 100%",
    "rename from src/old.ts",
    "rename to src/new.ts",
    "diff --git a/src/b.ts b/src/c.ts",
    "similarity index 80%",
    "rename from src/b.ts",
    "rename to src/c.ts",
    "--- a/src/b.ts",
    "+++ b/src/c.ts",
    "@@ -7 +7 @@",
    "-p",
    "+q",
    "diff --git a/src/added.ts b/src/added.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/added.ts",
    "@@ -0,0 +1,2 @@",
    "+1",
    "+2",
    "diff --git a/src/removed.ts b/src/removed.ts",
    "deleted file mode 100644",
    "--- a/src/removed.ts",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-1",
    'diff --git "a/src/sp ace\\303\\251.ts" "b/src/sp ace\\303\\251.ts"',
    '--- "a/src/sp ace\\303\\251.ts"',
    '+++ "b/src/sp ace\\303\\251.ts"',
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "",
  ].join("\n");
  const files = new Map(parseZeroContextPatch(patch).map((f) => [f.path, f]));
  assert.deepEqual(files.get("src/a.ts"), { path: "src/a.ts", previousPath: null, change: "modified", contentChanged: true, lines: [[3, 4], [21, 22]] });
  assert.deepEqual(files.get("src/new.ts"), { path: "src/new.ts", previousPath: "src/old.ts", change: "renamed", contentChanged: false, lines: [] });
  assert.equal(files.get("src/c.ts").previousPath, "src/b.ts");
  assert.equal(files.get("src/c.ts").contentChanged, true);
  assert.equal(files.get("src/added.ts").change, "added");
  assert.equal(files.get("src/added.ts").lines, null);
  assert.equal(files.get("src/removed.ts").change, "removed");
  assert.ok(files.has("src/sp aceé.ts"), [...files.keys()].join(", "));
});

// ---- the section, the loader, the command line and the route ----------------------------------------------------------

test("the comparison section is built only when asked, words every outcome in both locales and gives each later finding its row", () => {
  const { result } = acceptance();
  let asked = 0;
  const ctx = (compareWith) => ({ compareWith, comparison: () => (asked++, { ok: true, comparison: result }) });
  assert.equal(COMPARISON_SECTION.build(ctx(null)), null);
  assert.equal(asked, 0, "no comparison is built when none was asked for");
  const data = COMPARISON_SECTION.build(ctx({ kind: "run", id: EARLIER }));
  assert.equal(data.ok, true);
  assert.ok(EVIDENCE_SECTIONS.includes(COMPARISON_SECTION), "the registry holds the section");
  assert.equal(COMPARISON_SECTION.phase, "folio");
  const facts = COMPARISON_SECTION.facts(data);
  assert.deepEqual(facts[0], { mascot: "folio", key: "semev_comparison_fact_verified", count: 24, of: 30 });
  const rows = COMPARISON_SECTION.rows(data);
  assert.deepEqual(rows[`${LATER}/R13`], { kind: "prior", earlier: `${EARLIER}/B13`, outcome: "verified-correction", reason: "CHALLENGE_REJECTED_CHANGED" });
  assert.deepEqual(rows[`${LATER}/I1`], { kind: "current", outcome: "introduced-by-repair", reason: "LINES_CHANGED_BY_REPAIR" });
  for (const locale of ["en", "pt-BR"]) {
    const words = catalog(locale);
    for (const o of [...PRIOR_OUTCOMES, ...CURRENT_OUTCOMES]) assert.ok(`semev_comparison_outcome_${o.replace(/-/g, "_")}` in words, `${locale}: ${o}`);
    const codes = new Set([...result.prior.map((e) => e.reason), ...result.current.map((e) => e.reason), ...result.comparable.reasons]);
    for (const c of codes) assert.ok(`semev_comparison_reason_${c.toLowerCase()}` in words, `${locale}: ${c}`);
    const lines = comparisonWords(result, text(locale), "detailed");
    assert.ok(lines.every((l) => !/semev_comparison_/.test(l)), lines.join("\n"));
    assert.equal(lines.filter((l) => l.includes(`(${EARLIER}/`)).length, 30, "every prior occurrence has a line when detailed");
  }
  const concise = COMPARISON_SECTION.words(data, text("en"), "concise");
  assert.ok(concise[0].includes("24 verified as corrected"), concise[0]);
  assert.ok(!concise.some((l) => l.includes(`(${EARLIER}/A1)`)), "concise leaves out the verified corrections");
  assert.deepEqual(COMPARISON_SECTION.words({ ok: false, code: "EARLIER_NOT_FOUND", id: EARLIER }, text("en"), "concise"), [`The earlier review ${EARLIER} does not exist in this workspace, so nothing was compared.`]);
});

test("a missing earlier report is refused by the loader, the command line and the route", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-compare-"));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-compare-ws-"));
  try {
    const loaded = loadReviewComparison({ home, workspaceId: "ws_missing", workspacePath: ws, earlier: { kind: "run", id: EARLIER }, later: { kind: "run", id: LATER } });
    assert.deepEqual(loaded, { ok: false, code: "EARLIER_NOT_FOUND", id: EARLIER });
    assert.deepEqual(parseReviewName(home, "ws_missing", `run:${LATER}`), { kind: "run", id: LATER });
    assert.equal(parseReviewName(home, "ws_missing", "not-a-review"), null);

    const cli = spawnSync(process.execPath, [MAIN, "semantic", "compare", EARLIER, LATER, "--cwd", ws, "--json"], { encoding: "utf8", env: { ...process.env, JGATES_HOME: home, JGATES_LOCALE: "en" } });
    const out = JSON.parse(cli.stdout);
    assert.notEqual(cli.status, 0);
    assert.equal(out.code, "EARLIER_NOT_FOUND");
    assert.ok(out.fix.includes("jgates semantic history"), out.fix);
    const bad = spawnSync(process.execPath, [MAIN, "semantic", "compare", "nope", LATER, "--cwd", ws, "--json"], { encoding: "utf8", env: { ...process.env, JGATES_HOME: home, JGATES_LOCALE: "en" } });
    assert.equal(JSON.parse(bad.stdout).code, "BAD_REVIEW");

    const route = compareRoutes.find((r) => r.method === "GET" && r.path === "/api/semantic/compare");
    assert.ok(route, "the route exists");
    assert.throws(
      () => route.handler({ query: { earlier: EARLIER, later: LATER }, server: { home, workspace: { id: "ws_missing", path: ws } } }),
      (error) => error.status === 404 && error.code === "EARLIER_NOT_FOUND",
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
