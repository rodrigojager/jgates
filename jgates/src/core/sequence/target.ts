import { translator } from "../../i18n/index.js";
import { checkPlanRequest, normalizeRequest, resolvePlanRefs, type Plan, type PlanScopeKind } from "../plan/index.js";
import { resolvePlanTarget } from "../plan/target-default.js";
import type { ScopeRequest } from "../semantic-scope/index.js";
import type { QualityPlanRequest } from "./plan.js";

export interface GateTarget {
  scope: PlanScopeKind;
  paths: string[];
  base: { ref: string; commit: string } | null;
  head: { ref: string; commit: string } | null;
  workingTree: "included" | "not-included";
}

export function resolveGateTarget(workspacePath: string, request: QualityPlanRequest, env: NodeJS.ProcessEnv, profile?: string):
  { ok: true; target: GateTarget } | { ok: false; error: { code: string; message: string; fix: string | null } } {
  const normalized = normalizeRequest(resolvePlanTarget(workspacePath, { ...request, ...(profile === undefined ? {} : { profile }) }).options);
  const problem = checkPlanRequest(normalized, translator("plan"));
  if (problem) return { ok: false, error: { ...problem, fix: problem.fix ?? null } };
  const refs = resolvePlanRefs(workspacePath, normalized, env);
  if ("code" in refs) return { ok: false, error: { ...refs, fix: refs.fix ?? null } };
  return {
    ok: true,
    target: {
      scope: normalized.scope,
      paths: normalized.paths,
      base: refs.base === null ? null : { ref: normalized.base ?? refs.base, commit: refs.base },
      head: refs.head === null ? null : { ref: normalized.head ?? refs.head, commit: refs.head },
      workingTree: refs.head === null ? "included" : "not-included",
    },
  };
}

/** A saved plan already holds immutable revisions in its scope. */
export function targetOfPlanScope(scope: Pick<Plan["scope"], "requested" | "paths" | "base" | "head">): GateTarget {
  return {
    scope: scope.requested,
    paths: [...scope.paths],
    base: scope.base === null ? null : { ref: scope.base, commit: scope.base },
    head: scope.head === null ? null : { ref: scope.head, commit: scope.head },
    workingTree: scope.head === null ? "included" : "not-included",
  };
}

export function semanticScopeOfTarget(target: GateTarget): ScopeRequest {
  const commit = target.head?.commit;
  switch (target.scope) {
    case "full":
      return { mode: "full", ...(commit ? { target: commit } : {}) };
    case "paths":
      return { mode: "selected", subjects: target.paths.map((value) => ({ kind: "path", value })), ...(commit ? { target: commit } : {}) };
    case "changed":
      return { mode: "incremental", base: target.base?.commit ?? null, target: commit ?? "HEAD", dirty: commit ? "none" : "all" };
  }
}
