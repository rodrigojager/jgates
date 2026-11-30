import { contentHash } from "../../core/ids/index.js";
import { compareRatio } from "../../core/results/metrics.js";
import type { ResultFinding, ResultStage } from "../../core/run/types.js";
import { translator } from "../../i18n/index.js";
import { isRec } from "./index.js";

export type ExecutionLimit = { value: number; source: string };

export interface ExecutionLimits {
  minExecuted: ExecutionLimit | null;
  maxSkipped: ExecutionLimit | null;
  maxSkippedPercent: ExecutionLimit | null;
}

type ExecutionCapability = "unit" | "tests" | "integration" | "e2e";
type ExecutionCounts = { executed: number; skipped: number };

export function policyExecutionLimits(
  config: Record<string, unknown> | undefined,
  capability: ExecutionCapability,
  component: string | null,
): ExecutionLimits {
  const policy = isRec(config?.policy) ? config.policy : {};
  const rules = isRec(policy.rules) ? policy.rules : {};
  function limit(setting: string, percent = false): ExecutionLimit | null {
    const key = `tests.${capability}.${setting}`;
    for (const id of component ? [`${key}.${component}`, key] : [key]) {
      const rule = rules[id];
      if (!isRec(rule) || rule.enabled === false) continue;
      const value = rule.threshold;
      if (typeof value === "number" && value >= 0 && (percent ? value <= 100 : Number.isInteger(value))) {
        return { value, source: `policy.rules.${id}` };
      }
    }
    return null;
  }
  return {
    minExecuted: limit("executed.minimum"),
    maxSkipped: limit("skipped.maximum"),
    maxSkippedPercent: limit("skipped.maximumPercent", true),
  };
}

export type ExecutionBreach = {
  rule: "executed-below-minimum" | "skipped-above-maximum" | "skipped-above-maximum-percent";
  limit: number;
  actual: number;
  source: string;
};

export function judgeExecution(
  { executed, skipped }: ExecutionCounts,
  { minExecuted, maxSkipped, maxSkippedPercent }: ExecutionLimits,
): { nothingExecuted: boolean; breaches: ExecutionBreach[] } {
  const breaches: ExecutionBreach[] = [];
  if (minExecuted && executed < minExecuted.value) {
    breaches.push({ rule: "executed-below-minimum", limit: minExecuted.value, actual: executed, source: minExecuted.source });
  }
  if (maxSkipped && skipped > maxSkipped.value) {
    breaches.push({ rule: "skipped-above-maximum", limit: maxSkipped.value, actual: skipped, source: maxSkipped.source });
  }
  if (maxSkippedPercent) {
    const ratio = compareRatio(skipped, executed + skipped, { percent: maxSkippedPercent.value, direction: "atMost" });
    if (ratio.status === "measured" && ratio.meets === false) {
      breaches.push({ rule: "skipped-above-maximum-percent", limit: maxSkippedPercent.value, actual: ratio.percent, source: maxSkippedPercent.source });
    }
  }
  return { nothingExecuted: executed === 0, breaches };
}

export interface ExecutionContract {
  executionLimits?: ExecutionLimits;
  /** A unit invocation can also supply evidence to a selected whole-suite tests stage. */
  testsExecutionLimits?: ExecutionLimits;
}

export function planExecution(
  config: Record<string, unknown> | undefined,
  capability: ExecutionCapability,
  component: string | null,
  alsoTests = false,
): { contract: ExecutionContract; conditions: string[] } {
  const executionLimits = policyExecutionLimits(config, capability, component);
  const testsExecutionLimits = alsoTests ? policyExecutionLimits(config, "tests", component) : undefined;
  const t = translator("test-stacks");
  const parts: string[] = [];
  for (const { minExecuted, maxSkipped, maxSkippedPercent } of [executionLimits, ...(testsExecutionLimits ? [testsExecutionLimits] : [])]) {
    if (minExecuted) parts.push(t("test_condition_min_executed", minExecuted));
    if (maxSkipped) parts.push(t("test_condition_max_skipped", maxSkipped));
    if (maxSkippedPercent) parts.push(t("test_condition_max_skipped_percent", maxSkippedPercent));
  }
  return {
    contract: { executionLimits, ...(testsExecutionLimits ? { testsExecutionLimits } : {}) },
    conditions: parts.length > 0 ? [t("test_condition_limits", { limits: parts.join(" · ") })] : [],
  };
}

const noLimits: ExecutionLimits = { minExecuted: null, maxSkipped: null, maxSkippedPercent: null };
const messageKey: Record<ExecutionBreach["rule"], string> = {
  "executed-below-minimum": "test_limit_executed_below_minimum",
  "skipped-above-maximum": "test_limit_skipped_above_maximum",
  "skipped-above-maximum-percent": "test_limit_skipped_above_maximum_percent",
};

/** Applies policy only after the adapter has reconciled the report and the process exit. */
export function recordExecution(
  stage: ResultStage,
  findings: ResultFinding[],
  evidence: {
    counts: ExecutionCounts;
    limits: ExecutionLimits | undefined;
    sawFailure: boolean;
    adapter: string;
    tool: string;
    version: string | null;
    component: string | null;
  },
): ResultStage {
  const { counts, limits, sawFailure, adapter, tool, version, component } = evidence;
  const { nothingExecuted, breaches } = judgeExecution(counts, limits ?? noLimits);
  const t = translator("test-stacks");
  for (const { rule, limit, actual, source } of breaches) {
    findings.push({
      stageId: stage.id,
      tool: adapter,
      ...(version ? { toolVersion: version } : {}),
      ...(component ? { component } : {}),
      ruleId: `${adapter}.${rule}`,
      category: "tests",
      severity: "error",
      normalizedSeverity: "high",
      message: t(messageKey[rule], { actual, limit, source }),
      fingerprint: contentHash({ tool, rule, component, source, limit }),
      origin: adapter,
      blocking: true,
      blockingReason: "blocking-tool",
      waived: false,
    });
  }
  if (nothingExecuted && !sawFailure) {
    stage.interpreted = false;
    stage.reason = t("test_nothing_executed", { reason: t("test_skipped_count", { skipped: counts.skipped }) });
    stage.execution = { step: tool, ...stage.execution, reasonCode: "TEST_NOTHING_EXECUTED" };
  }
  stage.blockingViolations = (stage.blockingViolations ?? 0) + breaches.length;
  stage.findings = (stage.findings ?? 0) + breaches.length;
  return stage;
}
