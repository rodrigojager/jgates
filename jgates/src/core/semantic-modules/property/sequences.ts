// Sequence properties of property reasoning: an invariant that holds over an ordered series of actions (or an
// interleaving of actors) rather than over one input. A sequence is an optional field of an invariant, so a single-input
// invariant of the existing kinds is unchanged. The host checks the shape only; whether the sequence happens is argued
// from the source by the model and challenged in a fresh context like any other violation (nothing is run here).
//
// Decided here:
//   - Bounds: at most MAX_SEQUENCE_STEPS steps and MAX_SEQUENCE_ACTORS actors. A sequence over the bounds is never cut
//     (dropping steps can remove the violation and breaks the step numbers of its counterexample): its invariant is
//     recorded as unknown with the reason. A malformed sequence is recorded the same way.
//   - A sequence has at least two steps: one step is a single-input invariant.
//   - Step numbers are 1-based positions in `steps`. The counterexample and the valid neighbour each name the steps they
//     take, in order; the neighbour is a different selection of the same steps that keeps the invariant.
//   - A counterexample is minimal only when the answer shows, for every one of its steps, that removing it removes the
//     violation (`removals`); otherwise it is the smallest known one, never called minimal.
//   - A checkpoint is a location ("path" or "path:line") the context read; one it never read is dropped with a problem.
import type { ArtifactCheckContext } from "../../semantic-executor/index.js";
import { isObj, list, seenRef, str } from "../complementary/shared.js";

export const SEQUENCE_PROPERTIES = ["exclusivity", "idempotence", "freshness", "isolation", "recoverability", "persistence", "conservation", "ordering", "compatibility"] as const;
export type SequenceProperty = (typeof SEQUENCE_PROPERTIES)[number];
export const SEQUENCE_SOURCES = ["contract", "test", "inference"] as const;
export type SequenceSource = (typeof SEQUENCE_SOURCES)[number];

export const MAX_SEQUENCE_STEPS = 12;
export const MAX_SEQUENCE_ACTORS = 4;
const MAX_BARRIERS = 12;

export interface SequenceStep {
  actor: string;
  action: string;
  /** A location the context read where the state is observed after this step ("path" or "path:line"); null when none. */
  checkpoint: string | null;
}

export interface SequenceCounterexample {
  /** 1-based positions in the sequence's steps, in order. */
  steps: number[];
  violation: string;
  kind: "observed" | "inferred";
  /** True only when the answer shows that removing any one of its steps removes the violation. */
  minimal: boolean;
}

export interface SequenceReplay {
  seed: string | null;
  /** Explicit event barriers (or the steps of a controlled scheduler) that make a transient interleaving repeatable. */
  barriers: string[];
}

export interface InvariantSequence {
  property: SequenceProperty;
  initial_state: string;
  actors: string[];
  steps: SequenceStep[];
  expected: string;
  counterexample: SequenceCounterexample | null;
  valid_neighbour: { steps: number[]; holds: true };
  source: SequenceSource;
  replay: SequenceReplay;
}

/** What the check settles: the sequence, or why its invariant stays unknown (both null: the invariant has no sequence). */
export interface SequenceCheck {
  sequence: InvariantSequence | null;
  unknown: string | null;
}

export const SEQUENCE_SHAPE = `{"property": "${SEQUENCE_PROPERTIES.join("|")}", "initial_state": "the state and the relevant ids before the first step", "actors": ["at most ${MAX_SEQUENCE_ACTORS}"], "steps": [{"actor": "one of actors", "action": "what it does", "checkpoint": "path:line you read where the state is observed, or null"}], "expected": "what must hold after the sequence", "counterexample": {"steps": [1, 2, 3], "violation": "what goes wrong", "kind": "observed|inferred", "removals": [{"step": 1, "reason": "why the violation disappears without this step"}]}, "valid_neighbour": {"steps": [1, 2], "holds": true}, "source": "${SEQUENCE_SOURCES.join("|")}", "replay": {"seed": "a seed or null", "barriers": ["event barriers or scheduler steps that force the interleaving"]}}`;

/** 1-based step positions: integers in range, strictly increasing; null when malformed. */
function positions(raw: unknown, count: number): number[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: number[] = [];
  for (const n of raw) {
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > count) return null;
    if (out.length > 0 && n <= out[out.length - 1]!) return null;
    out.push(n);
  }
  return out;
}

function checkpointOf(raw: unknown, ctx: ArtifactCheckContext, problems: string[], where: string): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const m = /^(.+?)(?::(\d+))?$/.exec(str(raw, 300));
  if (!m) return null;
  const ref = seenRef(m[1], m[2] === undefined ? null : Number(m[2]), ctx, problems, `${where} checkpoint`);
  return ref ? (ref.line === null ? ref.path : `${ref.path}:${ref.line}`) : null;
}

/**
 * The sequence of an invariant: `raw` absent or null gives no sequence; a sequence over the bounds or malformed gives the
 * reason its invariant stays unknown (never a cut sequence). Problems are pushed for the answer's record.
 */
