import type { AdapterManifest } from "../../core/catalog/index.js";
import { RULE_IDS as PATTERN_RULE_IDS } from "./rules/pattern.js";
import { RULE_IDS as STRUCTURED_RULE_IDS } from "./rules/structured.js";

/**
 * Agent configuration as a core adapter (Security domain, capability agent-config; ADR-0032): what coding agents may do
 * in the project, read from their MCP server lists, settings, hooks, skills, commands and instruction files. Rules
 * ported from safe-anything v1.2.0 (MIT). It reads the project's files in-process within the limits of ADR-0033, never
 * the person's own agent configuration, runs nothing and uses no network; a file it cannot read leaves the check
 * incomplete with the file named.
 */
export const agentConfigManifest: AdapterManifest = {
  schemaVersion: 1,
  id: "agent-config",
  displayName: "Agent configuration (MCP, permissions, hooks, skills, instructions)",
  adapterVersion: "0.1.0",
  apiRange: ">=0.3.0 <1.0.0",
  toolName: "jgates-agent-config",
  toolVersionRange: "*",
  runtimes: ["native"],
  platforms: ["linux", "darwin", "win32"],
  cpuArchitectures: ["x64", "arm64"],
  categories: ["security"],
  capabilities: ["agent-config"],
  granularity: ["workspace"],
  minimumContext: ["workspace"],
  configFiles: [
    {
      format: "yaml",
      discovery: "no tool file; the instructionFiles setting lives in the instance of .jgates/tools.yml",
      precedence: "the instance setting adds to the agents' own files, never replaces them",
    },
  ],
  editing: { implemented: ["text"], tested: [] },
  exitCodes: {
    codes: [{ code: 0, meaning: "in-process analysis finished (findings and files not assessed are in the result)" }],
    reportRequired: false,
  },
  effects: {
    readsCode: true,
    writesOutputs: true,
    mayChangeCode: false,
    executesProjectCode: false,
    usesNetwork: false,
    needsService: false,
    usesAi: false,
    needsLicense: false,
    // Reads the synchronized copy of the project only: its step may run beside others (ADR-0023).
    onlyReadsProject: true,
  },
  redirection: { flags: [], unavoidableWorkspaceWrites: [] },
  toggles: { togglable: [], perRunByFlag: false },
  relativeCost: "low",
  origin: "builtin",
  license: "MIT",
  kind: "tool",
  selectableRules: [...PATTERN_RULE_IDS, ...STRUCTURED_RULE_IDS],
  limitations: [
    "reads the agent files of the project only, never the person's own agent configuration",
    "files over 2 MiB, lines over 64 KiB, nesting deeper than 64 levels and configurations that do not parse leave the check incomplete",
  ],
  stackSupport: [
    {
      capability: "agent-config",
      stack: "any",
      state: "validated",
      prerequisites: ["none: shipped with JGates"],
      limitations: ["reads the project's agent files only, never the person's own agent configuration"],
    },
  ],
  distribution: {
    mode: "shipped",
    spdx: "MIT",
    notices: ["LICENSE", "THIRD_PARTY_NOTICES.md"],
  },
};
