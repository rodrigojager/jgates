import type { Translator } from "../../i18n/index.js";
import type { PlanBlocker, PlanBody, PlanItem, PlanRequirement, TemplateIncompatibility } from "./types.js";

/** The reasons a plan cannot start, with its primary blocker first. */
export function planStops(plan: Pick<PlanBody, "blocked" | "blockers">): PlanBlocker[] {
  return plan.blocked ? [plan.blocked, ...plan.blockers] : [...plan.blockers];
}

const OWN_LAYERS = new Set(["profile", "project", "call", "policy"]);

interface StructuralStopsInput {
  incompatibilities: readonly TemplateIncompatibility[];
  requirements: readonly PlanRequirement[];
  willRun: readonly PlanItem[];
  unavailableLateItems: readonly PlanItem[];
  t: Translator;
}

/** Hard stops that depend on the assembled requirements and tool instances. */
export function structuralStops({ incompatibilities, requirements, willRun, unavailableLateItems, t }: StructuralStopsInput): PlanBlocker[] {
  const blockers: PlanBlocker[] = incompatibilities.map(({ code, template, message }) => ({ code, message, items: [template] }));
  const unavailable = new Map(willRun.filter((item) => item.availability.status !== "available").map((item) => [item.id, item]));
  for (const { selector, requiredBy, coveredBy, kind } of requirements) {
    if (selector !== "capability:architecture" && selector !== "category:architecture") continue;
    if (!requiredBy || (kind !== "lock" && !("layer" in requiredBy && OWN_LAYERS.has(requiredBy.layer)))) continue;
    if (coveredBy.length === 0 || !coveredBy.every((id) => unavailable.has(id))) continue;
    const message = coveredBy.map((id) => {
      const item = unavailable.get(id);
      return item?.availability.reason ?? item?.tool ?? id;
    }).join(" ");
    blockers.push({ code: "ARCHITECTURE_NO_RULES", message, items: coveredBy });
  }
  for (const item of unavailableLateItems) {
    if (item.requirement !== "required" || !OWN_LAYERS.has(item.state.decision?.layer ?? "") || !item.includedBy.some(({ kind }) => kind === "project")) continue;
    const { code = "TOOL_UNAVAILABLE", reason } = item.availability;
    blockers.push({
      code,
      message: reason ? t("plan_blocker_required_tool", { tool: item.tool, reason }) : t("plan_blocker_required_tool_no_reason", { tool: item.tool }),
      items: [item.id],
    });
  }
  return blockers;
}
