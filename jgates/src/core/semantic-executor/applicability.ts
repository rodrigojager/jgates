import { translator } from "../../i18n/index.js";
import type { InvestigationBackendKind } from "../providers/index.js";
import type { InvestigationModule, ModuleApplicability, ModuleApplicabilityInput } from "./types.js";

export type UnmetKind = "method-input" | "focus" | "backend";
export const UNMET_PRECEDENCE: readonly UnmetKind[] = ["method-input", "focus", "backend"];

export interface UnmetPrerequisite {
  kind: UnmetKind;
  code: string;
  missing: string;
  reason: string;
}

/** A null focus delegates subject selection to the method's stages. */
export function decideApplicability(module: InvestigationModule, input: ModuleApplicabilityInput, backend: InvestigationBackendKind | null): {
  applicable: boolean;
  unmet: UnmetPrerequisite[];
  inputs?: Record<string, unknown>;
  record?: Record<string, unknown>;
  subjectsInFocus: string[] | null;
} {
  const t = translator("semantic");
  const unmet: UnmetPrerequisite[] = [];
  let answer: ModuleApplicability;
  try {
    answer = module.applicability?.(input) ?? { applicable: true };
  } catch (error) {
    answer = { applicable: false, code: "APPLICABILITY_CHECK_FAILED", missing: "applicability", reason: t("semantic_applicability_check_failed", { detail: String(error).slice(0, 300) }) };
  }
  if (!answer.applicable) {
    const { code, missing, reason } = answer;
    unmet.push({ kind: "method-input", code, missing, reason });
  }

  const inFocus = module.inFocus;
  const subjectsInFocus = inFocus ? input.scope.toExamine.filter((path) => {
    try {
      return inFocus({ path, readFile: () => input.readFile(path) }) !== false;
    } catch {
      return true;
    }
  }) : module.focus ? null : input.scope.toExamine;
  if (inFocus && input.scope.toExamine.length > 0 && subjectsInFocus?.length === 0) {
    unmet.push({ kind: "focus", code: "METHOD_NO_SUBJECT_IN_FOCUS", missing: "subject in method focus", reason: t("semantic_applicability_no_subject") });
  }
  if (!backend && !module.contextReviewFallback) {
    unmet.push({ kind: "backend", code: "NO_TOOL_BACKEND", missing: "tool-enabled backend", reason: t("semantic_applicability_no_backend") });
  }
  unmet.sort((a, b) => UNMET_PRECEDENCE.indexOf(a.kind) - UNMET_PRECEDENCE.indexOf(b.kind));
  return {
    applicable: unmet.length === 0,
    unmet,
    ...(answer.applicable ? { inputs: answer.inputs, record: answer.record } : {}),
    subjectsInFocus,
  };
}
