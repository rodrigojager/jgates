import fs from "node:fs";
import path from "node:path";
import { ADAPTER_ID as BRIDGE, stageIdOf } from "../../adapters/quality-bridge/requirements.js";
import { translator } from "../../i18n/index.js";
import { readBaseResult, writeBaseResult, type BaseResultEntry } from "../cache/base-results.js";
import { checkCommitTree } from "../governed/tree.js";
import { canonicalDigest, contentHash, sha256Digest } from "../ids/index.js";
import { computePlanHash } from "../plan/build.js";
import type { Plan } from "../plan/types.js";
import { hashesOfPlan } from "../provenance/index.js";
import { gitContext, NOT_TEXT, revisionTree, type RevisionRef } from "../snapshot/index.js";
import type { AnalyzedState } from "./analysis.js";
import { executeRun, type RunOptions } from "./index.js";
import type { BaseComparisonTool, ResultFinding, ResultStage } from "./types.js";

export interface BaseEvaluation {
  base: RevisionRef;
  tree: string;
  reusedFrom: { runId: string; at: string } | null;
  runDir: string | null;
  tools: BaseComparisonTool[];
  findings: ResultFinding[];
}

export function withTargetComparisonStages(evaluation: BaseEvaluation, stages: ResultStage[]): BaseEvaluation {
  const ids = new Set(evaluation.tools.map((tool) => tool.stageId));
  if (!ids.has(BRIDGE)) return evaluation;
  const extra = stages.filter((stage) => stage.parentId === BRIDGE && !ids.has(stage.id) && stage.state !== "disabled");
  if (extra.length === 0) return evaluation;
  const reason = translator("run")("run_base_stage_missing");
  return { ...evaluation, tools: [...evaluation.tools, ...extra.map(({ id }) => ({ stageId: id, state: "unavailable" as const, reason }))] };
}

export function basePlanOf(plan: Plan): Plan {
  const comparison = plan.scope.againstBase;
  if (!comparison) throw new Error("BASE_COMPARISON_MISSING");
  const ids = new Set(comparison.items);
  const willRun = plan.groups.willRun.filter((item) => ids.has(item.id)).map((item) => ({
    ...item,
    scope: { requested: "full" as const, effective: "full" as const, context: item.scope.context },
  }));
  const invocations = plan.invocations.filter((invocation) => willRun.some((item) =>
    item.adapter === invocation.adapter && (item.adapter === BRIDGE || item.tool === invocation.id)));
  const base: Plan = {
    ...plan,
    scope: { requested: "full", effective: "full", paths: [], base: null, head: comparison.base, note: null, againstBase: null },
    invocations,
    groups: { ...plan.groups, willRun },
  };
  base.planHash = computePlanHash(base);
  return base;
}

export function baseResultKey(plan: Plan, tree: string, version: string): string {
  const { plan: _plan, inventory: _inventory, ...hashes } = hashesOfPlan(plan);
  const items = plan.groups.willRun.map(({ id, identity, versions, configFiles }) => ({ id, identity, versions, configFiles }));
  return contentHash({ tree, version, items, hashes });
}

type ConfigOverlay = { files: ReadonlyMap<string, Buffer> } | { problem: string };

/** Capture the configurations from the target snapshot while it still exists. */
export function captureBaseOverlay(plan: Plan, target: string, governed: boolean): ConfigOverlay {
  const items = new Set(plan.scope.againstBase?.items);
  const refs = [
    ...(governed ? [] : plan.inputs.configFiles),
    ...plan.groups.willRun.filter((item) => items.has(item.id)).flatMap((item) => item.configFiles),
  ];
  const files = new Map<string, Buffer>();
  for (const { file, sha256 } of refs) {
    if (!sha256 || file.startsWith("builtin:") || path.isAbsolute(file)) continue;
    try {
      const root = fs.realpathSync(target);
      const resolved = fs.realpathSync(path.resolve(root, file));
      const relative = path.relative(root, resolved);
      if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative) || !fs.statSync(resolved).isFile()) {
        return { problem: file };
      }
      const contents = fs.readFileSync(resolved);
      if (sha256Digest(contents) !== canonicalDigest(sha256)) return { problem: file };
      files.set(file, contents);
    } catch {
      return { problem: file };
    }
  }
  return { files };
}

function baseRevisionOf(plan: Plan): RevisionRef {
  const comparison = plan.scope.againstBase!;
  return comparison.baseKind === "commit" ? { kind: "commit", commit: comparison.base } : { kind: "empty-tree", tree: comparison.base };
}

function comparedStageIds(basePlan: Plan): Set<string> {
  return new Set(basePlan.groups.willRun.flatMap((item) =>
    item.adapter === BRIDGE && item.subcheck ? [BRIDGE, stageIdOf(item.subcheck)] : [item.id]));
}

function unavailableFor(base: RevisionRef, tree: string, stageIds: ReadonlySet<string>, reason: string): BaseEvaluation {
  return {
    base, tree, reusedFrom: null, runDir: null, findings: [],
    tools: [...stageIds].map((stageId) => ({ stageId, state: "unavailable", reason })),
  };
}

/** An evaluation in which every compared check of the plan has an unavailable base, for the given reason. */
export function unavailableBaseEvaluation(plan: Plan, reason: string): BaseEvaluation {
  return unavailableFor(baseRevisionOf(plan), "", comparedStageIds(basePlanOf(plan)), reason);
}

