// The evidence basis of each finding (the Verdict phase): what supports it, as labeled facts that name the stage and
// context, the attempt or the check behind each, so a reader can tell a suspicion from a claim that ran. A finding can
// have several bases. Severity, the recorded status and the verdict are never read to decide a basis and never changed.
//
// The mapping, decided here:
//   suspicion                   an open or unresolved candidate, or one nothing below supports (only its reporter says so)
//   traced-code                 a validation by one named context that cites evidence it read; a confirmed record of the
//                               security audit without execution (it is argued from the source, ADR-0041)
//   independent-confirmation    a verification by another, fresh context with outcome verified on a confirmed record
//   runtime-reproduction        an attempt that reproduced the finding's own assertion; a reproduction run that confirmed
//                               it; a record its own method confirmed by execution (never one of the security audit)
//   regression-proven           a proposal about the finding whose attempts prove a regression
//   deterministic-verification  a patch check with behavioral evidence: of what that test exercised, and nothing else
//   inconclusive                a verification that disputed or demoted it, a reproduction that tried and did not
//                               reproduce, an attempt that settled nothing
// A second context that only repeats the claim, or two attempts that say the same, add no basis: each basis is listed
// once per finding, under its first supporter.
//
// A section imports nothing at run time but types and pure helpers: the interface bundles the registry for the words of the copy.
import type { CandidateStatus, FindingSeverity } from "../../semantic-executor/types.js";
import type { RegressionProposal } from "../../regressions/proposals.js";
import type { TestAttempt } from "../../regressions/observations.js";
import type { EvidenceContext, EvidenceSection, Occurrence, OccurrenceRef, SectionText } from "../types.js";

export type EvidenceBasis = "suspicion" | "traced-code" | "independent-confirmation" | "runtime-reproduction" | "regression-proven" | "deterministic-verification" | "inconclusive";
/** The bases in the order they are shown. */
export const EVIDENCE_BASES: readonly EvidenceBasis[] = ["suspicion", "traced-code", "independent-confirmation", "runtime-reproduction", "regression-proven", "deterministic-verification", "inconclusive"];
/** The bases that rest on something beyond the reporter's own claim. */
const SUPPORTED: readonly EvidenceBasis[] = ["traced-code", "independent-confirmation", "runtime-reproduction", "regression-proven", "deterministic-verification"];

export interface BasisEntry {
  basis: EvidenceBasis;
  /** What supports it: the stage and context, the attempt, the run or the check (identifiers, never prose). */
  by: string;
  /** Where the support is recorded: a workspace location (path:line), a proposal ref, or a record of a run; null when none. */
  link: string | null;
}

export interface BasisFinding {
  ref: OccurrenceRef;
  runId: string;
  candidateId: string;
  method: string;
  /** Scrubbed model text. */
  title: string;
  severity: FindingSeverity;
  status: CandidateStatus;
  recordedStatus: CandidateStatus;
  basis: BasisEntry[];
  /** True when some basis rests on more than the reporter's claim. */
  supported: boolean;
}

export interface BasisData {
  findings: BasisFinding[];
  /** Findings with each basis. */
  counts: Record<EvidenceBasis, number>;
  /** Findings with a basis beyond a suspicion. */
  supported: number;
}

/** The value a finding card shows: the bases of the finding. */
export type BasisRow = BasisEntry[];

/** The security audit's method id (its records are argued from the source, ADR-0041). */
const SECURITY_AUDIT = "security-audit";
const POST_PATCH = "post-patch-validation";
/** The post-patch validation document, under the run's evidence/ folder. */
const POST_PATCH_VALIDATION = "post-patch-validation/validation.json";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** "stage (context)", or whichever of the two is named. */
const stageContext = (stage: string, context: string): string => (stage && context ? `${stage} (${context})` : stage || context);
const location = (e: unknown): string | null => (isRec(e) && typeof e.path === "string" && e.path !== "" ? (typeof e.line === "number" ? `${e.path}:${e.line}` : e.path) : null);

/** The one case of a runner's report a declared name names (as core/regressions/observations caseNamed). */
function caseNamed(cases: TestAttempt["run"]["cases"], name: string): NonNullable<TestAttempt["run"]["cases"]>[number] | null {
  const hits = (cases ?? []).filter((c) => c.name !== "" && (c.name === name || c.name.endsWith(`::${name}`) || c.name.endsWith(` > ${name}`)));
  return hits.length === 1 ? hits[0]! : null;
}

