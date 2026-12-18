// The comparison of two reviews of the same project (an earlier one and a later one, typically before and after a
// repair): what became of each prior occurrence, where each new one comes from, and whether the two can be compared at
// all. Asked for explicitly (GET /api/semantic/compare, `jgates semantic compare`, or the evidence of a review asked
// with `compare`) and never built inside another comparison. Neither stored review is read for anything but its own
// records, and neither is changed.
//
// Matching, decided here:
//   1. equal matchKey: one prior and one later occurrence with the key are a pair; with more on a side, a pair only by
//      the same location (the file's rename followed, the same line), and what stays is reported under `ambiguous`;
//   2. then one compatible candidate: the same category, the same guarantee and the same path with the file's rename
//      followed, compatible with no other prior occurrence; more than one is reported under `ambiguous`.
//   Each occurrence is consumed once (the rule of core/results/baseline.ts). A tie is never guessed: its prior
//   occurrences are an insufficient reassessment.
//
// Outcomes, decided here:
//   verified-correction        the later review ran the method that found it, its scope covers the location, the code
//                              the finding concerns changed between the two revisions (its file), and evidence of the same
//                              kind checked the original condition: a test attempt of the finding's own assertion that
//                              reproduced before and passes on the later revision, or the later challenge rejecting it
//                              with evidence it read. A control that passes is never enough.
//   withdrawn                  the same rejection on code that did not change: the claim no longer holds, nothing was fixed.
//   persistent                 a later occurrence still supports it; partially-improved when its severity went down.
//   insufficient-reassessment  everything else: not comparable, ambiguous, method not run or not finished, location out
//                              of the later scope, unknown changes, no match and nothing that checked it directly.
//   introduced-by-repair       a new occurrence on lines the repair changed, in a file the earlier review examined.
//   existing-newly-found       a new occurrence on lines unchanged since the earlier revision.
//   origin-unknown             any other new occurrence.
import { scrub } from "../agent-context/index.js";
import { caseNamed, proposalAttempts } from "../regressions/observations.js";
import type { RegressionProposal } from "../regressions/proposals.js";
import type { EffectiveRunOption } from "../semantic/run-options.js";
import { findSelection } from "../semantic/selection.js";
import { isSemanticRunId, type SemanticRunView } from "../semantic/store.js";
import { gitContext, runGit } from "../snapshot/index.js";
import { evidenceContext, evidenceOf, runsOfReport } from "./build.js";
import { basisOf } from "./sections/basis.js";
import type { EvidenceContext, Occurrence, OccurrenceRef, ReportIdentity, ReviewEvidence } from "./types.js";

export type PriorOutcome = "verified-correction" | "persistent" | "partially-improved" | "withdrawn" | "insufficient-reassessment";
export type CurrentOutcome = "introduced-by-repair" | "existing-newly-found" | "origin-unknown";
/** The outcomes in the order they are shown. */
export const PRIOR_OUTCOMES: readonly PriorOutcome[] = ["verified-correction", "partially-improved", "persistent", "withdrawn", "insufficient-reassessment"];
export const CURRENT_OUTCOMES: readonly CurrentOutcome[] = ["introduced-by-repair", "existing-newly-found", "origin-unknown"];

/** Why a prior occurrence has its outcome: one code each, worded by `semev_comparison_reason_<code>`. */
export type PriorReason =
  | "TEST_PASSES_NOW"
  | "CHALLENGE_REJECTED_CHANGED"
  | "CHALLENGE_REJECTED_UNCHANGED"
  | "STILL_SUPPORTED"
  | "SEVERITY_REDUCED"
  | "NOT_COMPARABLE"
  | "AMBIGUOUS"
  | "LATER_UNRESOLVED"
  | "METHOD_NOT_RUN"
  | "METHOD_INCOMPLETE"
  | "FILE_REMOVED"
  | "SCOPE_NOT_COVERED"
  | "CHANGES_UNKNOWN"
  | "NO_DIRECT_CHECK"
  | "TEST_PASSES_ON_UNCHANGED_CODE"
  | "NO_MATCH";
