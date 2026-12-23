import fs from "node:fs";
import path from "node:path";
import { writeBytesAtomic } from "../documents/atomic.js";
import { readRegistry, removeRegistryEntries, workspaceDir, workspaceLineage } from "../home/index.js";
import type { WorkspaceEntry } from "../home/index.js";
import { componentsOfPlan } from "../results/component.js";
import { approvalWording, approvalWordingParams, isInformational, isReview } from "../results/wording.js";
import { readLiveness } from "../run/heartbeat.js";
import type { RunResult } from "../run/types.js";
import { readSemanticRunsOf, SEMANTIC_RUNS_DIR } from "../semantic/store.js";

// Run history, run marks and retention over the JGates data folder. Everything here stays inside
// <home>/workspaces/<id>: nothing reads or deletes the user's project.

export interface RunMarks {
  baseline: boolean;
  preserved: boolean;
}

export interface RunHead {
  runId: string;
  /** The workspace id whose folder holds the run (an older id when the workspace was relinked). */
  workspaceId: string;
  dir: string;
  startedAt: string | null;
  decision: string | null;
  partial: boolean;
  /** A partial run whose process still beats (heartbeat.json): it is running, not interrupted. */
  alive: boolean;
  /** The run switched checks off for that run only: a partial round, not an approval of the full profile. */
  reduced: boolean;
  marks: RunMarks;
  /** Milliseconds since epoch used for ordering and age: startedAt, else the folder's modification time. */
  time: number;
}

export interface RunInfo extends RunHead {
  bytes: number;
}

const MARKS_FILE = "marks.json";
const HISTORY_INDEX_FILE = "history-index.json";
const ACTIVE_WINDOW_MS = 60 * 60 * 1000;

function readJson(file: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function readMarks(runDir: string): RunMarks {
  const doc = readJson(path.join(runDir, MARKS_FILE));
  return { baseline: doc?.baseline === true, preserved: doc?.preserved === true };
}

/** Marks (or unmarks) a run so the retention keeps it. */
export function markRun(home: string, workspaceId: string, runId: string, marks: Partial<RunMarks>): RunMarks {
  const dir = runPath(home, workspaceId, runId);
  if (!fs.existsSync(dir)) throw new Error(`run not found: ${runId}`);
  const next = { ...readMarks(dir), ...marks };
  // A claim moves the temporary file with the run. A mark commits only if its rename wins at the original path.
  writeBytesAtomic(path.join(dir, MARKS_FILE), Buffer.from(JSON.stringify(next, null, 2) + "\n"), { mode: 0o600 });
  return next;
}

function runPath(home: string, workspaceId: string, runId: string): string {
  if (!runId || runId !== path.basename(runId) || runId.startsWith(".")) throw new Error(`invalid run id: ${runId}`);
  return path.join(workspaceDir(home, workspaceId), "runs", runId);
}

/** The folder of a run of the workspace (or of a workspace relinked into it); null when no run has that ID. */
export function findRunDir(home: string, workspaceId: string, runId: string): string | null {
  for (const id of workspaceLineage(home, workspaceId)) {
    const dir = runPath(home, id, runId);
    try {
      if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return dir;
    } catch {
      // An unavailable folder at one workspace path must not hide runs at the other paths.
    }
  }
  return null;
}

export function dirBytes(dir: string): number {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    try {
      if (e.isDirectory()) total += dirBytes(full);
      else total += fs.lstatSync(full).size;
    } catch {
      // vanished while walking
    }
  }
  return total;
}

interface FindingFact {
  severity: string | null;
  category: string | null;
  component: string | null;
  path: string | null;
}

interface FrozenPlan {
  size: number;
  mtimeMs: number;
  components: NonNullable<ReturnType<typeof componentsOfPlan>>;
}

const asString = (value: unknown) => typeof value === "string" ? value : null;