export function checkSequence(raw: unknown, ctx: ArtifactCheckContext, problems: string[], where = "sequence"): SequenceCheck {
  if (raw === undefined || raw === null) return { sequence: null, unknown: null };
  const malformed = (why: string): SequenceCheck => {
    const reason = `the sequence is malformed: ${why}`;
    problems.push(`${where}: ${reason}; the invariant stays unknown`);
    return { sequence: null, unknown: reason };
  };
  if (!isObj(raw)) return malformed("it is not an object");
  const rawActors = list(raw.actors);
  const rawSteps = list(raw.steps);
  // The bounds come first: an oversized sequence is recorded as such even when it is also malformed further in.
  if (rawSteps.length > MAX_SEQUENCE_STEPS || rawActors.length > MAX_SEQUENCE_ACTORS) {
    const reason = `the sequence has ${rawSteps.length} steps and ${rawActors.length} actors; at most ${MAX_SEQUENCE_STEPS} steps and ${MAX_SEQUENCE_ACTORS} actors are judged, and a longer sequence is not cut because dropping steps can remove the violation`;
    problems.push(`${where}: ${reason}; the invariant stays unknown`);
    return { sequence: null, unknown: reason };
  }
  const property = (SEQUENCE_PROPERTIES as readonly string[]).includes(String(raw.property)) ? (raw.property as SequenceProperty) : null;
  if (!property) return malformed(`property must be one of ${SEQUENCE_PROPERTIES.join(", ")}`);
  const initial = str(raw.initial_state, 400);
  if (initial === "") return malformed("initial_state is required");
  const actors = rawActors.map((a) => str(a, 80));
  if (actors.length === 0 || actors.some((a) => a === "") || new Set(actors).size !== actors.length) return malformed("actors must be distinct non-empty names");
  if (rawSteps.length < 2) return malformed("a sequence needs at least two steps (one step is a single-input invariant)");
  const steps: SequenceStep[] = [];
  for (const [k, s] of rawSteps.entries()) {
    if (!isObj(s)) return malformed(`step ${k + 1} is not an object`);
    const actor = str(s.actor, 80);
    const action = str(s.action, 300);
    if (!actors.includes(actor)) return malformed(`step ${k + 1} names an actor that is not listed`);
    if (action === "") return malformed(`step ${k + 1} has no action`);
    steps.push({ actor, action, checkpoint: checkpointOf(s.checkpoint, ctx, problems, `${where} step ${k + 1}`) });
  }
  const expected = str(raw.expected, 600);
  if (expected === "") return malformed("expected is required");
  const source = (SEQUENCE_SOURCES as readonly string[]).includes(String(raw.source)) ? (raw.source as SequenceSource) : null;
  if (!source) return malformed(`source must be one of ${SEQUENCE_SOURCES.join(", ")}`);
  const neighbour = isObj(raw.valid_neighbour) ? raw.valid_neighbour : null;
  const neighbourSteps = neighbour ? positions(neighbour.steps, steps.length) : null;
  if (!neighbour || neighbour.holds !== true || !neighbourSteps) return malformed("valid_neighbour needs the steps (1-based, increasing) of a neighbouring sequence and holds: true");
  let counterexample: SequenceCounterexample | null = null;
  if (raw.counterexample !== undefined && raw.counterexample !== null) {
    const ce = isObj(raw.counterexample) ? raw.counterexample : null;
    const ceSteps = ce ? positions(ce.steps, steps.length) : null;
    const violation = ce ? str(ce.violation, 600) : "";
    const kind = ce?.kind === "observed" || ce?.kind === "inferred" ? ce.kind : null;
    if (!ce || !ceSteps || violation === "" || !kind) return malformed("counterexample needs its steps (1-based, increasing), the violation and its kind (observed or inferred)");
    if (ceSteps.join(",") === neighbourSteps.join(",")) return malformed("the valid neighbour takes the same steps as the counterexample");
    const shown = new Set(list(ce.removals).filter(isObj).filter((r) => str(r.reason, 300) !== "").map((r) => r.step));
    counterexample = { steps: ceSteps, violation, kind, minimal: ceSteps.every((n) => shown.has(n)) };
  }
  const replayRaw = isObj(raw.replay) ? raw.replay : {};
  const seed = str(replayRaw.seed, 120);
  const barriers = list(replayRaw.barriers).map((b) => str(b, 200)).filter((b) => b !== "");
  if (barriers.length > MAX_BARRIERS) problems.push(`${where}: at most ${MAX_BARRIERS} replay barriers are kept`);
  return {
    sequence: { property, initial_state: initial, actors, steps, expected, counterexample, valid_neighbour: { steps: neighbourSteps, holds: true }, source, replay: { seed: seed === "" ? null : seed, barriers: barriers.slice(0, MAX_BARRIERS) } },
    unknown: null,
  };
}

/** The steps of a selection, numbered, on one line each (for a rationale or a brief). */
export function stepsText(sequence: InvariantSequence, selection: readonly number[]): string {
  return selection.map((n) => `${n}. ${sequence.steps[n - 1]?.actor}: ${sequence.steps[n - 1]?.action}`).join("; ");
}
