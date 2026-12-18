// A selection: several Semantic methods asked for at once. They run one after the other, each as its own run with its
// own ID, folder and result. The selection is the list that ties them: which methods, in which order, under which run
// IDs. It is written once, before the first run starts (every run ID is chosen then), so a screen can show the whole
// queue from the first second: what is done, what is running, what waits. The state of each entry is never stored
// here: it is read from the entry's own run, which is the only place that knows it.
import fs from "node:fs";
import path from "node:path";
//
// A queue is a list of cells. An ordinary queue has one cell per method, with no slice. A dependent series has one cell
// per slice and method (slices first, then methods), each its own review of its slice's two commits with its share of
// the budget; the commits are resolved once and recorded here, so a branch that moves later changes nothing.
import { DEFAULT_CALLS, INVESTIGATION_RECORD } from "../semantic-executor/index.js";
import { newGateRunId } from "../gates/ids.js";
import { workspaceDir, workspaceLineage } from "../home/index.js";
import type { ScopeRequest, SemanticRigor, SeriesSlice } from "../semantic-scope/types.js";
import { sliceScope } from "../semantic-scope/series.js";
import type { SemanticBudget, SemanticPlan } from "./plan.js";
import { sliceState } from "./report-text.js";
import { isSemanticRunId, readSemanticRun } from "./store.js";

export const SEMANTIC_SELECTIONS_DIR = "semantic-selections";

/** The series a queue runs: its base commit and every reference with its commit, resolved before anything ran. */
export interface SelectionSeries {
  base: string;
  commits: Array<{ ref: string; commit: string }>;
}

/** One review of a queue: a method, on a slice of a series or (null) on the scope as asked, under its run ID. */
export interface SelectionCell {
  slice: SeriesSlice | null;
  method: string;
  runId: string;
}

/** A cell before it has a run ID; a bare method ID is a cell with no slice. */
export type CellRequest = string | { slice: SeriesSlice | null; method: string };

export interface SemanticSelection {
  schemaVersion: 1;
  /** The ID of the first run: the one a start answers with, and the name of the selection. */
  selectionId: string;
  createdAt: string;
  /** The series the cells run, or null for an ordinary queue. */
  series: SelectionSeries | null;
  cells: SelectionCell[];
  /** Every cell's method and run, in the same order (what the readers that follow runs read). */
  methods: Array<{ method: string; runId: string }>;
  /** Set when the process that runs the queue ends it (every method ran, or it stopped). */
  finishedAt?: string;
  /** Why the queue stopped before its last method (a cancel), when it did. */
  stopped?: string;
}

/**
 * waiting: its turn has not come. running: going now. not-run: the queue ended before its turn. not-applicable: the
 * method does not apply to this run and sent nothing. The others are the decision of the entry's own run.
 */
export type SelectionEntryState = "waiting" | "running" | "passed" | "failed" | "incomplete" | "invalid" | "cancelled" | "not-applicable" | "not-run";

export interface SelectionEntryView {
  method: string;
  runId: string;
  /** The slice of the series this entry reviews; null in an ordinary queue. */
  slice: SeriesSlice | null;
  state: SelectionEntryState;
  /** The stages of the entry's investigation that completed, of how many (null before the run has a record). */
  progress: { done: number; total: number } | null;
  summary: string | null;
  reason: string | null;
  /** For a method that does not apply: the method's code for what it lacks. */
  reasonCode?: string | null;
  findings: number;
}

export interface SelectionView {
  selectionId: string;
  createdAt: string;
  total: number;
  /** Entries that ended (whatever their outcome), of `total`. */
  done: number;
  /** The run that is going now, or null. */
  current: string | null;
  /** Whether the queue is still being worked on. */
  live: boolean;
  stopped: string | null;
  /** The series the queue runs, or null for an ordinary queue. */
  series: SelectionSeries | null;
  entries: SelectionEntryView[];
  /**
   * The entries by slice, in the order they run: one row per slice of a series with its cells inside, or one row per
   * entry (slice null) in an ordinary queue.
   */
  rows: SelectionRow[];
}

