import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { SEMANTIC_MASCOTS, SEMANTIC_STAGE_MASCOTS, SEMANTIC_MASCOT_GROUPS, countSemanticPhases, mascotForStage, projectSemanticMascots } from "../dist/core/semantic-mascots/index.js";
import { INVESTIGATION_MODULE } from "../dist/core/semantic-executor/index.js";
import { SEMANTIC_MODULES } from "../dist/core/semantic-modules/index.js";
import { createReportText } from "../dist/core/semantic/report-text.js";
import { headlineOf } from "../dist/core/semantic/final-report.js";

// Every stage of every built-in Semantic module is listed under exactly one mascot, by its full id, and has a name in
// both locales: a stage added to a module without a mascot or a name fails here. An id nobody listed belongs to no
// mascot: no phase is guessed from its name.

const catalog = (locale) => JSON.parse(fs.readFileSync(new URL(`../src/i18n/semantic-report.${locale}.json`, import.meta.url), "utf8"));
const LOCALES = { en: catalog("en"), "pt-BR": catalog("pt-BR") };
const textFor = (words) => createReportText({
  t: (key) => words[key] ?? key,
  tOr: (key, fallback) => words[key] ?? fallback,
});

/**
 * Every built-in module with its stages, by `<module id>/<stage id>` (the form a run's stages carry): the modules of the
 * registry and the executor's own bounded investigation.
 */
const moduleStages = () => [...SEMANTIC_MODULES.map((entry) => entry.create()), INVESTIGATION_MODULE].flatMap((module) =>
  module.stages.map((s) => ({ module: module.id, stage: s, id: `${module.id}/${s.id}` })),
);

test("every stage of every registered module is listed under one mascot and named in en and pt-BR", () => {
  const all = moduleStages();
  assert.ok(all.length >= 30, `the registry has its modules (${all.length} stages)`);
  assert.ok(all.some((s) => s.module === "investigation"), "the executor's bounded investigation is a built-in module");
  const ids = [...all.map((s) => s.id), "semantic-context", "semantic-review"];
  for (const id of ids) {
    assert.ok(Object.hasOwn(SEMANTIC_STAGE_MASCOTS, id), `${id}: listed under a mascot`);
    for (const [locale, words] of Object.entries(LOCALES)) {
      const name = textFor(words).stageLabel(id);
      const base = id.slice(id.lastIndexOf("/") + 1);
      assert.notEqual(name, base, `${id}: has a name in ${locale}`);
      assert.ok(name.trim().length > 0, `${id}: a name that is not empty in ${locale}`);
    }
  }
  // The full id decides, and it gives one of the six mascots.
  for (const id of ids) {
    assert.equal(mascotForStage(id), SEMANTIC_STAGE_MASCOTS[id], id);
    assert.ok(SEMANTIC_MASCOTS.includes(mascotForStage(id)), `${id}: a mascot of the six`);
  }
  // Exactly one mascot shows each stage: a run with every known stage puts each id under one mascot, and none is left out.
  const snap = projectSemanticMascots({ stages: ids.map((id) => ({ id, state: "completed" })) });
  for (const id of ids) {
    const owners = snap.mascots.filter((m) => m.stages.some((s) => s.id === id)).map((m) => m.mascot);
    assert.deepEqual(owners, [SEMANTIC_STAGE_MASCOTS[id]], `${id}: shown under exactly one mascot`);
  }
  assert.equal(snap.mascots.flatMap((m) => m.stages).length, ids.length);
  // Nothing is listed that no module has: a renamed or removed stage leaves no stale entry.
  const known = new Set(ids);
  assert.deepEqual(Object.keys(SEMANTIC_STAGE_MASCOTS).filter((k) => !known.has(k)), []);
  // A module stage is never on a host phase: the host writes the records and the report.
  for (const { id } of all) assert.equal(SEMANTIC_MASCOT_GROUPS[SEMANTIC_STAGE_MASCOTS[id]].host, false, id);
});

test("the plan's table: two methods that call a stage triage are told apart by the module", () => {
  const expected = {
    "differential-review/triage": "atlas", "differential-review/analysis": "trace", "differential-review/challenge": "verdict",
    "variant-analysis/root-cause": "atlas", "variant-analysis/sweep": "trace", "variant-analysis/triage": "verdict",
    "general-review/evidence-planning": "atlas", "general-review/hunting": "trace", "general-review/coverage-pass": "trace", "general-review/challenge": "verdict",
    "cross-component/boundary-map": "atlas", "cross-component/chain-hunt": "trace", "cross-component/chain-challenge": "verdict",
    "property-reasoning/invariants": "trace", "property-reasoning/falsify": "verdict",
    "post-patch-validation/reproducer": "trace", "post-patch-validation/assessment": "verdict",
    "confirm-by-reproduction/reproducer": "trace", "confirm-by-reproduction/assessment": "verdict",
    "insecure-defaults/recon": "atlas", "insecure-defaults/sweep": "trace", "insecure-defaults/verify": "seal",
    "supply-chain-assessment/interpret": "trace", "supply-chain-assessment/verify": "seal",
    "asvs-review/requirement-review": "trace", "asvs-review/requirement-validation": "verdict",
    "dependency-deployment/deployment-trace": "trace", "dependency-deployment/deployment-verification": "seal",
  };
  for (const [id, mascot] of Object.entries(expected)) assert.equal(mascotForStage(id), mascot, id);
  // Each module names its own triage.
  for (const words of Object.values(LOCALES)) {
    const { stageLabel } = textFor(words);
    assert.notEqual(stageLabel("differential-review/triage"), stageLabel("variant-analysis/triage"));
  }
});

