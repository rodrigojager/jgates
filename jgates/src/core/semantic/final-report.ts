// The final report of Semantic work: one run, or a queue of several methods run one after the other. It answers what a
// person asks when the work ends: what was found (every finding of every method in one list, the same problem found by
// more than one method shown once), what did not conclude and why, and what it cost. It is computed from the runs'
// own records each time it is asked for; nothing new is stored, so it cannot disagree with them.
//
// The reasons are given as codes and facts (never as sentences): the screen words them in the person's language.
import fs from "node:fs";
import path from "node:path";
import { scrub } from "../agent-context/index.js";
import { INVESTIGATION_RECORD } from "../semantic-executor/index.js";
import { mascotForStage } from "../semantic-mascots/index.js";
import { matchKeyOf, occurrencesOf } from "../semantic-evidence/occurrences.js";
import type { OccurrenceRef } from "../semantic-evidence/types.js";
import type { SeriesSlice } from "../semantic-scope/types.js";
import type { Explanation, ReportRunOption, ReviewHeadline } from "./report-text.js";
import { selectionView, type SelectionEntryState, type SemanticSelection } from "./selection.js";
import { readSemanticRun, recordedRunOptions, type SemanticRunView } from "./store.js";
import { reproductionIndex, runReproduction, type FindingReproductionView, type RunReproduction } from "./reproduction.js";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** Why a run ended without a favorable result: a kind and its facts (worded by ./report-text). */
export type SemanticExplanation = Explanation;
export type { ReviewHeadline } from "./report-text.js";

/**
 * Why a run ended without a favorable result, as facts a screen words in the person's language: the evidence record
 * keeps its reasons in English, under stable codes. Null when the outcome has no reason, or one this does not know
 * (the recorded text is then what there is to show).
 */
export function explanationOf(outcome: Rec | null, investigation: Rec | null): SemanticExplanation | null {
  if (!outcome) return null;
  if (outcome.code === "METHOD_NOT_APPLICABLE") {
    const applicability = isRec(investigation?.applicability) ? investigation.applicability : null;
    return { kind: "not-applicable", cause: text(applicability?.code), recorded: text(applicability?.reason) };
  }
  if (outcome.code === "NO_TOOL_BACKEND") return { kind: "no-tool-backend" };
  if (outcome.code === "MASKING_TOOLS_UNSUPPORTED") return { kind: "masking-tools" };
  if (outcome.state === "invalid") {
    const conclusion = isRec(outcome.conclusion) ? outcome.conclusion : null;
    return { kind: "invalid", cause: text(conclusion?.reasonCode), details: list(conclusion?.reasons).filter((r): r is string => typeof r === "string") };
  }
  if (outcome.state === "budget-exhausted") {
    const budget = isRec(investigation?.budget) ? investigation.budget : null;
    const exhausted = isRec(budget?.exhausted) ? budget.exhausted : null;
    const pending = list(investigation?.candidates).filter(isRec).filter((c) => c.status === "unresolved" || c.status === "open").length;
    // A coverage pass that the budget stopped: the files it did not get to read are part of the answer.
    const coverage = isRec(investigation?.coverage) ? investigation.coverage : null;
    const stoppedPass = isRec(coverage?.pass) && coverage.pass.stopped === "budget";
    const unread = stoppedPass ? list(coverage?.gaps).filter(isRec).filter((g) => g.code === "NOT_EXAMINED").map((g) => text(g.path)).filter((p): p is string => p !== null) : [];
    return { kind: "budget", dimension: text(exhausted?.dimension), stage: text(exhausted?.stage), pending, ...(unread.length > 0 ? { unread } : {}) };
  }
  if (outcome.reason === "cancelled") return { kind: "cancelled" };
  return null;
}

/** The unfinished work at the end of a review, using the original candidate and source evidence. */
export function headlineOf(input: {
  decision: SemanticRunView["decision"];
  investigation: Rec | null;
  explanation: SemanticExplanation | null;
  source: ReviewHeadline["source"];
  unresolved: number;
}): ReviewHeadline | null {
  if (input.decision !== "incomplete") return null;
  const { investigation, explanation, source, unresolved } = input;
  const coverage = isRec(investigation?.coverage) ? investigation.coverage : null;
  const sourceUnfinished = (typeof coverage?.notExamined === "number" && coverage.notExamined > 0) || unresolved > 0;

  const exhausted = explanation?.kind === "budget" ? explanation.stage : null;
  // The module id goes with the stage id: two methods may give one stage id to different phases (`triage`).
  const moduleId = isRec(investigation?.module) ? text(investigation.module.id) : null;
  const mascot = exhausted ? mascotForStage(moduleId && !exhausted.includes("/") ? `${moduleId}/${exhausted}` : exhausted) : null;
  const candidates = { confirmed: 0, pending: 0 };
  for (const candidate of list(investigation?.candidates).filter(isRec)) {
    if (candidate.status === "confirmed") candidates.confirmed++;
    if (candidate.status === "open" || candidate.status === "unresolved" || candidate.status === "needs-validation") candidates.pending++;
  }
  const confirmationUnfinished = (explanation?.pending ?? 0) > 0 || mascot === "verdict" || mascot === "seal";
  const phase = sourceUnfinished ? (confirmationUnfinished ? "both" : "source") : confirmationUnfinished ? "confirmation" : null;
  return phase ? { phase, source, candidates } : null;
}

