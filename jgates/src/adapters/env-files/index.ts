// env-files adapter: the project's environment files (ADR-0032). The plan shows the in-process command (the enabled
// rules, the exclusions, the publicPrefixes entries) with the limits of ADR-0033; the run reads it back, runs the
// text-check core on the env files, the root ignore file and the code that reads public variables, and turns each hit
// into a finding of category secrets that names the variable, never its value.
import { makeTextCheckAdapter } from "../text-check-common/index.js";
import { envFilesClassifier } from "./files.js";
import { envFilesManifest } from "./manifest.js";
import { RULES } from "./rules/index.js";
import { envFilesSettings, PUBLIC_PREFIX_FLAG, PUBLIC_PREFIXES_OPTION } from "./settings.js";

export { envFilesManifest } from "./manifest.js";
export { envFilesSettings } from "./settings.js";
export { envFileKind, envFilesClassifier } from "./files.js";

export const envFilesAdapter = makeTextCheckAdapter({
  manifest: envFilesManifest,
  category: "secrets",
  rules: RULES,
  option: { key: PUBLIC_PREFIXES_OPTION, flag: PUBLIC_PREFIX_FLAG },
  textPrefix: "env_files",
  settings: envFilesSettings,
  classifier: () => envFilesClassifier(),
});
