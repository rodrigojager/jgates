// The cause groups of a review (the Verdict phase): the occurrences of the report that may share one root cause, each
// group with a shared explanation, the signals that put its members together, the conflicts between them and the
// original member links. A group is an explanation, never a verdict: every member keeps its own method, original id,
// severity, status, waiver, proof and acceptance criteria, and nothing here changes a record of a run, a waiver, a
// severity, the verdict or the count of findings. The occurrences no group holds stay listed as ungrouped.
//
// Decided here:
//   - Nothing writes evidence/correlation.json: the groups are computed on every request with correlateMembers
//     (core/semantic-evidence/group-preferences.ts, causeGroups), and only the reader's separations are stored, outside
//     the checkout, per report.
//   - A group whose members are tied only by keywords or by a line window is `provisional`, worded as a possible
//     association. An explicit root-cause key, or one weakness class named by CWE on both sides at nearby lines, ties
//     two members firmly; a group is firm only when its firm ties alone connect every member.
//   - A separation names the member and the members it was separated from. It stops applying, with a notice, when any
//     of them is no longer an occurrence of the report.
//   - Unreadable preference data falls back to the computed groups, with a notice; a computation that fails leaves the
//     section unavailable and the findings as they are.
//
// A section imports nothing at run time but types and pure helpers: the interface bundles the registry for the words of the copy. The
// groups come through the context (EvidenceContext.causeGroups), computed on the server.
import type { CandidateStatus, FindingSeverity } from "../../semantic-executor/types.js";
import type { EvidenceSection, OccurrenceRef, SectionText } from "../types.js";
import type { EvidenceBasis } from "./basis.js";

export type GroupSignalKind = "explicit-key" | "cwe" | "keywords" | "location";

export interface GroupSignal {
  kind: GroupSignalKind;
  /** The key (explicit-key), the root-cause class id (cwe, keywords) or the shared place, path:line (location). */
  detail: string;
}

/** Why the members of a group may not share one cause: their own states, severities, classes or waivers differ. */
export type GroupConflict = "status" | "severity" | "class" | "waiver";

export interface CauseGroup {
  /** "G1", "G2"... in the order of their first member; stable for the same records and separations. */
  id: string;
  /** The root cause a member recorded, else the title of its most severe member (scrubbed model text). */
  explanation: string;
  /** The root-cause class (an id of ROOT_CAUSE_CLASSES, or "unknown") and the explicit key, when a member names one. */
  rootCause: { class: string; key: string | null };
  signals: GroupSignal[];
  conflicts: GroupConflict[];
  members: OccurrenceRef[];
  /** Resting only on keywords or on a line window: worded as a possible association. */
  provisional: boolean;
}

/** One occurrence as a group shows it: everything that stays its own. */
export interface CauseGroupMember {
  ref: OccurrenceRef;
  runId: string;
  candidateId: string;
  method: string;
  /** Scrubbed model text. */
  title: string;
  severity: FindingSeverity;
  status: CandidateStatus;
  recordedStatus: CandidateStatus;
  /** path:line, scrubbed; empty when the candidate names no place. */
  location: string;
  /** A waiver of the run's result covers the finding of this occurrence. */
  waived: boolean;
  /** Its evidence basis (the Verdict phase's basis of the finding). */
  proof: EvidenceBasis[];
  /** Its own acceptance criteria (the repair brief's), scrubbed. */
  requirements: string[];
}

/** A separation the reader chose, and whether it still applies (false: a member it names is gone). */
export interface GroupSeparation {
  ref: OccurrenceRef;
  from: OccurrenceRef[];
  applies: boolean;
}

export interface CauseGroups {
  /** The groups of more than one member, after the reader's separations. */
  groups: CauseGroup[];
  /** The occurrences no group holds, in the order of the report. */
  ungrouped: OccurrenceRef[];
  counts: { groups: number; occurrences: number };
  /** Every occurrence of the report, by ref. */
  members: Record<OccurrenceRef, CauseGroupMember>;
  separated: GroupSeparation[];
  /** The stored separations of this report: absent, read, or unreadable (then ignored); the revision a change must carry. */
  preference: { state: "absent" | "ok" | "unreadable"; revision: number };
}

/** What a finding card shows: its group and the other members, or the members the reader separated it from. */
export type GroupRow = { group: string; provisional: boolean; siblings: OccurrenceRef[] } | { group: null; separatedFrom: OccurrenceRef[] };

