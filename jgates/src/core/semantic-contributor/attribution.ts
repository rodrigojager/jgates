// The attribution of a finding (use case 24): what the change under review did to it, apart from its severity. Where a
// finding sits is a fact the host knows (locationFacts); what caused it is a judgement. One attribution per occurrence,
// always shown beside the location facts it was checked against.
//
// The rules, decided here:
//   demonstrated     only by behavior: a test attempt that passes on the base tree and reproduces on the target
//                    (introduced), or reproduces on both (inherited); or a Quality occurrence the base comparison matched
//                    (inherited) or did not (introduced); or two recorded measurements of one check (worsened).
//   inferred         everything else: the model's claim checked against the location facts.
//   introduced       a claim of it for a finding in no changed line and with no changed caller is indeterminate, with
//                    the contradiction recorded.
//   newly-reachable  a finding outside the changed lines that changed code reaches: a changed function its file calls,
//                    or a step of the claimed path that sits in a changed line. A claim of inherited contradicted by such
//                    a caller (a guard removed in another file) is recorded as newly reachable, inferred, never inherited.
//   moved            a finding in a renamed file, on a line the change did not touch, with no changed caller.
//   worsened         two measurements of one check with one unit and one configuration, the head further beyond the
//                    threshold than the base; both values are shown. It is advisory: the Quality verdict stays as it is.
//   indeterminate    a base, a measured value, the line facts or a consistent claim is missing; `missing` names what
//                    evidence would resolve it.
//   preference       a suggestion or a nit with no defect demonstrated.
// Nothing here changes a finding, a severity, the Quality comparison, its matching, its decision, a waiver or a
// threshold already breached.
//
// This module imports nothing at run time: the interface bundles it through the evidence registry.
import type { ChangedSubject } from "../semantic-modules/general-review/changes.js";
import type { TestAttempt } from "../regressions/observations.js";
import type { RegressionProposal } from "../regressions/proposals.js";
import type { ResultFinding, ResultMetric, RunResult } from "../run/types.js";
import type { Occurrence } from "../semantic-evidence/types.js";

export const ATTRIBUTIONS = ["introduced", "worsened", "newly-reachable", "inherited", "moved", "indeterminate", "preference"] as const;
export type Attribution = (typeof ATTRIBUTIONS)[number];
export type AttributionBasis = "demonstrated" | "inferred";

/** What the host knows about where a finding sits in the change. */
export interface LocationFacts {
  inChangedLines: boolean;
  fileChanged: boolean;
  fileRenamed: boolean;
  /** Changed code that reaches the finding: "path (functions)" of a changed file its file calls, or "path:line" of a step of the claimed path in a changed line. */
  callersChanged: string[];
}

/** One changed subject as the host recorded it (a ReviewChanges subject fits; removed line texts are not needed). */
export type AttributionChange = Pick<ChangedSubject, "path" | "change" | "added_lines" | "changed_functions" | "callers"> & { previous_path?: string };
export interface AttributionChanges {
  changes: readonly AttributionChange[];
  removedFiles: readonly string[];
}

/** A location the model cites. */
export interface AttributionStep {
  path: string;
  line: number;
}

/** The challenge's answer to the question `attribution`. */
export interface AttributionClaim {
  claim: Attribution;
  changed_precondition: string | null;
  path: AttributionStep[];
}

/** What one test attempt showed on one end of the change. */
export interface AttemptOutcome {
  attemptId: string;
  tree: "base" | "target";
  outcome: "reproduced" | "passed";
}

export interface FindingAttribution {
  attribution: Attribution;
  basis: AttributionBasis;
  /** The supporting facts, as "code" or "code:detail" (worded by `semev_attribution_because_<code>`). */
  facts: string[];
  /** The evidence that would resolve an indeterminate attribution, as "code" or "code:detail"; null otherwise. */
  missing: string | null;
}

/** The measurements behind a Quality attribution (one check, one unit, one configuration). */
export interface QualityValues {
  base: number;
  head: number;
  threshold: number;
  unit: string;
}

export interface QualityAttribution {
  stageId: string;
  findingId: string;
  attribution: Attribution;
  basis: AttributionBasis;
  values: QualityValues | null;
  missing: string | null;
}

const normal = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "");

/** Whether a line lies in "12-18, 40" (the added lines of a changed subject); "all (new file)" holds every line. */
export function inLineRanges(ranges: string, line: number | null): boolean {
  if (ranges.startsWith("all")) return true;
  if (line === null) return false;
  for (const part of ranges.split(",")) {
    const m = /^\s*(\d+)(?:-(\d+))?\s*$/.exec(part);
    if (!m) continue;
    const start = Number(m[1]);
    const end = m[2] !== undefined ? Number(m[2]) : start;
    if (line >= start && line <= end) return true;
  }
  return false;
}