/** The first attempt that reproduced the proposal's own assertion on a tree claimed defect-present. */
function reproducingAttempt(proposal: RegressionProposal, attempts: readonly TestAttempt[]): TestAttempt | null {
  if (proposal.kind !== "test") return null;
  const { assertion, failure } = proposal.expected;
  if (assertion === null || failure === null) return null;
  return (
    attempts.find((a) => {
      if (a.digest !== proposal.sha256 || a.claim !== "defect-present" || a.skipped) return false;
      const c = caseNamed(a.run.cases, assertion);
      return c?.status === "failed" && c.failure?.kind === "assertion" && c.failure.message.includes(failure);
    }) ?? null
  );
}

/** The candidate an occurrence stands for, as its run's investigation recorded it. */
const candidateOf = (o: Occurrence, ctx: EvidenceContext): Rec | null => list(ctx.investigationOf(o.runId)?.candidates).filter(isRec).find((c) => c.id === o.candidateId) ?? null;

/** The tests a post-patch validation with behavioral evidence exercised for one of its records; null when it has none. */
function patchCheckOf(o: Occurrence, ctx: EvidenceContext): string | null {
  if (o.method !== POST_PATCH || o.details.evidence_basis !== "execution") return null;
  const doc = ctx.readEvidence(o.runId, POST_PATCH_VALIDATION);
  if (!isRec(doc) || doc.executed !== true || !isRec(doc.evidence) || doc.evidence.kind !== "behavioral") return null;
  // A neighbouring test that regressed is what was exercised for that record; otherwise the reproducer.
  if (typeof o.details.test === "string" && o.details.test !== "") return o.details.test;
  return isRec(doc.reproducer) && typeof doc.reproducer.path === "string" ? doc.reproducer.path : "";
}

/** The bases of one finding, each with what supports it. */
export function basisOf(occurrence: Occurrence, ctx: EvidenceContext): BasisEntry[] {
  const held = new Map<EvidenceBasis, BasisEntry>();
  // Each basis once: a repeated claim adds nothing.
  const hold = (basis: EvidenceBasis, by: string, link: string | null): void => {
    if (!held.has(basis)) held.set(basis, { basis, by, link });
  };
  const c = candidateOf(occurrence, ctx) ?? {};
  const reported = isRec(c.reportedBy) ? c.reportedBy : {};
  const reporter = stageContext(str(reported.stage), str(reported.context));
  const validation = isRec(c.validation) ? c.validation : null;
  const verification = isRec(c.verification) ? c.verification : null;
  const recorded = occurrence.recordedStatus;
  const audit = occurrence.method === SECURITY_AUDIT;

  if (occurrence.status === "open" || occurrence.status === "unresolved") hold("suspicion", reporter, location({ path: occurrence.path, line: occurrence.line }));

  // Traced code: a named context that validated it and cited what it read; a confirmed audit record is argued from the source.
  if (validation) {
    const evidence = list(validation.evidence).map(location).filter((l): l is string => l !== null);
    const by = stageContext(str(validation.stage), str(validation.context));
    if (str(validation.context) !== "" && evidence.length > 0) hold("traced-code", by, evidence[0]!);
    else if (audit && recorded === "confirmed" && occurrence.details.evidence_basis !== "execution") hold("traced-code", by, evidence[0] ?? null);
  }

  // Independent confirmation: a fresh context, other than the one that reported or validated it, verified the confirmed record.
  if (verification) {
    const context = str(verification.context);
    const by = stageContext(str(verification.stage), context);
    const fresh = context !== "" && context !== str(validation?.context) && context !== str(reported.context);
    if (verification.outcome === "verified" && verification.confirmation === "confirmed" && fresh) hold("independent-confirmation", by, location(list(verification.evidence)[0]));
    else if (verification.outcome === "disputed" || verification.outcome === "demoted") hold("inconclusive", by, null);
  }

  // Runtime reproduction: a record its own method confirmed by execution (never the security audit's, ADR-0041) ...
  const patchCheck = patchCheckOf(occurrence, ctx);
  if (!audit && patchCheck === null && recorded === "confirmed" && occurrence.details.evidence_basis === "execution" && validation) {
    hold("runtime-reproduction", stageContext(str(validation.stage), str(validation.context)), null);
  }
  // ... a reproduction run that confirmed it, or tried and did not ...
  const reproduction = ctx.reproductionOf(occurrence.ref);
  if (reproduction?.state === "confirmed") hold("runtime-reproduction", reproduction.reproductionRunId, reproduction.record ? `${reproduction.reproductionRunId}/${reproduction.record}` : null);
  else if (reproduction?.state === "attempted") hold("inconclusive", reproduction.reproductionRunId, reproduction.record ? `${reproduction.reproductionRunId}/${reproduction.record}` : null);

  // ... and the proposals about it: an attempt that reproduced its assertion, a proven regression, an attempt that settled nothing.
  for (const run of ctx.runs) {
    const read = ctx.proposalsOf(run.runId);
    if (read.state !== "ok") continue;
    for (const p of read.proposals) {
      if (p.origin.occurrence !== occurrence.ref) continue;
      const ref = `${run.runId}/${p.id}`;
      const { labels } = ctx.evidenceLabelsOf(run.runId, p);
      if (labels.includes("reproduced")) {
        const attempt = reproducingAttempt(p, ctx.attemptsOf(run.runId, p));
        hold("runtime-reproduction", attempt ? attempt.attemptId : ref, ref);
      }
      if (labels.includes("regression-proven")) hold("regression-proven", ref, ref);
      if (labels.includes("inconclusive")) hold("inconclusive", ref, ref);
    }
  }

  // Deterministic verification: the patch check ran a test with behavioral evidence; it covers what that test exercised.
  if (patchCheck !== null) hold("deterministic-verification", stageContext(POST_PATCH, patchCheck), `${occurrence.runId}/evidence/${POST_PATCH_VALIDATION}`);

  // Nothing beyond the reporter's claim: the finding is a suspicion, and says so.
  if (![...held.keys()].some((b) => SUPPORTED.includes(b))) hold("suspicion", reporter, location({ path: occurrence.path, line: occurrence.line }));
  return EVIDENCE_BASES.filter((b) => held.has(b)).map((b) => held.get(b)!);
}

