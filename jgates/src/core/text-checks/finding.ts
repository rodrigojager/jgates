// Hits of a native text check turned into result findings: the severity mapping of ADR-0032 (high and medium block,
// low is informational, a Review rule never blocks on its own), rule ids `<tool>.<rule>` and fingerprints that hash the
// tool, the rule, the path and the rule's basis, never a secret's value.
import { contentHash } from "../ids/index.js";
import type { ResultFinding } from "../run/types.js";
import type { RuleHit, TextCheckResult, TextRule } from "./types.js";

export const TEXT_FINDING_FINGERPRINT_VERSION = 1;

/** The masked line: every occurrence of the value replaced by "•••". */
export function maskValue(line: string, value: string): string {
  if (value === "") return line;
  return line.split(value).join("•••");
}

export interface FindingInput {
  tool: string;
  stageId: string;
  version: string;
  category: string;
  rules: readonly TextRule[];
  message(rule: TextRule, hit: RuleHit): string;
  remediation(rule: TextRule): string;
  docsUrl?: string;
}

const order = (a: { path: string; line: number | null; rule: string }, b: { path: string; line: number | null; rule: string }): number =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : (a.line ?? 0) - (b.line ?? 0) || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0);

export function toFindings(result: TextCheckResult, input: FindingInput): ResultFinding[] {
  const byId = new Map(input.rules.map((r) => [r.id, r]));
  const findings: ResultFinding[] = [];
  for (const hit of [...result.hits].sort(order)) {
    const rule = byId.get(hit.rule);
    if (!rule) continue;
    const ruleId = `${input.tool}.${rule.id}`;
    const blocking = !rule.review && rule.severity !== "low";
    const location: { path: string; line?: number; column?: number } = { path: hit.path };
    if (hit.line !== null) location.line = hit.line;
    if (hit.line !== null && hit.column !== undefined) location.column = hit.column;
    findings.push({
      stageId: input.stageId,
      tool: input.tool,
      ...(input.version ? { toolVersion: input.version } : {}),
      ruleId,
      category: input.category,
      severity: rule.severity,
      normalizedSeverity: rule.severity,
      message: input.message(rule, hit),
      location,
      fingerprint: contentHash({ tool: input.tool, rule: rule.id, path: hit.path, basis: hit.basis }),
      fingerprintVersion: TEXT_FINDING_FINGERPRINT_VERSION,
      origin: input.tool,
      blocking,
      ...(blocking ? { blockingReason: "blocking-tool" as const } : {}),
      ...(rule.review ? { review: true } : rule.severity === "low" ? { informational: true } : {}),
      waived: false,
      ...(hit.evidence !== undefined ? { evidence: hit.evidence } : {}),
      remediation: input.remediation(rule),
      ...(input.docsUrl ? { docsUrl: input.docsUrl } : {}),
    });
  }
  return findings;
}
