// The cause groups of a review, computed on every request, and the one thing a reader may store about them: which
// members they separated from a group. The store lives in the data folder, outside the checkout, one file per report
// (<home>/workspaces/<workspace>/semantic-preferences/groups/<kind>-<id>.json), so a run and the queue that starts with
// it keep separate choices. A change carries the revision it read and is refused when the file moved on since, so a
// late answer never undoes a newer choice. A file that cannot be read, or that names another report, is ignored: the
// computed groups are shown, with a notice.
//
// The groups come from correlateMembers over the report's candidates: nothing writes evidence/correlation.json, and
// nothing here changes a record of a run, a waiver, a severity or the verdict.
import fs from "node:fs";
import path from "node:path";
import { correlateMembers, semanticMembers, type CorrelationMember } from "../correlation/index.js";
import { workspaceDir, workspaceLineage } from "../home/index.js";
import { locationText } from "../semantic/report-text.js";
import { basisOf } from "./sections/basis.js";
import { briefOf } from "./sections/brief.js";
import type { CauseGroup, CauseGroupMember, CauseGroups, GroupConflict, GroupSeparation, GroupSignal } from "./sections/groups.js";
import type { EvidenceContext, Occurrence, OccurrenceRef, ReportIdentity } from "./types.js";

export interface GroupPreference {
  schemaVersion: 1;
  report: ReportIdentity;
  /** 0 before the first change; each stored change adds one. */
  revision: number;
  separated: { ref: OccurrenceRef; from: OccurrenceRef[] }[];
}

export type GroupPreferenceRead = { state: "absent"; preference: null } | { state: "ok"; preference: GroupPreference } | { state: "unreadable"; preference: null };

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const isRef = (v: unknown): v is OccurrenceRef => typeof v === "string" && /^[^/\s]+\/[^/\s]+$/.test(v) && v.length <= 200;

/** The file that holds the separations of one report. */
export function groupPreferenceFile(home: string, workspaceId: string, report: ReportIdentity): string {
  if (!/^[A-Za-z0-9_.-]+$/.test(report.id) || report.id.startsWith(".")) throw new Error(`not a report id: ${report.id}`);
  return path.join(workspaceDir(home, workspaceId), "semantic-preferences", "groups", `${report.kind}-${report.id}.json`);
}

/** A stored preference, or null when its shape is not one this version writes or it names another report. */
function preferenceOf(value: unknown, report: ReportIdentity): GroupPreference | null {
  if (!isRec(value) || value.schemaVersion !== 1 || !isRec(value.report)) return null;
  if (value.report.kind !== report.kind || value.report.id !== report.id) return null;
  if (typeof value.revision !== "number" || !Number.isInteger(value.revision) || value.revision < 0) return null;
  if (!Array.isArray(value.separated)) return null;
  const separated: GroupPreference["separated"] = [];
  for (const s of value.separated) {
    if (!isRec(s) || !isRef(s.ref) || !Array.isArray(s.from) || s.from.length === 0 || !s.from.every(isRef)) return null;
    separated.push({ ref: s.ref, from: [...(s.from as string[])] });
  }
  return { schemaVersion: 1, report: { kind: report.kind, id: report.id }, revision: value.revision, separated };
}

/** The stored separations of a report (kept under this workspace or an id relinked into it): absent, read, or unreadable (then nothing of it is used). */
export function readGroupPreference(home: string, workspaceId: string, report: ReportIdentity): GroupPreferenceRead {
  for (const id of workspaceLineage(home, workspaceId)) {
    const read = readGroupPreferenceOf(home, id, report);
    if (read.state !== "absent") return read;
  }
  return { state: "absent", preference: null };
}

function readGroupPreferenceOf(home: string, workspaceId: string, report: ReportIdentity): GroupPreferenceRead {
  let file: string;
  try {
    file = groupPreferenceFile(home, workspaceId, report);
  } catch {
    return { state: "unreadable", preference: null };
  }
  let raw: string;
  try {
    if (!fs.lstatSync(file).isFile()) return { state: "unreadable", preference: null };
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { state: "absent", preference: null } : { state: "unreadable", preference: null };
  }
  try {
    const preference = preferenceOf(JSON.parse(raw) as unknown, report);
    return preference ? { state: "ok", preference } : { state: "unreadable", preference: null };
  } catch {
    return { state: "unreadable", preference: null };
  }
}