/** Why a new occurrence has its origin. */
export type CurrentReason = "LINES_CHANGED_BY_REPAIR" | "LINES_UNCHANGED" | "NOT_EXAMINED_EARLIER" | "LINE_UNKNOWN" | "CHANGES_UNKNOWN" | "NOT_COMPARABLE";
/** Why two reviews are not (or only partly) comparable. `ok` is false only for the first four. */
export type ComparableReason =
  | "SAME_REVIEW"
  | "DIFFERENT_REPOSITORY"
  | "EARLIER_IS_NEWER"
  | "REVISION_UNKNOWN"
  | "METHODS_DIFFER"
  | "SCOPE_NARROWER"
  | "OPTIONS_DIFFER"
  | "INCOMPLETE_REVIEW"
  | "EARLIER_DIRTY"
  | "LATER_WORKING_TREE"
  | "CHANGES_UNKNOWN";
const BLOCKING: readonly ComparableReason[] = ["SAME_REVIEW", "DIFFERENT_REPOSITORY", "EARLIER_IS_NEWER", "REVISION_UNKNOWN"];

/** What a comparison states about one review. */
export interface ReviewFacts {
  report: ReportIdentity;
  runs: string[];
  startedAt: string | null;
  /** The commit the review judged (null without Git). */
  revision: string | null;
  /** The review judged a working tree with changes not in the commit (null when unknown). */
  dirty: boolean | null;
  /** The base of an incremental scope (its ref, else its commit); null for a full or selected scope. */
  base: string | null;
  methods: string[];
  scope: { mode: string | null; subjects: number; claim: string | null };
  /** The value of every run option the review used. */
  options: EffectiveRunOption[];
  /** `incomplete`: the methods whose run did not finish (a timeout, an interruption, an invalid outcome). */
  coverage: { subjects: number; examined: number; notExamined: number; complete: boolean; incomplete: string[] };
}

/** One review as the comparison reads it: its facts, and the paths behind them. */
export interface ReviewSide {
  facts: ReviewFacts;
  /** The repository the review judged (null without Git). */
  repository: string | null;
  /** By method: the paths its scope held; null when the plan cannot be read. */
  scope: Record<string, string[] | null>;
  /** The paths the review examined (its subjects without the coverage gaps); null when unknown. */
  examined: string[] | null;
}

/** One file changed between the two revisions; paths are workspace-relative with "/". */
export interface FileChange {
  path: string;
  previousPath: string | null;
  change: "added" | "modified" | "renamed" | "removed";
  /** false for a rename that kept the content. */
  contentChanged: boolean;
  /** The changed lines on the later side, [first, last] inclusive (a deletion marks the lines around it); null: the whole file. */
  lines: Array<[number, number]> | null;
}

export interface RevisionChanges {
  from: string;
  /** The later commit, or null when the later side is the working tree as it is now. */
  to: string | null;
  files: FileChange[];
}

/** What the comparison checks beyond the two reviews' occurrences, gathered by the loader (or written by a test). */
export interface ComparisonFacts {
  earlier: ReviewSide;
  later: ReviewSide;
  /** null when the changes between the revisions could not be read. */
  changes: RevisionChanges | null;
  /**
   * By prior ref: a test of the finding's own assertion that reproduced on the earlier code (`reproduced`) and passes on
   * the later revision (`passes`), each the attempt that shows it. A control case is never read here.
   */
  tests: Record<OccurrenceRef, { reproduced: string | null; passes: string | null }>;
  /** By later ref: a rejected occurrence whose challenge cited evidence it read, with who rejected it. */
  rejections: Record<OccurrenceRef, string>;
}

export interface PriorEntry {
  ref: OccurrenceRef;
  outcome: PriorOutcome;
  matched: OccurrenceRef | null;
  reason: PriorReason;
  method: string;
  /** Scrubbed model text. */
  title: string;
  severity: Occurrence["severity"];
  path: string;
  line: number | null;
  /** What supports a verified correction or a withdrawal: the attempt, or who rejected it. */
  evidence: string | null;
}

export interface CurrentEntry {
  ref: OccurrenceRef;
  outcome: CurrentOutcome;
  reason: CurrentReason;
  method: string;
  title: string;
  severity: Occurrence["severity"];
  path: string;
  line: number | null;
}

export interface ReviewComparison {
  schemaVersion: 1;
  earlier: ReviewFacts;
  later: ReviewFacts;
  comparable: { ok: boolean; reasons: ComparableReason[] };
  prior: PriorEntry[];
  current: CurrentEntry[];
  ambiguous: { earlier: OccurrenceRef[]; later: OccurrenceRef[] }[];
  totals: {
    prior: Record<PriorOutcome, number>;
    current: Record<CurrentOutcome, number>;
    priorCount: number;
    currentCount: number;
    ambiguous: number;
  };
}