const completed = (module) => {
  const stages = moduleStages().filter((s) => s.module === module);
  return [{ id: "semantic-context", state: "completed", required: true }, ...stages.map((s) => ({ id: s.id, state: "completed", required: true }))];
};
const states = (snap) => Object.fromEntries(snap.mascots.map((m) => [m.mascot, m.state]));
const applies = (snap) => Object.fromEntries(snap.mascots.map((m) => [m.mascot, m.applies]));

test("an id no mascot lists belongs to none: no phase is guessed from its name, and the host phases do not read done", () => {
  // Ids whose names suggest a phase (a triage, a mapping, a verification, a summary), a listed stage without its
  // module, and a listed stage name under another module.
  for (const id of ["unlisted-module/candidate-triage", "unlisted-module/scope-mapping", "other/fresh-verify", "other/final-summary", "hunting", "triage", "variant-analysis/analysis"]) {
    assert.equal(mascotForStage(id), null, id);
  }
  const snap = projectSemanticMascots({ stages: [...completed("general-review"), { id: "unlisted-module/report", state: "completed" }] });
  assert.ok(snap.mascots.every((m) => m.stages.every((s) => s.id !== "unlisted-module/report")), "shown under no mascot");
  assert.deepEqual(states(snap), { atlas: "done", trace: "done", verdict: "done", fit: "incomplete", seal: "incomplete", folio: "incomplete" });
});

test("a completed differential review shows Atlas, Trace and Verdict done; verification is not part of it", () => {
  const snap = projectSemanticMascots({ stages: completed("differential-review") });
  assert.deepEqual(states(snap), { atlas: "done", trace: "done", verdict: "done", fit: "done", seal: "incomplete", folio: "done" });
  assert.deepEqual(applies(snap), { atlas: true, trace: true, verdict: true, fit: true, seal: false, folio: true });
  const owned = Object.fromEntries(snap.mascots.map((m) => [m.mascot, m.stages.map((s) => s.id)]));
  assert.deepEqual(owned.atlas, ["semantic-context", "differential-review/triage"]);
  assert.deepEqual(owned.trace, ["differential-review/analysis", "differential-review/coverage-pass"]);
  assert.deepEqual(owned.verdict, ["differential-review/challenge"]);
});

test("a completed general review: verification does not apply and is not counted as incomplete", () => {
  const general = projectSemanticMascots({ stages: completed("general-review") });
  const seal = general.mascots.find((m) => m.mascot === "seal");
  assert.equal(seal.applies, false);
  assert.deepEqual(seal.stages, []);
  for (const m of general.mascots.filter((x) => x.mascot !== "seal")) assert.equal(m.state, "done", m.mascot);

  // Over a queue of a general review and a security audit, verification is counted over the audit only.
  const audit = projectSemanticMascots({ stages: completed("security-audit") });
  const totals = Object.fromEntries(countSemanticPhases([general, audit]).map((c) => [c.mascot, c]));
  assert.deepEqual(totals.seal, { mascot: "seal", state: "done", applies: true, done: 1, total: 1, missing: 0 });
  assert.deepEqual(totals.trace, { mascot: "trace", state: "done", applies: true, done: 2, total: 2, missing: 0 });
  // A general review alone: the phase is not part of the method at all.
  const alone = countSemanticPhases([general]).find((c) => c.mascot === "seal");
  assert.equal(alone.applies, false);
  assert.equal(alone.total, 0);
  // A review whose snapshot did not come may have the phase: it stays in the count as unknown.
  const unknown = countSemanticPhases([general, null]).find((c) => c.mascot === "seal");
  assert.deepEqual(unknown, { mascot: "seal", state: "unknown", applies: true, done: 0, total: 1, missing: 1 });
});

test("a phase applies while the run goes, and a cancelled or skipped run keeps its precedence", () => {
  const stages = completed("general-review").map((s, i) => (i === 0 ? s : { ...s, state: "pending" }));
  const running = projectSemanticMascots({ running: true, stages });
  assert.equal(running.mascots.find((m) => m.mascot === "seal").state, "waiting");
  assert.ok(running.mascots.every((m) => m.applies));
  const cancelled = projectSemanticMascots({ cancelled: true, stages: completed("general-review") });
  assert.equal(cancelled.mascots.find((m) => m.mascot === "seal").state, "cancelled");
  assert.ok(cancelled.mascots.every((m) => m.applies));
  const skipped = projectSemanticMascots({ skipped: true, stages: completed("general-review") });
  assert.ok(skipped.mascots.every((m) => m.state === "skipped" && m.applies));
  // A failed stage still makes its mascot failed; the phase the method lacks still does not apply.
  const failed = projectSemanticMascots({ stages: completed("general-review").map((s) => (s.id === "general-review/challenge" ? { ...s, state: "invalid" } : s)) });
  assert.equal(failed.mascots.find((m) => m.mascot === "verdict").state, "failed");
  assert.equal(failed.mascots.find((m) => m.mascot === "seal").applies, false);
});

test("the budget headline resolves the exhausted stage with its module", () => {
  const headline = (module, stage) => headlineOf({
    decision: "incomplete",
    investigation: { module: { id: module }, stages: [{ id: stage, state: "budget-exhausted" }], candidates: [], coverage: { notExamined: 0 } },
    explanation: { kind: "budget", dimension: "calls", stage, pending: 0 },
    source: null,
    unresolved: 0,
  });
  // The differential triage explores (Atlas): no source left unread, so nothing reads as unfinished confirmation.
  assert.equal(headline("differential-review", "triage"), null);
  // The variant triage validates (Verdict): the confirmation work is what the budget stopped.
  assert.equal(headline("variant-analysis", "triage")?.phase, "confirmation");
  assert.equal(headline("dependency-deployment", "deployment-verification")?.phase, "confirmation");
  assert.equal(headline("dependency-deployment", "deployment-trace"), null);
});