/** The investigation record of a run: the one its outcome carries, else the file of the run folder. */
export function investigationRecordOf(view: SemanticRunView): Rec | null {
  const fromOutcome: unknown = (view.result?.semanticRun?.outcome as { investigation?: unknown } | undefined)?.investigation;
  if (isRec(fromOutcome)) return fromOutcome;
  try {
    const value: unknown = JSON.parse(fs.readFileSync(path.join(view.dir, INVESTIGATION_RECORD), "utf8"));
    return isRec(value) ? value : null;
  } catch {
    return null;
  }
}

/** One finding as one run recorded it. */
export interface FindingRecord {
  method: string;
  runId: string;
  severity: string;
  confirmation: string;
  category: string;
  message: string;
  path: string | null;
  line: number | null;
  /** "<runId>/<candidateId>" of the candidate it concludes; null for a finding the conclusion did not link. */
  ref?: string | null;
}

/** One problem: the records of it, by every method that found it. */
export interface FinalFinding {
  /** Stable within one report: what was merged under it. */
  key: string;
  severity: string;
  /** confirmed when any record of it is confirmed. */
  confirmation: string;
  category: string;
  title: string;
  /** What the record says after its title, from the record that weighs most. */
  detail: string;
  locations: Array<{ path: string; line: number | null }>;
  /** The methods that found it, with the run of each, in the order they ran. */
  sources: Array<{ method: string; runId: string }>;
  /** How many records were put together here. */
  records: number;
  /** The title and the detail without anything that looks like a secret or a personal value: what leaves the screen. */
  safe: { title: string; detail: string };
  /** The occurrences put together here ("<runId>/<candidateId>"); empty when no record was linked to a candidate. */
  refs: string[];
}

const SEVERITY_ORDER = ["blocking", "important", "suggestion", "nit"];
const severityRank = (severity: string): number => {
  const at = SEVERITY_ORDER.indexOf(severity);
  return at === -1 ? SEVERITY_ORDER.length : at;
};

/** A record's message is "title: what the reviewer says about it" (the executor writes it so). */
export function splitFindingMessage(message: string): { title: string; detail: string } {
  const at = message.indexOf(": ");
  return at > 0 && at <= 160 ? { title: message.slice(0, at).trim(), detail: message.slice(at + 2).trim() } : { title: message.trim(), detail: "" };
}

/**
 * Puts the records of one problem together: the same category and the same title, whatever the method. Two findings
 * that only look alike stay apart; what is merged keeps every place and every method, so nothing is lost by it. The
 * result goes from the most to the least serious, confirmed before those waiting for validation.
 */
export function consolidateFindings(records: FindingRecord[], keyOf?: (record: FindingRecord) => string): FinalFinding[] {
  const groups = new Map<string, FindingRecord[]>();
  for (const record of records) {
    const key = keyOf ? keyOf(record) : `${record.category.toLowerCase()}|${splitFindingMessage(record.message).title.toLowerCase().replace(/\s+/g, " ")}`;
    const group = groups.get(key);
    if (group) group.push(record);
    else groups.set(key, [record]);
  }
  const weight = (r: FindingRecord): number => severityRank(r.severity) * 2 + (r.confirmation === "confirmed" ? 0 : 1);
  const findings = [...groups.entries()].map(([key, group]): FinalFinding => {
    const lead = [...group].sort((a, b) => weight(a) - weight(b))[0] as FindingRecord;
    const { title, detail } = splitFindingMessage(lead.message);
    const locations: FinalFinding["locations"] = [];
    const sources: FinalFinding["sources"] = [];
    const refs: string[] = [];
    for (const r of group) {
      if (r.path !== null && !locations.some((l) => l.path === r.path && l.line === r.line)) locations.push({ path: r.path, line: r.line });
      if (!sources.some((s) => s.runId === r.runId)) sources.push({ method: r.method, runId: r.runId });
      if (r.ref && !refs.includes(r.ref)) refs.push(r.ref);
    }
    return {
      key,
      severity: lead.severity,
      confirmation: group.some((r) => r.confirmation === "confirmed") ? "confirmed" : lead.confirmation,
      category: lead.category,
      title,
      detail,
      locations,
      sources,
      records: group.length,
      safe: { title: scrub(title), detail: scrub(detail) },
      refs,
    };
  });
  return findings.sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || Number(b.confirmation === "confirmed") - Number(a.confirmation === "confirmed") || a.title.localeCompare(b.title));
}