const SEVERITY_RANK: Record<Occurrence["severity"], number> = { nit: 0, suggestion: 1, important: 2, blocking: 3 };
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const normalPath = (p: string): string => p.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/{2,}/g, "/").trim();
const guaranteeOf = (o: Occurrence): string => str(o.details.guarantee_key) || str(o.details.guarantee);
const inLines = (line: number, ranges: Array<[number, number]>): boolean => ranges.some(([a, b]) => line >= a && line <= b);

/** Where the comparable verdict comes from: the facts of both sides, and whether the changes could be read. */
function comparability(facts: ComparisonFacts): { ok: boolean; reasons: ComparableReason[] } {
  const { earlier, later } = facts;
  const reasons: ComparableReason[] = [];
  const e = earlier.facts;
  const l = later.facts;
  if (e.report.kind === l.report.kind && e.report.id === l.report.id) reasons.push("SAME_REVIEW");
  if (earlier.repository !== later.repository) reasons.push("DIFFERENT_REPOSITORY");
  if (e.startedAt && l.startedAt && e.startedAt > l.startedAt) reasons.push("EARLIER_IS_NEWER");
  if (e.revision === null || l.revision === null) reasons.push("REVISION_UNKNOWN");
  if (e.methods.some((m) => !l.methods.includes(m))) reasons.push("METHODS_DIFFER");
  for (const method of e.methods) {
    const before = earlier.scope[method] ?? null;
    const after = later.scope[method] ?? null;
    if (l.methods.includes(method) && (before === null || after === null || before.some((p) => !after.includes(followed(facts.changes, p) ?? p)))) {
      reasons.push("SCOPE_NARROWER");
      break;
    }
  }
  const valueOf = (options: EffectiveRunOption[], id: string): string | undefined => options.find((o) => o.id === id)?.value;
  const ids = new Set([...e.options, ...l.options].map((o) => o.id));
  if ([...ids].some((id) => valueOf(e.options, id) !== valueOf(l.options, id))) reasons.push("OPTIONS_DIFFER");
  if (!e.coverage.complete || !l.coverage.complete) reasons.push("INCOMPLETE_REVIEW");
  if (e.dirty === true) reasons.push("EARLIER_DIRTY");
  if (l.dirty === true && facts.changes?.to === null) reasons.push("LATER_WORKING_TREE");
  if (facts.changes === null) reasons.push("CHANGES_UNKNOWN");
  return { ok: !reasons.some((r) => BLOCKING.includes(r)), reasons };
}

/** The later path of an earlier one: its rename followed; null when the file was removed. */
function followed(changes: RevisionChanges | null, earlierPath: string): string | null {
  const p = normalPath(earlierPath);
  const change = changes?.files.find((f) => (f.previousPath ?? f.path) === p && f.change !== "added");
  if (!change) return p;
  return change.change === "removed" ? null : change.path;
}

/** Whether the code an earlier location concerns changed: its file's content changed or the file was removed. */
function changedSince(changes: RevisionChanges, earlierPath: string): boolean {
  const p = normalPath(earlierPath);
  const change = changes.files.find((f) => (f.previousPath ?? f.path) === p && f.change !== "added");
  return change !== undefined && (change.change === "removed" || change.contentChanged);
}

