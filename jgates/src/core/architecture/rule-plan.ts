import type { ArchitectureContract, ArchitectureRule, ArchitectureRulePlan } from "./types.js";

export function planArchitectureRules(
  contract: ArchitectureContract,
  options: { languages: string[]; nativeFile: string | null; translatable: (rule: ArchitectureRule) => boolean },
): ArchitectureRulePlan[] {
  const layers = new Map((contract.layers ?? []).map((layer) => [layer.id, layer]));
  return (contract.rules ?? []).map((rule) => {
    const ruleId = rule.id;
    if (rule.enabled === false) return { ruleId, evaluator: null, code: "disabled", detail: null };
    if (options.nativeFile) return { ruleId, evaluator: null, code: "native-config", detail: options.nativeFile };
    const references = [rule.from, ...(rule.to ?? []), rule.within, rule.layer];
    for (const id of references) {
      const language = id === undefined ? undefined : layers.get(id)?.language;
      if (language && !options.languages.includes(language)) {
        return { ruleId, evaluator: null, code: "layer-language", detail: language };
      }
    }
    return { ruleId, evaluator: options.translatable(rule) ? "native" : "graph", code: null, detail: null };
  });
}

export function rulePlanOf(contract: Record<string, unknown> | undefined): ArchitectureRulePlan[] | null {
  const rules = contract?.rulePlan;
  return Array.isArray(rules) ? rules : null;
}