/**
 * What the host knows about where an occurrence sits: in a changed line, in a changed or renamed file, and which changed
 * code reaches it. null when there is no change to check against (no base, or no line facts).
 */
export function locationFacts(occurrence: { path: string; line: number | null }, changes: AttributionChanges | null, claimedPath: readonly AttributionStep[] = []): LocationFacts | null {
  if (!changes) return null;
  const here = normal(occurrence.path);
  const entry = changes.changes.find((c) => normal(c.path) === here) ?? null;
  const callersChanged: string[] = [];
  const add = (s: string): void => {
    if (!callersChanged.includes(s)) callersChanged.push(s);
  };
  // A changed function of another file that the finding's file calls.
  for (const c of changes.changes) {
    if (normal(c.path) === here) continue;
    if (c.callers.some((caller) => normal(caller.path) === here)) add(c.changed_functions.length > 0 ? `${normal(c.path)} (${c.changed_functions.join(", ")})` : normal(c.path));
  }
  // A step of the claimed path that sits in a changed line of another file: the host checks the model's path.
  for (const step of claimedPath) {
    const p = normal(step.path);
    if (p === here) continue;
    const changed = changes.changes.find((c) => normal(c.path) === p);
    if (changed && inLineRanges(changed.added_lines, step.line)) add(`${p}:${step.line}`);
  }
  return {
    inChangedLines: entry !== null && inLineRanges(entry.added_lines, occurrence.line),
    fileChanged: entry !== null || changes.removedFiles.some((f) => normal(f) === here),
    fileRenamed: entry !== null && (entry.change === "renamed" || (entry.previous_path ?? "") !== ""),
    callersChanged,
  };
}

/** The one case of a runner's report a declared name names (as core/regressions/observations caseNamed). */
function caseNamed(cases: TestAttempt["run"]["cases"], name: string): NonNullable<TestAttempt["run"]["cases"]>[number] | null {
  const hits = (cases ?? []).filter((c) => c.name !== "" && (c.name === name || c.name.endsWith(`::${name}`) || c.name.endsWith(` > ${name}`)));
  return hits.length === 1 ? hits[0]! : null;
}

/**
 * What the attempts of a test proposal showed on each end of the change: the proposal's own assertion reproduced (a
 * failed assertion whose message holds the expected failure) or passed. An attempt on the reference tree or on the base
 * commit ran on the base; one on the target tree, on the target. Anything else settles nothing here.
 */
export function attemptOutcomes(proposal: RegressionProposal, attempts: readonly TestAttempt[], baseCommit: string | null): AttemptOutcome[] {
  if (proposal.kind !== "test") return [];
  const { assertion, failure } = proposal.expected;
  if (assertion === null) return [];
  const out: AttemptOutcome[] = [];
  for (const a of attempts) {
    if (a.digest !== proposal.sha256 || a.skipped) continue;
    const onBase = a.tree.role === "reference" || (baseCommit !== null && baseCommit !== "" && a.tree.commit === baseCommit);
    const tree = onBase ? "base" : a.tree.role === "target" ? "target" : null;
    if (tree === null) continue;
    const c = caseNamed(a.run.cases, assertion);
    if (c?.status === "passed") out.push({ attemptId: a.attemptId, tree, outcome: "passed" });
    else if (failure !== null && c?.status === "failed" && c.failure?.kind === "assertion" && c.failure.message.includes(failure)) out.push({ attemptId: a.attemptId, tree, outcome: "reproduced" });
  }
  return out;
}

/** The id of the challenge question whose answer is the claim (general-review/questions/attribution.ts). */
export const ATTRIBUTION_QUESTION_ID = "attribution";

/** The claim the challenge recorded for a finding (`details.verdict.behavior.attribution`, when answered); null otherwise. */
export function attributionClaimOf(details: Record<string, unknown>): AttributionClaim | null {
  const verdict = details.verdict;
  const behavior = isRec(verdict) ? verdict.behavior : null;
  const record = isRec(behavior) ? behavior[ATTRIBUTION_QUESTION_ID] : null;
  if (!isRec(record) || record.state !== "answered" || !isRec(record.value)) return null;
  const v = record.value;
  const claim = String(v.claim ?? "") as Attribution;
  if (!(ATTRIBUTIONS as readonly string[]).includes(claim)) return null;
  const path = list(v.path).flatMap((s) => (isRec(s) && typeof s.path === "string" && typeof s.line === "number" ? [{ path: s.path, line: s.line }] : []));
  return { claim, changed_precondition: typeof v.changed_precondition === "string" && v.changed_precondition !== "" ? v.changed_precondition : null, path };
}

