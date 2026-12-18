// Present the planner's start stops alongside build errors and unsaved drafts.

import { planStops } from "../../../../src/core/plan/stops.js";
import type { PlanBlocker, PlanBody } from "../../../../src/core/plan/types.js";
import { ApiError } from "../../api";
import { t, tOr } from "../../i18n";

export interface Blocker {
  /** Stable code: PLAN_EMPTY, TEMPLATE_INCOMPATIBLE, TARGET_MISSING, CATEGORY_EMPTY, ARCHITECTURE_NO_RULES, CONFIG_INVALID, UNSAVED_DOCUMENT, TOOL_UNAVAILABLE, VERSION_OUT_OF_RANGE... */
  code: string;
  title: string;
  message: string;
  /** How to resolve it. */
  how: string;
  /** TOOL_MISSING: the plan's one action (download the tools of this release), with the label in the plan's language. */
  action?: { kind: string; label?: string } | null;
}

/** Causes that one download of the tools image of this release fixes: the tools missing, the image absent or of another version. */
export const TOOLS_DOWNLOAD: ReadonlySet<string> = new Set(["TOOL_MISSING", "IMAGE_MISSING", "IMAGE_VERSION_MISMATCH"]);

const TARGET_CODES = new Set([
  "PATHS_REQUIRED", "REF_UNKNOWN", "NOT_A_GIT_REPOSITORY", "GIT_UNAVAILABLE", "REFS_NOT_ALLOWED", "PATHS_NOT_ALLOWED", "SNAPSHOT_FAILED",
  // The git guard refused the repository (core/snapshot/git.ts gitProblem): the refusal carries its own next step.
  "GIT_FOREIGN_WORKTREE", "GIT_TOO_OLD", "GIT_GUARD_UNREADABLE",
]);
/** The code a plan item's availability carries for a tool whose version is outside the adapter's range. */
const VERSION_CODE = "VERSION_OUT_OF_RANGE";
/**
 * Until every plan item carries that code (core/plan and the adapters set only a localized reason today), the reason
 * is recognised in each language the server writes it in (prepare_incompatible in src/i18n/prepare.<locale>.json), so
 * that an English plan is not read as "tool unavailable" with the install advice.
 */
const VERSION_REASON = /^(Incompatible version|Versão incompatível)\b/i;

/** The tool is installed but its version is outside the adapter's range. */
function isVersionProblem(availability: { code?: unknown; reason?: unknown } | null | undefined): boolean {
  if (typeof availability?.code === "string") return availability.code === VERSION_CODE;
  return typeof availability?.reason === "string" && VERSION_REASON.test(availability.reason);
}

export interface UnavailableItem {
  id: string;
  tool: string;
  capability: string;
  reason: string;
  how: string;
}

/** Where to go to fix an unavailable tool, by what is known about it. */
function howToFix(item: { adapter: string | null; version: boolean }): string {
  if (item.version) return t("vrev_how_version");
  if (item.adapter === "eslint") return t("vrev_how_eslint");
  if (item.adapter === "dependency-cruiser" || item.adapter === "import-linter") return t("vrev_how_architecture_tool");
  return t("vrev_how_tool");
}

/** The items of "vai executar" that cannot run, one per tool instance, with the way to resolve each. */
export function unavailableItems(plan: any): UnavailableItem[] {
  const out: UnavailableItem[] = [];
  for (const item of (plan?.groups?.willRun ?? []) as any[]) {
    if (item.availability?.status === "available") continue;
    const reason = String(item.availability?.reason ?? item.tool);
    const version = isVersionProblem(item.availability);
    out.push({
      id: item.id,
      tool: item.tool,
      capability: (item.capabilities ?? [])[0] ?? "",
      reason,
      how: howToFix({ adapter: item.adapter ?? null, version }),
    });
  }
  return out;
}

/** Blockers for a plan that could not be built (the server refused it with a code). */
function fromBuildError(error: ApiError): Blocker {
  if (TARGET_CODES.has(error.code)) return { code: "TARGET_MISSING", title: t("vrev_blocker_target"), message: error.message, how: error.fix ?? t("vrev_how_target") };
  if (error.code === "CONFIG_INVALID" || error.code === "ROOT_MISSING") return { code: "CONFIG_INVALID", title: t("vrev_blocker_config"), message: error.message, how: error.fix ?? t("vrev_how_config") };
  return { code: error.code, title: t("vrev_blocker_build"), message: error.message, how: error.fix ?? t("vrev_how_build") };
}

const STOP_LABELS: Readonly<Record<string, string>> = {
  PLAN_EMPTY: "empty",
  TEMPLATE_INCOMPATIBLE: "template",
  REQUIREMENT_UNCOVERED: "category",
  ARCHITECTURE_NO_RULES: "architecture",
  CONFIG_INVALID: "config",
  VERSION_OUT_OF_RANGE: "version",
};

function fromPlanStop(blocker: PlanBlocker): Blocker {
  const { code, message, action, items } = blocker;
  const label = TOOLS_DOWNLOAD.has(code) ? "tool_missing" : STOP_LABELS[code] ?? code.toLowerCase();
  const how = code === "TEMPLATE_INCOMPATIBLE"
    ? t("vrev_how_template", { template: items?.[0] ?? "" })
    : tOr(`vrev_how_${label}`, t("vrev_how_build"));
  // Keep the review's existing category label for an uncovered requirement.
  return { code: code === "REQUIREMENT_UNCOVERED" ? "CATEGORY_EMPTY" : code, title: tOr(`vrev_blocker_${label}`, code), message, how, action: action ?? null };
}

export function blockersOf(plan: Pick<PlanBody, "blocked" | "blockers"> | null, error: unknown, unresolvedDrafts: number): Blocker[] {
  const out: Blocker[] = [];
  if (error instanceof ApiError) out.push(fromBuildError(error));
  else if (error) out.push({ code: "BUILD_FAILED", title: t("vrev_blocker_build"), message: t("error_network"), how: t("vrev_how_build") });
  if (plan) out.push(...planStops(plan).map(fromPlanStop));
  if (unresolvedDrafts > 0) {
    out.push({ code: "UNSAVED_DOCUMENT", title: t("vrev_blocker_unsaved"), message: t("vrev_unsaved_message", { count: unresolvedDrafts }), how: t("vrev_how_unsaved") });
  }
  return out;
}