/** The pairs of prior and later occurrences, each consumed once, and the ties left unresolved. */
function matchOccurrences(priors: Occurrence[], laters: Occurrence[], changes: RevisionChanges | null): { pairs: Map<OccurrenceRef, Occurrence>; ambiguous: { earlier: Occurrence[]; later: Occurrence[] }[] } {
  const pairs = new Map<OccurrenceRef, Occurrence>();
  const consumed = new Set<OccurrenceRef>();
  const tied = new Set<OccurrenceRef>();
  const ambiguous: { earlier: Occurrence[]; later: Occurrence[] }[] = [];
  const pair = (p: Occurrence, l: Occurrence): void => {
    pairs.set(p.ref, l);
    consumed.add(l.ref);
  };
  const free = (l: Occurrence): boolean => !consumed.has(l.ref);
  const open = (p: Occurrence): boolean => !pairs.has(p.ref) && !tied.has(p.ref);
  const sameLocation = (p: Occurrence, l: Occurrence): boolean => p.line !== null && l.line === p.line && followed(changes, p.path) === normalPath(l.path);

  // 1. Equal matchKey.
  const keys = [...new Set(priors.map((p) => p.matchKey))];
  for (const key of keys) {
    const ps = priors.filter((p) => p.matchKey === key && open(p));
    const ls = laters.filter((l) => l.matchKey === key && free(l));
    if (ps.length === 0 || ls.length === 0) continue;
    if (ps.length === 1 && ls.length === 1) {
      pair(ps[0]!, ls[0]!);
      continue;
    }
    for (const p of ps) {
      const here = ls.filter((l) => free(l) && sameLocation(p, l));
      if (here.length === 1 && ps.filter((q) => open(q) && sameLocation(q, here[0]!)).length === 1) pair(p, here[0]!);
    }
    const restP = ps.filter(open);
    const restL = ls.filter(free);
    if (restP.length > 0 && restL.length > 0) {
      ambiguous.push({ earlier: restP, later: restL });
      for (const p of restP) tied.add(p.ref);
      for (const l of restL) consumed.add(l.ref);
    }
  }

  // 2. One compatible candidate: category, guarantee and path with the rename followed.
  const compatible = (p: Occurrence, l: Occurrence): boolean => p.category === l.category && guaranteeOf(p) === guaranteeOf(l) && followed(changes, p.path) === normalPath(l.path);
  const waiting = priors.filter(open);
  const candidates = new Map(waiting.map((p) => [p.ref, laters.filter((l) => free(l) && compatible(p, l))]));
  const seen = new Set<OccurrenceRef>();
  for (const p of waiting) {
    if (seen.has(p.ref) || (candidates.get(p.ref) ?? []).length === 0) continue;
    // The connected group of priors and candidates that share any candidate.
    const groupP = new Map<OccurrenceRef, Occurrence>([[p.ref, p]]);
    const groupL = new Map<OccurrenceRef, Occurrence>();
    const queue = [p];
    while (queue.length > 0) {
      const q = queue.shift()!;
      seen.add(q.ref);
      for (const l of candidates.get(q.ref) ?? []) {
        if (groupL.has(l.ref)) continue;
        groupL.set(l.ref, l);
        for (const other of waiting) if (!groupP.has(other.ref) && (candidates.get(other.ref) ?? []).some((c) => c.ref === l.ref)) {
          groupP.set(other.ref, other);
          queue.push(other);
        }
      }
    }
    if (groupP.size === 1 && groupL.size === 1) {
      pair(p, [...groupL.values()][0]!);
      continue;
    }
    ambiguous.push({ earlier: [...groupP.values()], later: [...groupL.values()] });
    for (const q of groupP.values()) tied.add(q.ref);
    for (const l of groupL.values()) consumed.add(l.ref);
  }
  return { pairs, ambiguous };
}

/**
 * The comparison of an earlier review with a later one. Pure: everything beyond the two reviews' occurrences comes in
 * `facts`, which the loader gathers from the stored records and Git.
 */
