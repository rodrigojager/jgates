// A selection: several Semantic methods asked for at once. They run one after the other, each as its own run with its
// own ID, folder and result. The selection is the list that ties them: which methods, in which order, under which run
// IDs. It is written once, before the first run starts (every run ID is chosen then), so a screen can show the whole
// queue from the first second: what is done, what is running, what waits. The state of each entry is never stored
// here: it is read from the entry's own run, which is the only place that knows it.
import fs from "node:fs";
import path from "node:path";
import { INVESTIGATION_RECORD } from "../semantic-executor/index.js";
import { newGateRunId } from "../gates/ids.js";
import { workspaceDir, workspaceLineage } from "../home/index.js";
import { isSemanticRunId, readSemanticRun } from "./store.js";

export const SEMANTIC_SELECTIONS_DIR = "semantic-selections";

export interface SemanticSelection {
  schemaVersion: 1;
  /** The ID of the first run: the one a start answers with, and the name of the selection. */
  selectionId: string;
  createdAt: string;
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
  entries: SelectionEntryView[];
}

export function selectionsDir(home: string, workspaceId: string): string {
  return path.join(workspaceDir(home, workspaceId), SEMANTIC_SELECTIONS_DIR);
}

const fileOf = (home: string, workspaceId: string, selectionId: string): string => path.join(selectionsDir(home, workspaceId), `${selectionId}.json`);

/**
 * A selection for these methods, in this order, every run with its ID chosen now. `firstRunId` names the first run when
 * the caller already answered with it.
 */
export function newSelection(methods: string[], firstRunId?: string, now: Date = new Date()): SemanticSelection {
  // One second apart: the ID carries the time to the second, so the runs sort in the order they run.
  const runIds = methods.map((_, index) => (index === 0 && firstRunId !== undefined ? firstRunId : newGateRunId("semantic", new Date(now.getTime() + index * 1000))));
  return { schemaVersion: 1, selectionId: runIds[0] as string, createdAt: now.toISOString(), methods: methods.map((method, index) => ({ method, runId: runIds[index] as string })) };
}

/**
 * The selection the process that runs a queue works on: the one already written under its first run ID for exactly
 * these methods (the local server writes it before it answers a start, so the screen of the queue has it from the
 * first second), else a new one.
 */
export function openSelection(home: string, workspaceId: string, methods: string[], firstRunId?: string): SemanticSelection {
  if (firstRunId !== undefined) {
    const known = findSelection(home, workspaceId, firstRunId);
    if (known && known.selectionId === firstRunId && known.finishedAt === undefined && known.methods.length === methods.length && known.methods.every((m, index) => m.method === methods[index])) return known;
  }
  return newSelection(methods, firstRunId);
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
    return { schemaVersion: 1, selectionId: doc.selectionId, createdAt: typeof doc.createdAt === "string" ? doc.createdAt : "", methods, ...(typeof doc.finishedAt === "string" ? { finishedAt: doc.finishedAt } : {}), ...(typeof doc.stopped === "string" ? { stopped: doc.stopped } : {}) };
  } catch {
    return null;
  }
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
  const entries: SelectionEntryView[] = selection.methods.map(({ method, runId }) => {
    const run = readSemanticRun(home, workspaceId, runId);
    if (!run) return { method, runId, state: working && !ended ? "waiting" : "not-run", progress: null, summary: null, reason: null, findings: 0 };
    const outcome = run.result?.semanticRun?.outcome ?? null;
    const base = { method, runId, progress: progressOf(run.dir), summary: run.result?.summary ?? null, reason: typeof outcome?.reason === "string" ? outcome.reason : null, findings: run.result?.findings?.length ?? 0 };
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
    entries,
  };
}
