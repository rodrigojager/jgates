// What the repository expects of the change (Atlas): the repository summary a Contributor review read before it
// started (core/semantic-contributor/repository-summary.ts), as the run kept it, and the expectations each finding
// cites (details.expectations). Every text came from the repository: it is masked already and is shown as inert data.
//
// The rules (decided here):
//   summary   the first run of the report that kept one (the runs of a queue read the same base).
//   cited     the ids a finding's details.expectations names that exist in the summary; an unknown id is dropped.
//   none      a summary without expectations says that no contract could be established.
// A Contributor review without a summary file, and an ordinary review, have nothing for the section.
//
// A section imports nothing at run time but types and pure helpers: the interface bundles the registry.
import { REPOSITORY_SUMMARY_FILE } from "../../semantic-contributor/sources.js";
import type { Expectation, RepositorySummary } from "../../semantic-contributor/repository-summary.js";
import type { EvidenceContext, EvidenceSection, OccurrenceRef, SectionText } from "../types.js";

export interface ExpectationsData {
  summary: RepositorySummary;
  /** By expectation id: the findings that cite it. */
  citedBy: Record<string, OccurrenceRef[]>;
}

/** What a finding card shows: the expectations it cites. */
export type ExpectationsRow = Array<Pick<Expectation, "id" | "kind" | "text" | "source">>;

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The summary a run kept, when it has the shape this build writes; null otherwise. */
function summaryOf(value: unknown): RepositorySummary | null {
  if (!isRec(value) || value.schemaVersion !== 1) return null;
  const lists = ["expectations", "sources", "conflicts", "selfChanges", "ignored", "omitted"] as const;
  if (!lists.every((k) => Array.isArray(value[k]))) return null;
  return value as unknown as RepositorySummary;
}

export function expectationsOf(ctx: EvidenceContext): ExpectationsData | null {
  let summary: RepositorySummary | null = null;
  for (const run of ctx.runs) {
    summary = summaryOf(ctx.readEvidence(run.runId, REPOSITORY_SUMMARY_FILE));
    if (summary) break;
  }
  if (!summary) return null;
  const ids = new Set(summary.expectations.map((e) => e.id));
  const citedBy: Record<string, OccurrenceRef[]> = {};
  for (const o of ctx.occurrences) {
    const cited = o.details.expectations;
    if (!Array.isArray(cited)) continue;
    for (const id of new Set(cited.filter((x): x is string => typeof x === "string" && ids.has(x)))) (citedBy[id] ??= []).push(o.ref);
  }
  return { summary, citedBy };
}

/** The catalog keys of the words a summary uses. */
export const kindKey = (kind: string): string => `semev_expectations_kind_${kind.replace(/-/g, "_")}`;
export const stateKey = (state: string): string => `semev_expectations_state_${state}`;
export const ignoredKey = (kind: string): string => `semev_expectations_ignored_${kind.replace(/-/g, "_")}`;
export const aboutKey = (about: string): string => `semev_expectations_about_${about.replace(/-/g, "_")}`;

const where = (e: Pick<Expectation, "source">): string => `${e.source.path}${e.source.line !== null ? `:${e.source.line}` : ""}${e.source.key ? ` (${e.source.key})` : ""}`;

function words(data: ExpectationsData, text: SectionText, detail: "concise" | "detailed"): string[] {
  const s = data.summary;
  const lines: string[] = [];
  if (s.expectations.length === 0) lines.push(text.t("semev_expectations_none"));
  else lines.push(text.t("semev_expectations_counts", { expectations: s.expectations.length, sources: s.sources.length, conflicts: s.conflicts.length }));
  lines.push(text.t("semev_expectations_base_governs"));
  if (s.selfChanges.length > 0) lines.push(text.t("semev_expectations_self_changes", { count: s.selfChanges.length }));
  if (s.ignored.length > 0) lines.push(text.t("semev_expectations_ignored_count", { count: s.ignored.length }));
  if (s.omitted.length > 0) lines.push(text.t("semev_expectations_omitted_count", { count: s.omitted.length }));
  for (const c of s.conflicts) lines.push(`- ${text.t("semev_expectations_conflict_line", { about: text.tOr(aboutKey(c.about), c.about), between: c.between.join(", ") })}`);
  const listed = detail === "detailed" ? s.expectations : s.expectations.filter((e) => (data.citedBy[e.id]?.length ?? 0) > 0);
  for (const e of listed) {
    lines.push(`- ${e.id} [${text.t(kindKey(e.kind))}] ${text.data(e.text)} · ${text.data(where(e))}${data.citedBy[e.id]?.length ? ` · ${text.t("semev_expectations_cited", { refs: (data.citedBy[e.id] ?? []).join(", ") })}` : ""}`);
  }
  if (detail === "detailed") {
    for (const c of s.selfChanges) lines.push(`- ${text.t("semev_expectations_self_change_line", { path: text.data(c.path) })}`);
    for (const i of s.ignored) lines.push(`- ${text.t("semev_expectations_ignored_line", { path: text.data(i.path), line: i.line, kind: text.tOr(ignoredKey(i.kind), i.kind) })}`);
    for (const src of s.sources.filter((x) => x.state !== "read")) lines.push(`- ${text.t("semev_expectations_source_line", { path: text.data(src.path), state: text.t(stateKey(src.state)) })}`);
  }
  return lines;
}

export const EXPECTATIONS_SECTION: EvidenceSection<ExpectationsData> = {
  id: "expectations",
  phase: "atlas",
  order: 90,
  build: expectationsOf,
  facts: (data) => [{ mascot: "atlas", key: "semev_expectations_fact", count: data.summary.expectations.length }],
  words,
  rows(data) {
    const byId = new Map(data.summary.expectations.map((e) => [e.id, e]));
    const out: Record<OccurrenceRef, ExpectationsRow> = {};
    for (const [id, refs] of Object.entries(data.citedBy)) {
      const e = byId.get(id);
      if (!e) continue;
      for (const ref of refs) (out[ref] ??= []).push({ id: e.id, kind: e.kind, text: e.text, source: e.source });
    }
    return out;
  },
};