const MINOR = new Set(["suggestion", "nit"]);
/** What would settle a judgement the claim and the facts cannot: one test attempt on each end of the change. */
const BOTH_TREES = "attempt-both-trees";

/** The location facts as supporting facts. */
function locationCodes(facts: LocationFacts): string[] {
  return [...(facts.inChangedLines ? ["in-changed-lines"] : []), ...(facts.fileRenamed ? ["file-renamed"] : []), ...facts.callersChanged.map((c) => `caller-changed:${c}`)];
}

/** The attribution of one occurrence: demonstrated by the attempts when they settle it, else inferred from the claim checked against the facts. */
export function attributionOf(
  occurrence: Pick<Occurrence, "severity">,
  facts: LocationFacts | null,
  claim: AttributionClaim | null,
  attempts: readonly AttemptOutcome[],
): FindingAttribution {
  const ids = (tree: AttemptOutcome["tree"], outcome: AttemptOutcome["outcome"]): string[] => attempts.filter((a) => a.tree === tree && a.outcome === outcome).map((a) => a.attemptId);
  const targetReproduced = ids("target", "reproduced");
  const baseReproduced = ids("base", "reproduced");
  const basePassed = ids("base", "passed");
  const said = claim ? [`claim:${claim.claim}`] : [];
  const precondition = claim?.changed_precondition ? [`changed-precondition:${claim.changed_precondition}`] : [];
  const make = (attribution: Attribution, basis: AttributionBasis, extra: string[], missing: string | null = null): FindingAttribution => ({
    attribution,
    basis,
    facts: [...said, ...extra],
    missing,
  });

  // Behavior settles it: reproduced on both ends is inherited, passed on the base and reproduced on the target is introduced.
  if (targetReproduced.length > 0 && baseReproduced.length > 0) return make("inherited", "demonstrated", [`reproduced-base:${baseReproduced[0]}`, `reproduced-target:${targetReproduced[0]}`]);
  if (targetReproduced.length > 0 && basePassed.length > 0) return make("introduced", "demonstrated", [`passed-base:${basePassed[0]}`, `reproduced-target:${targetReproduced[0]}`]);

  // A suggestion or a nit with no defect demonstrated is advice; a serious finding is never filed as a preference.
  const demonstrated = targetReproduced.length > 0;
  if (MINOR.has(occurrence.severity) && !demonstrated) return make("preference", "inferred", ["no-defect-demonstrated"]);
  if (claim?.claim === "preference" && !MINOR.has(occurrence.severity)) return make("indeterminate", "inferred", ["contradiction:preference"], BOTH_TREES);

  if (facts === null) return make("indeterminate", "inferred", [], "base");
  const located = locationCodes(facts);
  const reached = facts.callersChanged.length > 0;

  // Relocated code on an untouched line, with nothing changed reaching it.
  if (facts.fileRenamed && !facts.inChangedLines && !reached) return make("moved", "inferred", ["renamed-unchanged-line"]);

  switch (claim?.claim) {
    case "introduced":
      return facts.inChangedLines || reached ? make("introduced", "inferred", [...located, ...precondition]) : make("indeterminate", "inferred", ["contradiction:introduced"], BOTH_TREES);
    case "newly-reachable":
      if (reached) return make("newly-reachable", "inferred", [...located, ...precondition]);
      if (facts.inChangedLines) return make("introduced", "inferred", [...located, "contradiction:newly-reachable"]);
      return make("indeterminate", "inferred", ["contradiction:newly-reachable"], BOTH_TREES);
    case "inherited":
      // A changed caller reaches the finding: the change made it fail or reachable, whatever the claim says.
      return reached ? make("newly-reachable", "inferred", [...located, ...precondition, "contradiction:inherited"]) : make("inherited", "inferred", located);
    case "moved":
      return make("indeterminate", "inferred", [...located, "contradiction:moved"], BOTH_TREES);
    case "worsened":
      // A Semantic finding has no measurement: a worsening needs two of one check.
      return make("indeterminate", "inferred", located, "two-measurements");
    case "indeterminate":
      return make("indeterminate", "inferred", located, BOTH_TREES);
    default:
      // No claim: the location facts alone.
      if (facts.inChangedLines) return make("introduced", "inferred", located);
      if (reached) return make("newly-reachable", "inferred", located);
      return make("inherited", "inferred", located);
  }
}