/** One slice of a series as the queue shows it: its cells, and one state over them (report-text sliceState). */
export interface SelectionRow {
  slice: SeriesSlice | null;
  cells: SelectionEntryView[];
  state: SelectionEntryState;
}

/** The entries grouped by their slice, in the order the slices first run; an entry without a slice is a row of its own. */
export function selectionRows(entries: readonly SelectionEntryView[]): SelectionRow[] {
  const rows: Array<{ slice: SeriesSlice | null; cells: SelectionEntryView[] }> = [];
  for (const entry of entries) {
    const row = entry.slice ? rows.find((r) => r.slice !== null && sameSlice(r.slice, entry.slice)) : undefined;
    if (row) row.cells.push(entry);
    else rows.push({ slice: entry.slice, cells: [entry] });
  }
  return rows.map((r) => ({ ...r, state: sliceState(r.cells) }));
}

/** What a plan runs as: its cells (without run IDs), its series, and each cell's budget when a series divides it. */
export interface QueuePlan {
  cells: Array<{ slice: SeriesSlice | null; method: string }>;
  series: SelectionSeries | null;
  /** A series: the budget of each cell, the request's budget divided by the number of slices. Null otherwise. */
  share: { maxCalls: number; maxTokens: number | null } | null;
  /** The slices of the series (0 without one). */
  slices: number;
}

/**
 * The budget of each cell of a series: what one ordinary review of one method would get, divided by the number of
 * slices, rounded down, at least one. Each method of a slice gets that share, as each method of an ordinary queue
 * gets the whole budget.
 */
export function seriesShare(budget: SemanticBudget, rigor: SemanticRigor, slices: number): { maxCalls: number; maxTokens: number | null } {
  const n = Math.max(1, slices);
  const calls = budget.maxCalls ?? DEFAULT_CALLS[rigor];
  return { maxCalls: Math.max(1, Math.floor(calls / n)), maxTokens: budget.maxTokens === null ? null : Math.max(1, Math.floor(budget.maxTokens / n)) };
}

/**
 * The cells of a plan, in the order they run: a series gives one cell per slice and method (each slice's methods
 * together); otherwise one cell per method. The server and the process that runs the queue compute the same cells.
 */
export function queuePlanOf(plan: Pick<SemanticPlan, "methods" | "budget" | "rigor" | "scope">): QueuePlan {
  const methods = plan.methods.map((m) => m.id);
  const series = plan.scope.resolution?.series ?? null;
  if (!series || series.slices.length === 0) return { cells: methods.map((method) => ({ slice: null, method })), series: null, share: null, slices: 0 };
  return {
    cells: series.slices.flatMap((slice) => methods.map((method) => ({ slice, method }))),
    series: { base: series.base, commits: series.commits },
    share: seriesShare(plan.budget, plan.rigor, series.slices.length),
    slices: series.slices.length,
  };
}

/** The scope one cell runs with: the slice's own two commits, or the scope as asked. */
export function cellScope(scope: ScopeRequest | null | undefined, slice: SeriesSlice | null): ScopeRequest | null {
  if (!slice) return scope ?? null;
  return sliceScope(scope ?? {}, slice);
}

const cellOf = (c: CellRequest): { slice: SeriesSlice | null; method: string } => (typeof c === "string" ? { slice: null, method: c } : c);
const sameSlice = (a: SeriesSlice | null, b: SeriesSlice | null): boolean => (a === null || b === null ? a === b : a.index === b.index && a.kind === b.kind && a.base === b.base && a.target === b.target);
const sameSeries = (a: SelectionSeries | null, b: SelectionSeries | null): boolean =>
  a === null || b === null ? a === b : a.base === b.base && a.commits.length === b.commits.length && a.commits.every((c, i) => c.commit === b.commits[i]?.commit);

export function selectionsDir(home: string, workspaceId: string): string {
  return path.join(workspaceDir(home, workspaceId), SEMANTIC_SELECTIONS_DIR);
}

const fileOf = (home: string, workspaceId: string, selectionId: string): string => path.join(selectionsDir(home, workspaceId), `${selectionId}.json`);