export function compareReviews(earlier: ReviewEvidence, later: ReviewEvidence, facts: ComparisonFacts): ReviewComparison {
  const comparable = comparability(facts);
  // A rejected candidate of the earlier review was never a finding: nothing to reassess.
  const priors = earlier.occurrences.filter((o) => o.recordedStatus !== "rejected" && o.status !== "rejected");
  const laters = later.occurrences;
  const { pairs, ambiguous } = matchOccurrences(priors, laters, facts.changes);
  const tiedPrior = new Set(ambiguous.flatMap((a) => a.earlier.map((o) => o.ref)));
  const tiedLater = new Set(ambiguous.flatMap((a) => a.later.map((o) => o.ref)));
  const l = facts.later.facts;

  const prior: PriorEntry[] = priors.map((p) => {
    const matched = pairs.get(p.ref) ?? null;
    const entry = (outcome: PriorOutcome, reason: PriorReason, evidence: string | null = null): PriorEntry => ({
      ref: p.ref,
      outcome,
      matched: matched?.ref ?? null,
      reason,
      method: p.method,
      title: scrub(p.title),
      severity: p.severity,
      path: p.path,
      line: p.line,
      evidence,
    });
    const insufficient = (reason: PriorReason): PriorEntry => entry("insufficient-reassessment", reason);
    if (!comparable.ok) return insufficient("NOT_COMPARABLE");
    if (tiedPrior.has(p.ref)) return insufficient("AMBIGUOUS");
    if (matched && matched.status !== "rejected") {
      if (matched.status === "unresolved") return insufficient("LATER_UNRESOLVED");
      return SEVERITY_RANK[matched.severity] < SEVERITY_RANK[p.severity] ? entry("partially-improved", "SEVERITY_REDUCED") : entry("persistent", "STILL_SUPPORTED");
    }
    // Nothing below may mark a finding fixed unless the later review looked for it the same way, where it was.
    if (!l.methods.includes(p.method)) return insufficient("METHOD_NOT_RUN");
    if (l.coverage.incomplete.includes(p.method)) return insufficient("METHOD_INCOMPLETE");
    if (facts.changes === null) return insufficient("CHANGES_UNKNOWN");
    const target = followed(facts.changes, p.path);
    if (target === null) return insufficient("FILE_REMOVED");
    const scope = facts.later.scope[p.method] ?? null;
    if (scope === null || !scope.includes(target)) return insufficient("SCOPE_NOT_COVERED");
    const changed = changedSince(facts.changes, p.path);
    if (matched) {
      const by = facts.rejections[matched.ref] ?? null;
      if (by === null) return insufficient("NO_DIRECT_CHECK");
      return changed ? entry("verified-correction", "CHALLENGE_REJECTED_CHANGED", by) : entry("withdrawn", "CHALLENGE_REJECTED_UNCHANGED", by);
    }
    const test = facts.tests[p.ref];
    if (test?.reproduced && test.passes) return changed ? entry("verified-correction", "TEST_PASSES_NOW", test.passes) : insufficient("TEST_PASSES_ON_UNCHANGED_CODE");
    return insufficient("NO_MATCH");
  });

  const current: CurrentEntry[] = laters
    .filter((o) => o.status !== "rejected" && !consumed(o.ref) && !tiedLater.has(o.ref))
    .map((o) => {
      const entry = (outcome: CurrentOutcome, reason: CurrentReason): CurrentEntry => ({ ref: o.ref, outcome, reason, method: o.method, title: scrub(o.title), severity: o.severity, path: o.path, line: o.line });
      if (!comparable.ok) return entry("origin-unknown", "NOT_COMPARABLE");
      if (facts.changes === null) return entry("origin-unknown", "CHANGES_UNKNOWN");
      const p = normalPath(o.path);
      const change = facts.changes.files.find((f) => f.path === p && f.change !== "removed");
      const touched = change !== undefined && (change.change === "added" || change.contentChanged);
      if (!touched) return entry("existing-newly-found", "LINES_UNCHANGED");
      if (o.line === null) return entry("origin-unknown", "LINE_UNKNOWN");
      if (change.lines !== null && !inLines(o.line, change.lines)) return entry("existing-newly-found", "LINES_UNCHANGED");
      const earlierPath = change.change === "added" ? null : (change.previousPath ?? change.path);
      const examined = earlierPath !== null && (facts.earlier.examined ?? []).includes(earlierPath);
      return examined ? entry("introduced-by-repair", "LINES_CHANGED_BY_REPAIR") : entry("origin-unknown", "NOT_EXAMINED_EARLIER");
    });

  function consumed(ref: OccurrenceRef): boolean {
    for (const m of pairs.values()) if (m.ref === ref) return true;
    return false;
  }

  const totals: ReviewComparison["totals"] = {
    prior: Object.fromEntries(PRIOR_OUTCOMES.map((o) => [o, prior.filter((e) => e.outcome === o).length])) as Record<PriorOutcome, number>,
    current: Object.fromEntries(CURRENT_OUTCOMES.map((o) => [o, current.filter((e) => e.outcome === o).length])) as Record<CurrentOutcome, number>,
    priorCount: prior.length,
    currentCount: current.length,
    ambiguous: ambiguous.length,
  };
  return {
    schemaVersion: 1,
    earlier: facts.earlier.facts,
    later: facts.later.facts,
    comparable,
    prior,
    current,
    ambiguous: ambiguous.map((a) => ({ earlier: a.earlier.map((o) => o.ref), later: a.later.map((o) => o.ref) })),
    totals,
  };
}