function build(ctx: EvidenceContext): BasisData | null {
  // A rejected candidate is not a finding: it has nothing to support.
  const findings: BasisFinding[] = ctx.occurrences
    .filter((o) => o.status !== "rejected")
    .map((o) => {
      const basis = basisOf(o, ctx);
      return {
        ref: o.ref,
        runId: o.runId,
        candidateId: o.candidateId,
        method: o.method,
        title: ctx.scrub(o.title),
        severity: o.severity,
        status: o.status,
        recordedStatus: o.recordedStatus,
        basis,
        supported: basis.some((b) => SUPPORTED.includes(b.basis)),
      };
    });
  if (findings.length === 0) return null;
  const counts = Object.fromEntries(EVIDENCE_BASES.map((b) => [b, 0])) as Record<EvidenceBasis, number>;
  for (const f of findings) for (const b of f.basis) counts[b.basis] += 1;
  return { findings, counts, supported: findings.filter((f) => f.supported).length };
}

/** The catalog key that words a basis. */
export const basisKey = (basis: EvidenceBasis): string => `semev_basis_label_${basis.replace(/-/g, "_")}`;
/** The catalog key that words a status as the review recorded it. */
export const basisStatusKey = (status: CandidateStatus): string => `semev_basis_status_${status.replace(/-/g, "_")}`;
/** The catalog key that words a severity. */
export const basisSeverityKey = (severity: FindingSeverity): string => `semev_basis_severity_${severity}`;

/** One finding on one line: its severity, its recorded status and every basis with what supports it. */
export function basisLine(f: BasisFinding, text: SectionText): string {
  const bases = f.basis.map((b) => `${text.t(basisKey(b.basis))}${b.by ? ` [${text.data(b.by)}]` : ""}`).join("; ");
  return `- ${text.t("semev_basis_line", {
    title: text.data(f.title),
    ref: f.ref,
    severity: text.t(basisSeverityKey(f.severity)),
    status: text.t(basisStatusKey(f.recordedStatus)),
    basis: bases,
  })}${f.supported ? "" : ` ${text.t("semev_basis_unproven")}`}`;
}

export const BASIS_SECTION: EvidenceSection<BasisData> = {
  id: "basis",
  phase: "verdict",
  order: 300,
  primary: true,
  build,
  facts: (data) => [{ mascot: "verdict", key: "semev_basis_challenged", count: data.supported, of: data.findings.length }],
  words(data, text) {
    // One line per finding at every detail: the basis is what the reader needs to weigh the finding.
    return [text.t("semev_basis_summary", { supported: data.supported, total: data.findings.length }), ...data.findings.map((f) => basisLine(f, text))];
  },
  rows: (data) => Object.fromEntries(data.findings.map((f): [OccurrenceRef, BasisRow] => [f.ref, f.basis])),
};
