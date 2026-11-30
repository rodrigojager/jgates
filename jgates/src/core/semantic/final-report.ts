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
import type { Explanation, ReviewHeadline } from "./report-text.js";
import { selectionView, type SelectionEntryState, type SemanticSelection } from "./selection.js";
import { readSemanticRun, type SemanticRunView } from "./store.js";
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
  const stage = exhausted ? list(investigation?.stages).filter(isRec).find((s) => s.id === exhausted) : undefined;
  const mascot = exhausted ? mascotForStage({
    id: exhausted,
    ...(typeof stage?.role === "string" ? { role: stage.role } : {}),
    verify: stage?.verify === true || stage?.mode === "verify",
  }) : null;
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
}

const SEVERITY_ORDER = ["blocking", "important", "suggestion"];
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
export function consolidateFindings(records: FindingRecord[]): FinalFinding[] {
  const groups = new Map<string, FindingRecord[]>();
  for (const record of records) {
    const key = `${record.category.toLowerCase()}|${splitFindingMessage(record.message).title.toLowerCase().replace(/\s+/g, " ")}`;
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
    for (const r of group) {
      if (r.path !== null && !locations.some((l) => l.path === r.path && l.line === r.line)) locations.push({ path: r.path, line: r.line });
      if (!sources.some((s) => s.runId === r.runId)) sources.push({ method: r.method, runId: r.runId });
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
  counts: Record<SelectionEntryState, number>;
  /** Finding records before the same problem was put together. */
  records: number;
  findings: FinalFinding[];
  reviews: FinalReview[];
  usage: { calls: number; durationMs: number };
}

/** One concluded finding of a run with its confirmation resolved against the reproduction runs that tried it. */
export interface ResolvedFinding {
  /** The finding as the run's conclusion recorded it. */
  finding: Rec;
  /** Its candidate ID in the run's investigation (null when the conclusion and the candidates do not line up). */
  candidateId: string | null;
  /** What the run recorded (never rewritten). */
  recorded: string;
  /** What every view shows: confirmed once a reproduction confirmed it by execution, else what was recorded. */
  confirmation: string;
  /** The reproduction state of the finding, when a reproduction run concerned it. */
  link: FindingReproductionView | null;
}

/**
 * The findings of a run's conclusion, each with its confirmation as the result of the run shows it: the conclusion
 * lists the candidates that were not rejected, in order, which is how a finding gets its candidate ID (when the counts
 * agree), and so the reproduction that confirmed it. One resolution for the detail view, the final report and its
 * exports, so they never disagree about a finding.
 */
export function resolvedFindings(view: SemanticRunView, reproduction: RunReproduction | null): ResolvedFinding[] {
  const conclusion: unknown = (view.result?.semanticRun?.outcome as { conclusion?: unknown } | undefined)?.conclusion;
  const concluded = list(isRec(conclusion) ? conclusion.findings : null).filter(isRec);
  const live = list(investigationRecordOf(view)?.candidates).filter(isRec).filter((c) => c.status !== "rejected");
  const idAt = (i: number): string | null => (live.length === concluded.length && typeof live[i]?.id === "string" ? String(live[i]?.id) : null);
  return concluded.map((finding, i) => {
    const recorded = typeof finding.confirmation === "string" ? finding.confirmation : "needs-validation";
    const candidateId = idAt(i);
    const link = candidateId ? (reproduction?.findings.find((r) => r.candidateId === candidateId) ?? null) : null;
    return { finding, candidateId, recorded, confirmation: link?.state === "confirmed" ? "confirmed" : recorded, link };
  });
}

function recordsOf(view: SemanticRunView, method: string, reproduction: RunReproduction | null): FindingRecord[] {
  return resolvedFindings(view, reproduction).map(({ finding: f, confirmation }) => ({
    method,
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

function assemble(
  kind: SemanticFinalReport["kind"],
  id: string,
  live: boolean,
  entries: Array<{ method: string; runId: string | null; state: SelectionEntryState; view: SemanticRunView | null }>,
  times: { startedAt: string | null; finishedAt: string | null },
  where: { home: string; workspaceId: string },
): SemanticFinalReport {
  // The reproduction runs of the workspace, read once: a finding they confirmed is confirmed here too.
  const index = reproductionIndex(where.home, where.workspaceId);
  const records: FindingRecord[] = [];
  const reviews: FinalReview[] = [];
  const counts: Record<SelectionEntryState, number> = { waiting: 0, running: 0, passed: 0, failed: 0, incomplete: 0, invalid: 0, cancelled: 0, "not-applicable": 0, "not-run": 0 };
  let first: SemanticRunView | null = null;
  for (const entry of entries) {
    counts[entry.state] += 1;
    const view = entry.view;
    const outcome: unknown = view?.result?.semanticRun?.outcome ?? null;
    const own = view ? recordsOf(view, entry.method, runReproduction(view, index)) : [];
    records.push(...own);
    if (view && !first) first = view;
    reviews.push({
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
    counts,
    records: records.length,
    findings: consolidateFindings(records),
    reviews,
    usage: { calls: reviews.reduce((sum, r) => sum + r.calls, 0), durationMs: reviews.reduce((sum, r) => sum + (r.durationMs ?? 0), 0) },
  };
}

/** The final report of a queue. `working`: the process that runs the queue is known to be alive. */
export function selectionFinalReport(home: string, workspaceId: string, selection: SemanticSelection, working: boolean): SemanticFinalReport {
  const view = selectionView(home, workspaceId, selection, working);
  const entries = view.entries.map((e) => ({ method: e.method, runId: e.runId, state: e.state, view: readSemanticRun(home, workspaceId, e.runId) }));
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