/**
 * A selection for these cells, in this order, every run with its ID chosen now. `firstRunId` names the first run when
 * the caller already answered with it.
 */
export function newSelection(cells: readonly CellRequest[], firstRunId?: string, now: Date = new Date(), series: SelectionSeries | null = null): SemanticSelection {
  // One second apart: the ID carries the time to the second, so the runs sort in the order they run.
  const runIds = cells.map((_, index) => (index === 0 && firstRunId !== undefined ? firstRunId : newGateRunId("semantic", new Date(now.getTime() + index * 1000))));
  const full: SelectionCell[] = cells.map((c, index) => ({ ...cellOf(c), runId: runIds[index] as string }));
  return { schemaVersion: 1, selectionId: runIds[0] as string, createdAt: now.toISOString(), series, cells: full, methods: full.map((c) => ({ method: c.method, runId: c.runId })) };
}

/**
 * The selection the process that runs a queue works on: the one already written under its first run ID for exactly
 * these cells and series commits (the local server writes it before it answers a start, so the screen of the queue
 * has it from the first second), else a new one.
 */
export function openSelection(home: string, workspaceId: string, cells: readonly CellRequest[], firstRunId?: string, series: SelectionSeries | null = null): SemanticSelection {
  if (firstRunId !== undefined) {
    const known = findSelection(home, workspaceId, firstRunId);
    const wanted = cells.map(cellOf);
    if (
      known &&
      known.selectionId === firstRunId &&
      known.finishedAt === undefined &&
      known.cells.length === wanted.length &&
      known.cells.every((c, index) => c.method === wanted[index]?.method && sameSlice(c.slice, wanted[index]?.slice ?? null)) &&
      sameSeries(known.series, series)
    )
      return known;
  }
  return newSelection(cells, firstRunId, new Date(), series);
}

export function writeSelection(home: string, workspaceId: string, selection: SemanticSelection): void {
  if (!isSemanticRunId(selection.selectionId)) throw new Error(`not a Semantic run ID: ${selection.selectionId}`);
  const dir = selectionsDir(home, workspaceId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = fileOf(home, workspaceId, selection.selectionId);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(selection, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function parse(text: string): SemanticSelection | null {
  try {
    const doc = JSON.parse(text) as Partial<SemanticSelection>;
    if (doc.schemaVersion !== 1 || typeof doc.selectionId !== "string" || !isSemanticRunId(doc.selectionId) || !Array.isArray(doc.methods)) return null;
    const methods = doc.methods.filter((m) => m && typeof m.method === "string" && typeof m.runId === "string" && isSemanticRunId(m.runId)).map((m) => ({ method: m.method, runId: m.runId }));
    if (methods.length < 2) return null;
    const written = Array.isArray(doc.cells) ? doc.cells : [];
    const cells: SelectionCell[] = methods.map((m) => {
      const cell = written.find((c) => c && c.runId === m.runId);
      return { slice: sliceOf(cell?.slice), method: m.method, runId: m.runId };
    });
    return {
      schemaVersion: 1,
      selectionId: doc.selectionId,
      createdAt: typeof doc.createdAt === "string" ? doc.createdAt : "",
      series: seriesOf(doc.series),
      cells,
      methods,
      ...(typeof doc.finishedAt === "string" ? { finishedAt: doc.finishedAt } : {}),
      ...(typeof doc.stopped === "string" ? { stopped: doc.stopped } : {}),
    };
  } catch {
    return null;
  }
}

const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

function sliceOf(raw: unknown): SeriesSlice | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Partial<SeriesSlice>;
  if (!Number.isInteger(s.index) || typeof s.label !== "string" || typeof s.base !== "string" || !COMMIT.test(s.base) || typeof s.target !== "string" || !COMMIT.test(s.target) || (s.kind !== "step" && s.kind !== "whole")) return null;
  return { index: s.index as number, label: s.label, base: s.base, target: s.target, kind: s.kind };
}

function seriesOf(raw: unknown): SelectionSeries | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Partial<SelectionSeries>;
  if (typeof s.base !== "string" || !COMMIT.test(s.base) || !Array.isArray(s.commits)) return null;
  const commits = s.commits.filter((c) => c && typeof c.ref === "string" && typeof c.commit === "string" && COMMIT.test(c.commit)).map((c) => ({ ref: c.ref, commit: c.commit }));
  return commits.length === s.commits.length ? { base: s.base, commits } : null;
}

/** The selection a run belongs to, found by the ID of any of its runs; null for a run started on its own. */
export function findSelection(home: string, workspaceId: string, runId: string): SemanticSelection | null {
  if (!isSemanticRunId(runId)) return null;
  const read = (file: string): SemanticSelection | null => {
    try {
      return parse(fs.readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  };
  const lineage = workspaceLineage(home, workspaceId);
  for (const id of lineage) {
    const own = read(fileOf(home, id, runId));
    if (own?.selectionId === runId) return own;
  }
  for (const id of lineage) {
    const dir = selectionsDir(home, id);
    let names: string[];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
    } catch {
      continue;
    }
    // Newest first within this workspace: the ID carries the time it was created.
    for (const name of names.sort().reverse()) {
      const selection = read(path.join(dir, name));
      if (selection?.methods.some((m) => m.runId === runId)) return selection;
    }
  }
  return null;
}

/** Completed stages of a run's investigation, of how many; null when the run has no record yet. */
function progressOf(runDir: string): { done: number; total: number } | null {
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(runDir, INVESTIGATION_RECORD), "utf8")) as { stages?: Array<{ state?: unknown }> };
    const stages = doc.stages ?? [];
    return stages.length === 0 ? null : { done: stages.filter((s) => s.state === "completed").length, total: stages.length };
  } catch {
    return null;
  }
}