// ---- the loader: the facts of two stored reviews --------------------------------------------------------------------

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** A review named on a command line or in a query: "run:<id>", "selection:<id>", or a bare run ID (its queue when it has one). */
export function parseReviewName(home: string, workspaceId: string, name: string): ReportIdentity | null {
  const m = /^(?:(run|selection):)?(.+)$/.exec(name.trim());
  if (!m || !isSemanticRunId(m[2]!)) return null;
  const id = m[2]!;
  if (m[1] === "run") return { kind: "run", id };
  const selection = findSelection(home, workspaceId, id);
  if (m[1] === "selection") return selection ? { kind: "selection", id: selection.selectionId } : { kind: "selection", id };
  return selection ? { kind: "selection", id: selection.selectionId } : { kind: "run", id };
}

/** The scope of a run: the subjects of its plan (examined now or carried by reuse); null when the plan cannot be read. */
function scopeOfRun(view: SemanticRunView): string[] | null {
  const resolution = isRec(view.plan?.scope) && isRec(view.plan.scope.resolution) ? view.plan.scope.resolution : null;
  if (!resolution || !Array.isArray(resolution.subjects)) return null;
  return resolution.subjects.filter(isRec).map((s) => normalPath(str(s.path))).filter((p) => p !== "");
}

/** The incomplete outcome of a run: it did not finish, or its review timed out or was invalid. */
const incompleteRun = (view: SemanticRunView): boolean => !view.complete || view.partial || view.lifecycle !== "settled" || (view.reviewState !== null && view.reviewState !== "completed");

/** The facts of one stored review. */
export function reviewSide(report: ReportIdentity, runs: SemanticRunView[], ctx: EvidenceContext): ReviewSide {
  const first = runs[0];
  const source = first?.identity?.source ?? null;
  const resolution = isRec(first?.plan?.scope) && isRec(first.plan.scope.resolution) ? first.plan.scope.resolution : null;
  const spec = isRec(resolution?.spec) ? resolution.spec : null;
  const resolvedBase = isRec(spec?.resolved) && isRec(spec.resolved.base) ? spec.resolved.base : null;
  const completion = isRec(resolution?.completion) ? resolution.completion : null;
  const scope: Record<string, string[] | null> = {};
  const examined = new Set<string>();
  let examinedKnown = true;
  let subjects = 0;
  let examinedCount = 0;
  let notExamined = 0;
  const incomplete: string[] = [];
  for (const view of runs) {
    const paths = scopeOfRun(view);
    for (const method of view.methods) scope[method] = paths;
    const coverage = isRec(ctx.investigationOf(view.runId)?.coverage) ? (ctx.investigationOf(view.runId)!.coverage as Rec) : null;
    subjects += num(coverage?.subjects);
    examinedCount += num(coverage?.examined);
    notExamined += num(coverage?.notExamined);
    const gaps = new Set(list(coverage?.gaps).filter(isRec).map((g) => normalPath(str(g.path))).filter((p) => p !== ""));
    if (paths === null) examinedKnown = false;
    else for (const p of paths) if (!gaps.has(p)) examined.add(p);
    if (incompleteRun(view)) incomplete.push(...view.methods);
  }
  const options = runs.flatMap((v) => v.result?.semanticRun?.effectiveOptions ?? []);
  const uniqueOptions = options.filter((o, i) => options.findIndex((x) => x.id === o.id) === i);
  return {
    facts: {
      report,
      runs: runs.map((r) => r.runId),
      startedAt: first?.startedAt ?? null,
      revision: source?.commit ?? null,
      dirty: source?.dirty ?? null,
      base: resolvedBase ? (str(resolvedBase.ref) || str(resolvedBase.commit) || null) : null,
      methods: [...new Set(runs.flatMap((r) => r.methods))],
      scope: { mode: str(spec?.mode) || null, subjects: num(completion?.subjects), claim: str(completion?.claim) || null },
      options: uniqueOptions,
      coverage: { subjects, examined: examinedCount, notExamined, complete: incomplete.length === 0, incomplete: [...new Set(incomplete)] },
    },
    repository: source?.repository?.id ?? null,
    scope,
    examined: examinedKnown ? [...examined].sort() : null,
  };
}

