// The repair brief of each finding (the Folio phase): what the person or the agent fixing the code needs, joined from
// what the review recorded and from nothing else. The concise brief gives the stable id, the impact, the method, the
// location, the broken guarantee, the failure condition, the expected and the observed (or inferred) behavior, the
// evidence level and the next verification; the detailed brief adds the evidence references, the likely cause with its
// certainty, the nearby variants, the linked tests, the behavior to preserve, the negative controls, the recovery and the
// acceptance criteria. Both are the same projection: the detail only decides how much of it is worded.
//
// The brief invents nothing. A field the review recorded no source for is null (an empty list for a list) and is worded
// "unknown", so a method that records no guarantee, no controls and no cause shows each of them as unknown. Every text
// came from the repository or from a model: it is scrubbed here and escaped by the words, which the copy places inside
// the data markers, apart from its instructions.
//
// Where each field comes from:
//   guarantee         the guarantee of evidence/general-review/behavior.json the candidate names (`guarantee_key`):
//                     its actor and transition
//   failureCondition  the failing trigger of the challenge's controls, else the guarantee's counterexample
//   expected          the failing expectation of the controls, else the guarantee's outcome
//   observed          the actual behavior of the controls, with how the challenge knows it
//   basis             basisOf (the Verdict phase)
//   nextVerification  the guarantee's counterexample: the concrete run that would show the defect
//   evidence          what the validation and the verification cited, the guarantee's source, the basis links
//   cause             a root cause the method recorded, else the causal precondition of the hunt's variants, else the
//                     reason of the validation; stated when the review confirmed the finding, otherwise uncertain
//   variants          the siblings the hunt's variants answer swept for it
//   tests             the regression proposals of the report's runs about it
//   preserve          the valid neighbour, the boundary and the unaffected operation of the controls
//   controls          what the guarantee forbids and the guarantee's refutation
//   recovery          the recovery case of the controls
//   acceptance        the guarantee's outcome, then each linked test's assertion and control cases
//
// A section imports nothing at run time but types and pure helpers: the interface bundles the registry for the words.
import type { FindingSeverity } from "../../semantic-executor/types.js";
import { controlsOf } from "../controls.js";
import { variantEntryOf } from "../variant-search.js";
import type { EvidenceContext, EvidenceDetail, EvidenceSection, Occurrence, OccurrenceRef, SectionText } from "../types.js";
import { locationText } from "../../semantic/report-text.js";
import { basisKey, basisOf, basisSeverityKey, type EvidenceBasis } from "./basis.js";

export interface RepairBrief {
  ref: OccurrenceRef;
  /** The stable id of the finding across reviews (its match key). */
  id: string;
  impact: FindingSeverity;
  method: string;
  /** path:line, scrubbed. */
  location: string;
  guarantee: string | null;
  failureCondition: string | null;
  expected: string | null;
  observed: { text: string; kind: "observed" | "inferred" } | null;
  basis: EvidenceBasis[];
  nextVerification: string | null;
  detail: {
    evidence: string[];
    cause: { text: string; certainty: "stated" | "uncertain" } | null;
    variants: string[];
    tests: string[];
    preserve: string[];
    controls: string[];
    recovery: string | null;
    acceptance: string[];
  };
}

export interface BriefData {
  briefs: RepairBrief[];
  /** Briefs that name the guarantee their finding breaks. */
  known: number;
}

/** The value a finding card shows: the brief of the finding. */
export type BriefRow = RepairBrief;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
/** Text, or null when there is none. */
const some = (v: unknown): string | null => (text(v) === "" ? null : text(v));
const at = (path: string, line: unknown): string => locationText({ path, line: typeof line === "number" ? line : null });
const unique = (items: Array<string | null>): string[] => items.filter((s): s is string => s !== null && s !== "").filter((s, i, all) => all.indexOf(s) === i);

const BEHAVIOR = "general-review/behavior.json";

/** The guarantee of the run's plan the candidate names; null when it names none or the plan has none by that key. */
function guaranteeOf(occurrence: Occurrence, ctx: EvidenceContext): Rec | null {
  const key = text(occurrence.details.guarantee_key);
  if (key === "") return null;
  const doc = ctx.readEvidence(occurrence.runId, BEHAVIOR);
  const plan = isRec(doc) && isRec(doc.plan) ? doc.plan.guarantee : null;
  if (!isRec(plan) || plan.state !== "answered" || !isRec(plan.value)) return null;
  return list(plan.value.guarantees).filter(isRec).find((g) => text(g.key) === key) ?? null;
}

/** The candidate an occurrence stands for, as its run's investigation recorded it. */
const candidateOf = (o: Occurrence, ctx: EvidenceContext): Rec | null => list(ctx.investigationOf(o.runId)?.candidates).filter(isRec).find((c) => c.id === o.candidateId) ?? null;

/** What a record cites: "path:line (note)". */
const cited = (e: unknown): string | null => {
  if (!isRec(e) || text(e.path) === "") return null;
  const note = text(e.note);
  return `${at(text(e.path), e.line)}${note ? ` (${note})` : ""}`;
};