/**
 * The selection as a screen shows it, each entry with the state of its own run. `working`: the process that runs the
 * queue is known to be alive (the server that started it holds it); without it, an entry that never started is not
 * waiting any more.
 */
export function selectionView(home: string, workspaceId: string, selection: SemanticSelection, working: boolean): SelectionView {
  const ended = selection.finishedAt !== undefined;
  // A selection built in memory by a caller may carry only its methods: each entry then has no slice.
  const cells = selection.cells ?? [];
  const entries: SelectionEntryView[] = selection.methods.map(({ method, runId }) => {
    const slice = cells.find((c) => c.runId === runId)?.slice ?? null;
    const run = readSemanticRun(home, workspaceId, runId);
    if (!run) return { method, runId, slice, state: working && !ended ? "waiting" : "not-run", progress: null, summary: null, reason: null, findings: 0 };
    const outcome = run.result?.semanticRun?.outcome ?? null;
    const base = { method, runId, slice, progress: progressOf(run.dir), summary: run.result?.summary ?? null, reason: typeof outcome?.reason === "string" ? outcome.reason : null, findings: run.result?.findings?.length ?? 0 };
    if (run.live || run.lifecycle === "running") return { ...base, state: "running" };
    if (outcome?.code === "METHOD_NOT_APPLICABLE") {
      // The method's own code and words for what it lacks: a screen words the code in the person's language.
      const applicability = (outcome as { investigation?: { applicability?: { code?: unknown; reason?: unknown } } }).investigation?.applicability;
      return { ...base, state: "not-applicable", reasonCode: typeof applicability?.code === "string" ? applicability.code : null, reason: typeof applicability?.reason === "string" ? applicability.reason : base.reason };
    }
    const decision = run.decision;
    const state: SelectionEntryState = decision === "passed" || decision === "failed" || decision === "invalid" || decision === "cancelled" ? decision : "incomplete";
    return { ...base, state };
  });
  const current = entries.find((e) => e.state === "running")?.runId ?? null;
  return {
    selectionId: selection.selectionId,
    createdAt: selection.createdAt,
    total: entries.length,
    done: entries.filter((e) => e.state !== "waiting" && e.state !== "running" && e.state !== "not-run").length,
    current,
    live: current !== null || (working && !ended),
    stopped: selection.stopped ?? null,
    series: selection.series ?? null,
    entries,
    rows: selectionRows(entries),
  };
}
