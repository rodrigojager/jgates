// "N checks are new since your last validation": the tools of a plan (overview) or of a result (result screen) that the
// last finished validation before it did not run. Both sides are compared by tool id, so a tool that only changed its
// state (failed, then passed) is never "new". Without a validation to compare with there is nothing to name.
import type { ResultStage } from "../run/types.js";

/** A check that is new: its tool id and the name the screens show. */
export interface NewCheck {
  tool: string;
  label: string;
}

/** The tool a stage belongs to: its adapter, else the part of the stage id before "#". */
export function stageTool(stage: Pick<ResultStage, "id" | "adapter">): string {
  return typeof stage.adapter === "string" && stage.adapter !== "" ? stage.adapter : String(stage.id).split("#")[0] ?? "";
}

type CheckStage = Pick<ResultStage, "id" | "adapter" | "kind" | "state" | "label">;
const ATTEMPTED_STATES = new Set<ResultStage["state"]>(["completed", "error", "timeout", "cancelled", "running"]);
const instanceOf = (stage: CheckStage): string => stage.id.split("#")[0] ?? "";

function attemptedStages(stages: readonly CheckStage[] | undefined): CheckStage[] | null {
  if (!Array.isArray(stages)) return null;
  return stages.filter((stage: CheckStage) => stage.kind !== "composite" && ATTEMPTED_STATES.has(stage.state));
}

/** The attempted checks of the current result, with the instance ids used by plans. */
export function attemptedChecks(stages: readonly CheckStage[] | undefined): NewCheck[] {
  return (attemptedStages(stages) ?? []).map((stage) => {
    const tool = instanceOf(stage) || stageTool(stage);
    return { tool, label: typeof stage.label === "string" && stage.label !== "" ? stage.label : tool };
  });
}

/** Historical inventories retain both the instance and adapter identities for older runs. */
export function toolsOfStages(stages: readonly CheckStage[] | undefined): Set<string> | null {
  const attempted = attemptedStages(stages);
  if (attempted === null) return null;
  const tools = new Set<string>();
  for (const stage of attempted) {
    for (const tool of [instanceOf(stage), stageTool(stage)]) if (tool !== "") tools.add(tool);
  }
  return tools;
}

/** The tools of `current` that `previous` does not hold, by tool id; empty when there is no previous validation. */
export function newChecks(current: Iterable<{ tool: string; label?: string | undefined }>, previous: Set<string> | null): NewCheck[] {
  if (previous === null) return [];
  const fresh = new Map<string, NewCheck>();
  for (const c of current) if (c.tool !== "" && !previous.has(c.tool) && !fresh.has(c.tool)) fresh.set(c.tool, { tool: c.tool, label: c.label && c.label !== "" ? c.label : c.tool });
  return [...fresh.values()].sort((a, b) => (a.tool < b.tool ? -1 : a.tool > b.tool ? 1 : 0));
}
