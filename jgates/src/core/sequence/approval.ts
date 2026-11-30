// Whether a Quality run lets a combined sequence advance to Semantic. The answer comes only from facts the Quality run
// already records through the core decision (core/contract computeDecision): its decision, complete, reduced and partial
// fields, the state of its stages, its own source identity (run.json) compared with the current source, the scope its
// plan declared and executed, and the sequence policy. There is no separate UI rule: the CLI, the server and the screens
// read this one assessment. Failure, incomplete or partial evidence, reduced runs, invalid configuration, cancellation,
// errors, timeouts, a changed or unverifiable source and a scope the policy does not accept never advance; optional
// warnings never block when the decision passed. The assessment never rewrites the Quality decision: it copies it.
import type { SourceMatchCode } from "../gates/source.js";
import { sourceMatch } from "../gates/source.js";
import type { EvidenceFreshness, GateRunIdentity, SourceIdentity } from "../gates/types.js";
import type { PlanScopeKind } from "../plan/types.js";
import type { RunResult } from "../run/types.js";
import { approvalWording, approvalWordingParams } from "../results/wording.js";
import { translator } from "../../i18n/index.js";
import type { QualityCoveragePolicy } from "./selection.js";

const t = translator("sequence");

export type AssessmentStatus = "advance" | "paused" | "stopped" | "cancelled";

interface ScopeRevision {
  base: string | null;
  target: string | null;
  localChanges: boolean;
}

/** The scope a Quality run declared and executed, and what it covers: scope completion is not repository coverage. */
export interface QualityScopeReport {
  requested: PlanScopeKind | null;
  effective: PlanScopeKind | null;
  paths: string[];
  base: string | null;
  head: string | null;
  /** Why the executed scope differs from the requested one (a tool that only runs on the whole repository). */
  note: string | null;
  /** complete: every required check of the declared scope finished and was satisfied. */
  completion: "complete" | "incomplete";
  /** repository: the run examined the whole repository; declared-scope: only what it declared; none: unknown. */
  repositoryCoverage: "repository" | "declared-scope" | "none";
  /** Whether the Quality scope covers the Semantic subjects (null without a Semantic scope to compare). */
  coversSemantic: boolean | null;
  /** Semantic subjects outside the Quality scope ("*" for a Semantic scope of the whole repository). */
  uncoveredSubjects: string[];
  /** Missing on older assessments or when the analyzed revision was not recorded. */
  revision?: ScopeRevision | null;
  revisionMatches?: boolean | null;
  semanticScopeHash?: string | null;
}

export interface QualityAssessment {
  schemaVersion: 1;
  approved: boolean;
  status: AssessmentStatus;
  /** QUALITY_APPROVED, or the first reason it was refused. */
  code: string;
  message: string;
  /** Every reason the advancement was refused, in order of precedence. */
  reasons: Array<{ code: string; message: string; details?: unknown }>;
  quality: {
    runId: string;
    /** The Quality run's own decision fields, copied as recorded (never rewritten). */
    decision: string | null;
    complete: boolean;
    reduced: boolean;
    partial: boolean;
    exitCode: number | null;
    /** Required stages that did not finish well (state error, timeout, blocked, cancelled...). */
    problemStages: Array<{ id: string; state: string; reason: string | null }>;
    warnings: number;
    requirementMetadata?: "missing" | "recorded";
  };
  freshness: {
    state: EvidenceFreshness;
    code: SourceMatchCode | "SOURCE_NOT_RECORDED" | "SOURCE_NOT_COMPUTED";
    qualitySourceId: string | null;
    currentSourceId: string | null;
    /** run-identity: the Quality run recorded its source (run.json); derived: read from an older result.json. */
    recorded: "run-identity" | "derived" | "none";
  };
  scope: QualityScopeReport;
  policy: { qualityCoverage: QualityCoveragePolicy };
  checkedAt: string;
}

/** What a Quality run left on disk, as the assessment reads it. */
export interface QualityEvidence {
  runId: string;
  result: RunResult | null;
  /** The run identity: its run.json when the producer wrote one, else derived from result.json. */
  identity: GateRunIdentity | null;
  identityRecorded: boolean;
  /** The scope block of the plan the run executed (plan.json), when it was kept. */
  planScope: { requested: PlanScopeKind; effective: PlanScopeKind; paths: string[]; base: string | null; head: string | null; note: string | null } | null;
  analyzed: { commit: string | null; localChanges: boolean } | null;
}

