// The settings of an env-files instance: `publicPrefixes`, extra build prefixes that publish a variable to the browser or
// the app bundle (on top of NEXT_PUBLIC_, VITE_, EXPO_PUBLIC_ and the other defaults). A malformed value blocks the plan
// with the reason.
import type { ExternalPlanInput } from "../../core/plan/adapters.js";
import { readListSetting, type ListSetting } from "../text-check-common/index.js";

export const PUBLIC_PREFIXES_OPTION = "publicPrefixes";
/** The flag that carries each prefix in the command the plan shows. */
export const PUBLIC_PREFIX_FLAG = "--public-prefix";

export function envFilesSettings(input: Pick<ExternalPlanInput, "config" | "tool">): ListSetting {
  return readListSetting(input, PUBLIC_PREFIXES_OPTION);
}
