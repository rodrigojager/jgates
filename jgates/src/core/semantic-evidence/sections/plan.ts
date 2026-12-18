// What the general review's planning stated about behavior (the Atlas phase): each guarantee with the source of its
// expectation (an explicit contract, a test or the reviewer's inference) and any ambiguity it recorded, the failure
// classes selected for it and the meaningful omissions, what hunting found for it, and the challenges of the candidates
// that name it, each under its own candidate. A question that was asked and left unanswered or malformed is shown as a
// gap: it never made the review incomplete, so the reader sees what the review did not state. Built from each run's
// evidence/general-review/behavior.json; nothing is stored.
//
// A section imports nothing at run time but types and pure helpers: the interface bundles the registry for the words of the copy.
import type { ChallengeOutcome, GuaranteeSource, HuntResult } from "../../semantic-modules/general-review/questions/guarantee.js";
import type { FailureClass, OmissionKind } from "../../semantic-modules/general-review/questions/classes.js";
import type { EvidenceContext, EvidenceSection, OccurrenceRef } from "../types.js";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

const BEHAVIOR = "general-review/behavior.json";
const SOURCES: readonly string[] = ["contract", "test", "inference"];
const HUNT: readonly string[] = ["clean", "issue", "missing-evidence"];
const CHALLENGE: readonly string[] = ["violated", "upheld", "uncertain"];
const KINDS: readonly string[] = ["not-relevant", "unsupported", "not-examined"];
const CLASSES: readonly string[] = ["inputs-outputs", "identity-lifetime", "concurrency-ordering", "completion-recovery", "retry-duplication", "authority-trust", "entry-points", "compatibility-evolution", "delivery-evidence"];

export interface PlanRef {
  path: string;
  line: number | null;
}

export interface PlanChallenge {
  ref: OccurrenceRef;
  candidateId: string;
  /** The candidate's title, scrubbed (empty when the occurrence is not found). */
  title: string;
  outcome: ChallengeOutcome;
  reason: string;
}

export interface PlanGuaranteeView {
  key: string;
  actor: string;
  trigger: string;
  priorState: string;
  transition: string;
  outcome: string;
  forbidden: string;
  source: GuaranteeSource;
  sourceRef: PlanRef | null;
  /** What the source leaves ambiguous; null when it admits one reading. */
  uncertainty: string | null;
  counterexample: string;
  refutedBy: string;
  hunt: { result: HuntResult; note: string; ref: PlanRef | null } | null;
  selected: Array<{ class: FailureClass; reason: string }>;
  omitted: Array<{ class: FailureClass; reason: string; kind: OmissionKind }>;
  /** The candidates of hunting that name this guarantee. */
  candidates: OccurrenceRef[];
  challenges: PlanChallenge[];
}

/** A question the review asked and has no usable answer for. */
export interface PlanGap {
  stage: "plan" | "hunt" | "challenge";
  question: string;
  /** The candidate of a challenge context. */
  candidateId: string | null;
  state: "omitted" | "dropped";
  problem: string | null;
}

export interface PlanRunView {
  runId: string;
  guarantees: PlanGuaranteeView[];
  gaps: PlanGap[];
}

export interface PlanData {
  runs: PlanRunView[];
  counts: { guarantees: number; uncertain: number; selected: number; notRelevant: number; unsupported: number; notExamined: number; challenged: number; gaps: number };
}

/** What a finding card shows: the guarantee its candidate names and how its challenge judged it. */
export interface PlanRow {
  guaranteeKey: string;
  transition: string;
  source: GuaranteeSource;
  challenge: ChallengeOutcome | null;
}

function refOf(v: unknown): PlanRef | null {
  if (!isRec(v) || typeof v.path !== "string") return null;
  return { path: v.path, line: typeof v.line === "number" ? v.line : null };
}

/** The answered value of one question of a stage record (null when it was not answered). */
function answered(record: unknown, question: string): Rec | null {
  const r = isRec(record) ? record[question] : null;
  return isRec(r) && r.state === "answered" && isRec(r.value) ? r.value : null;
}