/** The Semantic scope the sequence would run, to check that the Quality scope covers it. */
export interface SemanticScopeShape extends ScopeRevision {
  mode: "full" | "selected" | "incremental";
  /** The resolved subjects (workspace-relative paths). */
  subjects: string[];
  requested: string[];
  scopeHash: string;
}

export interface AssessInput {
  quality: QualityEvidence;
  /** The source identity as it is now (null when it could not be computed). */
  current: SourceIdentity | null;
  policy: QualityCoveragePolicy;
  semanticScope: SemanticScopeShape | null;
  now?: Date;
}

const norm = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");

/** A subject inside a declared path (the path itself or below it). */
function within(subject: string, root: string): boolean {
  const s = norm(subject);
  const r = norm(root);
  return r === "" || r === "." || s === r || s.startsWith(`${r}/`);
}

/** The scope report of a Quality run against the Semantic scope (scope completion kept apart from repository coverage). */
export function qualityScopeReport(evidence: QualityEvidence, semantic: SemanticScopeShape | null): QualityScopeReport {
  const scope = evidence.planScope;
  const result = evidence.result;
  const completion: QualityScopeReport["completion"] = result && result.complete === true && result.partial !== true ? "complete" : "incomplete";
  const effective = scope?.effective ?? null;
  const repositoryCoverage: QualityScopeReport["repositoryCoverage"] = effective === "full" ? "repository" : effective === null ? "none" : "declared-scope";
  const paths = scope?.paths ?? [];
  const revision = evidence.analyzed
    ? { base: scope?.base ?? null, target: evidence.analyzed.commit, localChanges: evidence.analyzed.localChanges }
    : null;
  const compareBase = semantic?.mode === "incremental" && scope?.requested === "changed";
  const revisionMatches = semantic && revision
    ? revision.target === semantic.target && revision.localChanges === semantic.localChanges
      && (scope?.head == null || scope.head === revision.target)
      && (!compareBase || (revision.base !== null && revision.base === semantic.base))
    : null;
  let uncovered: string[] = [];
  let covers: boolean | null = null;
  if (semantic) {
    if (revisionMatches !== true) {
      uncovered = semantic.mode === "full" ? ["*"] : [...semantic.subjects];
    } else if (repositoryCoverage !== "repository") {
      if (effective === "paths" && semantic.mode === "selected") {
        uncovered = semantic.subjects.filter((subject) => !paths.some((root) => within(subject, root)));
      } else if (effective === "changed" && semantic.mode === "incremental") {
        // Normal changed plans store the comparison endpoints instead of a list of paths.
        uncovered = paths.length === 0 ? [] : semantic.subjects.filter((subject) => !paths.some((root) => within(subject, root)));
      } else {
        uncovered = semantic.mode === "selected" ? [...semantic.subjects] : ["*"];
      }
    }
    covers = revisionMatches === true && repositoryCoverage !== "none" && uncovered.length === 0;
  }
  return {
    requested: scope?.requested ?? null,
    effective,
    paths: [...paths],
    base: scope?.base ?? null,
    head: scope?.head ?? null,
    note: scope?.note ?? null,
    completion,
    repositoryCoverage,
    coversSemantic: covers,
    uncoveredSubjects: uncovered,
    revision,
    revisionMatches,
    semanticScopeHash: semantic?.scopeHash ?? null,
  };
}

/** The approval sentence; a Quality run that passed with waivers says "approved with N waivers" (the decision is the same). */
function approvedMessage(runId: string, result: QualityEvidence["result"]): string {
  const wording = result ? approvalWording(result) : null;
  if (!wording || wording.kind !== "with-waivers") return t("sequence_reason_quality_approved", { runId });
  return t("sequence_reason_quality_approved_waivers", { runId, ...approvalWordingParams(wording) });
}

const NOT_OK = new Set(["error", "timeout", "blocked", "cancelled", "pending", "running"]);

