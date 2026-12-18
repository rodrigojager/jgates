// The validation option of an AI review (run option `validation`, core/semantic/run-options.ts) and what it selects.
//
//   off        no optional test is written (the property method keeps its tests to itself); the tests that are a
//              method's own evidence (confirm-by-reproduction, post-patch validation) are still written
//   generate   proposals are saved, nothing runs them
//   validate   the eligible proposals run on the reviewed target copy (runner.ts, an approved recipe, a container)
//   compare    as validate, and the same test runs against the defective and corrected snapshots when both exist
//
// Which proposals are eligible depends on the rigor: under quick and standard the proposals linked to an important or
// blocking occurrence, under deep every eligible one. An explicit value of the option applies as chosen at every rigor
// (a quick review with an explicit `validate` validates the important and blocking ones). Confirmed and most severe run
// first. A tampered, unsupported (its runner, or its package's framework, has no isolated recipe: capabilities.ts),
// malformed or scenario proposal never runs, and a discarded one (its occurrence was
// rejected) runs only when a person asks for it by reference. Every proposal left out carries a code and a reason.
//
// The proposals do not exist before the investigation, so the preview shows a forecast (validationForecast: the mode and
// an upper bound) and the result shows what was selected (validationPlan) and what ran.
import path from "node:path";
import { translator } from "../../i18n/index.js";
import type { CandidateStatus, FindingSeverity } from "../semantic-executor/types.js";
import type { SemanticRigor } from "../semantic-scope/index.js";
import { VALIDATION_RUN_OPTION, type EffectiveRunOption } from "../semantic/run-options.js";
import { POST_PATCH_METHOD } from "../semantic-modules/post-patch/index.js";
import { PROPERTY_MAX_PROPOSALS, PROPERTY_METHOD } from "../semantic-modules/property/index.js";
import { REPRODUCTION_METHOD } from "../semantic-modules/reproduction/index.js";
import { MAX_FINDINGS } from "../semantic-modules/reproduction/seeds.js";
import { readRunProposals, sha256, type RegressionProposal } from "./proposals.js";
import { recipeFor, TEST_RECIPES } from "./runner.js";

const t = translator("run-options");

/** The run option this module reads, as run-options.ts defines it. */
export const VALIDATION_OPTION = VALIDATION_RUN_OPTION.id;
export const VALIDATION_MODES = VALIDATION_RUN_OPTION.values;
export type ValidationMode = (typeof VALIDATION_MODES)[number];
const VALIDATION_DEFAULTS: Readonly<Record<SemanticRigor, ValidationMode>> = VALIDATION_RUN_OPTION.defaults;

/** Why a proposal is left out of a validation. */
export type ValidationSkipCode =
  | "VALIDATION_OFF"
  | "VALIDATION_GENERATE_ONLY"
  | "PROPOSAL_SCENARIO"
  | "PROPOSAL_TAMPERED"
  | "PROPOSAL_MALFORMED"
  | "PROPOSAL_RUNNER_UNSUPPORTED"
  | "PROPOSAL_DISCARDED"
  | "PROPOSAL_NOT_LINKED"
  | "PROPOSAL_BELOW_SEVERITY";

/** Why a proposal is selected. */
export type ValidationEligibleReason = "requested" | "important-or-blocking" | "deep-all";

/** One proposal the planner weighs: its reference, the proposal (null: it could not be read), and its finding. */
export interface ValidationCandidate {
  /** "<runId>/<proposalId>" (for a proposals file that cannot be read as a whole: "<runId>/*"). */
  ref: string;
  proposal: RegressionProposal | null;
  /** The file or the content changed since the run recorded it. */
  tampered: boolean;
  /** The occurrence the proposal is about, as it stands now (null: the proposal is linked to none). */
  occurrence: { status: CandidateStatus; severity: FindingSeverity } | null;
}

export interface ValidationPlanInput {
  mode: ValidationMode;
  rigor: SemanticRigor;
  candidates: readonly ValidationCandidate[];
  /** References a person asked for explicitly: run whatever their scope, a discarded one included. */
  requested?: readonly string[];
}

export interface ValidationPlan {
  mode: ValidationMode;
  eligible: Array<{ ref: string; reason: string }>;
  skipped: Array<{ ref: string; code: ValidationSkipCode; reason: string }>;
  /** The eligible references in the order they run: confirmed first, then most severe. */
  order: string[];
}

export interface ValidationForecast {
  mode: ValidationMode;
  /** The most proposals the review can run (0 when the mode runs none). */
  upTo: number;
  /** The test runners an eligible proposal may use (empty when the mode runs none). */
  runners: string[];
}

/** Whether a value is a mode of the option. */
export function isValidationMode(value: unknown): value is ValidationMode {
  return typeof value === "string" && (VALIDATION_MODES as readonly string[]).includes(value);
}

/** The mode a plan (or a run's recorded effective options) uses: its effective value, else the rigor's default. */
export function validationModeOf(effective: readonly Pick<EffectiveRunOption, "id" | "value">[] | null | undefined, rigor: SemanticRigor): ValidationMode {
  const value = effective?.find((o) => o.id === VALIDATION_OPTION)?.value;
  return isValidationMode(value) ? value : VALIDATION_DEFAULTS[rigor];
}

/** Whether a mode runs proposals at all. */
export const runsProposals = (mode: ValidationMode): boolean => mode === "validate" || mode === "compare";

const SEVERITY_RANK: Readonly<Record<FindingSeverity, number>> = { blocking: 0, important: 1, suggestion: 2, nit: 3 };
const skipReason = (code: ValidationSkipCode): string => t(`semopt_validation_skip_${code.toLowerCase()}`);
const eligibleReason = (why: ValidationEligibleReason): string => t(`semopt_validation_eligible_${why.replace(/-/g, "_")}`);

