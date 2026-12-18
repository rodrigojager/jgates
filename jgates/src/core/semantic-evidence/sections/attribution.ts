// The attribution of each finding (the Verdict phase): what the change under review did to it, apart from its
// severity, with the location facts it was checked against always beside it, and the Quality comparison of an attached
// Quality run read the same way. The rules are core/semantic-contributor/attribution.ts; this section gathers what they
// read from the runs' records:
//   location facts   the line facts the general review recorded for its change (applicability.reviewChanges.subjects),
//                    checked against the claimed path of the challenge
//   claim            the challenge's answer to the question `attribution` (details.verdict.behavior.attribution)
//   attempts         the test attempts of the proposals about the finding, on the base and on the target tree
//   Quality          the comparison against the base of each Quality run attached to a run of the report, with the base
//                    run's measurements and the plan's thresholds; a measured worsening is advisory and the Quality
//                    verdict stays as it is
// A duplicate (a second occurrence with one match key) keeps its own attribution and names the first; it is counted
// once. A serious inherited finding stays listed and prominent. A rejected candidate is no finding. A review that
// judges no change against a base, with no Quality comparison attached, has nothing here.
//
// A section imports nothing at run time but types and pure helpers: the interface bundles the registry.
import {
  ATTRIBUTIONS,
  adverseDelta,
  attemptOutcomes,
  attributionClaimOf,
  attributionOf,
  locationFacts,
  qualityAttribution,
  type Attribution,
  type AttributionChanges,
  type FindingAttribution,
  type LocationFacts,
  type QualityAttribution,
} from "../../semantic-contributor/attribution.js";
import type { FindingSeverity } from "../../semantic-executor/types.js";
import type { SemanticRunView } from "../../semantic/store.js";
import type { EvidenceContext, EvidenceSection, Occurrence, OccurrenceRef, SectionText } from "../types.js";

export interface AttributionFinding extends FindingAttribution {
  ref: OccurrenceRef;
  runId: string;
  candidateId: string;
  /** Scrubbed model text. */
  title: string;
  severity: FindingSeverity;
  path: string;
  line: number | null;
  /** What the host knows of where it sits; null without a base or without line facts. */
  location: LocationFacts | null;
  /** The first occurrence of the report with the same match key; null when this is the first. */
  duplicateOf: OccurrenceRef | null;
}

export interface AttributionQualityEntry extends QualityAttribution {
  ruleId: string;
  /** Scrubbed tool text. */
  message: string;
}

export interface AttributionQuality {
  runId: string;
  /** The Quality run's own decision, unchanged by any attribution. */
  decision: string | null;
  entries: AttributionQualityEntry[];
}

export interface AttributionData {
  findings: AttributionFinding[];
  quality: AttributionQuality[];
  /** Findings (duplicates counted once) and Quality entries by attribution. */
  counts: Record<Attribution, number>;
  /** Of those, how many behavior demonstrated. */
  demonstrated: number;
  total: number;
  /** Blocking or important findings inherited from the base: kept apart and prominent. */
  inheritedSerious: OccurrenceRef[];
}

/** What a finding card shows: its attribution beside the location facts. */
export type AttributionRow = Pick<AttributionFinding, "attribution" | "basis" | "facts" | "missing" | "location" | "duplicateOf">;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const valueAt = (v: unknown, ...keys: string[]): unknown => keys.reduce<unknown>((o, k) => (isRec(o) ? o[k] : undefined), v);

const SERIOUS: ReadonlySet<FindingSeverity> = new Set(["blocking", "important"]);

/** Whether a run judged a change against a base, and that base's commit. */
function scopeOf(run: SemanticRunView): { incremental: boolean; baseCommit: string } {
  const resolution = valueAt(run.plan, "scope", "resolution");
  return { incremental: str(valueAt(resolution, "mode")) === "incremental", baseCommit: str(valueAt(resolution, "spec", "resolved", "base", "commit")) };
}

/** The line facts a run's general review recorded for its change; null when it recorded none. */
function changesOf(ctx: EvidenceContext, runId: string): AttributionChanges | null {
  const record = valueAt(ctx.investigationOf(runId), "applicability", "reviewChanges");
  if (!isRec(record) || !Array.isArray(record.subjects)) return null;
  const changes = record.subjects.filter(isRec).map((s) => ({
    path: str(s.path),
    change: str(s.change),
    ...(str(s.previous_path) ? { previous_path: str(s.previous_path) } : {}),
    added_lines: str(s.added_lines),
    changed_functions: list(s.changed_functions).filter((f): f is string => typeof f === "string"),
    callers: list(s.callers).filter(isRec).map((c) => ({ name: str(c.name), path: str(c.path), line: typeof c.line === "number" ? c.line : 0 })),
  }));
  return { changes, removedFiles: list(record.removedFiles).filter((f): f is string => typeof f === "string") };
}