// ---- the Quality comparison -----------------------------------------------------------------------------------------

/** What a Quality attribution reads besides the target result: the base run's measurements and the thresholds by stage. */
export interface QualitySources {
  base?: Pick<RunResult, "metrics"> | null;
  /** The minimum or maximum each stage judges against (its plan contract), by stage id. */
  thresholds?: Record<string, number>;
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** The thresholds a Quality plan judges by stage: the `minimum` of the contract of the invocation each item runs. */
export function thresholdsOf(plan: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isRec(plan)) return out;
  const invocations = list(plan.invocations).filter(isRec);
  for (const item of list(isRec(plan.groups) ? plan.groups.willRun : []).filter(isRec)) {
    const invocation = invocations.find((i) => i.id === item.tool);
    const minimum = isRec(invocation?.contract) ? invocation.contract.minimum : undefined;
    if (typeof item.id === "string" && typeof minimum === "number" && Number.isFinite(minimum)) out[item.id] = minimum;
  }
  return out;
}

/** A finding a measured threshold raised. */
const isThresholdFinding = (f: ResultFinding): boolean => f.blockingReason === "score-below-threshold" || f.category === "coverage" || /below-minimum|above-maximum/.test(f.ruleId);

/** The measured metric of a finding's check: the metric of its category (and component) on that run. */
function metricOf(f: ResultFinding, metrics: readonly ResultMetric[] | undefined): ResultMetric | null {
  const family = f.category ?? "";
  if (family === "") return null;
  return (metrics ?? []).find((m) => (m.id === family || m.id.startsWith(`${family}.`)) && (m.component ?? null) === (f.component ?? null)) ?? null;
}
const measured = (m: ResultMetric | null): m is ResultMetric & { value: number } => m !== null && m.measured !== false && typeof m.value === "number";

/** The Quality comparison of a result as attributions: new is introduced, pre-existing inherited (or worsened, measured), unknown indeterminate. */
export function qualityAttribution(result: Pick<RunResult, "findings" | "metrics">, sources: QualitySources = {}): QualityAttribution[] {
  const out: QualityAttribution[] = [];
  result.findings.forEach((f, index) => {
    if (!f.baseState) return;
    const findingId = f.fingerprint ?? f.nativeFingerprint ?? `${f.stageId}:${f.ruleId}:${index}`;
    const entry = (attribution: Attribution, basis: AttributionBasis, values: QualityValues | null = null, missing: string | null = null): void => {
      out.push({ stageId: f.stageId, findingId, attribution, basis, values, missing });
    };
    if (f.baseState === "unknown") return entry("indeterminate", "inferred", null, "base");
    if (!isThresholdFinding(f)) return entry(f.baseState === "new" ? "introduced" : "inherited", "demonstrated");

    // A threshold: the head and the base measurements of one check, with one unit and one configuration.
    const head = metricOf(f, result.metrics);
    if (!measured(head)) return entry(f.baseState === "new" ? "introduced" : "indeterminate", f.baseState === "new" ? "demonstrated" : "inferred", null, f.baseState === "new" ? null : `measurement:${f.category ?? f.ruleId}`);
    const base = (sources.base?.metrics ?? []).find((m) => m.id === head.id && (m.component ?? null) === (head.component ?? null)) ?? null;
    const threshold = sources.thresholds?.[f.stageId];
    if (f.baseState === "new") {
      return entry("introduced", "demonstrated", measured(base) && base.unit === head.unit && threshold !== undefined ? { base: base.value, head: head.value, threshold, unit: head.unit } : null);
    }
    if (!measured(base)) return entry("indeterminate", "inferred", null, `base-measurement:${head.id}`);
    if (base.unit !== head.unit || (base.scope ?? "") !== (head.scope ?? "") || (base.basis ?? "") !== (head.basis ?? "")) return entry("indeterminate", "inferred", null, `comparable-measurement:${head.id}`);
    if (threshold === undefined) return entry("indeterminate", "inferred", null, `threshold:${f.stageId}`);
    const values = { base: base.value, head: head.value, threshold, unit: head.unit };
    // The side of the threshold the head breaches says which way is worse.
    const minimum = head.value < threshold;
    const worse = minimum ? head.value < base.value : head.value > base.value;
    return entry(worse ? "worsened" : "inherited", "demonstrated", values);
  });
  return out;
}

/** The adverse change of a worsening, in the unit of its measurements (positive: further beyond the threshold). */
export const adverseDelta = (v: QualityValues): number => Math.round(Math.abs(v.head - v.base) * 100) / 100;
