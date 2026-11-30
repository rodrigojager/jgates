import { CORE_CAPABILITIES } from "../catalog/index.js";
import { translator } from "../../i18n/index.js";

export function creditOf(category: string | null, evidenceKind: string): { credited: boolean; need: "json" | "json-or-runner" | null } {
  if (category === "security" || category === "architecture") {
    const credited = evidenceKind === "json-file" || evidenceKind === "sarif";
    return { credited, need: credited ? null : "json" };
  }
  if (category === "tests") {
    const credited = evidenceKind === "json-file" || evidenceKind === "test-runner" || evidenceKind === "junit";
    return { credited, need: credited ? null : "json-or-runner" };
  }
  return { credited: true, need: null };
}

/** Assess the declared contract. A run still has to produce and interpret the evidence. */
export function capabilityCredit(capability: string, evidenceKind: string) {
  const category = CORE_CAPABILITIES.find((entry) => entry.id === capability)?.category ?? null;
  const { credited, need } = creditOf(category, evidenceKind);
  const t = translator("generic-command");
  const reason = need === null ? null : t("generic_unproven_category", {
    capability,
    category: category ?? "-",
    need: t(need === "json" ? "generic_need_json" : "generic_need_json_or_runner"),
  });
  return { capability, credited, reason };
}