/** The attribution of every finding of the report (rejected candidates aside), by ref, in the report's order. */
export function attributionsOf(ctx: EvidenceContext): Map<OccurrenceRef, AttributionFinding> {
  const out = new Map<OccurrenceRef, AttributionFinding>();
  const runs = new Map(ctx.runs.map((r) => [r.runId, r]));
  const firstOf = new Map<string, OccurrenceRef>();
  for (const o of ctx.occurrences as Occurrence[]) {
    if (o.status === "rejected") continue;
    const run = runs.get(o.runId);
    const scope = run ? scopeOf(run) : { incremental: false, baseCommit: "" };
    const claim = attributionClaimOf(o.details);
    const changes = scope.incremental ? changesOf(ctx, o.runId) : null;
    const location = locationFacts({ path: o.path, line: o.line }, changes, claim?.path ?? []);
    const attempts = ctx.runs.flatMap((r) => {
      const read = ctx.proposalsOf(r.runId);
      if (read.state !== "ok") return [];
      return read.proposals.filter((p) => p.origin.occurrence === o.ref).flatMap((p) => attemptOutcomes(p, ctx.attemptsOf(r.runId, p), scope.baseCommit || null));
    });
    const judged = attributionOf(o, location, claim, attempts);
    // Without line facts on a scope that has its base, what is missing is the facts, not the base.
    const missing = location === null && judged.missing === "base" && scope.incremental && scope.baseCommit !== "" ? "change-lines" : judged.missing;
    const first = firstOf.get(o.matchKey);
    if (first === undefined) firstOf.set(o.matchKey, o.ref);
    out.set(o.ref, {
      ...judged,
      facts: judged.facts.map((f) => ctx.scrub(f)),
      missing,
      ref: o.ref,
      runId: o.runId,
      candidateId: o.candidateId,
      title: ctx.scrub(o.title),
      severity: o.severity,
      path: o.path,
      line: o.line,
      location: location ? { ...location, callersChanged: location.callersChanged.map((c) => ctx.scrub(c)) } : null,
      duplicateOf: first ?? null,
    });
  }
  return out;
}

/** The Quality comparison of each Quality run attached to a run of the report, read as attributions. */
function attributionQuality(ctx: EvidenceContext): AttributionQuality[] {
  const seen = new Set<string>();
  const out: AttributionQuality[] = [];
  for (const run of ctx.runs) {
    const id = str(valueAt(run.result?.semanticRun, "quality", "runId"));
    if (id === "" || seen.has(id)) continue;
    seen.add(id);
    const q = ctx.qualityOf?.(id) ?? null;
    if (!q) continue;
    const entries = qualityAttribution(q.result, { base: q.base, thresholds: q.thresholds }).map((e): AttributionQualityEntry => {
      const f = q.result.findings.find((x, i) => (x.fingerprint ?? x.nativeFingerprint ?? `${x.stageId}:${x.ruleId}:${i}`) === e.findingId);
      return { ...e, ruleId: f?.ruleId ?? "", message: ctx.scrub(f?.message ?? "") };
    });
    if (entries.length > 0) out.push({ runId: id, decision: q.result.decision ?? null, entries });
  }
  return out;
}

function build(ctx: EvidenceContext): AttributionData | null {
  const anyChange = ctx.runs.some((r) => scopeOf(r).incremental);
  const quality = attributionQuality(ctx);
  const findings = anyChange ? [...attributionsOf(ctx).values()] : [];
  if (findings.length === 0 && quality.length === 0) return null;
  const counts = Object.fromEntries(ATTRIBUTIONS.map((a) => [a, 0])) as Record<Attribution, number>;
  let demonstrated = 0;
  let total = 0;
  const tally = (a: Attribution, basis: string): void => {
    counts[a] += 1;
    total += 1;
    if (basis === "demonstrated") demonstrated += 1;
  };
  for (const f of findings) if (f.duplicateOf === null) tally(f.attribution, f.basis);
  for (const q of quality) for (const e of q.entries) tally(e.attribution, e.basis);
  const inheritedSerious = findings.filter((f) => f.duplicateOf === null && f.attribution === "inherited" && SERIOUS.has(f.severity)).map((f) => f.ref);
  return { findings, quality, counts, demonstrated, total, inheritedSerious };
}