/** The revision a change must carry: the stored one, or 0 when there is none that can be read. */
export const revisionOf = (read: GroupPreferenceRead): number => (read.state === "ok" ? read.preference.revision : 0);

export type GroupPreferenceWrite = { ok: true; preference: GroupPreference } | { ok: false; code: "GROUPS_REVISION_STALE"; revision: number } | { ok: false; code: "GROUPS_MEMBER_UNKNOWN"; ref: string };

/**
 * Stores the separations of a report, replacing the list, when `revision` is the one stored (0 for none or for a file
 * that cannot be read). Every separation must name occurrences of the report (`known`), unless it is already stored as
 * it is: a separation that stopped applying may be kept, or dropped by an undo, but never added.
 */
export function writeGroupPreference(
  home: string,
  workspaceId: string,
  report: ReportIdentity,
  change: { revision: number; separated: { ref: OccurrenceRef; from: OccurrenceRef[] }[] },
  known: ReadonlySet<OccurrenceRef>,
): GroupPreferenceWrite {
  const current = readGroupPreference(home, workspaceId, report);
  const revision = revisionOf(current);
  if (change.revision !== revision) return { ok: false, code: "GROUPS_REVISION_STALE", revision };
  const stored = new Set((current.preference?.separated ?? []).map((s) => JSON.stringify([s.ref, [...s.from].sort()])));
  const separated: GroupPreference["separated"] = [];
  const seen = new Set<string>();
  for (const s of change.separated) {
    const from = [...new Set(s.from)].filter((r) => r !== s.ref);
    const id = JSON.stringify([s.ref, [...from].sort()]);
    if (seen.has(id)) continue;
    if (!stored.has(id)) {
      const unknown = [s.ref, ...from].find((r) => !known.has(r));
      if (unknown !== undefined || from.length === 0) return { ok: false, code: "GROUPS_MEMBER_UNKNOWN", ref: unknown ?? s.ref };
    }
    seen.add(id);
    separated.push({ ref: s.ref, from });
  }
  const preference: GroupPreference = { schemaVersion: 1, report: { kind: report.kind, id: report.id }, revision: revision + 1, separated };
  const file = groupPreferenceFile(home, workspaceId, report);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(preference, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return { ok: true, preference };
}

// ---- the groups ------------------------------------------------------------------------------------------------------

const SEVERITY_ORDER = ["blocking", "important", "suggestion", "nit"];
type Anchor = { path: string; line: number | null };

/** The candidates of the report as correlation members, by occurrence ref (the method is the occurrence's own). */
function membersOf(ctx: EvidenceContext): Map<OccurrenceRef, CorrelationMember> {
  const wanted = new Map(ctx.occurrences.map((o) => [o.ref, o]));
  const out = new Map<OccurrenceRef, CorrelationMember>();
  for (const run of ctx.runs) {
    const investigation = ctx.investigationOf(run.runId);
    if (!investigation) continue;
    for (const m of semanticMembers({ runId: run.runId, semanticRun: { outcome: { investigation } } })) {
      const ref = `${run.runId}/${m.id.slice(`semantic:${run.runId}:`.length)}`;
      const occurrence = wanted.get(ref);
      if (occurrence) out.set(ref, { ...m, method: occurrence.method });
    }
  }
  return out;
}

/** Whether one member names the other's root-cause key or alias. */
const keyed = (m: CorrelationMember, o: CorrelationMember): boolean => !!m.rootCause.key && (m.rootCause.key === o.rootCause.key || o.aliases.includes(m.rootCause.key));

/** The first place two anchor sets share within the correlation's line window, as path:line. */
function sharedPlace(a: Anchor[], b: Anchor[], window: number): string | null {
  for (const x of a) {
    for (const y of b) {
      if (x.path !== y.path) continue;
      if (x.line === null || y.line === null ? x.line === y.line : Math.abs(x.line - y.line) <= window) return locationText({ path: x.path, line: x.line });
    }
  }
  return null;
}

/** The signals that tie two members, and whether the tie is firm (a key, or one CWE-named class at a shared place). */
function tieOf(a: CorrelationMember, b: CorrelationMember, anchors: Map<string, Anchor[]>, window: number): { signals: GroupSignal[]; firm: boolean } | null {
  if (keyed(a, b) || keyed(b, a)) {
    const key = keyed(a, b) ? (a.rootCause.key as string) : (b.rootCause.key as string);
    return { signals: [{ kind: "explicit-key", detail: key }], firm: true };
  }
  if (a.rootCause.class === "unknown" || a.rootCause.class !== b.rootCause.class) return null;
  const place = sharedPlace(anchors.get(a.id) ?? [], anchors.get(b.id) ?? [], window);
  if (place === null) return null;
  const named = a.rootCause.basis === "cwe" && b.rootCause.basis === "cwe";
  return { signals: [{ kind: named ? "cwe" : "keywords", detail: a.rootCause.class }, { kind: "location", detail: place }], firm: named };
}

/** Whether the firm ties alone connect every member of a group. */
function firmlyConnected(refs: OccurrenceRef[], firm: Array<[OccurrenceRef, OccurrenceRef]>): boolean {
  const reached = new Set([refs[0]]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [x, y] of firm) {
      if (reached.has(x) !== reached.has(y)) {
        reached.add(x);
        reached.add(y);
        grew = true;
      }
    }
  }
  return refs.every((r) => reached.has(r));
}

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** The root cause a member recorded, if any. */
function recordedCause(m: CorrelationMember): string {
  const details = isRec(m.original.details) ? m.original.details : {};
  const record = isRec(details.record) ? details.record : {};
  return text(details.root_cause) || text(details.claimed_root_cause) || text(record.root_cause) || text(record.claimed_root_cause);
}