/** The repair brief of one finding: the candidate, its guarantee, its controls, its proposals and its basis. */
export function briefOf(occurrence: Occurrence, ctx: EvidenceContext): RepairBrief {
  const s = (v: string): string => ctx.scrub(v);
  const sOr = (v: string | null): string | null => (v === null ? null : s(v));
  const c = candidateOf(occurrence, ctx) ?? {};
  const guarantee = guaranteeOf(occurrence, ctx);
  const controls = controlsOf(occurrence);
  const basis = basisOf(occurrence, ctx);
  const validation = isRec(c.validation) ? c.validation : null;
  const verification = isRec(c.verification) ? c.verification : null;
  const variants = variantEntryOf(occurrence, ctx);

  const actor = some(guarantee?.actor);
  const transition = some(guarantee?.transition);
  const stated = transition === null ? null : actor === null ? transition : `${actor}: ${transition}`;

  const proposals = ctx.runs.flatMap((run) => {
    const read = ctx.proposalsOf(run.runId);
    return read.state === "ok" ? read.proposals.filter((p) => p.origin.occurrence === occurrence.ref).map((p) => ({ ref: `${run.runId}/${p.id}`, p })) : [];
  });

  const causeText = some(occurrence.details.claimed_root_cause) ?? some(occurrence.details.root_cause) ?? some(variants?.precondition) ?? some(validation?.reason);
  const disputed = verification !== null && verification.outcome !== "verified";

  return {
    ref: occurrence.ref,
    id: occurrence.matchKey,
    impact: occurrence.severity,
    method: occurrence.method,
    location: s(at(occurrence.path, occurrence.line)),
    guarantee: sOr(stated),
    failureCondition: sOr(controls?.failing.trigger ?? some(guarantee?.counterexample)),
    expected: sOr(controls?.failing.expected ?? some(guarantee?.outcome)),
    observed: controls ? { text: s(controls.failing.actual.text), kind: controls.failing.actual.kind } : null,
    basis: basis.map((b) => b.basis),
    nextVerification: sOr(some(guarantee?.counterexample)),
    detail: {
      evidence: unique([
        ...list(validation?.evidence).map(cited),
        ...list(verification?.evidence).map(cited),
        isRec(guarantee?.source_ref) ? cited(guarantee.source_ref) : null,
        ...basis.map((b) => b.link),
      ]).map(s),
      cause: causeText === null ? null : { text: s(causeText), certainty: occurrence.recordedStatus === "confirmed" && !disputed ? "stated" : "uncertain" },
      variants: list(variants?.siblings)
        .filter(isRec)
        .map((v) => (text(v.path) === "" ? null : `${at(text(v.path), v.line)}: ${[text(v.difference), text(v.disposition)].filter((x) => x !== "").join(" — ")}`))
        .filter((v): v is string => v !== null)
        .map(s),
      tests: proposals.map(({ ref, p }) => s(`${p.title} (${ref}${p.kind === "test" ? `, ${p.file}` : ""})`)),
      preserve: unique([controls?.valid_neighbour?.case ?? null, controls?.boundary?.case ?? null, controls?.unaffected?.operation ?? null]).map(s),
      controls: unique([some(guarantee?.forbidden), some(guarantee?.refuted_by)]).map(s),
      recovery: sOr(controls?.recovery?.after ?? null),
      acceptance: unique([
        some(guarantee?.outcome),
        ...proposals.flatMap(({ p }) => (p.kind === "test" ? [p.expected.assertion, ...p.expected.controls] : [])),
      ]).map(s),
    },
  };
}

function build(ctx: EvidenceContext): BriefData | null {
  // A rejected candidate is not a finding: there is nothing to repair.
  const briefs = ctx.occurrences.filter((o) => o.status !== "rejected").map((o) => briefOf(o, ctx));
  if (briefs.length === 0) return null;
  return { briefs, known: briefs.filter((b) => b.guarantee !== null).length };
}

/** The lines of one brief: the concise fields, and every field for the detailed brief. */
export function briefLines(b: RepairBrief, text: SectionText, detail: EvidenceDetail): string[] {
  const unknown = text.t("semev_brief_unknown");
  const value = (v: string | null): string => (v === null ? unknown : text.data(v));
  const many = (v: string[]): string => (v.length === 0 ? unknown : v.map((x) => text.data(x)).join("; "));
  const field = (key: string, v: string): string => `  - ${text.t(key, { value: v })}`;
  const out = [
    `- ${text.t("semev_brief_head", { ref: b.ref, id: b.id, impact: text.t(basisSeverityKey(b.impact)), method: text.tOr(`semres_method_${b.method}`, b.method), location: text.data(b.location) })}`,
    field("semev_brief_guarantee", value(b.guarantee)),
    field("semev_brief_failure", value(b.failureCondition)),
    field("semev_brief_expected", value(b.expected)),
    b.observed === null ? field("semev_brief_observed", unknown) : field(`semev_brief_${b.observed.kind}`, text.data(b.observed.text)),
    field("semev_brief_basis", b.basis.map((x) => text.t(basisKey(x))).join(", ") || unknown),
    field("semev_brief_next", value(b.nextVerification)),
  ];
  if (detail !== "detailed") return out;
  const d = b.detail;
  out.push(
    field("semev_brief_evidence", many(d.evidence)),
    d.cause === null ? field("semev_brief_cause_uncertain", unknown) : field(`semev_brief_cause_${d.cause.certainty}`, text.data(d.cause.text)),
    field("semev_brief_variants", many(d.variants)),
    field("semev_brief_tests", many(d.tests)),
    field("semev_brief_preserve", many(d.preserve)),
    field("semev_brief_controls", many(d.controls)),
    field("semev_brief_recovery", value(d.recovery)),
    field("semev_brief_acceptance", many(d.acceptance)),
  );
  return out;
}

export const BRIEF_SECTION: EvidenceSection<BriefData> = {
  id: "brief",
  phase: "folio",
  order: 600,
  build,
  facts: (data) => [{ mascot: "folio", key: "semev_brief_known", count: data.known, of: data.briefs.length }],
  words(data, text, detail) {
    return [text.t("semev_brief_summary", { total: data.briefs.length, known: data.known }), ...data.briefs.flatMap((b) => briefLines(b, text, detail))];
  },
  rows: (data) => Object.fromEntries(data.briefs.map((b): [OccurrenceRef, BriefRow] => [b.ref, b])),
};