function summarizeResult(result: RunResult | null) {
  const findings = Array.isArray(result?.findings) ? result.findings.filter((f) => f && typeof f === "object") : [];
  const active = findings.filter((f) => !f.waived);
  const facts = new Map<string, FindingFact>();
  for (const finding of active) {
    const fact = {
      severity: asString(finding.normalizedSeverity),
      category: asString(finding.category),
      component: asString(finding.component),
      path: asString(finding.location?.path),
    };
    facts.set(JSON.stringify(fact), fact);
  }
  const startedAt = asString(result?.startedAt);
  const started = startedAt ? Date.parse(startedAt) : NaN;
  const finished = result?.finishedAt ? Date.parse(result.finishedAt) : NaN;
  const wording = result ? approvalWording({ ...result, findings }) : { kind: "plain" as const, waivers: 0, findings: 0 };
  const approval = result?.analyzed?.approval;
  const changes = result?.analyzed?.git?.changes;
  return {
    startedAt,
    durationMs: Number.isFinite(started) && Number.isFinite(finished) ? Math.max(0, finished - started) : null,
    decision: asString(result?.decision),
    approval: { kind: wording.kind, ...approvalWordingParams(wording) },
    complete: result?.complete === true,
    partial: result === null || result.partial === true,
    reduced: result?.reduced === true,
    profile: asString(result?.selection?.profile),
    scope: asString(result?.selection?.scope),
    commit: asString(result?.analyzed?.snapshot?.commit),
    attribution: {
      approved: approval?.approved === true,
      code: asString(approval?.code),
      localChanges: (Array.isArray(changes?.tracked) ? changes.tracked.length : 0) +
        (Array.isArray(changes?.untracked) ? changes.untracked.length : 0),
    },
    policyHash: asString((result?.provenance as { hashes?: Record<string, string> } | undefined)?.hashes?.policy),
    recordedDir: asString(result?.workspace?.path),
    findings: {
      total: findings.length, active: active.length, blocking: findings.filter((f) => f.blocking).length,
      informational: findings.filter(isInformational).length, review: findings.filter(isReview).length,
    },
    facts: [...facts.values()],
  };
}

type RunSummary = ReturnType<typeof summarizeResult> & { frozenPlan: FrozenPlan | null };
type IndexedRunHead = RunHead & { summary: RunSummary };

interface HistoryIndexEntry {
  runId: string;
  resultSize: number;
  resultMtimeMs: number;
  summary: RunSummary;
}

function isIndexEntry(entry: HistoryIndexEntry | null): entry is HistoryIndexEntry {
  if (!entry || typeof entry.runId !== "string" || !Number.isFinite(entry.resultSize) || !Number.isFinite(entry.resultMtimeMs)) return false;
  const s = entry.summary;
  const nullableString = (value: unknown) => value === null || typeof value === "string";
  return !!s &&
    [s.startedAt, s.decision, s.profile, s.scope, s.commit, s.policyHash, s.recordedDir].every(nullableString) &&
    (s.durationMs === null || Number.isFinite(s.durationMs)) &&
    [s.complete, s.partial, s.reduced].every((value) => typeof value === "boolean") &&
    typeof s.attribution?.approved === "boolean" && nullableString(s.attribution.code) &&
    Number.isSafeInteger(s.attribution.localChanges) && s.attribution.localChanges >= 0 &&
    (s.approval?.kind === "plain" || s.approval?.kind === "with-waivers") &&
    [s.approval.waivers, s.approval.findings, s.approval.more].every(Number.isFinite) &&
    !!s.findings && [s.findings.total, s.findings.active, s.findings.blocking, s.findings.informational, s.findings.review].every(Number.isFinite) &&
    Array.isArray(s.facts) && s.facts.every((fact) => !!fact && [fact.severity, fact.category, fact.component, fact.path].every(nullableString)) &&
    (s.frozenPlan === null || (
      Number.isFinite(s.frozenPlan?.size) && Number.isFinite(s.frozenPlan?.mtimeMs) && Array.isArray(s.frozenPlan.components) &&
      s.frozenPlan.components.every((component) => typeof component?.id === "string" && typeof component.root === "string")
    ));
}

function fileStat(file: string, followLinks = false): fs.Stats | undefined {
  try {
    const stat = followLinks ? fs.statSync(file, { throwIfNoEntry: false }) : fs.lstatSync(file, { throwIfNoEntry: false });
    return stat?.isFile() ? stat : undefined;
  } catch {
    return undefined;
  }
}