/** Assesses the Quality prerequisite of a combined sequence. Pure: reads only what it is given. */
export function assessQualityPrerequisite(input: AssessInput): QualityAssessment {
  const { quality } = input;
  const result = quality.result;
  const now = input.now ?? new Date();
  const reasons: QualityAssessment["reasons"] = [];
  const add = (code: string, params: Record<string, string | number> = {}, details?: unknown): void => {
    reasons.push({ code, message: t(`sequence_reason_${code.toLowerCase()}`, { runId: quality.runId, ...params }), ...(details === undefined ? {} : { details }) });
  };
  const requirements = Array.isArray(result?.requirements) ? result.requirements : [];
  const requirementMetadata = requirements.length > 0 ? "recorded" : "missing";
  const required = new Set(requirements.filter((requirement) => requirement.required).map((requirement) => requirement.id));
  const optional = new Set(requirements.filter((requirement) => requirement.required === false && !required.has(requirement.id)).map((requirement) => requirement.id));
  const problemStages = (result?.stages ?? [])
    .filter((s) => NOT_OK.has(s.state) && !optional.has(s.requirementId ?? s.id))
    .map((s) => ({ id: s.id, state: s.state, reason: s.reason ?? null }));
  const partial = result?.partial === true;

  if (!result) add("QUALITY_RUN_UNREADABLE");
  else {
    if (partial) add("QUALITY_PARTIAL");
    switch (result.decision) {
      case "cancelled":
        add("QUALITY_CANCELLED");
        break;
      case "invalid":
        add("QUALITY_INVALID");
        break;
      case "failed":
        add("QUALITY_FAILED", { count: result.blockingViolations ?? 0 });
        break;
      default:
        break;
    }
    if (result.decision !== "cancelled") {
      const timeouts = problemStages.filter((s) => s.state === "timeout");
      const errors = problemStages.filter((s) => s.state === "error");
      if (timeouts.length > 0) add("QUALITY_TIMEOUT", { stages: timeouts.map((s) => s.id).join(", ") });
      if (errors.length > 0) add(requirementMetadata === "missing" ? "QUALITY_ERROR_REQUIREMENTS_UNKNOWN" : "QUALITY_ERROR", { stages: errors.map((s) => s.id).join(", ") });
    }
    const unfinished = problemStages.filter((s) => s.state !== "error" && s.state !== "timeout");
    if ((result.decision === "incomplete" || result.complete !== true || unfinished.length > 0) && !["cancelled", "invalid"].includes(result.decision) && !partial) {
      add("QUALITY_INCOMPLETE", { count: Math.max(result.unsatisfied?.length ?? 0, unfinished.length) });
    }
    if (result.reduced === true) add("QUALITY_REDUCED");
    if (result.decision !== "passed" && !reasons.length) add("QUALITY_NOT_PASSED", { decision: String(result.decision) });
  }

  // Freshness: the Quality run's own source identity against the source as it is now.
  let freshness: QualityAssessment["freshness"];
  const recorded: QualityAssessment["freshness"]["recorded"] = quality.identity ? (quality.identityRecorded ? "run-identity" : "derived") : "none";
  if (!quality.identity) {
    freshness = { state: "unknown", code: "SOURCE_NOT_RECORDED", qualitySourceId: null, currentSourceId: input.current?.id ?? null, recorded };
  } else if (!input.current) {
    freshness = { state: "unknown", code: "SOURCE_NOT_COMPUTED", qualitySourceId: quality.identity.source.id, currentSourceId: null, recorded };
  } else {
    const match = sourceMatch(quality.identity.source, input.current);
    freshness = {
      state: match.same ? "current" : match.code === "DIFFERENT_SOURCE" ? "stale" : "unknown",
      code: match.code,
      qualitySourceId: quality.identity.source.id,
      currentSourceId: input.current.id,
      recorded,
    };
  }
  const sourceReasons: string[] = [];
  if (freshness.state === "stale") {
    add("SOURCE_CHANGED");
    sourceReasons.push("SOURCE_CHANGED");
  } else if (freshness.state === "unknown") {
    add("SOURCE_UNVERIFIABLE", { code: freshness.code });
    sourceReasons.push("SOURCE_UNVERIFIABLE");
  }

  // Scope: completion of the declared scope is not repository coverage; the policy says which one is required.
  const scope = qualityScopeReport(quality, input.semanticScope);
  if (scope.repositoryCoverage !== "repository" && input.policy === "repository") {
    add("QUALITY_SCOPE_NOT_PERMITTED", { scope: scope.effective ?? "-" });
  }
  if (input.semanticScope && scope.revisionMatches !== true) {
    const { base, target, localChanges } = input.semanticScope;
    const qualityRevision = scope.revision ?? null;
    const workingTree = (revision: ScopeRevision | null) =>
      t(revision === null ? "sequence_revision_unknown" : revision.localChanges ? "sequence_revision_local_included" : "sequence_revision_local_excluded");
    add("QUALITY_REVISION_MISMATCH", {
      qualityBase: qualityRevision?.base ?? scope.base ?? "-",
      qualityTarget: qualityRevision?.target ?? scope.head ?? "-",
      qualityLocal: workingTree(qualityRevision),
      semanticBase: base ?? "-",
      semanticTarget: target ?? "-",
      semanticLocal: workingTree({ base, target, localChanges }),
    }, { quality: qualityRevision, semantic: { base, target, localChanges } });
  } else if (input.policy === "declared-scope" && scope.coversSemantic === false) {
    add("QUALITY_SCOPE_MISMATCH", { subjects: scope.uncoveredSubjects.slice(0, 10).join(", ") });
  }

  const approved = reasons.length === 0;
  let status: AssessmentStatus = "advance";
  if (!approved) {
    if (result?.decision === "cancelled") status = "cancelled";
    else if (reasons.every((r) => sourceReasons.includes(r.code))) status = "paused";
    else status = "stopped";
  }
  const first = reasons[0];
  return {
    schemaVersion: 1,
    approved,
    status,
    code: approved ? "QUALITY_APPROVED" : (first?.code ?? "QUALITY_NOT_PASSED"),
    message: approved ? approvedMessage(quality.runId, result) : (first?.message ?? ""),
    reasons,
    quality: {
      runId: quality.runId,
      decision: result?.decision ?? null,
      complete: result?.complete === true,
      reduced: result?.reduced === true,
      partial,
      exitCode: typeof result?.exitCode === "number" ? result.exitCode : null,
      problemStages,
      warnings: result?.warnings?.length ?? 0,
      requirementMetadata,
    },
    freshness,
    scope,
    policy: { qualityCoverage: input.policy },
    checkedAt: now.toISOString(),
  };
}

