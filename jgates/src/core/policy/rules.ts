import { decodePointer, type ResolveResult } from "../config/resolve/index.js";
import { isPlainObject } from "../config/resolve/pointer.js";
import { isInformational } from "../results/wording.js";
import type { Waiver } from "../results/waivers.js";
import type { AdapterOutput, NormalizedSeverity } from "../run/types.js";
import { parseSelector } from "../selection/selectors.js";

export interface PolicyRuleEffect {
  key: string;
  field: "severity" | "enabled" | "exceptions";
  value: unknown;
  file: string | null;
  path: string | null;
  applied: boolean;
  reason: "raises" | "selection" | "governed-waiver" | "adr-0011" | "adr-0026" | "local-run";
}

export interface PlanPolicyRules {
  severities: Array<{ key: string; match: { tool?: string; rule?: string; category?: string }; severity: "error" | "blocking" }>;
  blockFrom: { category: "security"; atLeast: NormalizedSeverity } | null;
  effects: PolicyRuleEffect[];
}

const SECURITY_THRESHOLD = "security.block-from";
const MINIMUM_RULE = /^(?:(?:coverage|mutation)\.minimum(?:\.|$)|tests\.(?:unit|tests|integration|e2e)\.(?:executed\.minimum|skipped\.maximum(?:Percent)?)(?:\.[A-Za-z0-9._:/-]+)?$)/;
const LEVELS = { info: "low", warning: "medium", error: "high", blocking: "critical" } as const;
const SEVERITY_ORDER: readonly NormalizedSeverity[] = ["info", "low", "medium", "high", "critical"];

function severityMatch(key: string): PlanPolicyRules["severities"][number]["match"] | undefined {
  const selector = parseSelector(key);
  if (selector?.kind === "tool") return { tool: selector.id };
  if (selector?.kind === "category") return { category: selector.id };
  if (selector?.kind !== "rule") return undefined;
  const slash = selector.id.indexOf("/");
  if (slash <= 0 || slash === selector.id.length - 1) return undefined;
  return { tool: selector.id.slice(0, slash), rule: selector.id.slice(slash + 1) };
}

export function readPolicyRules(result: ResolveResult, governed: boolean): PlanPolicyRules {
  const rules: PlanPolicyRules = { severities: [], blockFrom: null, effects: [] };
  for (const [pointer, { value, file, path }] of Object.entries(result.fields)) {
    const segments = decodePointer(pointer);
    if (segments?.[0] !== "policy") continue;
    if (segments.length === 2 && segments[1] === "exceptions" && Array.isArray(value) && value.length > 0) {
      rules.effects.push({ key: "exceptions", field: "exceptions", value, file, path, applied: governed, reason: governed ? "governed-waiver" : "local-run" });
      continue;
    }
    const [, section, key, field] = segments;
    if (segments.length !== 4 || section !== "rules" || key === undefined) continue;
    const origin = { key, value, file, path };
    if (field === "enabled" && typeof value === "boolean") {
      // The adapters already read these switches together with their thresholds.
      if (MINIMUM_RULE.test(key)) continue;
      const applied = parseSelector(key) !== undefined;
      const reason = applied ? "selection" : key === "missing-check.block" ? "adr-0026" : "adr-0011";
      rules.effects.push({ ...origin, field, applied, reason });
    } else if (field === "severity" && typeof value === "string" && Object.hasOwn(LEVELS, value)) {
      if (key === SECURITY_THRESHOLD) {
        rules.blockFrom = { category: "security", atLeast: LEVELS[value as keyof typeof LEVELS] };
        rules.effects.push({ ...origin, field, applied: true, reason: "raises" });
      } else {
        const raises = value === "error" || value === "blocking";
        const match = raises ? severityMatch(key) : undefined;
        if (match && raises) rules.severities.push({ key, match, severity: value });
        rules.effects.push({ ...origin, field, applied: match !== undefined, reason: raises ? "raises" : "adr-0011" });
      }
    }
  }
  // When several selectors match, name the most specific one in the finding.
  const specificity = ({ match }: PlanPolicyRules["severities"][number]): number => match.rule ? 3 : match.tool ? 2 : 1;
  rules.severities.sort((a, b) => specificity(b) - specificity(a));
  return rules;
}

export function applyPolicySeverity(
  output: Pick<AdapterOutput, "findings" | "stages">,
  rules: PlanPolicyRules | undefined,
): Pick<AdapterOutput, "findings" | "stages"> {
  if (!rules || (rules.severities.length === 0 && !rules.blockFrom)) return output;
  const raised = new Map<string, number>();
  const threshold = rules.blockFrom;
  const findings = output.findings.map((finding) => {
    if (finding.blocking || finding.waived || finding.normalizedSeverity === "info" || isInformational(finding)) return finding;
    const override = rules.severities.find(({ match }) =>
      (match.tool === undefined || match.tool === finding.tool) &&
      (match.rule === undefined || match.rule === finding.ruleId) &&
      (match.category === undefined || match.category === finding.category),
    );
    const meetsThreshold = threshold && finding.category === threshold.category &&
      SEVERITY_ORDER.indexOf(finding.normalizedSeverity) >= SEVERITY_ORDER.indexOf(threshold.atLeast) &&
      threshold.atLeast !== "unknown";
    const policyRule = override?.key ?? (meetsThreshold ? SECURITY_THRESHOLD : undefined);
    if (!policyRule) return finding;
    raised.set(finding.stageId, (raised.get(finding.stageId) ?? 0) + 1);
    const promoted = { ...finding, blocking: true, blockingReason: "policy-severity" as const, policyRule };
    delete promoted.review;
    return promoted;
  });
  const stages = output.stages.map((stage) => {
    const count = raised.get(stage.id);
    return count === undefined || stage.state !== "completed" ? stage : {
      ...stage, blockingViolations: (stage.blockingViolations ?? 0) + count,
    };
  });
  return { findings, stages };
}

export function policyExceptionWaivers(config: Record<string, unknown>): Waiver[] {
  const policy = config.policy;
  if (!isPlainObject(policy) || !Array.isArray(policy.exceptions)) return [];
  const waivers: Waiver[] = [];
  for (const entry of policy.exceptions) {
    if (!isPlainObject(entry) || typeof entry.rule !== "string" || entry.rule.length === 0 ||
      typeof entry.reason !== "string" || entry.reason.length === 0) continue;
    const waiver: Waiver = {
      rule: entry.rule,
      reason: entry.reason,
      ...(Object.hasOwn(entry, "expires") ? { expires: typeof entry.expires === "string" ? entry.expires : "" } : {}),
      source: "policy",
    };
    if (entry.paths === undefined || (Array.isArray(entry.paths) && entry.paths.length === 0)) waivers.push(waiver);
    else if (Array.isArray(entry.paths)) {
      for (const path of entry.paths) {
        if (typeof path === "string" && path.length > 0) waivers.push({ ...waiver, path });
      }
    }
  }
  return waivers;
}