function readHistoryIndex(file: string): Map<string, HistoryIndexEntry> | null {
  const doc = fileStat(file) && readJson(file);
  if (!doc || doc.schemaVersion !== 1 || !Array.isArray(doc.entries) || !doc.entries.every(isIndexEntry)) return null;
  const entries = doc.entries as HistoryIndexEntry[];
  const index = new Map(entries.map((entry) => [entry.runId, entry]));
  return index.size === entries.length ? index : null;
}

function frozenPlanOf(dir: string, facts: FindingFact[], previous: FrozenPlan | null): FrozenPlan | null {
  if (!facts.some((fact) => fact.component === null && fact.path)) return null;
  const stat = fileStat(path.join(dir, "plan.json"));
  if (!stat) return null;
  if (previous?.size === stat.size && previous.mtimeMs === stat.mtimeMs) return previous;
  const components = componentsOfPlan(dir);
  return components && { size: stat.size, mtimeMs: stat.mtimeMs, components };
}

/** The runs stored in one workspace folder (no relinked ones), newest first, without walking their artifacts. */
export function readRunHeadsOf(home: string, workspaceId: string): IndexedRunHead[] {
  return readRunHeadsIn(workspaceDir(home, workspaceId), workspaceId, home);
}

function readRunHeadsIn(folder: string, workspaceId: string, indexHome?: string): IndexedRunHead[] {
  const runsDir = path.join(folder, "runs");
  let names: string[];
  try {
    names = fs.readdirSync(runsDir);
  } catch {
    return [];
  }
  const index = readHistoryIndex(path.join(folder, HISTORY_INDEX_FILE));
  const entries: HistoryIndexEntry[] = [];
  const out: IndexedRunHead[] = [];
  let changed = false;
  for (const name of names) {
    const dir = path.join(runsDir, name);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(dir);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    const file = path.join(dir, "result.json");
    const stat = fileStat(file, true);
    const cached = index?.get(name);
    const reusable = stat && cached?.resultSize === stat.size && cached.resultMtimeMs === stat.mtimeMs ? cached : undefined;
    const result = stat && !reusable ? readJson(file) as unknown as RunResult | null : null;
    const metadata = reusable?.summary ?? summarizeResult(result);
    const frozenPlan = frozenPlanOf(dir, metadata.facts, reusable?.summary.frozenPlan ?? null);
    const summary = { ...metadata, frozenPlan };
    if (stat && (result || reusable)) {
      const entry = reusable && frozenPlan === reusable.summary.frozenPlan
        ? reusable
        : { runId: name, resultSize: stat.size, resultMtimeMs: stat.mtimeMs, summary };
      entries.push(entry);
      changed ||= entry !== reusable;
    }
    const { startedAt, decision, partial, reduced } = summary;
    const parsed = startedAt ? Date.parse(startedAt) : NaN;
    out.push({
      runId: name,
      workspaceId,
      dir,
      startedAt,
      decision,
      partial,
      alive: partial && readLiveness(dir).alive,
      reduced,
      marks: readMarks(dir),
      time: Number.isFinite(parsed) ? parsed : st.mtimeMs,
      summary,
    });
  }
  if (indexHome && (!index || changed || entries.length !== index.size)) {
    try {
      const safeFolder = workspaceArtifactFolders(indexHome, [workspaceId]).folders[0];
      if (safeFolder) {
        writeBytesAtomic(path.join(safeFolder.real, HISTORY_INDEX_FILE), Buffer.from(JSON.stringify({ schemaVersion: 1, entries })), { mode: 0o600 });
      }
    } catch {
      // A read-only or missing cache must never prevent access to history.
    }
  }
  return out.sort((a, b) => b.time - a.time || (a.runId < b.runId ? 1 : -1));
}

/** The history of a workspace and the ids relinked into it, without artifact sizes. */
export function listRunHeads(home: string, workspaceId: string, options: { writeIndex?: boolean } = {}): IndexedRunHead[] {
  const all = workspaceLineage(home, workspaceId).flatMap((id) =>
    readRunHeadsIn(workspaceDir(home, id), id, options.writeIndex === false ? undefined : home));
  return all.sort((a, b) => b.time - a.time || (a.runId < b.runId ? 1 : -1));
}

