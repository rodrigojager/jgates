// Contributor: a way of assessing a change, chosen per review (the run option `assessment`). It is no method, no phase
// and no rigor: it changes what is assessed and shown (the contribution against its base, its related issues apart
// from the rest), never what the gate decides. The verdict, the decision, the exit codes, the waivers and the policy
// are those of an ordinary review. It needs an incremental scope with its base (CONTRIBUTOR_NEEDS_BASE, from the
// resolver), is never a project default (`saved: false`), and in a repository without AI-review settings the review
// takes its provider, model and limits from the person's own preferences (settings.ts).
import type { SemanticPolicy } from "../policy/semantic.js";
import { forbiddenValues, requiredApplies } from "../policy/strictness.js";
import type { SemanticRigor } from "../semantic-scope/index.js";
import type { RunOptionSpec } from "../semantic/run-options.js";
import type { Attribution } from "./attribution.js";

export const ASSESSMENTS = ["ordinary", "contributor"] as const;
export type Assessment = (typeof ASSESSMENTS)[number];

export const ASSESSMENT_OPTION_ID = "assessment";

/** The run option of the assessment: ordinary at every rigor, never saved, and Contributor needs a base. */
export const ASSESSMENT_RUN_OPTION = {
  id: ASSESSMENT_OPTION_ID,
  flag: "--assessment",
  values: ASSESSMENTS,
  defaults: { quick: "ordinary", standard: "ordinary", deep: "ordinary" },
  saved: false,
  requires: "incremental-base",
  /** Equally strict: the assessment changes what is shown, never what the gate decides, so a policy value always applies. */
  strictness: { ordinary: 0, contributor: 0 },
} as const satisfies RunOptionSpec;

/** The lists of the contribution assessment (core/semantic-evidence/sections/contribution.ts). */
export type ContributionList = "related" | "unattributed" | "optional";

/**
 * Where a finding stands in the contribution assessment, from its attribution: what the change introduced, worsened or
 * made reachable is related; what it inherited, only moved, or what nothing decides is not attributed to it; advice is
 * optional.
 */
export const CONTRIBUTION_LIST_OF: Readonly<Record<Attribution, ContributionList>> = {
  introduced: "related",
  worsened: "related",
  "newly-reachable": "related",
  inherited: "unattributed",
  moved: "unattributed",
  indeterminate: "unattributed",
  preference: "optional",
};

/** The blocker of a Contributor review with nothing set in the person's preferences. */
export const CONTRIBUTOR_NEEDS_PROVIDER = "CONTRIBUTOR_NEEDS_PROVIDER";

/** The assessment of a review from its effective options (a plan's, a result's); ordinary when it has none. */
export function assessmentOf(effective: ReadonlyArray<{ id?: unknown; value?: unknown }> | null | undefined): Assessment {
  const found = (effective ?? []).find((o) => o && o.id === ASSESSMENT_OPTION_ID);
  return found?.value === "contributor" ? "contributor" : "ordinary";
}

/**
 * The assessment a request resolves to before the settings are read: the option is never saved, so the project's
 * defaults never enter it, and the policy, the request and the default decide it exactly as resolveRunOptions does,
 * with the same policy rules (core/policy/semantic.ts). An unknown or refused value is ordinary here; the resolver of
 * the plan reports it as a blocker.
 */
export function requestedAssessment(input: { overrides: Record<string, string> | undefined; policy: SemanticPolicy | null; rigor: SemanticRigor }): Assessment {
  const rule = input.policy?.options?.[ASSESSMENT_OPTION_ID];
  const asked = input.overrides?.[ASSESSMENT_OPTION_ID];
  const inEffect = asked !== undefined && (ASSESSMENTS as readonly string[]).includes(asked) ? asked : ASSESSMENT_RUN_OPTION.defaults[input.rigor];
  if (rule?.require !== undefined && requiredApplies(ASSESSMENT_RUN_OPTION, rule.require, inEffect)) return rule.require === "contributor" ? "contributor" : "ordinary";
  if (inEffect === "contributor" && !forbiddenValues(ASSESSMENT_RUN_OPTION, rule?.forbid ?? []).includes("contributor")) return "contributor";
  return "ordinary";
}
