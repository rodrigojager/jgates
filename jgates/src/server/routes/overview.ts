// Overview: one read-only answer with everything the first screen shows (discovery counts, profile, last run, next
// steps and the categories of the resolved profile), so the screen needs no more than one request.
import { localizeStage } from "../../core/results/localize.js";
import { projectMascots } from "../../core/mascots/index.js";
import fs from "node:fs";
import path from "node:path";
import { listRunHeads, listRuns } from "../../core/artifacts/index.js";
import { projectInventory } from "../../core/cache/project.js";
import { withEngineFacts } from "../../core/engine/facts.js";
import { workspaceDir } from "../../core/home/index.js";
import { buildPlan, type Plan } from "../../core/plan/index.js";
import { approvalWording, approvalWordingParams } from "../../core/results/index.js";
import { newChecks, toolsOfStages } from "../../core/results/new-checks.js";
import { RESULT_FILE } from "../../core/run/index.js";
import type { RunResult } from "../../core/run/types.js";
import { runMascots } from "../mascots.js";
import { readGitContext } from "../git.js";
import type { RouteDefinition, ServerContext } from "../types.js";

export type CategoryState = "included" | "gap" | "disabled";

export interface OverviewCategory {
  id: string;
  state: CategoryState;
  /** Checks that will run / checks turned off, for the label of the row. */
  checks: number;
  /** Why the category is a gap or disabled (the plan's own message), or null. */
  reason: string | null;
}

/** Categories of the resolved profile: included (something executable covers it), gap (required, nothing executable) or disabled. */
export function categoriesOf(plan: Plan): OverviewCategory[] {
  const ids = new Set<string>();
  for (const item of [...plan.groups.willRun, ...plan.groups.notApplicableOrDisabled]) if (item.category) ids.add(item.category);
  for (const r of plan.requirements) if (r.category) ids.add(r.category);
  for (const u of plan.groups.uncoveredRequirements) if (u.category) ids.add(u.category);
  const out: OverviewCategory[] = [];
  for (const id of [...ids].sort()) {
    const on = plan.groups.willRun.filter((i) => i.category === id && i.state.enabled);
    const executable = on.filter((i) => i.availability.status !== "not_executable");
    const uncovered = plan.groups.uncoveredRequirements.filter((u) => u.category === id);
    const lacking = uncovered.find((u) => u.reason === "NO_EXECUTABLE_CHECK" || u.reason === "EVIDENCE_MISSING");
    if (lacking && executable.length === 0) out.push({ id, state: "gap", checks: 0, reason: lacking.message });
    else if (on.length > 0 && executable.length === 0) out.push({ id, state: "gap", checks: 0, reason: on[0]?.availability.reason ?? null });
    else if (executable.length > 0) out.push({ id, state: "included", checks: executable.length, reason: null });
    else out.push({ id, state: "disabled", checks: 0, reason: uncovered[0]?.message ?? null });
  }
  return out;
}

/**
 * The HEAD of the project folder against the commit a validation analyzed; null when either is unknown (not a git
 * folder). Read from the repository's files, as the frame does (server/git.ts): no process is started, so the start
 * screen never waits on Git.
 */
function codeChangedSince(projectDir: string, commit: string | null): boolean | null {
  if (!commit) return null;
  try {
    const current = readGitContext(projectDir)?.commit ?? null;
    return current ? current !== commit : null;
  } catch {
    return null;
  }
}

function readLastRun(server: ServerContext): Record<string, unknown> | null {
  const runs = listRuns(server.home, server.workspace.id);
  // A run that is still beating is the one to show; otherwise the last finished one.
  const last = runs.find((r) => r.alive) ?? runs.find((r) => !r.partial) ?? runs[0];
  if (!last) return null;
  const runsDir = path.join(workspaceDir(server.home, server.workspace.id), "runs");
  let result: any = null;
  for (const dir of [path.join(runsDir, last.runId), last.dir]) {
    try {
      result = JSON.parse(fs.readFileSync(path.join(dir, RESULT_FILE), "utf8"));
      break;
    } catch {
      // Try the next place (a relinked workspace keeps its runs under the old id).
    }
  }
  // No result file (an interrupted run): `resultMissing` tells the screen that the result route would answer 404, so it
  // sends the person to the run screen instead.
  if (!result) return { runId: last.runId, decision: last.decision, partial: true, running: last.alive, resultMissing: true, stages: [] };
  const started = Date.parse(result.startedAt ?? "");
  const finished = Date.parse(result.finishedAt ?? "");
  const stages = (Array.isArray(result.stages) ? result.stages : [])
    .filter((s: any) => s.kind !== "composite")
    .map((raw: any) => localizeStage(raw))
    .map((s: any) => ({
      id: String(s.id),
      label: typeof s.label === "string" && s.label !== "" ? s.label : String(s.id),
      // The tile names the check (its tool) and carries its state and the number of findings.
      tool: typeof s.adapter === "string" && s.adapter !== "" ? s.adapter : String(s.id).split("#")[0],
      state: String(s.state),
      findings: typeof s.findings === "number" ? s.findings : 0,
      reason: typeof s.reason === "string" ? s.reason : null,
    }));
  // What the run used besides the project: the tools image and the age of the advisory data when it started.
  const container = result.provenance?.container;
  const stamps = container && typeof container.dataTimestamps === "object" && container.dataTimestamps !== null ? Object.values(container.dataTimestamps as Record<string, unknown>) : [];
  const fetched = stamps.map((s) => (typeof s === "string" ? Date.parse(s) : NaN)).filter((n) => Number.isFinite(n));
  const commit: string | null = result.analyzed?.git?.head ?? result.analyzed?.snapshot?.commit ?? null;
  const dataAgeDays = fetched.length > 0 && Number.isFinite(started) ? Math.max(0, Math.floor((started - Math.min(...fetched)) / 86_400_000)) : null;
  return {
    toolsImage: container && typeof container.toolsImage === "string" ? container.toolsImage : null,
    dataAgeDays,
    runId: String(result.runId ?? last.runId),
    decision: String(result.decision ?? ""),
    approval: { kind: approvalWording(result).kind, ...approvalWordingParams(approvalWording(result)) },
    complete: result.complete === true,
    partial: result.partial === true,
    running: last.alive,
    startedAt: result.startedAt ?? null,
    durationMs: Number.isFinite(started) && Number.isFinite(finished) ? Math.max(0, finished - started) : null,
    branch: result.analyzed?.git?.branch ?? null,
    commit: commit ?? null,
    // Whether the code moved on since that validation (true), is the same commit (false) or cannot be told (null).
    codeChanged: codeChangedSince(server.projectDir, commit),
    summary: typeof result.summary === "string" ? result.summary : null,
    findings: Array.isArray(result.findings) ? result.findings.length : 0,
    stages,
    // The six categories of a settled run, for the card's summary (the same snapshot the result screen shows).
    mascots: last.alive ? null : lastRunMascots(server, String(result.runId ?? last.runId), result, last.dir),
  };
}

