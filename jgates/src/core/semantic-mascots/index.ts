// Read-only presentation of a Semantic run as six AI mascots, one per phase of the Cloudflare security-audit method
// (reconnaissance, coverage-led hunting, candidate validation, structured output, independent verification,
// target-neutral reporting). It maps the stages of an investigation module (the Cloudflare stages, the general-review
// stages, the context/review steps) to exactly one mascot: every stage of every built-in module is listed by its
// module-qualified id (SEMANTIC_STAGE_MASCOTS), and an id that is not listed belongs to no mascot. It never reads a
// Quality domain: Quality's six mascots (core/mascots) are a different family and a different projection.

export const SEMANTIC_MASCOTS = ["atlas", "trace", "verdict", "fit", "seal", "folio"] as const;
export type SemanticMascotId = (typeof SEMANTIC_MASCOTS)[number];
export type SemanticMascotState = "waiting" | "working" | "done" | "incomplete" | "failed" | "cancelled" | "skipped";

/**
 * The four role ids of the first Semantic mascots, as stored runs and older clients may still carry them, and the phase
 * mascot each one became. Nothing that reads a stored id breaks: it resolves through resolveSemanticMascot().
 */
export const LEGACY_SEMANTIC_MASCOTS: Readonly<Record<string, SemanticMascotId>> = Object.freeze({
  scout: "atlas",
  tracker: "trace",
  challenger: "verdict",
  verifier: "seal",
});

/**
 * Phase of each mascot and what it is responsible for. `host` phases are done by JGates itself after the model stages
 * (the Cloudflare module validates and writes the records, then derives the reports): no module stage is listed under
 * them.
 */
export const SEMANTIC_MASCOT_GROUPS: Readonly<Record<SemanticMascotId, { phase: string; responsibility: string; host: boolean }>> = {
  atlas: { phase: "reconnaissance", responsibility: "map the code, its surfaces and trust boundaries, and plan the coverage", host: false },
  trace: { phase: "coverage-led-hunting", responsibility: "hunt for candidate problems in the planned units and find the coverage gaps", host: false },
  verdict: { phase: "candidate-validation", responsibility: "try to refute each candidate against the source", host: false },
  fit: { phase: "structured-output", responsibility: "give every decided finding its schema-shaped record and check the ledger", host: true },
  seal: { phase: "independent-verification", responsibility: "re-check the final records in a fresh context", host: false },
  folio: { phase: "reporting", responsibility: "derive the readable report from the verified records", host: true },
};

/** The current mascot id of a mascot id, an old role id of a stored run, or null for anything else. */
export function resolveSemanticMascot(id: string): SemanticMascotId | null {
  if ((SEMANTIC_MASCOTS as readonly string[]).includes(id)) return id as SemanticMascotId;
  return LEGACY_SEMANTIC_MASCOTS[id] ?? null;
}

export interface SemanticStageInput {
  /** A module stage by its `<module>/<stage>` id (`security-audit/hunting`), or a run step by its bare id (`semantic-context`). */
  id: string;
  /** pending | running | completed | budget-exhausted | invalid | timeout | error | cancelled | not-run. */
  state: string;
  required?: boolean;
}

/**
 * The mascot of every stage of every built-in Semantic module, keyed by `<module id>/<stage id>` (the form a run's
 * stages carry), and of the two run steps by their bare id. Two methods may give one stage id to different work (the
 * `triage` of the differential review explores, the `triage` of variant analysis validates): the module prefix tells
 * them apart, and no stage id is renamed. A stage added to a module is listed here, named in both locales
 * (`semrun_stage_<module>_<stage>` or `semrun_stage_<stage>`) and added to the mascot document.
 */
