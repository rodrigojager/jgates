// The controls of a finding: the failing scenario the challenge judged, paired with the cases a correct fix must keep
// (a valid neighbour, the boundary, an operation the defect leaves unaffected, the recovery after the failure). The
// general review's challenge records them (question `controls`, core/semantic-modules/general-review/questions/
// controls.ts) under `details.verdict.behavior.controls` of the candidate; this module reads them back.
//
// A fix that refuses everything satisfies the failing case and breaks every valid one: the valid neighbour is the
// positive control that shows it. A verdict without one keeps standing and lists it under `missing`, so its proof
// reads weaker.
//
// Types and a pure reader only: the interface bundles this module through the evidence registry, and the reproduction
// method reads the controls of the finding it reproduces with it.
import type { Occurrence } from "./types.js";

/** How the challenge knows the actual behavior: it saw it in code it read, or concluded it. */
export const CONTROL_ACTUAL_KINDS = ["observed", "inferred"] as const;
export type ControlActualKind = (typeof CONTROL_ACTUAL_KINDS)[number];

/** The control cases beside the failing scenario, in the order they are shown. */
export const CONTROL_CASES = ["valid_neighbour", "boundary", "unaffected", "recovery"] as const;
export type ControlCase = (typeof CONTROL_CASES)[number];

/** The entry of `missing` the host adds when no valid neighbour was shown. */
export const NO_VALID_NEIGHBOUR = "valid_neighbour";

export interface ControlLocation {
  path: string;
  line: number | null;
}

export interface Controls {
  /** The scenario the defect shows: what triggers it, what should happen, what happens (seen or concluded). */
  failing: { trigger: string; expected: string; actual: { text: string; kind: ControlActualKind } };
  /** A nearby valid case a fix must keep working, whether the code keeps it, and where the challenge read that. */
  valid_neighbour: { case: string; holds: boolean; evidence: ControlLocation[] } | null;
  /** The case at the edge of the failing one. */
  boundary: { case: string; holds: boolean } | null;
  /** An operation the defect leaves alone. */
  unaffected: { operation: string; holds: boolean } | null;
  /** Whether the system can recover after the failure. */
  recovery: { after: string; possible: boolean } | null;
  /** Evidence the challenge could not establish; NO_VALID_NEIGHBOUR when no valid neighbour was shown. */
  missing: string[];
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

function caseOf<K extends string, B extends string>(raw: unknown, key: K, flag: B): ({ [P in K]: string } & { [P in B]: boolean }) | null {
  if (!isRec(raw)) return null;
  const value = text(raw[key]);
  if (value === null || typeof raw[flag] !== "boolean") return null;
  return { [key]: value, [flag]: raw[flag] } as { [P in K]: string } & { [P in B]: boolean };
}

/** The controls as the challenge recorded them; null when the answer is missing, not answered or malformed. */
export function controlsFrom(raw: unknown): Controls | null {
  if (!isRec(raw) || !isRec(raw.failing) || !isRec(raw.failing.actual)) return null;
  const trigger = text(raw.failing.trigger);
  const expected = text(raw.failing.expected);
  const actual = text(raw.failing.actual.text);
  const kind = raw.failing.actual.kind as ControlActualKind;
  if (trigger === null || expected === null || actual === null || !CONTROL_ACTUAL_KINDS.includes(kind)) return null;
  const neighbour = caseOf(raw.valid_neighbour, "case", "holds");
  const evidence = isRec(raw.valid_neighbour) && Array.isArray(raw.valid_neighbour.evidence)
    ? raw.valid_neighbour.evidence.filter(isRec).flatMap((e): ControlLocation[] => (text(e.path) !== null ? [{ path: e.path as string, line: typeof e.line === "number" ? e.line : null }] : []))
    : [];
  const missing = Array.isArray(raw.missing) ? raw.missing.filter((m): m is string => typeof m === "string" && m !== "") : [];
  return {
    failing: { trigger, expected, actual: { text: actual, kind } },
    valid_neighbour: neighbour ? { ...neighbour, evidence } : null,
    boundary: caseOf(raw.boundary, "case", "holds"),
    unaffected: caseOf(raw.unaffected, "operation", "holds"),
    recovery: caseOf(raw.recovery, "after", "possible"),
    // Read the same however it was written: a missing neighbour is always listed.
    missing: neighbour || missing.includes(NO_VALID_NEIGHBOUR) ? missing : [NO_VALID_NEIGHBOUR, ...missing],
  };
}

/** The controls the challenge recorded for a finding (`details.verdict.behavior.controls`, when answered); null otherwise. */
export function controlsOf(occurrence: Pick<Occurrence, "details">): Controls | null {
  const verdict = occurrence.details.verdict;
  const behavior = isRec(verdict) ? verdict.behavior : null;
  const record = isRec(behavior) ? behavior.controls : null;
  return isRec(record) && record.state === "answered" ? controlsFrom(record.value) : null;
}

/** The control cases a finding has, in the order they are shown. */
export const presentControls = (c: Controls): ControlCase[] => CONTROL_CASES.filter((k) => c[k] !== null);