/** The mascot snapshot of the last run; null when its record cannot give one (the card then shows no summary). */
function lastRunMascots(server: ServerContext, runId: string, result: any, runDir: string): ReturnType<typeof runMascots> | null {
  try {
    return runMascots(server, runId, result, { orphan: result.partial === true, runDir });
  } catch {
    return null;
  }
}

/** The tools the last finished validation ran (null: there is none to compare with). */
function lastFinishedTools(server: ServerContext): Set<string> | null {
  const last = listRunHeads(server.home, server.workspace.id).find((r) => !r.partial && !r.alive);
  if (!last) return null;
  try {
    const result = JSON.parse(fs.readFileSync(path.join(last.dir, RESULT_FILE), "utf8")) as Pick<RunResult, "stages">;
    return toolsOfStages(result.stages);
  } catch {
    return null;
  }
}

export interface NextStep {
  kind: "open-result";
  runId: string;
  decision: string;
  /** UI route (without "#/"). */
  route: string;
}

/**
 * The step the person should take after the last validation: when it did not pass (failed, incomplete, invalid,
 * cancelled or interrupted), read its result. A passed or still running validation has none.
 */
export function nextStepOf(last: Record<string, unknown> | null): NextStep | null {
  if (!last || last.running === true) return null;
  const decision = String(last.decision ?? "");
  if (decision === "passed" && last.partial !== true) return null;
  const runId = String(last.runId ?? "");
  if (runId === "") return null;
  // A run without a result file has no result screen (the route answers 404): its own run screen is the place to read.
  const route = last.resultMissing === true ? `runs/${encodeURIComponent(runId)}` : `validations/result/${encodeURIComponent(runId)}`;
  return { kind: "open-result", runId, decision: decision || "incomplete", route };
}

export const routes: RouteDefinition[] = [
  {
    method: "GET",
    path: "/api/overview",
    timeoutMs: 120_000,
    async handler({ server }) {
      // The discovery comes from the project cache (ADR-0010): the plan below reuses it instead of walking the tree again.
      const inventory = projectInventory(server.projectDir);
      const approvable = inventory.classifications.filter((c) => c.approvable);
      const ambiguous = inventory.classifications.filter((c) => c.classificationStatus === "ambiguous");
      // The engine facts of the plan (engine, tools image, data timestamps) come from the cache, never a blocking call.
      const built = await withEngineFacts(() => buildPlan(server.projectDir, { version: server.version, home: server.home, compare: false, inventory }), { prime: { version: server.version } });
      const plan = built.ok ? built.plan : null;
      const categories = plan ? categoriesOf(plan) : [];
      const lastRun = readLastRun(server);
      return {
        status: 200,
        json: {
          schemaVersion: 1,
          status: "OK",
          discovery: {
            components: approvable.length,
            languages: inventory.languages,
            ambiguous: ambiguous.map((c) => ({ id: c.id, root: c.componentRoot, reasonCode: c.reasonCode })),
            inconsistencies: inventory.inconsistencies.length,
            mode: inventory.mode,
          },
          profile: plan?.profile ? { id: plan.profile.id, label: plan.profile.label } : null,
          plan: plan
            ? { planHash: plan.planHash, approvable: plan.approvable, blocked: plan.blocked ? plan.blocked.message : null, uncovered: plan.groups.uncoveredRequirements.map((u) => ({ selector: u.selector, category: u.category, reason: u.reason, message: u.message })) }
            : { planHash: null, approvable: false, blocked: built.ok ? null : built.error.message, uncovered: [] },
          categories,
          // The checks the plan runs that the last finished validation did not (named; empty without a validation before).
          newChecks: plan ? newChecks(plan.groups.willRun.filter((i) => i.state.enabled).map((i) => ({ tool: i.tool, label: i.label })), lastFinishedTools(server)) : [],
          // Settings the configuration reader migrated or dropped (for example the retired quality bridge).
          notices: plan ? plan.warnings.filter((w) => w.code === "CONFIG_MIGRATED").map((w) => ({ code: w.code, message: w.message })) : [],
          mascots: projectMascots({ plan, invalid: !built.ok }),
          lastRun,
          nextStep: nextStepOf(lastRun),
        },
      };
    },
  },
];