export const SEMANTIC_STAGE_MASCOTS: Readonly<Record<string, SemanticMascotId>> = Object.freeze({
  "semantic-context": "atlas",
  "semantic-review": "trace",
  "investigation/hunt": "trace",
  "investigation/validate": "verdict",
  "security-audit/reconnaissance": "atlas",
  "security-audit/coverage-planning": "atlas",
  "security-audit/hunting": "trace",
  "security-audit/coverage-critic": "trace",
  "security-audit/coverage-pass": "trace",
  "security-audit/refutation": "verdict",
  "security-audit/verification": "seal",
  "general-review/evidence-planning": "atlas",
  "general-review/hunting": "trace",
  "general-review/coverage-pass": "trace",
  "general-review/challenge": "verdict",
  "differential-review/triage": "atlas",
  "differential-review/analysis": "trace",
  "differential-review/coverage-pass": "trace",
  "differential-review/challenge": "verdict",
  "cross-component/boundary-map": "atlas",
  "cross-component/chain-hunt": "trace",
  "cross-component/chain-challenge": "verdict",
  "variant-analysis/root-cause": "atlas",
  "variant-analysis/sweep": "trace",
  "variant-analysis/triage": "verdict",
  "property-reasoning/invariants": "trace",
  "property-reasoning/falsify": "verdict",
  "confirm-by-reproduction/reproducer": "trace",
  "confirm-by-reproduction/assessment": "verdict",
  "post-patch-validation/reproducer": "trace",
  "post-patch-validation/assessment": "verdict",
  "insecure-defaults/recon": "atlas",
  "insecure-defaults/sweep": "trace",
  "insecure-defaults/coverage-pass": "trace",
  "insecure-defaults/verify": "seal",
  "supply-chain-assessment/interpret": "trace",
  "supply-chain-assessment/verify": "seal",
  "asvs-review/requirement-review": "trace",
  "asvs-review/requirement-validation": "verdict",
  "dependency-deployment/deployment-trace": "trace",
  "dependency-deployment/deployment-verification": "seal",
});

/**
 * The one mascot of a stage, by its id as SEMANTIC_STAGE_MASCOTS lists it (`<module>/<stage>`, or the bare id of a run
 * step). Null for an id nobody listed: no built-in stage is one (the stage-listing test fails on it), so only a run
 * written by another version can carry it, and no mascot is guessed for it.
 */
export function mascotForStage(id: string): SemanticMascotId | null {
  return Object.hasOwn(SEMANTIC_STAGE_MASCOTS, id) ? (SEMANTIC_STAGE_MASCOTS[id] ?? null) : null;
}

export interface SemanticMascotView {
  mascot: SemanticMascotId;
  state: SemanticMascotState;
  /** Stage ids owned by this mascot, in the order given. */
  stages: Array<{ id: string; state: SemanticMascotState }>;
  progress: { completed: number; total: number } | null;
  /**
   * False for a model phase the method lists no stage under, once the run has stopped (a general review has no
   * independent verification): the phase is not part of this method, reads so with the neutral tone, and is left out
   * of the "N of M reviews" count. True while the run goes, for a host phase, and on a cancelled or skipped run (their
   * state keeps its precedence).
   */
  applies: boolean;
}

export interface SemanticMascotSnapshot {
  schemaVersion: 1;
  runId: string | null;
  running: boolean;
  cancelled: boolean;
  skipped: boolean;
  mascots: SemanticMascotView[];
}

/** One phase over several reviews (the final report of a queue): how many of the reviews it applies to completed it. */
export interface SemanticPhaseCount {
  mascot: SemanticMascotId;
  /** done: every review it applies to answered and completed it; incomplete: one that answered did not; else unknown. */
  state: "done" | "incomplete" | "unknown";
  /** False when no review it was asked of has the phase: it is not part of these methods. */
  applies: boolean;
  done: number;
  /** The reviews the phase applies to, with those that did not answer (they may have it). */
  total: number;
  /** The reviews whose snapshot did not come. */
  missing: number;
}

/**
 * The six phases over the snapshots of the reviews asked for (`null`: a review whose snapshot did not come). A phase is
 * counted only over the reviews where it applies: a review whose method does not have it neither lowers nor raises
 * the count.
 */