function sizedRun({ summary: _summary, ...head }: IndexedRunHead): RunInfo {
  return { ...head, bytes: dirBytes(head.dir) };
}

export function readRunsOf(home: string, workspaceId: string, readOnlyFolder?: string): RunInfo[] {
  return (readOnlyFolder ? readRunHeadsIn(readOnlyFolder, workspaceId) : readRunHeadsOf(home, workspaceId)).map(sizedRun);
}

export function listRuns(home: string, workspaceId: string): RunInfo[] {
  return listRunHeads(home, workspaceId).map(sizedRun);
}

// ---- retention ----------------------------------------------------------------------------------------------

export interface RetentionPolicy {
  maxAgeDays: number;
  maxWorkspaceBytes: number;
  maxTotalBytes: number;
}

export const DEFAULT_RETENTION: RetentionPolicy = {
  maxAgeDays: 30,
  maxWorkspaceBytes: 2 * 1024 ** 3,
  maxTotalBytes: 10 * 1024 ** 3,
};

export type RemovalReason = "age" | "workspace-size" | "total-size" | "workspace-missing";

export interface PlannedRun {
  workspaceId: string;
  runId: string;
  dir: string;
  bytes: number;
  startedAt: string | null;
  /** Directory identity also distinguishes older archives without a recorded start. */
  directoryIdentity: string;
  reason: RemovalReason;
}

export interface MissingWorkspace {
  id: string;
  path: string;
  /** Runs kept because they are marked (baseline or preserved), so the folder stays. */
  keptRuns: string[];
  keptReviews: string[];
  evidence: EvidenceSummary[];
  lineage: string[];
  /** True when nothing is kept: the whole workspace folder and its registry entry go. */
  removable: boolean;
}

export interface RetentionPlan {
  policy: RetentionPolicy;
  runs: PlannedRun[];
  missingWorkspaces: MissingWorkspace[];
  freedBytes: number;
}

export function isRunActive(run: Pick<RunInfo, "alive" | "partial" | "time" | "dir">, now: number = Date.now()): boolean {
  if (run.alive) return true;
  // A run still writing its result.json (or whose result is not there yet) is not touched for an hour.
  if (!run.partial || now - run.time >= ACTIVE_WINDOW_MS) return false;
  const stat = fs.lstatSync(run.dir, { throwIfNoEntry: false });
  return stat !== undefined && now - stat.mtimeMs < ACTIVE_WINDOW_MS;
}

function isProtected(run: RunInfo, now: number): boolean {
  return run.marks.baseline || run.marks.preserved || isRunActive(run, now);
}

export type ProtectionReason = "baseline" | "preserved" | "active";
export type RetentionRefusal = ProtectionReason | "changed" | "unsafe" | "remove-failed";

export interface EvidenceSummary {
  category: "quality-runs" | "ai-reviews" | "cache" | "other";
  items: number;
  bytes: number;
  protected: Array<{ id: string; reason: ProtectionReason }>;
}

