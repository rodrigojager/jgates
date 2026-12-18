// The records an independent verification settled (the Seal phase): each candidate whose decided record a fresh
// context verified, demoted or disputed, with its reason and evidence as the run recorded them. Built from the
// candidates' recorded verification; nothing is stored.
//
// A section imports nothing at run time but types and pure helpers: the interface bundles the registry for the words of the copy.
import type { EvidenceContext, EvidenceSection, OccurrenceRef } from "../types.js";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export type VerificationOutcome = "verified" | "demoted" | "disputed";
const OUTCOMES: readonly VerificationOutcome[] = ["verified", "demoted", "disputed"];

export interface VerifiedRecord {
  ref: OccurrenceRef;
  runId: string;
  candidateId: string;
  /** The candidate's title, scrubbed. */
  title: string;
  outcome: VerificationOutcome;
  /** The confirmation the verification settled on. */
  confirmation: string;
  stage: string;
  /** The verifier's reason, scrubbed. */
  reason: string;
  evidence: Array<{ path: string; line: number | null; note: string }>;
}

export interface VerifiedData {
  records: VerifiedRecord[];
  counts: Record<VerificationOutcome, number>;
}

/** The value a finding card shows: how the verification settled its record. */
export interface VerifiedRow {
  outcome: VerificationOutcome;
  confirmation: string;
}

function build(ctx: EvidenceContext): VerifiedData | null {
  const records: VerifiedRecord[] = [];
  for (const run of ctx.runs) {
    for (const c of list(ctx.investigationOf(run.runId)?.candidates).filter(isRec)) {
      const v = isRec(c.verification) ? c.verification : null;
      if (!v || typeof c.id !== "string" || !OUTCOMES.includes(v.outcome as VerificationOutcome)) continue;
      records.push({
        ref: `${run.runId}/${c.id}`,
        runId: run.runId,
        candidateId: c.id,
        title: ctx.scrub(typeof c.title === "string" ? c.title : ""),
        outcome: v.outcome as VerificationOutcome,
        confirmation: typeof v.confirmation === "string" ? v.confirmation : "needs-validation",
        stage: typeof v.stage === "string" ? v.stage : "",
        reason: ctx.scrub(typeof v.reason === "string" ? v.reason : ""),
        evidence: list(v.evidence)
          .filter(isRec)
          .filter((e) => typeof e.path === "string")
          .map((e) => ({ path: String(e.path), line: typeof e.line === "number" ? e.line : null, note: ctx.scrub(typeof e.note === "string" ? e.note : "") })),
      });
    }
  }
  if (records.length === 0) return null;
  const counts: Record<VerificationOutcome, number> = { verified: 0, demoted: 0, disputed: 0 };
  for (const r of records) counts[r.outcome] += 1;
  return { records, counts };
}

export const VERIFIED_SECTION: EvidenceSection<VerifiedData> = {
  id: "verified",
  phase: "seal",
  order: 500,
  primary: true,
  build,
  facts: (data) => [{ mascot: "seal", key: "semev_verified_records", count: data.counts.verified, of: data.records.length }],
  words(data, text, detail) {
    const lines = [text.t("semev_verified_summary", { verified: data.counts.verified, demoted: data.counts.demoted, disputed: data.counts.disputed, total: data.records.length })];
    if (detail === "concise") return lines;
    for (const r of data.records) {
      lines.push(`- ${text.data(r.title)} (${r.candidateId}): ${text.t(`semev_verified_outcome_${r.outcome}`)}${r.reason ? ` ${text.data(r.reason)}` : ""}`);
      for (const e of r.evidence) lines.push(`  - ${text.data(e.line === null ? e.path : `${e.path}:${e.line}`)}${e.note ? ` ${text.data(e.note)}` : ""}`);
    }
    return lines;
  },
  rows: (data) => Object.fromEntries(data.records.map((r): [OccurrenceRef, VerifiedRow] => [r.ref, { outcome: r.outcome, confirmation: r.confirmation }])),
};