function gapsOf(record: unknown, stage: PlanGap["stage"], candidateId: string | null, scrub: (s: string) => string): PlanGap[] {
  if (!isRec(record)) return [];
  const out: PlanGap[] = [];
  for (const [question, r] of Object.entries(record)) {
    if (!isRec(r) || (r.state !== "omitted" && r.state !== "dropped")) continue;
    out.push({ stage, question, candidateId, state: r.state, problem: r.state === "dropped" ? scrub(text(r.problem)) : null });
  }
  return out;
}

function runView(ctx: EvidenceContext, runId: string, doc: Rec): PlanRunView {
  const s = ctx.scrub;
  const guarantees: PlanGuaranteeView[] = [];
  for (const g of list(answered(doc.plan, "guarantee")?.guarantees).filter(isRec)) {
    const key = text(g.key);
    if (key === "" || !SOURCES.includes(text(g.source))) continue;
    const uncertainty = s(text(g.uncertainty));
    guarantees.push({
      key,
      actor: s(text(g.actor)),
      trigger: s(text(g.trigger)),
      priorState: s(text(g.prior_state)),
      transition: s(text(g.transition)),
      outcome: s(text(g.outcome)),
      forbidden: s(text(g.forbidden)),
      source: text(g.source) as GuaranteeSource,
      sourceRef: refOf(g.source_ref),
      uncertainty: uncertainty === "" ? null : uncertainty,
      counterexample: s(text(g.counterexample)),
      refutedBy: s(text(g.refuted_by)),
      hunt: null,
      selected: [],
      omitted: [],
      candidates: [],
      challenges: [],
    });
  }
  const byKey = new Map(guarantees.map((g) => [g.key, g]));
  for (const sel of list(answered(doc.plan, "classes")?.selections).filter(isRec)) {
    const g = byKey.get(text(sel.guarantee_key));
    if (!g) continue;
    for (const c of list(sel.selected).filter(isRec)) if (CLASSES.includes(text(c.class))) g.selected.push({ class: text(c.class) as FailureClass, reason: s(text(c.reason)) });
    for (const c of list(sel.omitted).filter(isRec)) {
      if (CLASSES.includes(text(c.class)) && KINDS.includes(text(c.kind))) g.omitted.push({ class: text(c.class) as FailureClass, reason: s(text(c.reason)), kind: text(c.kind) as OmissionKind });
    }
  }
  for (const r of list(answered(doc.hunt, "guarantee")?.results).filter(isRec)) {
    const g = byKey.get(text(r.guarantee_key));
    if (g && HUNT.includes(text(r.result))) g.hunt = { result: text(r.result) as HuntResult, note: s(text(r.note)), ref: refOf(r.ref) };
  }
  const occurrences = ctx.occurrences.filter((o) => o.runId === runId);
  for (const o of occurrences) {
    const g = byKey.get(text(o.details.guarantee_key));
    if (g) g.candidates.push(o.ref);
  }
  const gaps: PlanGap[] = [...gapsOf(doc.plan, "plan", null, s), ...gapsOf(doc.hunt, "hunt", null, s)];
  const challenge = isRec(doc.challenge) ? doc.challenge : {};
  for (const [candidateId, record] of Object.entries(challenge)) {
    const occurrence = occurrences.find((o) => o.candidateId === candidateId);
    const value = answered(record, "guarantee");
    const g = value ? byKey.get(text(value.guarantee_key)) : undefined;
    if (value && g && CHALLENGE.includes(text(value.outcome))) {
      g.challenges.push({ ref: `${runId}/${candidateId}`, candidateId, title: s(occurrence?.title ?? ""), outcome: text(value.outcome) as ChallengeOutcome, reason: s(text(value.reason)) });
    }
    // A challenge that had no guarantee to judge leaves the question out by design; only a gap where one was named counts.
    const named = typeof occurrence?.details.guarantee_key === "string";
    gaps.push(...gapsOf(record, "challenge", candidateId, s).filter((gap) => gap.state === "dropped" || named));
  }
  return { runId, guarantees, gaps };
}