/** Coverage of a whole sequence: each gate's scope completion next to its repository coverage, never a blanket claim. */
export interface SequenceCoverage {
  quality: QualityScopeReport | null;
  semantic: {
    mode: SemanticScopeShape["mode"];
    subjects: number;
    completion: "complete" | "incomplete" | "not-run";
    repositoryCoverage: "repository" | "declared-scope";
  } | null;
  /** What the sequence approved, at most: the whole repository only when both gates covered it and completed. */
  approvedScope: "repository" | "declared-scope" | "none";
  /** Always false: a sequence never claims the repository is safe, only what each gate checked. */
  blanketClaim: false;
  message: string;
}

export function sequenceCoverage(
  quality: QualityScopeReport | null,
  semantic: { mode: SemanticScopeShape["mode"]; subjects: number; result: Pick<RunResult, "decision" | "complete" | "partial"> | null } | null,
  approved: boolean,
): SequenceCoverage {
  const semanticReport = semantic
    ? {
        mode: semantic.mode,
        subjects: semantic.subjects,
        completion: (semantic.result ? (semantic.result.complete === true && semantic.result.partial !== true ? "complete" : "incomplete") : "not-run") as "complete" | "incomplete" | "not-run",
        repositoryCoverage: (semantic.mode === "full" ? "repository" : "declared-scope") as "repository" | "declared-scope",
      }
    : null;
  const passedBoth = approved && semantic?.result?.decision === "passed" && semanticReport?.completion === "complete";
  const approvedScope: SequenceCoverage["approvedScope"] = !passedBoth
    ? "none"
    : quality?.repositoryCoverage === "repository" && semanticReport?.repositoryCoverage === "repository"
      ? "repository"
      : "declared-scope";
  return {
    quality,
    semantic: semanticReport,
    approvedScope,
    blanketClaim: false,
    message: t(`sequence_coverage_${approvedScope.replace("-", "_")}`),
  };
}