/** Unquotes a path as Git writes it in a patch header ("a/x" or "\"a/x\\tb\""). */
function patchPath(raw: string): string {
  let text = raw.trim();
  if (text.startsWith('"') && text.endsWith('"')) {
    const bytes: number[] = [];
    const body = text.slice(1, -1);
    for (let i = 0; i < body.length; i++) {
      const c = body[i]!;
      if (c !== "\\") {
        bytes.push(...Buffer.from(c, "utf8"));
        continue;
      }
      const next = body[i + 1] ?? "";
      if (/[0-7]/.test(next)) {
        bytes.push(parseInt(body.slice(i + 1, i + 4), 8));
        i += 3;
        continue;
      }
      const escapes: Record<string, string> = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\", a: "\x07", b: "\b", f: "\f", v: "\v" };
      bytes.push(...Buffer.from(escapes[next] ?? next, "utf8"));
      i += 1;
    }
    text = Buffer.from(bytes).toString("utf8");
  }
  return normalPath(text.replace(/^[ab]\//, ""));
}

/** The files of a `git diff -U0 -M` patch with the later side's changed lines. */
export function parseZeroContextPatch(patch: string): FileChange[] {
  const out: FileChange[] = [];
  let file: FileChange | null = null;
  let oldName: string | null = null;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      file = { path: "", previousPath: null, change: "modified", contentChanged: false, lines: [] };
      oldName = null;
      out.push(file);
      continue;
    }
    if (!file) continue;
    if (line.startsWith("new file mode")) {
      file.change = "added";
      file.contentChanged = true;
      file.lines = null;
    } else if (line.startsWith("deleted file mode")) {
      file.change = "removed";
      file.contentChanged = true;
    } else if (line.startsWith("rename from ")) {
      file.previousPath = patchPath(line.slice("rename from ".length));
      file.change = "renamed";
    } else if (line.startsWith("rename to ")) {
      file.path = patchPath(line.slice("rename to ".length));
    } else if (line.startsWith("--- ")) {
      oldName = line.slice(4) === "/dev/null" ? null : patchPath(line.slice(4));
    } else if (line.startsWith("+++ ")) {
      const name = line.slice(4) === "/dev/null" ? null : patchPath(line.slice(4));
      if (file.path === "") file.path = name ?? oldName ?? "";
    } else if (line.startsWith("Binary files ")) {
      file.contentChanged = true;
      file.lines = null;
    } else if (line.startsWith("@@ ")) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m) continue;
      file.contentChanged = true;
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      // A deletion marks the lines on either side of where the code was.
      if (file.lines) file.lines.push(count === 0 ? [Math.max(1, start), start + 1] : [start, start + count - 1]);
    }
  }
  for (const f of out) {
    // A header without ---/+++ (a pure rename, a mode change): the name comes from the diff line's paths, already set by a rename.
    if (f.path === "" && f.previousPath) f.path = f.previousPath;
  }
  return out.filter((f) => f.path !== "" && (f.contentChanged || f.change === "renamed"));
}

/**
 * The changes between the earlier revision and the later one, inside the workspace, through the guarded Git helper.
 * A later review of a working tree is read against the working tree as it is now, when HEAD is still its commit (the
 * comparison says so); an earlier review of a working tree cannot be reconstructed, so its changes are unknown.
 */
export function revisionChanges(workspacePath: string, earlier: ReviewFacts, later: ReviewFacts, env: NodeJS.ProcessEnv = process.env): RevisionChanges | null {
  if (!earlier.revision || !later.revision || earlier.dirty === true) return null;
  const git = gitContext(workspacePath, env);
  if (!git.repository) return null;
  const workingTree = later.dirty === true;
  if (workingTree && git.head !== later.revision) return null;
  const args = ["diff", "-U0", "-M", "--no-color", "--no-ext-diff", "--relative", earlier.revision, ...(workingTree ? [] : [later.revision]), "--"];
  const r = runGit(git.git, args, workspacePath, env);
  if (r.status !== 0) return null;
  return { from: earlier.revision, to: workingTree ? null : later.revision, files: parseZeroContextPatch(r.stdout) };
}

/** The proposals of a run with the finding each is about. */
function proposalsAbout(ctx: EvidenceContext, view: SemanticRunView, ref: OccurrenceRef): RegressionProposal[] {
  const read = ctx.proposalsOf(view.runId);
  return read.state === "ok" ? read.proposals.filter((p) => p.origin.occurrence === ref) : [];
}

