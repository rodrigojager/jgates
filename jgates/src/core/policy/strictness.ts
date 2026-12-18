// How strict each value of a run option is, and what a policy rule may change with it (ADR-0028): a policy can only make
// a review stricter. Pure functions without Node imports, so the panel's bundle can use them with the run options.

/** What the policy rules need of a run option: its values and how strict each is (a higher number is stricter). */
export interface RankedOption {
  values: readonly string[];
  strictness: Readonly<Record<string, number>>;
}

const strictnessOf = (option: RankedOption, value: string): number => option.strictness[value] ?? 0;

/**
 * The forbidden values that take effect: a value is forbidden while a value at least as strict stays allowed.
 * Forbidding the strictest values would lower the option, so those are accepted and not applied.
 */
export function forbiddenValues(option: RankedOption, forbid: readonly string[]): string[] {
  return forbid.filter((v) => !option.values.includes(v) || option.values.some((w) => w !== v && !forbid.includes(w) && strictnessOf(option, w) >= strictnessOf(option, v)));
}

/**
 * Whether a required value replaces `inEffect`, the value without the policy: it does when it is at least as strict
 * (a value the option does not have always does, so the resolver refuses it with its reason).
 */
export function requiredApplies(option: RankedOption, required: string, inEffect: string): boolean {
  return !option.values.includes(required) || strictnessOf(option, required) >= strictnessOf(option, inEffect);
}

/** Whether `value` is stricter than `than`. */
export function stricter(option: RankedOption, value: string, than: string): boolean {
  return strictnessOf(option, value) > strictnessOf(option, than);
}