export function countSemanticPhases(snapshots: ReadonlyArray<{ mascots: ReadonlyArray<{ mascot: string; state: string; applies?: boolean }> } | null>): SemanticPhaseCount[] {
  const answered = snapshots.filter((s) => s !== null);
  const missing = snapshots.length - answered.length;
  return SEMANTIC_MASCOTS.map((mascot): SemanticPhaseCount => {
    const views = answered
      .map((s) => s.mascots.find((m) => (resolveSemanticMascot(m.mascot) ?? m.mascot) === mascot))
      .filter((m): m is { mascot: string; state: string; applies?: boolean } => m !== undefined && m.applies !== false);
    const total = views.length + missing;
    const done = views.filter((m) => m.state === "done").length;
    if (total === 0) return { mascot, state: "incomplete", applies: false, done: 0, total: 0, missing: 0 };
    return { mascot, state: done === total ? "done" : done < views.length ? "incomplete" : "unknown", applies: true, done, total, missing };
  });
}

function stageState(state: string, running: boolean, cancelled: boolean): SemanticMascotState {
  if (cancelled) return state === "completed" ? "incomplete" : "cancelled";
  switch (state) {
    case "completed": return "done";
    case "running": return running ? "working" : "incomplete";
    case "pending": return running ? "waiting" : "incomplete";
    case "cancelled": return "cancelled";
    case "invalid": case "timeout": case "error": return "failed";
    default: return "incomplete"; // budget-exhausted, not-run, anything unknown: never favorable
  }
}

const PRIORITY: SemanticMascotState[] = ["failed", "cancelled", "incomplete", "working", "waiting", "done"];

/**
 * Projects stage records onto the six mascots. A cancelled run never shows a mascot as done (stages that completed before
 * the cancel stay `incomplete`: their evidence is kept, the run is not complete). A mascot with no stage in the module
 * stays `waiting` while the run goes; once the run stops, a model phase with no stage is `incomplete` with `applies`
 * false (the method does not have that phase: it is shown as not part of this method, not as work left undone), while
 * a host phase (structured output, reporting: JGates writes the records and derives the report after the
 * model stages) is `done` when every stage of the run completed and `incomplete` otherwise. A stage whose id no mascot
 * lists is shown under none and keeps the host phases from reading done: what it did cannot be placed.
 */
export function projectSemanticMascots(input: {
  stages: readonly SemanticStageInput[];
  runId?: string | null;
  running?: boolean;
  /** The run's decision or state says it was cancelled. */
  cancelled?: boolean;
  /** The method did not meet its prerequisites. */
  skipped?: boolean;
}): SemanticMascotSnapshot {
  const skipped = input.skipped === true;
  const cancelled = input.cancelled === true;
  const running = input.running === true && !cancelled && !skipped;
  const all = input.stages.map((s) => ({
    mascot: mascotForStage(s.id), id: s.id, state: skipped ? "skipped" as const : stageState(s.state, running, cancelled),
  }));
  const everyStageDone = all.length > 0 && all.every((s) => s.mascot !== null && s.state === "done");
  const mascots = SEMANTIC_MASCOTS.map((mascot): SemanticMascotView => {
    const owned = all.filter((s) => s.mascot === mascot).map(({ id, state }) => ({ id, state }));
    let state: SemanticMascotState;
    if (skipped) {
      state = "skipped";
    } else if (!owned.length) {
      if (cancelled) state = "cancelled";
      else if (running) state = "waiting";
      else state = SEMANTIC_MASCOT_GROUPS[mascot].host && everyStageDone ? "done" : "incomplete";
    } else {
      state = PRIORITY.find((p) => owned.some((o) => o.state === p)) ?? "incomplete";
      // Some stages done and the rest still queued while the run goes: the mascot is working, not waiting.
      if (state === "waiting" && owned.some((o) => o.state === "done")) state = "working";
    }
    const completed = owned.filter((o) => o.state === "done").length;
    const applies = owned.length > 0 || skipped || cancelled || running || all.length === 0 || SEMANTIC_MASCOT_GROUPS[mascot].host;
    return { mascot, state, stages: owned, progress: owned.length ? { completed, total: owned.length } : null, applies };
  });
  return { schemaVersion: 1, runId: input.runId ?? null, running, cancelled, skipped, mascots };
}