/** Why a candidate can never run automatically, whatever the mode and the rigor (null: it can run). */
function unfit(c: ValidationCandidate): ValidationSkipCode | null {
  if (c.proposal === null) return "PROPOSAL_MALFORMED";
  if (c.proposal.kind === "scenario") return "PROPOSAL_SCENARIO";
  if (c.tampered || sha256(c.proposal.content) !== c.proposal.sha256) return "PROPOSAL_TAMPERED";
  if (recipeFor(c.proposal.file, c.proposal.runner) === null) return "PROPOSAL_RUNNER_UNSUPPORTED";
  // The package the test is about has no isolated recipe (Vitest, Jest...): the test is not validated there, even when
  // a Quality adapter runs that framework's suite.
  if (c.proposal.target && !c.proposal.target.capabilities.isolatedValidation) return "PROPOSAL_RUNNER_UNSUPPORTED";
  return null;
}

/**
 * The candidates of one run folder: its proposals, each with the occurrence it is about as `occurrenceOf` finds it now.
 * A proposals file that cannot be read gives one malformed candidate ("<runId>/*"); a changed one marks every proposal
 * it still holds as tampered.
 */
export function validationCandidatesOf(runDir: string, occurrenceOf: (ref: string) => ValidationCandidate["occurrence"]): ValidationCandidate[] {
  const runId = path.basename(runDir);
  const read = readRunProposals(runDir);
  if (read.state === "absent") return [];
  if (read.state === "unreadable" || read.state === "invalid" || (read.state === "changed" && read.proposals.length === 0)) {
    return [{ ref: `${runId}/*`, proposal: null, tampered: read.state === "changed", occurrence: null }];
  }
  return read.proposals.map((proposal) => ({
    ref: `${runId}/${proposal.id}`,
    proposal,
    tampered: read.state === "changed",
    occurrence: proposal.origin.occurrence ? occurrenceOf(proposal.origin.occurrence) : null,
  }));
}

/** What runs once the proposals exist, with a reason for every proposal selected and every proposal left out. Pure. */
export function validationPlan(input: ValidationPlanInput): ValidationPlan {
  const requested = new Set(input.requested ?? []);
  const eligible: Array<{ ref: string; reason: string; c: ValidationCandidate }> = [];
  const skipped: ValidationPlan["skipped"] = [];
  const skip = (ref: string, code: ValidationSkipCode): void => void skipped.push({ ref, code, reason: skipReason(code) });
  for (const c of input.candidates) {
    const bad = unfit(c);
    if (bad !== null) skip(c.ref, bad);
    else if (input.mode === "off") skip(c.ref, "VALIDATION_OFF");
    else if (input.mode === "generate") skip(c.ref, "VALIDATION_GENERATE_ONLY");
    else if (requested.has(c.ref)) eligible.push({ ref: c.ref, reason: eligibleReason("requested"), c });
    else if (c.occurrence?.status === "rejected") skip(c.ref, "PROPOSAL_DISCARDED");
    else if (input.rigor === "deep") eligible.push({ ref: c.ref, reason: eligibleReason("deep-all"), c });
    else if (c.occurrence === null) skip(c.ref, "PROPOSAL_NOT_LINKED");
    else if (SEVERITY_RANK[c.occurrence.severity] > SEVERITY_RANK.important) skip(c.ref, "PROPOSAL_BELOW_SEVERITY");
    else eligible.push({ ref: c.ref, reason: eligibleReason("important-or-blocking"), c });
  }
  const rank = (c: ValidationCandidate): [number, number] => [c.occurrence?.status === "confirmed" ? 0 : 1, c.occurrence ? SEVERITY_RANK[c.occurrence.severity] : 4];
  const order = [...eligible]
    .sort((a, b) => {
      const [ra, rb] = [rank(a.c), rank(b.c)];
      return ra[0] - rb[0] || ra[1] - rb[1] || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0);
    })
    .map((e) => e.ref);
  return { mode: input.mode, eligible: eligible.map(({ ref, reason }) => ({ ref, reason })), skipped, order };
}

/** The most tests each method of this build proposes in one run (a method absent here proposes none). */
const PROPOSALS_UP_TO: Readonly<Record<string, (plan: ForecastPlan) => number>> = {
  [PROPERTY_METHOD]: () => PROPERTY_MAX_PROPOSALS,
  [REPRODUCTION_METHOD]: (plan) => plan.reproduction?.findingsToTry ?? MAX_FINDINGS,
  [POST_PATCH_METHOD]: () => 1,
};

/** What of a plan the forecast reads. */
export interface ForecastPlan {
  rigor: SemanticRigor;
  effectiveOptions: readonly Pick<EffectiveRunOption, "id" | "value">[];
  methods: ReadonlyArray<{ id: string }>;
  reproduction?: { findingsToTry: number } | null;
}

/** What the preview shows before any proposal exists: the mode, at most how many proposals run, and with which runners. */
export function validationForecast(plan: ForecastPlan): ValidationForecast {
  const mode = validationModeOf(plan.effectiveOptions, plan.rigor);
  if (!runsProposals(mode)) return { mode, upTo: 0, runners: [] };
  const upTo = plan.methods.reduce((sum, m) => sum + (PROPOSALS_UP_TO[m.id]?.(plan) ?? 0), 0);
  return { mode, upTo, runners: upTo > 0 ? Object.keys(TEST_RECIPES) : [] };
}