/** One review of the report: how it ended and, when it did not conclude, why. */
export interface FinalReview {
  method: string;
  /** Null for a method of a queue that never started. */
  runId: string | null;
  state: SelectionEntryState;
  /** The run finished and examined all it had to. */
  complete: boolean;
  explanation: SemanticExplanation | null;
  /** The reason as recorded (in the language the run was started in, or English for a machine error). */
  reason: string | null;
  findings: number;
  calls: number;
  durationMs: number | null;
  /** The slice of the series this review compared; present only in the report of a series. */
  slice?: SeriesSlice | null;
}

/**
 * What a series observed across its slices, linked by the match key of each occurrence. These are observations, never
 * attributions: a slice that did not finish, or that looked elsewhere, gives the same observation, so a reader takes
 * each with the state and coverage of the slices it rests on.
 */
export interface FinalSeries {
  /** Every slice of the series, in the order they run (the steps, then the whole). */
  slices: SeriesSlice[];
  /** By finding key: the index of the first slice the finding was seen in. */
  firstSeenAt: Record<string, number>;
  /** Occurrences of the whole comparison whose finding no step saw. */
  wholeOnly: OccurrenceRef[];
  /** Occurrences a step saw whose finding the comparison of the tip (the whole, or the only step) did not see: the first one of each finding. */
  absentAtTip: OccurrenceRef[];
}

export interface SemanticFinalReport {
  schemaVersion: 1;
  /** A queue of several methods, or one run on its own. */
  kind: "selection" | "run";
  id: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** Still being worked on: the report is what there is so far. */
  live: boolean;
  workspace: { name: string | null };
  provider: string | null;
  model: string | null;
  rigor: string | null;
  scope: string | null;
  /** The run options the reviews used (result.semanticRun.effectiveOptions of the first review), with their origin. */
  options: ReportRunOption[];
  counts: Record<SelectionEntryState, number>;
  /** Finding records before the same problem was put together. */
  records: number;
  findings: FinalFinding[];
  reviews: FinalReview[];
  usage: { calls: number; durationMs: number };
  /** The report of a series: its reviews carry their slice, and its findings are linked across slices. Absent otherwise. */
  series?: FinalSeries;
}

/** One concluded finding of a run with its confirmation resolved against the reproduction runs that tried it. */
export interface ResolvedFinding {
  /** The finding as the run's conclusion recorded it. */
  finding: Rec;
  /** Its candidate ID in the run's investigation, as the conclusion names it (null: the finding names none). */
  candidateId: string | null;
  /** "<runId>/<candidateId>": the occurrence the evidence of the review shows for it (null without a candidate). */
  ref: string | null;
  /** What the run recorded (never rewritten). */
  recorded: string;
  /** What every view shows: confirmed once a reproduction confirmed it by execution, else what was recorded. */
  confirmation: string;
  /** The reproduction state of the finding, when a reproduction run concerned it. */
  link: FindingReproductionView | null;
}

/**
 * The findings of a run's conclusion, each with its confirmation as the result of the run shows it: the executor
 * writes on each finding the ID of the candidate it concludes, which is how a finding finds the reproduction that
 * confirmed it and its evidence, never by its position. One resolution for the detail view, the final report and its
 * exports, so they never disagree about a finding.
 */
export function resolvedFindings(view: SemanticRunView, reproduction: RunReproduction | null): ResolvedFinding[] {
  const conclusion: unknown = (view.result?.semanticRun?.outcome as { conclusion?: unknown } | undefined)?.conclusion;
  const concluded = list(isRec(conclusion) ? conclusion.findings : null).filter(isRec);
  return concluded.map((finding) => {
    const recorded = typeof finding.confirmation === "string" ? finding.confirmation : "needs-validation";
    const candidateId = typeof finding.candidateId === "string" && finding.candidateId !== "" ? finding.candidateId : null;
    const link = candidateId ? (reproduction?.findings.find((r) => r.candidateId === candidateId) ?? null) : null;
    return { finding, candidateId, ref: candidateId ? `${view.runId}/${candidateId}` : null, recorded, confirmation: link?.state === "confirmed" ? "confirmed" : recorded, link };
  });
}