/** Whether a waiver of its run's result covers the finding of an occurrence. */
function waivedOf(o: Occurrence, ctx: EvidenceContext): boolean {
  const view = ctx.runs.find((r) => r.runId === o.runId);
  const findings: unknown[] = view?.result?.findings ?? [];
  return findings.some((f) => isRec(f) && f.candidateId === o.candidateId && f.waived === true);
}

function memberOf(o: Occurrence, ctx: EvidenceContext): CauseGroupMember {
  return {
    ref: o.ref,
    runId: o.runId,
    candidateId: o.candidateId,
    method: o.method,
    title: ctx.scrub(o.title),
    severity: o.severity,
    status: o.status,
    recordedStatus: o.recordedStatus,
    location: o.path ? ctx.scrub(locationText({ path: o.path, line: o.line })) : "",
    waived: waivedOf(o, ctx),
    proof: basisOf(o, ctx).map((b) => b.basis),
    requirements: briefOf(o, ctx).detail.acceptance.map((r) => ctx.scrub(r)),
  };
}

/** The separations of a preference, each applied when every member it names is still an occurrence of the report. */
function separate(clusters: OccurrenceRef[][], preference: GroupPreference | null, known: ReadonlySet<OccurrenceRef>): { clusters: OccurrenceRef[][]; separated: GroupSeparation[] } {
  let out = clusters.map((c) => [...c]);
  const separated: GroupSeparation[] = [];
  for (const s of preference?.separated ?? []) {
    const applies = [s.ref, ...s.from].every((r) => known.has(r));
    separated.push({ ref: s.ref, from: [...s.from], applies });
    if (!applies) continue;
    const at = out.findIndex((c) => c.includes(s.ref));
    if (at < 0 || !out[at]!.some((r) => s.from.includes(r))) continue;
    out = [...out.slice(0, at), out[at]!.filter((r) => r !== s.ref), [s.ref], ...out.slice(at + 1)];
  }
  return { clusters: out, separated };
}

/**
 * The cause groups of a report: correlateMembers over its occurrences, then the reader's separations. Every occurrence
 * of the report is in exactly one group or in the ungrouped list, with everything that is its own.
 */