/** The tests of the earlier review's findings: reproduced on the earlier code, and passing on the later revision. */
function testsOf(earlierCtx: EvidenceContext, earlierRuns: SemanticRunView[], laterRuns: SemanticRunView[], later: ReviewFacts, priors: Occurrence[]): ComparisonFacts["tests"] {
  const out: ComparisonFacts["tests"] = {};
  for (const p of priors) {
    // Reproduced before: the earlier evidence basis says a test of its own assertion reproduced it.
    const reproduced = basisOf(p, earlierCtx).find((b) => b.basis === "runtime-reproduction" || b.basis === "regression-proven") ?? null;
    let passes: string | null = null;
    for (const run of earlierRuns) {
      for (const proposal of proposalsAbout(earlierCtx, run, p.ref)) {
        if (proposal.kind !== "test" || proposal.expected.assertion === null) continue;
        const ref = `${run.runId}/${proposal.id}`;
        // Attempts of this very test (its digest), in the earlier run folder or in the later review's folders.
        const attempts = [run, ...laterRuns].flatMap((v) => proposalAttempts(v.dir, ref, proposal.sha256).filter((a) => a.digest === proposal.sha256));
        const passing = attempts.find((a) => !a.skipped && a.tree.commit === later.revision && caseNamed(a.run.cases, proposal.expected.assertion!)?.status === "passed");
        if (passing) passes = passing.attemptId;
      }
    }
    if (reproduced || passes) out[p.ref] = { reproduced: reproduced ? reproduced.by || reproduced.basis : null, passes };
  }
  return out;
}

/** The later rejections whose challenge cited evidence it read (traced in the code, or confirmed by a fresh context). */
function rejectionsOf(laterCtx: EvidenceContext): Record<OccurrenceRef, string> {
  const out: Record<OccurrenceRef, string> = {};
  for (const o of laterCtx.occurrences.filter((x) => x.recordedStatus === "rejected")) {
    const read = basisOf(o, laterCtx).find((b) => (b.basis === "traced-code" || b.basis === "independent-confirmation") && b.link !== null);
    if (read) out[o.ref] = read.by || read.basis;
  }
  return out;
}

export type ComparisonLoad = { ok: true; comparison: ReviewComparison } | { ok: false; code: "EARLIER_NOT_FOUND" | "LATER_NOT_FOUND"; id: string };

/**
 * The comparison of two stored reviews of one workspace. Reads both reviews' records and the changes between their
 * revisions; writes nothing. Each review's evidence is built without a comparison of its own.
 */
export function loadReviewComparison(input: { home: string; workspaceId: string; workspacePath?: string; earlier: ReportIdentity; later: ReportIdentity; env?: NodeJS.ProcessEnv }): ComparisonLoad {
  const { home, workspaceId } = input;
  const earlierRuns = runsOfReport(home, workspaceId, input.earlier);
  if (earlierRuns.length === 0) return { ok: false, code: "EARLIER_NOT_FOUND", id: input.earlier.id };
  const laterRuns = runsOfReport(home, workspaceId, input.later);
  if (laterRuns.length === 0) return { ok: false, code: "LATER_NOT_FOUND", id: input.later.id };
  const earlierCtx = evidenceContext(home, workspaceId, input.earlier, earlierRuns, null);
  const laterCtx = evidenceContext(home, workspaceId, input.later, laterRuns, null);
  // Only the occurrences are read: a review's sections are not needed to compare it, and none asks for a comparison.
  const earlierEvidence = evidenceOf(earlierCtx, []);
  const laterEvidence = evidenceOf(laterCtx, []);
  const earlier = reviewSide(input.earlier, earlierRuns, earlierCtx);
  const later = reviewSide(input.later, laterRuns, laterCtx);
  // The workspace the later review judged, when the caller does not name it.
  const workspacePath = input.workspacePath ?? laterRuns[0]?.result?.workspace.path ?? null;
  const changes = workspacePath ? revisionChanges(workspacePath, earlier.facts, later.facts, input.env) : null;
  const priors = earlierEvidence.occurrences.filter((o) => o.recordedStatus !== "rejected");
  const facts: ComparisonFacts = {
    earlier,
    later,
    changes,
    tests: testsOf(earlierCtx, earlierRuns, laterRuns, later.facts, priors),
    rejections: rejectionsOf(laterCtx),
  };
  return { ok: true, comparison: compareReviews(earlierEvidence, laterEvidence, facts) };
}