function recordsOf(view: SemanticRunView, method: string, reproduction: RunReproduction | null): FindingRecord[] {
  return resolvedFindings(view, reproduction).map(({ finding: f, confirmation, ref }) => ({
    method,
    ref,
    runId: view.runId,
    severity: String(f.severity ?? "unknown"),
    confirmation,
    category: String(f.category ?? "general"),
    message: String(f.message ?? ""),
    path: typeof f.path === "string" ? f.path : null,
    line: typeof f.line === "number" ? f.line : null,
  }));
}

function stateOfRun(view: SemanticRunView): SelectionEntryState {
  if (view.live || view.lifecycle === "running") return "running";
  if ((view.result?.semanticRun?.outcome as { code?: unknown } | undefined)?.code === "METHOD_NOT_APPLICABLE") return "not-applicable";
  const decision = view.decision;
  return decision === "passed" || decision === "failed" || decision === "invalid" || decision === "cancelled" ? decision : "incomplete";
}

/**
 * The run options a review used, as its result records them, with what of the policy was not applied; a queue or a
 * series starts every review with the same ones.
 */
function runOptionsOf(view: SemanticRunView | null): ReportRunOption[] {
  return recordedRunOptions(view?.result);
}

function assemble(
  kind: SemanticFinalReport["kind"],
  id: string,
  live: boolean,
  given: Array<{ method: string; runId: string | null; state: SelectionEntryState; view: SemanticRunView | null; slice?: SeriesSlice | null }>,
  times: { startedAt: string | null; finishedAt: string | null },
  where: { home: string; workspaceId: string },
): SemanticFinalReport {
  // The reproduction runs of the workspace, read once: a finding they confirmed is confirmed here too.
  const index = reproductionIndex(where.home, where.workspaceId);
  // A series: its reviews grouped by slice, in the order the slices run (stable, so each slice keeps its methods' order).
  const isSeries = given.some((e) => e.slice);
  const entries = isSeries ? [...given].sort((a, b) => (a.slice?.index ?? Number.MAX_SAFE_INTEGER) - (b.slice?.index ?? Number.MAX_SAFE_INTEGER)) : given;
  const records: FindingRecord[] = [];
  const reviews: FinalReview[] = [];
  const counts: Record<SelectionEntryState, number> = { waiting: 0, running: 0, passed: 0, failed: 0, incomplete: 0, invalid: 0, cancelled: 0, "not-applicable": 0, "not-run": 0 };
  // A series links a finding across slices by the match key of its occurrence: by run, the key of each candidate.
  const matchKeys = new Map<string, string>();
  const sliceOfRun = new Map<string, SeriesSlice>();
  let first: SemanticRunView | null = null;
  for (const entry of entries) {
    counts[entry.state] += 1;
    const view = entry.view;
    const outcome: unknown = view?.result?.semanticRun?.outcome ?? null;
    const reproduction = view ? runReproduction(view, index) : null;
    const own = view ? recordsOf(view, entry.method, reproduction) : [];
    records.push(...own);
    if (view && isSeries) {
      for (const o of occurrencesOf(view, reproduction)) matchKeys.set(o.ref, o.matchKey);
      if (entry.slice) sliceOfRun.set(view.runId, entry.slice);
    }
    if (view && !first) first = view;
    reviews.push({
      ...(isSeries ? { slice: entry.slice ?? null } : {}),
      method: entry.method,
      runId: view ? entry.runId : null,
      state: entry.state,
      complete: view?.complete === true,
      explanation: view && isRec(outcome) ? explanationOf(outcome, investigationRecordOf(view)) : null,
      reason: isRec(outcome) ? text(outcome.reason) : null,
      findings: own.length,
      calls: isRec(outcome) && typeof outcome.calls === "number" ? outcome.calls : 0,
      durationMs: isRec(outcome) && typeof outcome.durationMs === "number" ? outcome.durationMs : null,
    });
  }
  const plan = first?.plan ?? null;
  const resolution = isRec(plan?.scope) && isRec(plan.scope.resolution) ? plan.scope.resolution : null;
  // In a series one finding seen in several slices is one problem: its occurrences share a match key.
  const keyOf = (r: FindingRecord): string => (r.ref ? matchKeys.get(r.ref) : undefined) ?? matchKeyOf({ category: r.category, path: r.path ?? "", title: splitFindingMessage(r.message).title });
  const findings = isSeries ? consolidateFindings(records, keyOf) : consolidateFindings(records);
  const slices: SeriesSlice[] = [];
  for (const e of entries) if (e.slice && !slices.some((s) => s.index === e.slice?.index)) slices.push(e.slice);
  return {
    schemaVersion: 1,
    kind,
    id,
    startedAt: times.startedAt,
    finishedAt: times.finishedAt,
    live,
    workspace: { name: text(first?.result?.workspace?.name) },
    provider: first?.provider ?? null,
    model: first?.model ?? null,
    rigor: text(plan?.rigor),
    scope: text(resolution?.mode),
    options: runOptionsOf(first),
    counts,
    records: records.length,
    findings,
    reviews,
    usage: { calls: reviews.reduce((sum, r) => sum + r.calls, 0), durationMs: reviews.reduce((sum, r) => sum + (r.durationMs ?? 0), 0) },
    ...(isSeries ? { series: seriesObservations(slices, findings, sliceOfRun, keyOf, records) } : {}),
  };
}