export function causeGroups(ctx: EvidenceContext, preference: GroupPreferenceRead): CauseGroups | null {
  if (ctx.occurrences.length === 0) return null;
  const known = new Set(ctx.occurrences.map((o) => o.ref));
  const byRef = membersOf(ctx);
  const refOf = new Map([...byRef].map(([ref, m]) => [m.id, ref]));
  const report = correlateMembers([...byRef.values()]);
  const window = report.rules.lineWindow;
  // Each member's own places, as the correlation reads them (its location, its trace and its evidence).
  const anchors = new Map([...byRef.values()].map((m) => [m.id, correlateMembers([m]).groups[0]?.rootCause.anchors ?? []]));
  const order = new Map(ctx.occurrences.map((o, i) => [o.ref, i]));
  const computed = report.groups.map((g) => g.members.map((m) => refOf.get(m.id) as OccurrenceRef));
  // An occurrence the correlation could not read (no candidate record) stands alone.
  for (const ref of known) if (!byRef.has(ref)) computed.push([ref]);
  const { clusters, separated } = separate(computed, preference.preference, known);
  const sorted = clusters.map((c) => [...c].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))).sort((a, b) => (order.get(a[0]!) ?? 0) - (order.get(b[0]!) ?? 0));

  const members = Object.fromEntries(ctx.occurrences.map((o) => [o.ref, memberOf(o, ctx)])) as Record<OccurrenceRef, CauseGroupMember>;
  const groups: CauseGroup[] = [];
  const ungrouped: OccurrenceRef[] = [];
  for (const refs of sorted) {
    if (refs.length < 2) {
      ungrouped.push(...refs);
      continue;
    }
    const ms = refs.map((r) => byRef.get(r) as CorrelationMember);
    const signals = new Map<string, GroupSignal>();
    const firm: Array<[OccurrenceRef, OccurrenceRef]> = [];
    for (let a = 0; a < ms.length; a++) {
      for (let b = a + 1; b < ms.length; b++) {
        const tie = tieOf(ms[a]!, ms[b]!, anchors, window);
        if (!tie) continue;
        for (const s of tie.signals) signals.set(`${s.kind}\u0000${s.detail}`, s);
        if (tie.firm) firm.push([refs[a]!, refs[b]!]);
      }
    }
    const own = refs.map((r) => members[r]!);
    const conflicts: GroupConflict[] = [];
    const statuses = new Set(own.map((m) => m.status));
    if (statuses.has("confirmed") && statuses.has("rejected")) conflicts.push("status");
    if (new Set(own.map((m) => m.severity)).size > 1) conflicts.push("severity");
    if (new Set(ms.map((m) => m.rootCause.class).filter((c) => c !== "unknown")).size > 1) conflicts.push("class");
    if (own.some((m) => m.waived) && own.some((m) => !m.waived)) conflicts.push("waiver");
    const severest = [...own].sort((x, y) => SEVERITY_ORDER.indexOf(x.severity) - SEVERITY_ORDER.indexOf(y.severity))[0]!;
    const cause = ms.map(recordedCause).find((c) => c !== "");
    const classed = ms.find((m) => m.rootCause.class !== "unknown") ?? ms[0]!;
    groups.push({
      id: `G${groups.length + 1}`,
      explanation: cause ? ctx.scrub(cause) : severest.title,
      rootCause: { class: classed.rootCause.class, key: ms.find((m) => m.rootCause.key)?.rootCause.key ?? null },
      signals: [...signals.values()].sort((x, y) => KIND_ORDER.indexOf(x.kind) - KIND_ORDER.indexOf(y.kind)),
      conflicts,
      members: refs,
      provisional: !firmlyConnected(refs, firm),
    });
  }
  return {
    groups,
    ungrouped,
    counts: { groups: groups.length, occurrences: ctx.occurrences.length },
    members,
    separated,
    preference: { state: preference.state, revision: revisionOf(preference) },
  };
}

const KIND_ORDER: readonly GroupSignal["kind"][] = ["explicit-key", "cwe", "keywords", "location"];
