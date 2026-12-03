// The settings of an agent-config instance: `instructionFiles`, extra path patterns read as agent instruction files (on
// top of the agents' own files, never replacing them). A malformed value blocks the plan with the reason.
import type { ExternalPlanInput } from "../../core/plan/adapters.js";
import { readListSetting, type ListSetting } from "../text-check-common/index.js";

export const INSTRUCTION_FILES_OPTION = "instructionFiles";
/** The flag that carries each pattern in the command the plan shows. */
export const INSTRUCTION_FILE_FLAG = "--instruction-file";

export function agentConfigSettings(input: Pick<ExternalPlanInput, "config" | "tool">): ListSetting {
  return readListSetting(input, INSTRUCTION_FILES_OPTION);
}