/** The catalog key that words a root-cause class (the class id when the catalog has none). */
export const groupClassKey = (cls: string): string => `semev_groups_class_${cls.replace(/[^a-z0-9]+/gi, "_")}`;
export const groupSignalKey = (kind: GroupSignalKind): string => `semev_groups_signal_${kind.replace(/-/g, "_")}`;
export const groupConflictKey = (conflict: GroupConflict): string => `semev_groups_conflict_${conflict}`;

/** One signal in words: its kind, then what it names (a class worded, anything else as data). */
function signalText(s: GroupSignal, text: SectionText): string {
  const detail = s.kind === "cwe" || s.kind === "keywords" ? text.tOr(groupClassKey(s.detail), s.detail) : text.data(s.detail);
  return text.t(groupSignalKey(s.kind), { detail });
}

/** The words of one group: its line, then (detailed) each member with its own state and its distinct requirements. */
function groupWords(g: CauseGroup, data: CauseGroups, text: SectionText, detail: "concise" | "detailed"): string[] {
  const explanation = g.explanation !== "" ? text.data(g.explanation) : text.tOr(groupClassKey(g.rootCause.class), g.rootCause.class);
  const lines = [
    `- ${text.t(g.provisional ? "semev_groups_line_provisional" : "semev_groups_line", {
      id: g.id,
      explanation,
      count: g.members.length,
      signals: g.signals.map((s) => signalText(s, text)).join("; ") || text.t("semev_groups_signal_none"),
      members: g.members.join(", "),
    })}`,
  ];
  if (g.conflicts.length > 0) lines.push(`  ${text.t("semev_groups_conflicts", { conflicts: g.conflicts.map((c) => text.t(groupConflictKey(c))).join("; ") })}`);
  if (detail === "concise") return lines;
  const said = new Set<string>();
  for (const ref of g.members) {
    const m = data.members[ref];
    if (!m) continue;
    const own = m.requirements.filter((r) => !said.has(r));
    for (const r of own) said.add(r);
    lines.push(
      `  - ${text.t("semev_groups_member", {
        ref,
        method: m.method,
        severity: text.t(`semev_basis_severity_${m.severity}`),
        status: text.t(`semev_basis_status_${m.recordedStatus.replace(/-/g, "_")}`),
      })}${m.waived ? ` ${text.t("semev_groups_waived")}` : ""}`,
      `    ${own.length > 0 ? text.t("semev_groups_requirements", { requirements: own.map((r) => text.data(r)).join("; ") }) : m.requirements.length > 0 ? text.t("semev_groups_requirements_same") : text.t("semev_groups_requirements_unknown")}`,
    );
  }
  return lines;
}

export const GROUPS_SECTION: EvidenceSection<CauseGroups> = {
  id: "groups",
  phase: "verdict",
  order: 320,
  build(ctx) {
    // Nothing to show when no occurrence shares a cause and the reader stored nothing for this report.
    const data = ctx.causeGroups();
    return data && (data.groups.length > 0 || data.separated.length > 0 || data.preference.state === "unreadable") ? data : null;
  },
  facts: (data) => [{ mascot: "verdict", key: "semev_groups_fact", count: data.counts.groups, of: data.counts.occurrences }],
  words(data, text, detail) {
    const lines = [text.t("semev_groups_summary", { groups: data.counts.groups, occurrences: data.counts.occurrences, ungrouped: data.ungrouped.length })];
    if (data.preference.state === "unreadable") lines.push(text.t("semev_groups_preference_unreadable"));
    for (const s of data.separated) {
      lines.push(`- ${text.t(s.applies ? "semev_groups_separated" : "semev_groups_separation_stale", { ref: s.ref, from: s.from.join(", ") })}`);
    }
    for (const g of data.groups) lines.push(...groupWords(g, data, text, detail));
    if (data.ungrouped.length > 0) lines.push(text.t("semev_groups_ungrouped", { refs: data.ungrouped.join(", ") }));
    return lines;
  },
  rows(data) {
    const out: Record<OccurrenceRef, GroupRow> = {};
    for (const g of data.groups) for (const ref of g.members) out[ref] = { group: g.id, provisional: g.provisional, siblings: g.members.filter((r) => r !== ref) };
    for (const s of data.separated) if (s.applies && !out[s.ref]) out[s.ref] = { group: null, separatedFrom: s.from };
    return out;
  },
};
