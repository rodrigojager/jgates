// The invariants property reasoning stated (the Trace phase), with the operation sequences they range over: for each
// sequence its property, initial state, actors and ordered steps with their checkpoints, the expected invariant, the
// smallest known counterexample (observed or inferred, and minimal only when the answer showed it), the valid
// neighbouring sequence, the source of the guarantee and the replay seed and barriers. An invariant whose sequence was
// over the bounds or malformed is shown as unknown with its reason. What these entries show is how the method argued from
// the code, not that a sequence was run. Built from each run's evidence/property-reasoning/invariants.json; nothing is
// stored.
//
// A section imports nothing at run time but types and pure helpers: the interface bundles the registry for the words of the copy.
import type { CandidateStatus } from "../../semantic-executor/types.js";
import type { SequenceProperty, SequenceSource } from "../../semantic-modules/property/sequences.js";
import type { EvidenceContext, EvidenceSection, OccurrenceRef } from "../types.js";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const numbers = (v: unknown): number[] => list(v).filter((n): n is number => typeof n === "number" && Number.isInteger(n));

const INVARIANTS = "property-reasoning/invariants.json";
const PROPERTIES: readonly string[] = ["exclusivity", "idempotence", "freshness", "isolation", "recoverability", "persistence", "conservation", "ordering", "compatibility"];
const SOURCES: readonly string[] = ["contract", "test", "inference"];
const STATUSES: readonly string[] = ["holds", "violated", "unknown"];

export type PropertyStatus = "holds" | "violated" | "unknown";

export interface PropertySequenceView {
  property: SequenceProperty;
  initialState: string;
  actors: string[];
  steps: Array<{ actor: string; action: string; checkpoint: string | null }>;
  expected: string;
  counterexample: { steps: number[]; violation: string; kind: "observed" | "inferred"; minimal: boolean } | null;
  neighbour: number[];
  source: SequenceSource;
  replay: { seed: string | null; barriers: string[] };
}

export interface PropertyInvariantView {
  id: string;
  kind: string;
  statement: string;
  domain: string;
  status: PropertyStatus;
  target: { path: string; line: number | null };
  sequence: PropertySequenceView | null;
  /** Why the invariant is unknown whatever its answer claimed (a sequence over the bounds or malformed); null otherwise. */
  unknownReason: string | null;
  /** The finding of a violated invariant, and its status now. */
  candidate: OccurrenceRef | null;
  candidateStatus: CandidateStatus | null;
  /** The proposed test, "<runId>/<proposalId>"; null without one. */
  proposal: string | null;
}

export interface PropertiesRunView {
  runId: string;
  invariants: PropertyInvariantView[];
}

export interface PropertiesData {
  runs: PropertiesRunView[];
  counts: { stated: number; sequences: number; holds: number; violated: number; unknown: number; rejected: number; minimal: number };
}

/** What a finding card shows: the invariant its candidate comes from and, for a sequence, its counterexample. */
export interface PropertiesRow {
  invariantId: string;
  property: SequenceProperty | null;
  statement: string;
  steps: number[] | null;
  kind: "observed" | "inferred" | null;
  minimal: boolean;
}

function sequenceOf(v: unknown, s: (t: string) => string): PropertySequenceView | null {
  if (!isRec(v) || !PROPERTIES.includes(text(v.property)) || !SOURCES.includes(text(v.source))) return null;
  const ce = isRec(v.counterexample) ? v.counterexample : null;
  const neighbour = isRec(v.valid_neighbour) ? numbers(v.valid_neighbour.steps) : [];
  const replay = isRec(v.replay) ? v.replay : {};
  return {
    property: text(v.property) as SequenceProperty,
    initialState: s(text(v.initial_state)),
    actors: list(v.actors).map((a) => s(text(a))),
    steps: list(v.steps)
      .filter(isRec)
      .map((st) => ({ actor: s(text(st.actor)), action: s(text(st.action)), checkpoint: typeof st.checkpoint === "string" ? st.checkpoint : null })),
    expected: s(text(v.expected)),
    counterexample: ce && (ce.kind === "observed" || ce.kind === "inferred") ? { steps: numbers(ce.steps), violation: s(text(ce.violation)), kind: ce.kind, minimal: ce.minimal === true } : null,
    neighbour,
    source: text(v.source) as SequenceSource,
    replay: { seed: typeof replay.seed === "string" ? s(replay.seed) : null, barriers: list(replay.barriers).map((b) => s(text(b))).filter((b) => b !== "") },
  };
}