function build(ctx: EvidenceContext): PlanData | null {
  const runs: PlanRunView[] = [];
  for (const run of ctx.runs) {
    const doc = ctx.readEvidence(run.runId, BEHAVIOR);
    if (!isRec(doc) || doc.kind !== "semantic-general-review-behavior") continue;
    runs.push(runView(ctx, run.runId, doc));
  }
  if (runs.length === 0) return null;
  const all = runs.flatMap((r) => r.guarantees);
  const omitted = all.flatMap((g) => g.omitted);
  return {
    runs,
    counts: {
      guarantees: all.length,
      uncertain: all.filter((g) => g.uncertainty !== null).length,
      selected: all.reduce((n, g) => n + g.selected.length, 0),
      notRelevant: omitted.filter((o) => o.kind === "not-relevant").length,
      unsupported: omitted.filter((o) => o.kind === "unsupported").length,
      notExamined: omitted.filter((o) => o.kind === "not-examined").length,
      challenged: all.reduce((n, g) => n + g.challenges.length, 0),
      gaps: runs.reduce((n, r) => n + r.gaps.length, 0),
    },
  };
}

const at = (ref: PlanRef): string => (ref.line === null ? ref.path : `${ref.path}:${ref.line}`);

export const PLAN_SECTION: EvidenceSection<PlanData> = {
  id: "plan",
  phase: "atlas",
  order: 100,
  primary: true,
  build,
  facts: (data) => [
    { mascot: "atlas", key: "semev_plan_guarantees", count: data.counts.guarantees },
    { mascot: "atlas", key: "semev_plan_classes", count: data.counts.selected },
  ],
  words(data, t, detail) {
    const c = data.counts;
    const lines = [t.t("semev_plan_summary", { guarantees: c.guarantees, uncertain: c.uncertain, selected: c.selected, unsupported: c.unsupported, notExamined: c.notExamined, challenged: c.challenged })];
    if (c.gaps > 0) lines.push(t.t("semev_plan_gaps", { count: c.gaps }));
    if (detail === "concise") return lines;
    for (const run of data.runs) {
      for (const g of run.guarantees) {
        lines.push(`- ${t.data(g.key)}: ${t.data(g.transition)} (${t.t(`semev_plan_source_${g.source}`)}${g.sourceRef ? ` ${t.data(at(g.sourceRef))}` : ""})`);
        lines.push(`  - ${t.t("semev_plan_outcome")} ${t.data(g.outcome)}; ${t.t("semev_plan_forbidden")} ${t.data(g.forbidden)}`);
        if (g.uncertainty) lines.push(`  - ${t.t("semev_plan_uncertain")} ${t.data(g.uncertainty)}`);
        lines.push(`  - ${t.t("semev_plan_counterexample")} ${t.data(g.counterexample)}`);
        for (const s of g.selected) lines.push(`  - ${t.t("semev_plan_selected")} ${t.t(`semev_plan_class_${s.class.replace(/-/g, "_")}`)}: ${t.data(s.reason)}`);
        for (const o of g.omitted) lines.push(`  - ${t.t(`semev_plan_kind_${o.kind.replace(/-/g, "_")}`)} ${t.t(`semev_plan_class_${o.class.replace(/-/g, "_")}`)}: ${t.data(o.reason)}`);
        if (g.hunt) lines.push(`  - ${t.t(`semev_plan_hunt_${g.hunt.result.replace(/-/g, "_")}`)} ${t.data(g.hunt.note)}`);
        for (const ch of g.challenges) lines.push(`  - ${t.t("semev_plan_challenge", { candidate: ch.candidateId })} ${t.t(`semev_plan_challenge_${ch.outcome}`)}: ${t.data(ch.reason)}`);
      }
      for (const gap of run.gaps) {
        lines.push(`- ${t.t(`semev_plan_gap_${gap.state}`, { question: gap.question, stage: t.t(`semev_plan_stage_${gap.stage}`) })}${gap.candidateId ? ` (${gap.candidateId})` : ""}${gap.problem ? ` ${t.data(gap.problem)}` : ""}`);
      }
    }
    return lines;
  },
  rows(data) {
    const out: Record<OccurrenceRef, PlanRow> = {};
    for (const run of data.runs) {
      for (const g of run.guarantees) {
        for (const ref of g.candidates) out[ref] = { guaranteeKey: g.key, transition: g.transition, source: g.source, challenge: g.challenges.find((c) => c.ref === ref)?.outcome ?? null };
      }
    }
    return out;
  },
};
