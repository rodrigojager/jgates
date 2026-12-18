// Every run option of an AI review, defined once: its values, its default at each rigor, its flag, whether a project
// keeps a default of it (jgates.yml > extensions.semantic-gate.defaults.<id>) and the condition it puts on the request.
// An option is an enumeration, so one control, one flag and one schema serve all of them: the setup screen renders a
// choice per entry, the CLI gets a flag per entry (runOptionFlags), the API bodies a property per entry
// (runOptionSchemas), and every value is resolved by resolveRunOptions in the order policy, request, project, default.
// A request carries only what the person chose (an absent key means "inherit"); an unknown option or value is refused,
// never ignored. A policy may require one value or forbid some (core/policy/semantic.ts) and only makes a run stricter
// (ADR-0028): each option orders its values by `strictness`, and a policy value that would make the option less strict
// than the value in effect without it is accepted, not applied, and named in `notApplied`.
import { translator } from "../../i18n/index.js";
import type { SemanticPolicy } from "../policy/semantic.js";
import { forbiddenValues, requiredApplies, stricter } from "../policy/strictness.js";
import type { ScopeRequest, SemanticRigor } from "../semantic-scope/index.js";
import { ASSESSMENT_RUN_OPTION } from "../semantic-contributor/mode.js";

const t = translator("run-options");

export interface RunOptionSpec {
  /** Plain data: it is sent to the screen as it is. */
  id: string;
  /** The CLI flag, with its dashes ("--validation"). */
  flag: string;
  values: readonly string[];
  defaults: Record<SemanticRigor, string>;
  /** true: a project default at extensions.semantic-gate.defaults.<id>. */
  saved: boolean;
  /** A condition on the request, checked by the resolver. */
  requires: "incremental-base" | null;
  /**
   * How strict each value is: a higher number is stricter, equal numbers are equally strict. A policy value below the
   * value in effect without the policy is not applied (resolveRunOptions).
   */
  strictness: Readonly<Record<string, number>>;
}

/**
 * Isolated validation of the tests a review proposes (core/regressions/validation-plan.ts): off writes no optional
 * test, generate saves them, validate runs the eligible ones on the reviewed target copy, compare also runs them against
 * the defective and corrected snapshots.
 */
export const VALIDATION_RUN_OPTION = {
  id: "validation",
  flag: "--validation",
  values: ["off", "generate", "validate", "compare"],
  defaults: { quick: "generate", standard: "validate", deep: "validate" },
  saved: true,
  requires: null,
  /** Each value does what the one before it does and more. */
  strictness: { off: 0, generate: 1, validate: 2, compare: 3 },
} as const satisfies RunOptionSpec;

/** The run options of this build, in the order the screens show them. Each slice that adds one adds one entry here. */
export const RUN_OPTIONS: readonly RunOptionSpec[] = [VALIDATION_RUN_OPTION, ASSESSMENT_RUN_OPTION];

export type RunOptionOrigin = "policy" | "request" | "project" | "default";

export interface EffectiveRunOption {
  id: string;
  value: string;
  origin: RunOptionOrigin;
  /** Why the policy fixes the value (null: the person may choose among `allowed`). */
  locked: string | null;
  /** The values a request may choose under the policy. */
  allowed: string[];
  /**
   * The policy values of this option that are accepted and not applied because they would make the review less strict
   * than the value in effect, in one sentence (null: the policy applies as written or says nothing).
   */
  notApplied: string | null;
}

/** An option ID as a request, a flag and the saved defaults accept it. */
export const RUN_OPTION_ID_PATTERN = "^[a-z][a-z0-9-]{0,63}$";
/** A value of an option, as a request accepts it (whether it is one of the option's values is the resolver's check). */
export const RUN_OPTION_VALUE_PATTERN = "^[a-z0-9][a-z0-9-]{0,63}$";

/** The spec of an option, or null when this build has none with that ID. */
export function runOptionSpec(id: string): RunOptionSpec | null {
  return RUN_OPTIONS.find((o) => o.id === id) ?? null;
}

/** The options a project keeps a default of (extensions.semantic-gate.defaults.<id>). */
export function savedRunOptions(): RunOptionSpec[] {
  return RUN_OPTIONS.filter((o) => o.saved);
}

/** The name of an option and of a value in the reader's language (the ID when the catalog has no word for it). */
export function runOptionLabel(id: string): string {
  const key = `semopt_${id}_label`;
  const label = t(key);
  return label === key ? id : label;
}

export function runOptionValueLabel(id: string, value: string): string {
  const key = `semopt_${id}_${value}`;
  const label = t(key);
  return label === key ? value : label;
}

/**
 * The `options` property of the request bodies that start or preview a review (the preview, the start, the combined
 * run). Every option is an enumeration of its values. A key this build does not know is let through to the resolver,
 * which refuses it with its reason, so a request never loses a choice in silence.
 */