const identityOf = (stat: fs.Stats): string => `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
const isAbsent = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

function protections(id: string, marks: RunMarks, active: boolean): EvidenceSummary["protected"] {
  const kept: EvidenceSummary["protected"] = [];
  if (marks.baseline) kept.push({ id, reason: "baseline" });
  if (marks.preserved) kept.push({ id, reason: "preserved" });
  if (active) kept.push({ id, reason: "active" });
  return kept;
}

/** Read the same evidence before planning, when displaying Storage, and after claiming a workspace. */
export function workspaceEvidence(home: string, ids: readonly string[], now = Date.now()) {
  const { folders, skipped } = workspaceArtifactFolders(home, ids);
  return evidenceIn(home, folders, skipped, now);
}

export type WorkspaceEvidence = ReturnType<typeof workspaceEvidence>;

function evidenceIn(
  home: string, folders: Array<{ id: string; target: string; real: string }>,
  skipped: RetentionApplied["skipped"], now: number,
) {
  const runs: RunInfo[] = [];
  const reviews: Array<ReturnType<typeof readSemanticRunsOf>[number] & { marks: RunMarks }> = [];
  const summary = (category: EvidenceSummary["category"]): EvidenceSummary => ({ category, bytes: 0, items: 0, protected: [] });
  const quality = summary("quality-runs");
  const semantic = summary("ai-reviews");
  const cache = summary("cache");
  const other = summary("other");
  for (const { id, real } of folders) {
    try {
      for (const entry of fs.readdirSync(real, { withFileTypes: true })) {
        const target = path.join(real, entry.name);
        const group = entry.name === "runs" ? quality : entry.name === SEMANTIC_RUNS_DIR ? semantic : entry.name === "cache" ? cache : other;
        group.bytes += entry.isDirectory() ? dirBytes(target) : fs.lstatSync(target).size;
        if (group === cache || group === other) group.items++;
        if (group === quality || group === semantic) {
          if (!entry.isDirectory()) {
            skipped.push({ path: target, reason: "unsafe" });
            continue;
          }
          // Readers tolerate absent history. A directory that exists but cannot be listed must not authorize removal.
          fs.accessSync(target, fs.constants.R_OK);
          if (group === quality) runs.push(...readRunsOf(home, id, real));
          else reviews.push(...readSemanticRunsOf(home, id, real).map((review) => ({ ...review, marks: readMarks(review.dir) })));
        }
        if (entry.name === ".removing" && entry.isDirectory()) {
          for (const claim of fs.readdirSync(target)) other.protected.push({ id: claim, reason: "active" });
        }
      }
    } catch {
      skipped.push({ path: real, reason: "unsafe" });
    }
  }
  quality.items = runs.length;
  semantic.items = reviews.length;
  for (const run of runs) quality.protected.push(...protections(run.runId, run.marks, isRunActive(run, now)));
  for (const review of reviews) semantic.protected.push(...protections(review.runId, review.marks, review.live));
  return { evidence: [quality, semantic, cache, other], runs, reviews, folders, skipped };
}

/** Applies the registry links: the entry a relinked workspace now belongs to. */
function groupRoot(entries: WorkspaceEntry[], id: string): string {
  const seen = new Set<string>();
  let current = id;
  while (!seen.has(current)) {
    seen.add(current);
    const next = entries.find((w) => w.id === current)?.relinkedTo;
    if (!next || !entries.some((w) => w.id === next)) break;
    current = next;
  }
  return current;
}

export function planRetention(home: string, policy: RetentionPolicy = DEFAULT_RETENTION, now: number = Date.now()): RetentionPlan {
  const entries = readRegistry(home).workspaces;
  const groups = new Map<string, string[]>();
  for (const e of entries) {
    const root = groupRoot(entries, e.id);
    groups.set(root, [...(groups.get(root) ?? []), e.id]);
  }
  const planned: PlannedRun[] = [];
  const missing: MissingWorkspace[] = [];
  const survivors: RunInfo[][] = [];
  const maxAge = policy.maxAgeDays * 24 * 60 * 60 * 1000;
  const plan = (r: RunInfo, reason: RemovalReason): void => {
    const stat = fs.lstatSync(r.dir, { throwIfNoEntry: false });
    if (stat?.isDirectory()) planned.push({
      workspaceId: r.workspaceId, runId: r.runId, dir: r.dir, bytes: r.bytes, reason,
      startedAt: r.startedAt, directoryIdentity: identityOf(stat),
    });
  };

  for (const [root, ids] of groups) {
    const rootEntry = entries.find((w) => w.id === root) as WorkspaceEntry;
    if (!fs.existsSync(rootEntry.path)) {
      const inventory = workspaceEvidence(home, ids, now);
      const keptRuns = inventory.runs.filter((r) => isProtected(r, now)).map((r) => r.runId);
      const keptReviews = inventory.reviews.filter((r) => r.marks.baseline || r.marks.preserved || r.live).map((r) => r.runId);
      for (const r of inventory.runs) if (!isProtected(r, now)) plan(r, "workspace-missing");
      missing.push({
        id: root, path: rootEntry.path, keptRuns, keptReviews, lineage: ids, evidence: inventory.evidence,
        removable: inventory.skipped.length === 0 && inventory.evidence.every((group) => group.protected.length === 0),
      });
      continue;
    }
    const runs = workspaceArtifactFolders(home, ids).folders.flatMap(({ id, real }) => {
      const stat = fs.lstatSync(path.join(real, "runs"), { throwIfNoEntry: false });
      return stat?.isDirectory() ? readRunsOf(home, id, real) : [];
    });
    let left = runs.filter((r) => {
      if (isProtected(r, now)) return true;
      if (now - r.time > maxAge) {
        plan(r, "age");
        return false;
      }
      return true;
    });
    // Oldest first until the workspace fits.
    let size = left.reduce((n, r) => n + r.bytes, 0);
    for (const r of [...left].sort((a, b) => a.time - b.time)) {
      if (size <= policy.maxWorkspaceBytes) break;
      if (isProtected(r, now)) continue;
      plan(r, "workspace-size");
      size -= r.bytes;
      left = left.filter((x) => x !== r);
    }
    survivors.push(left);
  }

  let total = survivors.flat().reduce((n, r) => n + r.bytes, 0);
  for (const r of survivors.flat().sort((a, b) => a.time - b.time)) {
    if (total <= policy.maxTotalBytes) break;
    if (isProtected(r, now)) continue;
    plan(r, "total-size");
    total -= r.bytes;
  }
  const whole = missing.filter((w) => w.removable);
  const wholeIds = new Set(whole.flatMap((w) => w.lineage));
  const workspaceBytes = whole.reduce((sum, w) => sum + w.evidence.reduce((n, group) => n + group.bytes, 0), 0);
  const runBytes = planned.reduce((sum, r) => sum + (wholeIds.has(r.workspaceId) ? 0 : r.bytes), 0);
  return { policy, runs: planned, missingWorkspaces: missing, freedBytes: workspaceBytes + runBytes };
}

export interface RetentionApplied {
  removedRuns: PlannedRun[];
  alreadyAbsent: PlannedRun[];
  refused: Array<Omit<PlannedRun, "reason"> & { reason: RetentionRefusal }>;
  removedWorkspaces: string[];
  refusedWorkspaces: Array<{ id: string; reason: RetentionRefusal; kept: string[] }>;
  freedBytes: number;
  skipped: { path: string; reason: string }[];
}

/** Resolves only existing workspace folders directly under the data folder. */
export function workspaceArtifactFolders(home: string, ids: readonly string[]) {
  const base = path.join(fs.realpathSync(home), "workspaces");
  const skipped: RetentionApplied["skipped"] = [];
  const folders: Array<{ id: string; target: string; real: string }> = [];

  for (const id of ids) {
    const target = workspaceDir(home, id);
    try {
      const stat = fs.lstatSync(target);
      const real = fs.realpathSync(target);
      if (!stat.isDirectory() || path.dirname(real) !== base || path.basename(real) !== id) {
        skipped.push({ path: target, reason: "unsafe" });
      } else {
        folders.push({ id, target, real });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") skipped.push({ path: target, reason: "unsafe" });
    }
  }
  return { folders, skipped };
}

/** Removes the reviewed workspace folders and drops their registry entries only after every folder is gone. */
export function removeWorkspaceArtifacts(home: string, ids: readonly string[]) {
  const { folders, skipped } = workspaceArtifactFolders(home, ids);
  const removedFolders: string[] = [];
  let freedBytes = 0;
  // Check the whole lineage before removing any folder, so a refused path cannot cause a partial deletion.
  if (skipped.length === 0) {
    for (const { target, real } of folders) {
      const bytes = dirBytes(real);
      try {
        fs.rmSync(real, { recursive: true });
        removedFolders.push(target);
        freedBytes += bytes;
      } catch {
        skipped.push({ path: target, reason: "remove-failed" });
      }
    }
    if (skipped.length === 0) removeRegistryEntries(home, [...ids]);
  }
  return { removedFolders, freedBytes, skipped };
}

function runProtection(dir: string, stat: fs.Stats, result: Record<string, unknown> | null): ProtectionReason | undefined {
  const partial = result === null || result.partial === true;
  const start = typeof result?.startedAt === "string" ? Date.parse(result.startedAt) : NaN;
  const active = isRunActive({
    dir, partial, alive: partial && readLiveness(dir).alive,
    time: Number.isFinite(start) ? start : stat.mtimeMs,
  });
  return protections(path.basename(dir), readMarks(dir), active)[0]?.reason;
}

function runRefusal(dir: string, run: PlannedRun): RetentionRefusal | undefined {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory()) return "unsafe";
  const result = readJson(path.join(dir, "result.json"));
  const startedAt = asString(result?.startedAt);
  const kept = runProtection(dir, stat, result);
  if (kept) return kept;
  if (run.startedAt !== startedAt || run.directoryIdentity !== identityOf(stat)) return "changed";
  return undefined;
}

/** Explains a confirmed Quality run that no longer appears in a fresh cleanup plan. */
export function unplannedRunOutcome(home: string, target: string): "absent" | RetentionRefusal {
  const runId = path.basename(target);
  const workspaceId = path.basename(path.dirname(path.dirname(target)));
  try {
    const expected = runPath(home, workspaceId, runId);
    if (target !== expected && target !== runPath(fs.realpathSync(home), workspaceId, runId)) return "unsafe";
    const { folders, skipped } = workspaceArtifactFolders(home, [workspaceId]);
    if (skipped.length) return "unsafe";
    const folder = folders[0];
    if (!folder) return "absent";
    const runs = path.join(folder.real, "runs");
    if (!fs.lstatSync(runs).isDirectory()) return "unsafe";
    const dir = path.join(runs, runId);
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory()) return "unsafe";
    return runProtection(dir, stat, readJson(path.join(dir, "result.json"))) ?? "changed";
  } catch (error) {
    return isAbsent(error) ? "absent" : "unsafe";
  }
}

function ensureClaimDirectory(dir: string): void {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("invalid retention claim directory");
}

function removeEmptyClaimDirectory(dir: string): void {
  try {
    fs.rmdirSync(dir);
  } catch {
    // Another claim, or evidence whose restoration failed, still occupies the directory.
  }
}

function removePlannedRun(home: string, run: PlannedRun): number | "absent" | RetentionRefusal {
  let directory: string;
  let claims: string;
  try {
    runPath(home, run.workspaceId, run.runId);
    const { folders, skipped } = workspaceArtifactFolders(home, [run.workspaceId]);
    if (skipped.length > 0) return "unsafe";
    const folder = folders[0];
    if (!folder) return fs.existsSync(workspaceDir(home, path.join(".removing", run.workspaceId))) ? "active" : "absent";
    const runs = path.join(folder.real, "runs");
    if (!fs.lstatSync(runs).isDirectory()) return "unsafe";
    directory = path.join(runs, run.runId);
    const reason = runRefusal(directory, run);
    if (reason) return reason;
    if (run.reason === "workspace-missing") {
      const entries = readRegistry(home).workspaces;
      const owner = entries.find((w) => w.id === groupRoot(entries, run.workspaceId));
      if (!owner || fs.existsSync(owner.path)) return "changed";
    }
    claims = path.join(folder.real, ".removing");
    ensureClaimDirectory(claims);
  } catch (error) {
    return isAbsent(error) ? "absent" : "unsafe";
  }
  const claimed = path.join(claims, `${run.runId}-${process.pid}`);
  let moved = false;
  try {
    if (fs.existsSync(claimed)) return "active";
    try {
      fs.renameSync(directory, claimed);
      moved = true;
    } catch (error) {
      return isAbsent(error) && !fs.existsSync(directory) ? "absent" : "remove-failed";
    }
    const reason = runRefusal(claimed, run);
    if (reason) return reason;
    const bytes = dirBytes(claimed);
    fs.rmSync(claimed, { recursive: true });
    moved = false;
    return bytes;
  } catch {
    return "remove-failed";
  } finally {
    try {
      if (moved) {
        if (fs.existsSync(directory)) throw new Error("cannot restore a retention claim over a new run");
        fs.renameSync(claimed, directory);
      }
    } finally {
      removeEmptyClaimDirectory(claims);
    }
  }
}

function workspaceProtections(inventory: WorkspaceEvidence) {
  const items = inventory.evidence.flatMap((group) => group.protected);
  return { reason: items[0]?.reason, kept: [...new Set(items.map(({ id }) => id))] };
}

function missingLineage(home: string, workspace: MissingWorkspace): string[] | undefined {
  const entries = readRegistry(home).workspaces;
  const entry = entries.find((e) => e.id === workspace.id);
  if (!entry) return [];
  const ids = entries.filter((e) => groupRoot(entries, e.id) === workspace.id).map((e) => e.id);
  if (entry.path !== workspace.path || fs.existsSync(entry.path) ||
      ids.length !== workspace.lineage.length || !ids.every((id) => workspace.lineage.includes(id))) return undefined;
  return ids;
}

function applyMissingWorkspace(home: string, w: MissingWorkspace, out: RetentionApplied): void {
  const refuse = (reason: RetentionRefusal, kept: string[] = []): void => {
    out.refusedWorkspaces.push({ id: w.id, reason, kept });
    out.skipped.push({ path: workspaceDir(home, w.id), reason });
  };
  const ids = missingLineage(home, w);
  if (!ids) return refuse("changed");
  if (ids.length === 0) return;
  const inventory = workspaceEvidence(home, ids);
  const kept = workspaceProtections(inventory);
  if (kept.reason) return refuse(kept.reason, kept.kept);
  if (inventory.skipped.length) return refuse("unsafe");
  // An unprotected Quality run left here either arrived after the preview or was refused separately.
  if (inventory.runs.length) return refuse("changed", inventory.runs.map((run) => run.runId));
  const claims = path.join(fs.realpathSync(home), "workspaces", ".removing");
  const claimed: typeof inventory.folders = [];
  const removeClaims = (): void => {
    for (const folder of claimed) {
      if (!fs.existsSync(folder.real)) continue;
      try {
        if (fs.existsSync(folder.target)) throw new Error("cannot restore a retention claim over a new workspace");
        fs.renameSync(folder.real, folder.target);
      } catch {
        // Leave the evidence in its claim on a restoration failure.
        refuse("remove-failed");
      }
    }
    removeEmptyClaimDirectory(claims);
  };
  try {
    if (!fs.existsSync(path.dirname(claims)) && inventory.folders.length === 0) {
      removeRegistryEntries(home, ids);
      return;
    }
    ensureClaimDirectory(claims);
    if (ids.some((id) => id === ".removing" || id !== path.basename(id) || fs.existsSync(path.join(claims, id)))) return refuse("active");
    for (const folder of inventory.folders) {
      const real = path.join(claims, folder.id);
      fs.renameSync(folder.real, real);
      claimed.push({ ...folder, real });
    }
    const verified = evidenceIn(home, claimed, [], Date.now());
    const final = workspaceProtections(verified);
    if (final.reason) return refuse(final.reason, final.kept);
    if (verified.skipped.length) return refuse("unsafe");
    if (verified.runs.length || !missingLineage(home, w)?.length || ids.some((id) => fs.existsSync(workspaceDir(home, id)))) return refuse("changed");
    for (const { real } of claimed) {
      const size = dirBytes(real);
      fs.rmSync(real, { recursive: true });
      out.freedBytes += size;
    }
    removeRegistryEntries(home, ids);
    if (claimed.length > 0) out.removedWorkspaces.push(w.id);
  } catch {
    refuse("remove-failed");
  } finally {
    removeClaims();
  }
}

/** Deletes what a plan lists, and only inside <home>/workspaces. */
export function applyRetention(home: string, plan: RetentionPlan): RetentionApplied {
  const out: RetentionApplied = {
    removedRuns: [], alreadyAbsent: [], refused: [], removedWorkspaces: [], refusedWorkspaces: [],
    freedBytes: 0, skipped: [],
  };
  for (const run of plan.runs) {
    let result: ReturnType<typeof removePlannedRun>;
    try {
      result = removePlannedRun(home, run);
    } catch {
      result = "remove-failed";
    }
    if (typeof result === "number") {
      out.removedRuns.push({ ...run, bytes: result });
      out.freedBytes += result;
    } else if (result === "absent") {
      out.alreadyAbsent.push(run);
    } else {
      out.refused.push({ ...run, reason: result });
      out.skipped.push({ path: run.dir, reason: result });
    }
  }
  for (const w of plan.missingWorkspaces) {
    if (w.removable) applyMissingWorkspace(home, w, out);
  }
  return out;
}
