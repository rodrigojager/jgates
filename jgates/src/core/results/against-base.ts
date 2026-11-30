import type { BaseEvaluation } from "../run/against-base.js";
import type { ResultFinding, ResultStage } from "../run/types.js";
import { matchFindings } from "./baseline.js";

/** A base finding can clear a blocker only if the base tool also judged it blocking. */
export function classifyAgainstBase(findings: ResultFinding[], stages: ResultStage[], evaluation: BaseEvaluation): {
  findings: ResultFinding[];
  stages: ResultStage[];
  summary: { newFindings: number; preExisting: number };
} {
  const classified = [...findings];
  const summary = { newFindings: 0, preExisting: 0 };
  const byStage = new Map<string, number[]>();
  findings.forEach((finding, index) => {
    const group = byStage.get(finding.stageId) ?? [];
    group.push(index);
    byStage.set(finding.stageId, group);
  });
  const removals = new Map<string, number>();
  const unavailable = new Map<string, string>();
  for (const tool of evaluation.tools) {
    const indexes = byStage.get(tool.stageId) ?? [];
    if (tool.state === "unavailable") {
      unavailable.set(tool.stageId, tool.reason ?? "BASE_COMPARISON_UNAVAILABLE");
      for (const index of indexes) classified[index] = { ...findings[index]!, baseState: "unknown", blocking: false };
      continue;
    }
    const previous = evaluation.findings.filter((finding) => finding.stageId === tool.stageId);
    const current = indexes.map((index) => findings[index]!);
    const matches = matchFindings(previous, current, true).keptFlags;
    indexes.forEach((index, offset) => {
      const finding = findings[index]!;
      if (matches[offset]) {
        classified[index] = { ...finding, baseState: "pre-existing", blocking: false };
        summary.preExisting += 1;
        if (finding.blocking && !finding.waived) removals.set(tool.stageId, (removals.get(tool.stageId) ?? 0) + 1);
      } else {
        classified[index] = { ...finding, baseState: "new" };
        summary.newFindings += 1;
      }
    });
  }
  return {
    findings: classified,
    stages: stages.map((stage) => {
      const reason = unavailable.get(stage.id);
      // ADR-0024: without the base, a changed-scope run cannot tell what is new, so even a stage with nothing blocking
      // proves nothing about the change and is left incomplete rather than approved.
      if (reason && stage.state === "completed") {
        return { ...stage, state: "blocked", interpreted: false, reason, blockingViolations: 0,
          ...(stage.execution ? { execution: { ...stage.execution, reasonCode: "BASE_COMPARISON_UNAVAILABLE" } } : {}) };
      }
      const removed = removals.get(stage.id);
      if (!removed || stage.state !== "completed" || !stage.blockingViolations) return stage;
      return { ...stage, blockingViolations: Math.max(0, stage.blockingViolations - removed) };
    }),
    summary,
  };
}