export function runOptionSchemas(): { options: Record<string, unknown> } {
  return {
    options: {
      type: "object",
      maxProperties: 32,
      propertyNames: { pattern: RUN_OPTION_ID_PATTERN },
      properties: Object.fromEntries(RUN_OPTIONS.map((o) => [o.id, { enum: [...o.values] }])),
      additionalProperties: { type: "string", pattern: RUN_OPTION_VALUE_PATTERN },
    },
  };
}

/** The CLI flag of an option without its dashes. */
export function runOptionFlagName(spec: RunOptionSpec): string {
  return spec.flag.replace(/^-+/, "");
}

/** The CLI options of every run option (`jgates semantic` and `jgates run --gates`): one string flag each. */
export function runOptionFlags(): Array<{ name: string; type: "string"; valueName: string; description: string }> {
  return RUN_OPTIONS.map((o) => ({
    name: runOptionFlagName(o),
    type: "string" as const,
    valueName: o.values.join("|"),
    get description() {
      return t("semopt_flag_description", { label: runOptionLabel(o.id), help: t(`semopt_${o.id}_help`), values: o.values.join(", ") });
    },
  }));
}

/**
 * The overrides of a command line: one per option flag given. An option given twice keeps its last value, as every
 * single-value flag does. `values` reads the flag's value (undefined when the flag is absent).
 */
export function runOptionOverridesOf(values: (flagName: string) => string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const o of RUN_OPTIONS) {
    const value = values(runOptionFlagName(o));
    if (value !== undefined) out[o.id] = value;
  }
  return out;
}

/** The overrides as command line arguments, always --name=value (a value never reads as another flag). */
export function runOptionArgs(overrides: Record<string, string> | null | undefined): string[] {
  const args: string[] = [];
  for (const [id, value] of Object.entries(overrides ?? {})) {
    const spec = runOptionSpec(id);
    if (spec) args.push(`--${runOptionFlagName(spec)}=${value}`);
  }
  return args;
}

/** Whether the request satisfies an option's condition. */
function conditionMet(requires: RunOptionSpec["requires"], scope: ScopeRequest | null): boolean {
  if (requires === "incremental-base") return scope?.mode === "incremental" && typeof scope.base === "string" && scope.base.trim() !== "";
  return true;
}

const code = (value: string): string => value.toUpperCase().replace(/[^A-Z0-9]+/g, "_");

/**
 * The effective value of every run option, and what keeps a run from starting: an unknown option or value in the
 * request, a value the policy forbids (SEMANTIC_POLICY_OPTION), a policy that cannot be applied
 * (SEMANTIC_POLICY_INVALID), or a value whose condition the request does not meet (`<VALUE>_NEEDS_BASE`).
 * Resolved in the order policy, request, project, default. Pure: it reads nothing.
 */