/** The catalog keys of an attribution, a basis, a supporting fact and a missing piece of evidence. */
export const attributionKey = (a: Attribution): string => `semev_attribution_label_${a.replace(/-/g, "_")}`;
export const attributionBasisKey = (b: string): string => `semev_attribution_basis_${b}`;
/** "code:detail" split at the first colon (a detail may hold one). */
export function splitCode(value: string): { code: string; detail: string } {
  const i = value.indexOf(":");
  return i < 0 ? { code: value, detail: "" } : { code: value.slice(0, i), detail: value.slice(i + 1) };
}
export const attributionFactKey = (code: string): string => `semev_attribution_because_${code.replace(/-/g, "_")}`;
export const attributionMissingKey = (code: string): string => `semev_attribution_missing_${code.replace(/-/g, "_")}`;

/** One coded value worded: the catalog phrase with its detail as escaped data. */
const coded = (value: string, key: (code: string) => string, text: SectionText): string => {
  const { code, detail } = splitCode(value);
  // A claim and a contradiction carry an attribution: worded by the catalog, never shown as its id.
  const named = (code === "claim" || code === "contradiction") && (ATTRIBUTIONS as readonly string[]).includes(detail);
  return text.t(key(code), { detail: named ? text.t(attributionKey(detail as Attribution)) : text.data(detail) });
};

/** The location facts on one line. */
function locationWords(l: LocationFacts | null, text: SectionText): string {
  if (l === null) return text.t("semev_attribution_location_unknown");
  const yes = (b: boolean): string => text.t(b ? "semev_attribution_yes" : "semev_attribution_no");
  return text.t("semev_attribution_location", {
    lines: yes(l.inChangedLines),
    file: yes(l.fileChanged),
    renamed: yes(l.fileRenamed),
    callers: l.callersChanged.length > 0 ? l.callersChanged.map((c) => text.data(c)).join(", ") : text.t("semev_attribution_none"),
  });
}

function words(data: AttributionData, text: SectionText, detail: "concise" | "detailed"): string[] {
  const out = [text.t("semev_attribution_summary", { demonstrated: data.demonstrated, total: data.total })];
  const counted = ATTRIBUTIONS.filter((a) => data.counts[a] > 0).map((a) => `${text.t(attributionKey(a))} ${data.counts[a]}`);
  if (counted.length > 0) out.push(counted.join(", "));
  if (data.inheritedSerious.length > 0) out.push(text.t("semev_attribution_inherited_serious", { refs: data.inheritedSerious.join(", ") }));
  for (const f of data.findings) {
    const head = text.t("semev_attribution_line", {
      title: text.data(f.title),
      ref: f.ref,
      attribution: text.t(attributionKey(f.attribution)),
      basis: text.t(attributionBasisKey(f.basis)),
    });
    out.push(`- ${head}${f.duplicateOf ? ` ${text.t("semev_attribution_duplicate", { ref: f.duplicateOf })}` : ""}`);
    out.push(`  - ${locationWords(f.location, text)}`);
    if (f.missing) out.push(`  - ${text.t("semev_attribution_missing", { what: coded(f.missing, attributionMissingKey, text) })}`);
    if (detail === "detailed") for (const fact of f.facts) out.push(`  - ${coded(fact, attributionFactKey, text)}`);
  }
  for (const q of data.quality) {
    out.push(text.t("semev_attribution_quality", { runId: q.runId }));
    for (const e of q.entries) {
      out.push(`- ${text.t("semev_attribution_quality_line", { message: text.data(e.message), stage: text.data(e.stageId), attribution: text.t(attributionKey(e.attribution)), basis: text.t(attributionBasisKey(e.basis)) })}`);
      if (e.values) out.push(`  - ${text.t("semev_attribution_values", { base: e.values.base, head: e.values.head, threshold: e.values.threshold, unit: e.values.unit, delta: adverseDelta(e.values) })}`);
      if (e.missing) out.push(`  - ${text.t("semev_attribution_missing", { what: coded(e.missing, attributionMissingKey, text) })}`);
    }
    if (q.entries.some((e) => e.attribution === "worsened")) out.push(text.t("semev_attribution_advisory"));
  }
  return out;
}

export const ATTRIBUTION_SECTION: EvidenceSection<AttributionData> = {
  id: "attribution",
  phase: "verdict",
  order: 310,
  build,
  facts: (data) => [{ mascot: "verdict", key: "semev_attribution_fact", count: data.demonstrated, of: data.total }],
  words,
  rows: (data) =>
    Object.fromEntries(
      data.findings.map((f): [OccurrenceRef, AttributionRow] => [f.ref, { attribution: f.attribution, basis: f.basis, facts: f.facts, missing: f.missing, location: f.location, duplicateOf: f.duplicateOf }]),
    ),
};
