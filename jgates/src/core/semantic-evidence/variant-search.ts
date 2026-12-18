// How the search for variants of one finding went, read from the runs of the report: the variant-analysis method ran
// with it as a seed ("ran"), the general review's hunt swept its nearby siblings ("swept"), the hunt suggested the
// variant-analysis method and the report did not select it ("not-selected"), the method was selected but its budget
// left the finding unsearched ("over-budget"), or nothing called for a search ("not-needed"). Nothing is
// stored; the answer is derived on every request.
import type { EvidenceContext, Occurrence } from "./types.js";

export type VariantSearchState = "ran" | "swept" | "not-selected" | "over-budget" | "not-needed";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const VARIANT_METHOD = "variant-analysis";
const BEHAVIOR = "general-review/behavior.json";
const SWEEP_STAGE = "sweep";

/** The variants entry the hunt of the occurrence's run recorded for it (null when there is none). */
export function variantEntryOf(occurrence: Occurrence, ctx: EvidenceContext): Rec | null {
  const doc = ctx.readEvidence(occurrence.runId, BEHAVIOR);
  const record = isRec(doc) && isRec(doc.hunt) ? doc.hunt.variants : null;
  if (!isRec(record) || record.state !== "answered" || !isRec(record.value)) return null;
  for (const e of list(record.value.entries)) {
    if (!isRec(e)) continue;
    if (e.candidateId === occurrence.candidateId) return e;
    const c = isRec(e.candidate) ? e.candidate : null;
    if (e.candidateId === undefined && c && c.path === occurrence.path && c.line === occurrence.line && c.title === occurrence.title) return e;
  }
  return null;
}

/** Whether a variant-analysis run took this occurrence (or its root cause) as a seed, and whether its sweep finished. */
function seededRun(occurrence: Occurrence, ctx: EvidenceContext, runId: string): "ran" | "over-budget" | null {
  const inv = ctx.investigationOf(runId);
  const record = inv && isRec(inv.applicability) ? inv.applicability : null;
  const key = typeof occurrence.details.root_cause_key === "string" ? occurrence.details.root_cause_key : null;
  const seeded = list(record?.seeds).some((s) => {
    if (!isRec(s)) return false;
    const src = isRec(s.source) ? s.source : {};
    return (src.runId === occurrence.runId && src.candidateId === occurrence.candidateId) || (key !== null && s.key === key);
  });
  if (!seeded) return null;
  const sweep = list(inv?.stages).find((s) => isRec(s) && s.id === SWEEP_STAGE);
  if (isRec(sweep) && sweep.state === "completed") return "ran";
  const budget = inv && isRec(inv.budget) ? inv.budget : null;
  return (isRec(sweep) && sweep.state === "budget-exhausted") || isRec(budget?.exhausted) ? "over-budget" : "ran";
}

export function variantSearchOf(occurrence: Occurrence, ctx: EvidenceContext): VariantSearchState {
  const variantRuns = ctx.runs.filter((r) => r.methods[0] === VARIANT_METHOD).map((r) => r.runId);
  for (const runId of variantRuns) {
    const state = seededRun(occurrence, ctx, runId);
    if (state) return state;
  }
  const entry = variantEntryOf(occurrence, ctx);
  if (!entry) return "not-needed";
  if (entry.search === "suggest-variant-analysis") {
    if (variantRuns.length === 0) return "not-selected";
    // Selected, but no run of it took this finding: over budget when its budget stopped it; otherwise the hunt's sweep
    // is the search that was made.
    const stopped = variantRuns.some((runId) => {
      const budget = ctx.investigationOf(runId)?.budget;
      return isRec(budget) && isRec(budget.exhausted);
    });
    if (stopped) return "over-budget";
  }
  return "swept";
}