export function resolveRunOptions(input: {
  overrides: Record<string, string>;
  project: Record<string, string>;
  policy: SemanticPolicy | null;
  rigor: SemanticRigor;
  scope: ScopeRequest | null;
}): { effective: EffectiveRunOption[]; blockers: { code: string; message: string }[] } {
  const blockers: { code: string; message: string }[] = [];
  const effective: EffectiveRunOption[] = [];
  for (const [id, value] of Object.entries(input.overrides)) {
    if (!runOptionSpec(id)) blockers.push({ code: "SEMANTIC_OPTION_UNKNOWN", message: t("semopt_blocker_unknown_option", { option: id, known: RUN_OPTIONS.map((o) => o.id).join(", ") || "-" }) });
    else if (!runOptionSpec(id)!.values.includes(value)) blockers.push({ code: "SEMANTIC_OPTION_UNKNOWN", message: t("semopt_blocker_unknown_value", { option: runOptionLabel(id), value, values: runOptionSpec(id)!.values.join(", ") }) });
  }
  if (input.policy?.unreadable !== undefined) blockers.push({ code: "SEMANTIC_POLICY_INVALID", message: t("semopt_blocker_policy_unreadable", { file: input.policy.unreadable }) });
  for (const [id] of Object.entries(input.policy?.options ?? {})) {
    if (!runOptionSpec(id)) blockers.push({ code: "SEMANTIC_POLICY_INVALID", message: t("semopt_blocker_policy_unknown_option", { option: id }) });
  }
  for (const spec of RUN_OPTIONS) {
    const label = runOptionLabel(spec.id);
    const fallback = spec.defaults[input.rigor];
    const rule = input.policy?.options[spec.id] ?? null;
    const forbid = rule?.forbid ?? [];
    const require = rule?.require;
    // A policy only makes a review stricter (ADR-0028, core/policy/semantic.ts): forbidding the strictest values would
    // lower the option, so that part is accepted, not applied.
    const forbidden = forbiddenValues(spec, forbid);
    const looserForbid = forbid.filter((v) => !forbidden.includes(v));
    // A policy that names a value the option does not have, or forbids a default without naming a value at least as
    // strict to use, cannot be applied: the run does not start rather than guess.
    const bad = [...(require !== undefined ? [require] : []), ...forbid].find((v) => !spec.values.includes(v));
    if (bad !== undefined) blockers.push({ code: "SEMANTIC_POLICY_INVALID", message: t("semopt_blocker_policy_unknown_value", { option: label, value: bad, values: spec.values.join(", ") }) });
    else if (require !== undefined && forbid.includes(require)) blockers.push({ code: "SEMANTIC_POLICY_INVALID", message: t("semopt_blocker_policy_contradiction", { option: label, value: runOptionValueLabel(spec.id, require) }) });
    else if (Object.values(spec.defaults).some((d) => forbidden.includes(d) && (require === undefined || !requiredApplies(spec, require, d)))) blockers.push({ code: "SEMANTIC_POLICY_INVALID", message: t("semopt_blocker_policy_forbids_default", { option: label }) });
    // Under a required value a request may choose that value or a stricter one (the requirement would lower it).
    const allowed = spec.values.filter((v) => !forbidden.includes(v) && (require === undefined || v === require || (spec.values.includes(require) && stricter(spec, v, require))));
    const contradicts = (value: string, where: "request" | "project"): void => {
      if (allowed.includes(value) || !spec.values.includes(value)) return;
      blockers.push({ code: "SEMANTIC_POLICY_OPTION", message: t(require !== undefined ? `semopt_blocker_policy_requires_${where}` : `semopt_blocker_policy_forbids_${where}`, { option: label, value: runOptionValueLabel(spec.id, value), required: require !== undefined ? runOptionValueLabel(spec.id, require) : "-" }) });
    };
    const override = Object.prototype.hasOwnProperty.call(input.overrides, spec.id) ? input.overrides[spec.id] : undefined;
    const project = spec.saved && Object.prototype.hasOwnProperty.call(input.project, spec.id) ? input.project[spec.id] : undefined;
    if (override !== undefined) contradicts(override, "request");
    if (project !== undefined) contradicts(project, "project");
    let value: string;
    let origin: RunOptionOrigin;
    if (override !== undefined && spec.values.includes(override)) [value, origin] = [override, "request"];
    else if (project !== undefined && spec.values.includes(project)) [value, origin] = [project, "project"];
    else [value, origin] = [fallback, "default"];
    // The required value replaces the value in effect when it is at least as strict; a less strict one is accepted, not
    // applied, and named with the value that stays.
    let locked: string | null = null;
    const notApplied: string[] = [];
    if (require !== undefined && requiredApplies(spec, require, value)) {
      [value, origin] = [require, "policy"];
      locked = t("semopt_locked_require", { value: runOptionValueLabel(spec.id, require) });
    } else if (require !== undefined) {
      notApplied.push(t("semopt_policy_not_applied_require", { option: label, required: runOptionValueLabel(spec.id, require), value: runOptionValueLabel(spec.id, value) }));
    }
    if (looserForbid.length > 0) notApplied.push(t("semopt_policy_not_applied_forbid", { option: label, values: looserForbid.map((v) => runOptionValueLabel(spec.id, v)).join(", ") }));
    // An option whose value needs something of the request (an incremental scope with its base) says so; its default
    // never does, so a request that leaves the option alone is never refused for it.
    if (value !== fallback && !conditionMet(spec.requires, input.scope)) {
      blockers.push({ code: `${code(value)}_NEEDS_BASE`, message: t("semopt_blocker_needs_base", { option: label, value: runOptionValueLabel(spec.id, value) }) });
    }
    effective.push({ id: spec.id, value, origin, locked, allowed, notApplied: notApplied.length > 0 ? notApplied.join(" ") : null });
  }
  return { effective, blockers };
}

/**
 * Each effective option as one line of a terminal plan: its name, its value, where the value came from, why the policy
 * fixes it and what of the policy is not applied.
 */
export function effectiveOptionLines(effective: readonly EffectiveRunOption[]): string[] {
  return effective.map((o) =>
    t("semopt_text_line", {
      label: runOptionLabel(o.id),
      value: runOptionValueLabel(o.id, o.value),
      origin: t(`semopt_origin_${o.origin}`),
      locked: [o.locked, o.notApplied].filter((reason): reason is string => typeof reason === "string" && reason !== "").map((reason) => t("semopt_text_locked", { reason })).join(""),
    }),
  );
}

/** What of the effective options decides a run (for the plan hash and the settings hash of a combined run). */
export function runOptionsIdentity(effective: readonly EffectiveRunOption[]): Array<{ id: string; value: string }> {
  return effective.map(({ id, value }) => ({ id, value }));
}