/**
 * Whether the base run read complete, unchanged inputs, by the same source rule a target pass needs
 * (`sourceUnreadable`): a submodule is never part of a snapshot (its files belong to another repository) and an
 * unfetched LFS object of a binary file is read by no check, so neither makes the base unavailable; an unfetched LFS
 * object of a text file, or an unreadable or unlisted input, does; a listing truncated at the input limit does not. Applying a stricter rule to the
 * base than to the target would leave every changed-scope run of such a repository permanently incomplete.
 */
export function baseInputsVerified(analyzed: AnalyzedState | undefined): boolean {
  if (!analyzed?.inputs.verified || analyzed.stale) return false;
  const { truncated, unreadable, unenumerated, lfsPointers } = analyzed.inputs;
  // A truncated listing only caps the manifest, as for a target pass (sourceUnreadable); the checks still read the files.
  if (truncated === undefined || unreadable?.length || unenumerated?.length) return false;
  if (lfsPointers.some((file) => !NOT_TEXT.test(file))) return false;
  return !analyzed.snapshot.notMaterialized.some((entry) =>
    entry.kind !== "submodule" && !(entry.kind === "lfs-pointer" && NOT_TEXT.test(entry.path)));
}

export async function evaluateAgainstBase(input: {
  plan: Plan;
  opts: RunOptions;
  home: string;
  workspaceId: string;
  targetRunId: string;
  targetRunDir: string;
  env: NodeJS.ProcessEnv;
  overlay: ConfigOverlay;
  signal: AbortSignal;
}): Promise<BaseEvaluation> {
  const { plan, opts, home, workspaceId, targetRunId, targetRunDir, env, overlay, signal } = input;
  const t = translator("run");
  const basePlan = basePlanOf(plan);
  const base = baseRevisionOf(plan);
  const stageIds = comparedStageIds(basePlan);
  const git = gitContext(opts.workspacePath, env);
  const tree = revisionTree(git, base, env);
  const unavailable = (reason: string): BaseEvaluation => unavailableFor(base, tree ?? "", stageIds, reason);
  if (!tree || signal.aborted) return unavailable(t("run_base_unavailable"));
  if ("problem" in overlay) return unavailable(t("run_base_config_unavailable", { file: overlay.problem }));
  if (opts.policy && base.kind === "commit") {
    const problem = checkCommitTree(opts.workspacePath, base.commit, env);
    if (problem) return unavailable(t("run_base_tree_unavailable", { code: problem.code, file: problem.path }));
  }

  const key = baseResultKey(basePlan, tree, opts.version);
  const useCache = opts.cache !== false && env.JGATES_NO_CACHE !== "1";
  if (useCache) {
    const hit = readBaseResult(home, workspaceId, key);
    if (hit && hit.tree === tree && hit.version === opts.version && [...stageIds].every((id) => hit.steps.some((step) => step.stageId === id))) {
      return {
        base, tree, reusedFrom: { runId: hit.runId, at: hit.createdAt }, runDir: null,
        tools: hit.steps.map(({ stageId }) => ({ stageId, state: "compared", reason: null })),
        findings: hit.findings,
      };
    }
  }
  try {
    const result = await executeRun({
      ...opts,
      home,
      env,
      plan: basePlan,
      role: "base",
      revision: base,
      runDir: path.join(targetRunDir, "base"),
      overlay: overlay.files,
      runFiles: { ...opts.runFiles, "plan.json": JSON.stringify(basePlan, null, 2) + "\n" },
      signal,
      noWaivers: true,
      failFast: false,
      cache: false,
      ownsProcess: false,
    });
    const analyzed = result.analyzed;
    if (signal.aborted || !baseInputsVerified(analyzed)) {
      return { ...unavailable(t("run_base_inputs_unavailable")), runDir: result.runDir };
    }
    // The bridge may emit additional evidence stages beyond the planned subchecks.
    for (const stage of result.stages) {
      if (stageIds.has(BRIDGE) && stage.parentId === BRIDGE && stage.state !== "disabled") stageIds.add(stage.id);
    }
    const stages = new Map(result.stages.map((stage) => [stage.id, stage]));
    const steps: BaseResultEntry["steps"] = [...stageIds].map((stageId) => {
      const stage = stages.get(stageId);
      return { stageId, state: stage?.state ?? "pending", interpreted: stage?.interpreted === true, reason: stage?.reason ?? null };
    });
    const tools: BaseComparisonTool[] = steps.map(({ stageId, state, interpreted, reason }) =>
      state === "completed" && interpreted
        ? { stageId, state: "compared", reason: null }
        : { stageId, state: "unavailable", reason: t("run_base_stage_unavailable", { detail: reason ?? state }) });
    if (useCache && tools.every((tool) => tool.state === "compared")) {
      writeBaseResult(home, workspaceId, {
        schemaVersion: 1, key, createdAt: result.finishedAt, version: opts.version, base, tree,
        runId: result.runId, targetRunId, steps, findings: result.findings,
      });
    }
    return { base, tree, reusedFrom: null, runDir: result.runDir, tools, findings: result.findings };
  } catch {
    return unavailable(t("run_base_unavailable"));
  }
}
