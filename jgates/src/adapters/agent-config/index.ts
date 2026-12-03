// agent-config adapter: what coding agents may do in the project (ADR-0032). The plan shows the in-process command (the
// enabled rules, the exclusions, the instructionFiles patterns) with the limits of ADR-0033; the run reads it back,
// runs the text-check core on the agent files and turns each hit into a finding of category agent-config. A structured
// file (MCP configuration, Claude, Codex or Zed settings) that does not parse is named as not assessed and leaves the
// stage not interpreted, whichever rules are on.
import type { TextRule } from "../../core/text-checks/index.js";
import { makeTextCheckAdapter } from "../text-check-common/index.js";
import { agentConfigClassifier, STRUCTURED_KINDS } from "./files.js";
import { agentConfigManifest } from "./manifest.js";
import { RULES } from "./rules/index.js";
import { agentConfigSettings, INSTRUCTION_FILE_FLAG, INSTRUCTION_FILES_OPTION } from "./settings.js";

export { agentConfigManifest } from "./manifest.js";
export { agentConfigSettings } from "./settings.js";
export { agentFileKind, agentConfigClassifier } from "./files.js";

/** Makes the core read and parse every structured agent file, so one that does not parse is never passed in silence. */
const STRUCTURE_PROBE: TextRule = {
  id: "structure-probe",
  label: "Structured agent files parse",
  severity: "low",
  appliesTo: Object.keys(STRUCTURED_KINDS),
  evaluate: () => [],
};

export const agentConfigAdapter = makeTextCheckAdapter({
  manifest: agentConfigManifest,
  category: "agent-config",
  rules: RULES,
  internalRules: [STRUCTURE_PROBE],
  option: { key: INSTRUCTION_FILES_OPTION, flag: INSTRUCTION_FILE_FLAG },
  textPrefix: "agent_config",
  settings: agentConfigSettings,
  classifier: agentConfigClassifier,
});