/**
 * What a series observed of each finding: the first slice it was seen in, whether only the whole comparison saw it,
 * and whether the comparison of the tip did not. A finding is seen in a slice when a review of that slice recorded it,
 * whatever that review's state: the state stays beside the observation, never folded into it.
 */
export function seriesObservations(
  slices: readonly SeriesSlice[],
  findings: readonly FinalFinding[],
  sliceOfRun: ReadonlyMap<string, SeriesSlice>,
  keyOf: (record: FindingRecord) => string,
  records: readonly FindingRecord[],
): FinalSeries {
  const ordered = [...slices].sort((a, b) => a.index - b.index);
  const whole = ordered.find((s) => s.kind === "whole") ?? null;
  // The tip: the whole comparison, or the only step of a one-change series.
  const tip = whole ?? (ordered.length === 1 ? (ordered[0] as SeriesSlice) : null);
  const firstSeenAt: Record<string, number> = {};
  const wholeOnly: OccurrenceRef[] = [];
  const absentAtTip: OccurrenceRef[] = [];
  const byKey = new Map<string, FindingRecord[]>();
  for (const r of records) {
    const key = keyOf(r);
    const group = byKey.get(key);
    if (group) group.push(r);
    else byKey.set(key, [r]);
  }
  for (const finding of findings) {
    const own = (byKey.get(finding.key) ?? []).map((r) => ({ record: r, slice: sliceOfRun.get(r.runId) ?? null })).filter((x): x is { record: FindingRecord; slice: SeriesSlice } => x.slice !== null);
    if (own.length === 0) continue;
    own.sort((a, b) => a.slice.index - b.slice.index);
    const earliest = own[0] as { record: FindingRecord; slice: SeriesSlice };
    firstSeenAt[finding.key] = earliest.slice.index;
    const inSteps = own.some((x) => x.slice.kind === "step");
    if (whole && !inSteps) for (const x of own) if (x.record.ref && !wholeOnly.includes(x.record.ref)) wholeOnly.push(x.record.ref);
    if (tip && !own.some((x) => x.slice.index === tip.index)) {
      const ref = own.find((x) => x.record.ref)?.record.ref;
      if (ref) absentAtTip.push(ref);
    }
  }
  return { slices: ordered, firstSeenAt, wholeOnly, absentAtTip };
}

/** The final report of a queue. `working`: the process that runs the queue is known to be alive. */
export function selectionFinalReport(home: string, workspaceId: string, selection: SemanticSelection, working: boolean): SemanticFinalReport {
  const view = selectionView(home, workspaceId, selection, working);
  const entries = view.entries.map((e) => ({ method: e.method, runId: e.runId, state: e.state, slice: e.slice, view: readSemanticRun(home, workspaceId, e.runId) }));
  const started = entries.map((e) => e.view?.startedAt ?? null).find((s) => s !== null) ?? (selection.createdAt || null);
  return assemble("selection", selection.selectionId, view.live, entries, { startedAt: started, finishedAt: selection.finishedAt ?? null }, { home, workspaceId });
}

/** The same report for one run on its own; null when the run does not exist. */
export function runFinalReport(home: string, workspaceId: string, runId: string): SemanticFinalReport | null {
  const view = readSemanticRun(home, workspaceId, runId);
  if (!view) return null;
  const state = stateOfRun(view);
  return assemble("run", runId, state === "running", [{ method: view.methods[0] ?? "", runId, state, view }], { startedAt: view.startedAt, finishedAt: view.finishedAt }, { home, workspaceId });
}