function runView(ctx: EvidenceContext, runId: string, doc: Rec): PropertiesRunView {
  const s = ctx.scrub;
  const invariants: PropertyInvariantView[] = [];
  for (const i of list(doc.invariants).filter(isRec)) {
    const id = text(i.id);
    const target = isRec(i.target) && typeof i.target.path === "string" ? { path: i.target.path, line: typeof i.target.line === "number" ? i.target.line : null } : null;
    if (id === "" || !target || !STATUSES.includes(text(i.status))) continue;
    const candidateId = typeof i.candidate === "string" ? i.candidate : null;
    const ref = candidateId ? `${runId}/${candidateId}` : null;
    const occurrence = ref ? ctx.occurrences.find((o) => o.ref === ref) : undefined;
    const proposal = isRec(i.test) && typeof i.test.proposal === "string" ? `${runId}/${i.test.proposal}` : null;
    invariants.push({
      id,
      kind: text(i.kind),
      statement: s(text(i.statement)),
      domain: s(text(i.domain)),
      status: text(i.status) as PropertyStatus,
      target,
      sequence: sequenceOf(i.sequence, s),
      unknownReason: typeof i.unknown_reason === "string" ? s(i.unknown_reason) : null,
      candidate: ref,
      candidateStatus: occurrence?.status ?? (typeof i.candidateStatus === "string" ? (i.candidateStatus as CandidateStatus) : null),
      proposal,
    });
  }
  return { runId, invariants };
}

function build(ctx: EvidenceContext): PropertiesData | null {
  const runs: PropertiesRunView[] = [];
  for (const run of ctx.runs) {
    const doc = ctx.readEvidence(run.runId, INVARIANTS);
    if (!isRec(doc) || doc.kind !== "semantic-property-reasoning") continue;
    runs.push(runView(ctx, run.runId, doc));
  }
  if (runs.length === 0) return null;
  const all = runs.flatMap((r) => r.invariants);
  return {
    runs,
    counts: {
      stated: all.length,
      sequences: all.filter((i) => i.sequence !== null).length,
      holds: all.filter((i) => i.status === "holds").length,
      violated: all.filter((i) => i.status === "violated").length,
      unknown: all.filter((i) => i.status === "unknown").length,
      rejected: all.filter((i) => i.unknownReason !== null).length,
      minimal: all.filter((i) => i.sequence?.counterexample?.minimal === true).length,
    },
  };
}

const at = (ref: { path: string; line: number | null }): string => (ref.line === null ? ref.path : `${ref.path}:${ref.line}`);
const stepList = (selection: number[]): string => selection.join(", ");

export const PROPERTIES_SECTION: EvidenceSection<PropertiesData> = {
  id: "properties",
  phase: "trace",
  order: 250,
  build,
  facts: (data) => [{ mascot: "trace", key: "semev_properties_stated", count: data.counts.stated }],
  words(data, t, detail) {
    const c = data.counts;
    const lines = [t.t("semev_properties_summary", { stated: c.stated, sequences: c.sequences, holds: c.holds, violated: c.violated, unknown: c.unknown })];
    if (c.rejected > 0) lines.push(t.t("semev_properties_rejected", { count: c.rejected }));
    if (detail === "concise") return lines;
    for (const run of data.runs) {
      for (const i of run.invariants) {
        const head = i.sequence ? `${t.t(`semev_properties_property_${i.sequence.property}`)} · ` : "";
        lines.push(`- ${t.data(i.id)}: ${head}${t.t(`semev_properties_status_${i.status}`)} · ${t.data(i.statement)} (${t.data(at(i.target))})`);
        if (i.unknownReason) lines.push(`  - ${t.t("semev_properties_unknown_reason")} ${t.data(i.unknownReason)}`);
        const seq = i.sequence;
        if (!seq) continue;
        lines.push(`  - ${t.t("semev_properties_initial")} ${t.data(seq.initialState)}; ${t.t("semev_properties_actors")} ${t.data(seq.actors.join(", "))}`);
        seq.steps.forEach((st, k) => lines.push(`  - ${k + 1}. ${t.data(st.actor)}: ${t.data(st.action)}${st.checkpoint ? ` (${t.data(st.checkpoint)})` : ""}`));
        lines.push(`  - ${t.t("semev_properties_expected")} ${t.data(seq.expected)} (${t.t(`semev_properties_source_${seq.source}`)})`);
        if (seq.counterexample) {
          lines.push(`  - ${t.t(seq.counterexample.minimal ? "semev_properties_counterexample_minimal" : "semev_properties_counterexample", { steps: stepList(seq.counterexample.steps) })} ${t.t(`semev_properties_kind_${seq.counterexample.kind}`)}: ${t.data(seq.counterexample.violation)}`);
        }
        lines.push(`  - ${t.t("semev_properties_neighbour", { steps: stepList(seq.neighbour) })}`);
        if (seq.replay.seed !== null || seq.replay.barriers.length > 0) lines.push(`  - ${t.t("semev_properties_replay")} ${t.data([seq.replay.seed ?? "", ...seq.replay.barriers].filter(Boolean).join("; "))}`);
      }
    }
    return lines;
  },
  rows(data) {
    const out: Record<OccurrenceRef, PropertiesRow> = {};
    for (const run of data.runs) {
      for (const i of run.invariants) {
        if (!i.candidate) continue;
        const ce = i.sequence?.counterexample ?? null;
        out[i.candidate] = { invariantId: i.id, property: i.sequence?.property ?? null, statement: i.statement, steps: ce?.steps ?? null, kind: ce?.kind ?? null, minimal: ce?.minimal === true };
      }
    }
    return out;
  },
};
