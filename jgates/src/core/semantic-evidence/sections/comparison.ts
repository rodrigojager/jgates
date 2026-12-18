// The comparison of this review with an earlier one (Folio): built only when the evidence is asked with `compare`, from
// the comparison the context builds once (core/semantic-evidence/compare.ts). What became of each prior occurrence,
// where each new one comes from, and why the two reviews are or are not comparable, with the same outcome and reason
// codes the screen, the terminal and the exports word.
//
// A section imports nothing at run time but types and pure helpers: the interface bundles the registry for the words of the copy.
import type { ComparisonLoad, CurrentEntry, CurrentOutcome, PriorEntry, PriorOutcome, ReviewComparison, ReviewFacts } from "../compare.js";
import type { EvidenceContext, EvidenceSection, OccurrenceRef, SectionText } from "../types.js";

export type ComparisonData = ComparisonLoad;

/** What a finding card of the later review shows: what became of the prior occurrence it matches, or its origin. */
export type ComparisonRow = { kind: "prior"; earlier: OccurrenceRef; outcome: PriorOutcome; reason: string } | { kind: "current"; outcome: CurrentOutcome; reason: string };

const PRIOR_ORDER: readonly PriorOutcome[] = ["verified-correction", "partially-improved", "persistent", "withdrawn", "insufficient-reassessment"];
const CURRENT_ORDER: readonly CurrentOutcome[] = ["introduced-by-repair", "existing-newly-found", "origin-unknown"];

/** The catalog key that words an outcome. */
export const comparisonOutcomeKey = (outcome: PriorOutcome | CurrentOutcome): string => `semev_comparison_outcome_${outcome.replace(/-/g, "_")}`;
/** The catalog key that words a reason code. */
export const comparisonReasonKey = (code: string): string => `semev_comparison_reason_${code.toLowerCase()}`;

const where = (e: { path: string; line: number | null }): string => (e.line !== null ? `${e.path}:${e.line}` : e.path);

/** One review on one line: its runs, revision and local state, base, methods, scope, options and coverage. */
function factsLine(label: string, f: ReviewFacts, text: SectionText): string {
  return `- ${text.t("semev_comparison_facts_line", {
    side: text.t(label),
    runs: f.runs.join(", "),
    revision: f.revision ? f.revision.slice(0, 12) : "-",
    state: text.t(f.dirty === true ? "semev_comparison_state_dirty" : f.dirty === false ? "semev_comparison_state_clean" : "semev_comparison_state_unknown"),
    base: f.base ? text.data(f.base) : "-",
    methods: f.methods.join(", ") || "-",
    scope: f.scope.mode ?? "-",
    subjects: f.scope.subjects,
    options: f.options.map((o) => `${o.id}=${o.value}`).join(", ") || "-",
    examined: f.coverage.examined,
    total: f.coverage.subjects,
    complete: text.t(f.coverage.complete ? "semev_comparison_complete" : "semev_comparison_incomplete"),
  })}`;
}

function priorLine(e: PriorEntry, text: SectionText): string {
  return `- ${text.t("semev_comparison_prior_line", {
    outcome: text.t(comparisonOutcomeKey(e.outcome)),
    title: text.data(e.title),
    ref: e.ref,
    where: text.data(where(e)),
    reason: text.t(comparisonReasonKey(e.reason)),
  })}${e.matched ? ` ${text.t("semev_comparison_matched", { ref: e.matched })}` : ""}${e.evidence ? ` [${text.data(e.evidence)}]` : ""}`;
}

function currentLine(e: CurrentEntry, text: SectionText): string {
  return `- ${text.t("semev_comparison_current_line", {
    outcome: text.t(comparisonOutcomeKey(e.outcome)),
    title: text.data(e.title),
    ref: e.ref,
    where: text.data(where(e)),
    reason: text.t(comparisonReasonKey(e.reason)),
  })}`;
}

/** The whole comparison as lines: facts of both reviews, comparability, then each occurrence (all of them when detailed). */
export function comparisonWords(c: ReviewComparison, text: SectionText, detail: "concise" | "detailed"): string[] {
  const lines = [
    text.t("semev_comparison_summary", {
      verified: c.totals.prior["verified-correction"],
      prior: c.totals.priorCount,
      persistent: c.totals.prior.persistent + c.totals.prior["partially-improved"],
      insufficient: c.totals.prior["insufficient-reassessment"],
      withdrawn: c.totals.prior.withdrawn,
      introduced: c.totals.current["introduced-by-repair"],
      existing: c.totals.current["existing-newly-found"],
      unknown: c.totals.current["origin-unknown"],
    }),
    factsLine("semev_comparison_earlier", c.earlier, text),
    factsLine("semev_comparison_later", c.later, text),
    c.comparable.ok
      ? text.t("semev_comparison_comparable", { reasons: c.comparable.reasons.map((r) => text.t(comparisonReasonKey(r))).join("; ") || "-" })
      : text.t("semev_comparison_not_comparable", { reasons: c.comparable.reasons.map((r) => text.t(comparisonReasonKey(r))).join("; ") }),
  ];
  // Concise: every occurrence that needs the reader (not fixed, or new); detailed: every one.
  const prior = detail === "detailed" ? c.prior : c.prior.filter((e) => e.outcome !== "verified-correction");
  for (const outcome of PRIOR_ORDER) for (const e of prior.filter((x) => x.outcome === outcome)) lines.push(priorLine(e, text));
  for (const outcome of CURRENT_ORDER) for (const e of c.current.filter((x) => x.outcome === outcome)) lines.push(currentLine(e, text));
  for (const a of c.ambiguous) lines.push(`- ${text.t("semev_comparison_ambiguous_line", { earlier: a.earlier.join(", "), later: a.later.join(", ") })}`);
  return lines;
}

function build(ctx: EvidenceContext): ComparisonData | null {
  // Only when a comparison was asked for; the comparison builds both reviews without one of their own.
  return ctx.compareWith ? ctx.comparison() : null;
}

export const COMPARISON_SECTION: EvidenceSection<ComparisonData> = {
  id: "comparison",
  phase: "folio",
  order: 900,
  build,
  facts(data) {
    if (!data.ok) return [];
    const t = data.comparison.totals;
    return [
      { mascot: "folio", key: "semev_comparison_fact_verified", count: t.prior["verified-correction"], of: t.priorCount },
      { mascot: "folio", key: "semev_comparison_fact_new", count: t.currentCount },
    ];
  },
  words(data, text, detail) {
    if (!data.ok) return [text.t(data.code === "EARLIER_NOT_FOUND" ? "semev_comparison_earlier_missing" : "semev_comparison_later_missing", { id: data.id })];
    return comparisonWords(data.comparison, text, detail);
  },
  rows(data) {
    if (!data.ok) return {};
    const out: Record<OccurrenceRef, ComparisonRow> = {};
    for (const e of data.comparison.prior) if (e.matched) out[e.matched] = { kind: "prior", earlier: e.ref, outcome: e.outcome, reason: e.reason };
    for (const e of data.comparison.current) out[e.ref] = { kind: "current", outcome: e.outcome, reason: e.reason };
    return out;
  },
};
