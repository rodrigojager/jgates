import type { AdapterManifest } from "../../core/catalog/index.js";
import { RULE_IDS } from "./rules/env.js";

/**
 * Environment files as a core adapter (Security domain, capability secrets; ADR-0032): a secret behind a public build
 * prefix, a real value in an example env file, a committed env file and an ignore file that does not cover env files.
 * Rules ported from safe-anything v1.2.0 (MIT). It judges names and context, never the shape of a key, and never lets a
 * value out; it reads the project's files in-process within the limits of ADR-0033, runs nothing and uses no network.
 */
export const envFilesManifest: AdapterManifest = {
  schemaVersion: 1,
  id: "env-files",
  displayName: "Environment files (.env)",
  adapterVersion: "0.1.0",
  apiRange: ">=0.3.0 <1.0.0",
  toolName: "jgates-env-files",
  toolVersionRange: "*",
  runtimes: ["native"],
  platforms: ["linux", "darwin", "win32"],
  cpuArchitectures: ["x64", "arm64"],
  categories: ["security"],
  capabilities: ["secrets"],
  granularity: ["workspace"],
  minimumContext: ["workspace"],
  configFiles: [
    {
      format: "yaml",
      discovery: "no tool file; the publicPrefixes setting lives in the instance of .jgates/tools.yml",
      precedence: "the instance setting adds to the default public prefixes, never replaces them",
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
  selectableRules: [...RULE_IDS],
  limitations: [
    "judges variable names and context, never the shape of a key (the secret scanners judge that)",
    "files over 2 MiB and lines over 64 KiB leave the check incomplete",
  ],
  stackSupport: [
    {
      capability: "secrets",
      stack: "any",
      state: "validated",
      prerequisites: ["none: shipped with JGates"],
      limitations: ["judges variable names and context in env files and front-end code, never the shape of a key"],
    },
  ],
  distribution: {
    mode: "shipped",
    spdx: "MIT",
    notices: ["LICENSE", "THIRD_PARTY_NOTICES.md"],
  },
};
