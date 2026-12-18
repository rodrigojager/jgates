// The contribution assessment (Folio, shown directly under the verdict as its own labeled block): what a Contributor
// review found about the change it was asked about, apart from the governing result. It is advisory: it never changes
// the verdict, the decision, the exit code, a waiver or the policy, and an unassessed part is never called approved.
//
// The rules (decided here):
//   base, head     the ends the review's scope resolved: the base ref and commit, the target commit and whether local
//                  changes were laid over it.
//   related        a finding the change introduced, worsened or made reachable (its attribution, sections/attribution.ts).
//   unattributed   a finding not attributed to the change: inherited, only moved, or undecided.
//   optional       a preference: a suggestion or a nit with no defect demonstrated, which the contribution does not need.
//   notRun         what this standalone assessment did not run: the project's own checks always, the Quality checks
//                  when no Quality run was attached, and the context the limits kept out when there was some.
// A rejected candidate is no finding. Nothing here reads the repository: every fact comes from the runs' records.
//
// A section imports nothing at run time but types and pure helpers: the interface bundles the registry.
import { assessmentOf, CONTRIBUTION_LIST_OF } from "../../semantic-contributor/mode.js";
import { attributionsOf } from "./attribution.js";
import type { SemanticRunView } from "../../semantic/store.js";
import type { EvidenceContext, EvidenceSection, Occurrence, OccurrenceRef, SectionText } from "../types.js";

export type ContributionNotRun = "project-checks" | "quality-checks" | "recommended-context";
export type ContributionNotRunReason = "standalone" | "no-quality-run" | "outside-limits";

export interface ContributionData {
  base: { ref: string; commit: string };
  head: { commit: string; dirty: boolean };
  related: OccurrenceRef[];
  unattributed: OccurrenceRef[];
  optional: OccurrenceRef[];
  notRun: { what: ContributionNotRun; reason: ContributionNotRunReason }[];
}

/** What a finding card shows: where the finding stands in the contribution assessment. */
export type ContributionRow = "related" | "unattributed" | "optional";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const valueAt = (v: unknown, ...keys: string[]): unknown => keys.reduce<unknown>((o, k) => (isRec(o) ? o[k] : undefined), v);

/** The assessment a run was made with: its result's effective options, else its plan's. */
function runAssessment(run: SemanticRunView): string {
  const fromResult = run.result?.semanticRun?.effectiveOptions;
  return assessmentOf(Array.isArray(fromResult) ? fromResult : (list(run.plan?.effectiveOptions) as Array<{ id?: unknown; value?: unknown }>));
}

/** Where each finding stands; null when the review is ordinary. */
export function contributionOf(ctx: EvidenceContext): ContributionData | null {
  const runs = ctx.runs.filter((r) => runAssessment(r) === "contributor");
  if (runs.length === 0) return null;
  const first = valueAt(runs[0]!.plan, "scope", "resolution");
  const resolved = valueAt(first, "spec", "resolved");
  const base = { ref: str(valueAt(resolved, "base", "ref")), commit: str(valueAt(resolved, "base", "commit")) };
  const dirty = list(valueAt(resolved, "dirtyInputs")).length > 0 || list(valueAt(first, "target", "overlay")).length > 0;
  const head = { commit: str(valueAt(resolved, "target", "commit")) || str(valueAt(first, "target", "commit")), dirty };

  let kept = 0;
  let quality = false;
  for (const run of runs) {
    const resolution = valueAt(run.plan, "scope", "resolution");
    kept += list(valueAt(resolution, "impact", "recommendedExpansion")).length;
    if (str(valueAt(run.plan, "quality")) !== "" || isRec(run.result?.semanticRun?.quality)) quality = true;
  }

  const ids = new Set(runs.map((r) => r.runId));
  const related: OccurrenceRef[] = [];
  const unattributed: OccurrenceRef[] = [];
  const optional: OccurrenceRef[] = [];
  // Each finding's list follows its attribution (sections/attribution.ts).
  const attributed = attributionsOf(ctx);
  const lists = { related, unattributed, optional };
  const findings = ctx.occurrences.filter((o: Occurrence) => ids.has(o.runId) && o.status !== "rejected");
  for (const o of findings) {
    const a = attributed.get(o.ref);
    lists[a ? CONTRIBUTION_LIST_OF[a.attribution] : "unattributed"].push(o.ref);
  }

  const notRun: ContributionData["notRun"] = [{ what: "project-checks", reason: "standalone" }];
  if (!quality) notRun.push({ what: "quality-checks", reason: "no-quality-run" });
  if (kept > 0) notRun.push({ what: "recommended-context", reason: "outside-limits" });
  return { base, head, related, unattributed, optional, notRun };
}

/** The catalog keys of what was not run and why. */
export const notRunKey = (what: ContributionNotRun): string => `semev_contribution_notrun_${what.replace(/-/g, "_")}`;
export const notRunReasonKey = (reason: ContributionNotRunReason): string => `semev_contribution_reason_${reason.replace(/-/g, "_")}`;

function words(data: ContributionData, text: SectionText, detail: "concise" | "detailed"): string[] {
  const short = (commit: string): string => (commit ? commit.slice(0, 12) : "-");
  const lines = [
    text.t("semev_contribution_advisory"),
    text.t("semev_contribution_ends", { base: text.data(data.base.ref || "-"), baseCommit: short(data.base.commit), head: short(data.head.commit) }),
    ...(data.head.dirty ? [text.t("semev_contribution_dirty")] : []),
    text.t("semev_contribution_counts", { related: data.related.length, unattributed: data.unattributed.length, optional: data.optional.length }),
  ];
  if (detail === "detailed") {
    if (data.related.length > 0) lines.push(text.t("semev_contribution_related_list", { refs: data.related.join(", ") }));
    if (data.unattributed.length > 0) lines.push(text.t("semev_contribution_unattributed_list", { refs: data.unattributed.join(", ") }));
    if (data.optional.length > 0) lines.push(text.t("semev_contribution_optional_list", { refs: data.optional.join(", ") }));
  }
  for (const n of data.notRun) lines.push(`- ${text.t("semev_contribution_notrun_line", { what: text.t(notRunKey(n.what)), reason: text.t(notRunReasonKey(n.reason)) })}`);
  return lines;
}

export const CONTRIBUTION_SECTION: EvidenceSection<ContributionData> = {
  id: "contribution",
  phase: "folio",
  order: 0,
  build: contributionOf,
  facts: (data) => [{ mascot: "folio", key: "semev_contribution_fact", count: data.related.length, of: data.related.length + data.unattributed.length + data.optional.length }],
  words,
  rows(data) {
    const out: Record<OccurrenceRef, ContributionRow> = {};
    for (const ref of data.related) out[ref] = "related";
    for (const ref of data.unattributed) out[ref] = "unattributed";
    for (const ref of data.optional) out[ref] = "optional";
    return out;
  },
};
