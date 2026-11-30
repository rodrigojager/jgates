import { cliMessages } from "./cli-messages.js";
import { SemanticGateError } from "./errors.js";
import type { CliOptions, ParsedCli } from "./types.js";

interface OptionSpec {
  name: string;
  key: string;
  kind: "value" | "boolean" | "array";
  negatable?: boolean;
}

const CONFIG_OPTIONS: readonly OptionSpec[] = [
  { name: "scope", key: "scope", kind: "value" },
  { name: "provider", key: "provider", kind: "value" },
  { name: "model", key: "model", kind: "value" },
  { name: "threshold", key: "threshold", kind: "value" },
  { name: "output", key: "output", kind: "value" },
  { name: "base", key: "base", kind: "value" },
  { name: "head", key: "head", kind: "value" },
  { name: "temperature", key: "temperature", kind: "value" },
  { name: "command", key: "command", kind: "value" },
  { name: "connection", key: "connection", kind: "value" },
  { name: "variant", key: "variant", kind: "value" },
  { name: "allow-insecure-http", key: "allowInsecureHttp", kind: "value" },
  { name: "secret-store", key: "secretStore", kind: "value" },
  { name: "headers", key: "headers", kind: "value" },
  { name: "prompts", key: "prompts", kind: "value" },
  { name: "path", key: "paths", kind: "array" },
  { name: "exclude", key: "excludes", kind: "array" },
  { name: "include", key: "includes", kind: "array" },
  { name: "ignore-file", key: "ignoreFiles", kind: "array" },
  { name: "include-untracked", key: "includeUntracked", kind: "boolean", negatable: true },
  { name: "write-reports", key: "writeReports", kind: "boolean", negatable: true },
  { name: "codex-bypass-sandbox", key: "codexBypassSandbox", kind: "boolean", negatable: true },
  { name: "codex-skip-git-repo-check", key: "codexSkipGitRepoCheck", kind: "boolean", negatable: true },
  { name: "codex-sandbox", key: "codexSandbox", kind: "value" },
  { name: "max-context-chars", key: "maxContextChars", kind: "value" },
  { name: "max-file-chars", key: "maxFileChars", kind: "value" },
  { name: "max-file-bytes", key: "maxFileBytes", kind: "value" },
  { name: "max-diff-chars", key: "maxDiffChars", kind: "value" },
  { name: "context-strategy", key: "contextStrategy", kind: "value" },
  { name: "output-dir", key: "outputDir", kind: "value" },
  { name: "timeout-ms", key: "timeoutMs", kind: "value" },
  { name: "base-url", key: "baseUrl", kind: "value" },
  { name: "api-key-env", key: "apiKeyEnv", kind: "value" },
  { name: "api-key-provider", key: "apiKeyProvider", kind: "value" },
  { name: "reasoning-effort", key: "reasoningEffort", kind: "value" },
  { name: "command-args", key: "commandArgs", kind: "value" },
  { name: "model-list-command", key: "modelListCommand", kind: "value" },
  { name: "model-list-args", key: "modelListArgs", kind: "value" },
  { name: "command-prompt-mode", key: "commandPromptMode", kind: "value" },
  { name: "command-output", key: "commandOutput", kind: "value" },
];

const COMMON_OPTIONS: readonly OptionSpec[] = [
  { name: "cwd", key: "cwd", kind: "value" },
  { name: "json", key: "json", kind: "boolean" },
];

const EFFECTIVE_CONFIG_OPTIONS: readonly OptionSpec[] = [
  ...COMMON_OPTIONS,
  ...CONFIG_OPTIONS,
  { name: "ci", key: "ci", kind: "boolean" },
];

const RUN_OPTIONS: readonly OptionSpec[] = [
  { name: "objective-file", key: "objectiveFile", kind: "value" },
  { name: "objective-stdin", key: "objectiveStdin", kind: "boolean" },
  { name: "no-interactive", key: "no-interactive", kind: "boolean" },
];

const TARGET_OPTIONS: readonly OptionSpec[] = [
  { name: "project", key: "project", kind: "boolean" },
  { name: "global", key: "global", kind: "boolean" },
];

const OPTIONS_BY_COMMAND: Record<ParsedCli["command"], readonly OptionSpec[]> = {
  run: [...EFFECTIVE_CONFIG_OPTIONS, ...RUN_OPTIONS],
  status: EFFECTIVE_CONFIG_OPTIONS,
  setup: [...EFFECTIVE_CONFIG_OPTIONS, ...TARGET_OPTIONS],
  init: COMMON_OPTIONS,
  prompts: [
    ...COMMON_OPTIONS,
    { name: "export", key: "export", kind: "value" },
    { name: "force", key: "force", kind: "boolean" },
  ],
  config: [...COMMON_OPTIONS, ...TARGET_OPTIONS],
  auth: [...COMMON_OPTIONS, { name: "key-stdin", key: "keyStdin", kind: "boolean" }],
  models: [
    ...EFFECTIVE_CONFIG_OPTIONS,
    ...TARGET_OPTIONS,
    { name: "verify", key: "verify", kind: "boolean", negatable: true },
  ],
  help: [],
  version: [],
};

function optionNames(option: OptionSpec): string[] {
  const names = option.name === option.key ? [option.name] : [option.name, option.key];
  return option.negatable ? [...names, ...names.map((name) => "no-" + name)] : names;
}

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= right.length; column += 1) {
      const substitution = left[row - 1] === right[column - 1] ? 0 : 1;
      current.push(Math.min(current[column - 1]! + 1, previous[column]! + 1, previous[column - 1]! + substitution));
    }
    previous = current;
  }
  return previous[right.length]!;
}

function closestOption(flag: string, names: string[]): string | undefined {
  let bestDistance = 3;
  let closest: string | undefined;
  for (const name of names) {
    if (Math.abs(flag.length - name.length) >= bestDistance) {
      continue;
    }
    const distance = editDistance(flag, name);
    if (distance < bestDistance) {
      bestDistance = distance;
      closest = name;
    }
  }
  return closest;
}

export function parseCli(argv: string[]): ParsedCli {
  const [rawCommand, ...rest] = argv;
  const command = normalizeCommand(rawCommand);
  const allowedOptions = OPTIONS_BY_COMMAND[command];
  const options: CliOptions = {};
  const positional: string[] = [];

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (!token) {
      continue;
    }
    if (token === "--") {
      positional.push(...rest.slice(index + 1));
      break;
    }
    // Help after a command shows the help, which documents every command, instead of an unknown option.
    if (token === "--help" || token === "-h") {
      return { command: "help", positional: [], options: {} };
    }
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }

    const withoutPrefix = token.slice(2);
    const eqIndex = withoutPrefix.indexOf("=");
    const flag = eqIndex >= 0 ? withoutPrefix.slice(0, eqIndex) : withoutPrefix;
    const explicitValue = eqIndex >= 0 ? withoutPrefix.slice(eqIndex + 1) : undefined;
    const option = allowedOptions.find((candidate) => optionNames(candidate).includes(flag));
    if (!option) {
      const messages = cliMessages();
      const suggestion = closestOption(flag, allowedOptions.flatMap(optionNames));
      const message = messages.unknownOption(flag, command);
      throw new SemanticGateError(suggestion ? message + " " + messages.optionSuggestion(suggestion) : message, "usage");
    }

    const { key, kind } = option;
    if (kind === "boolean") {
      options[key] = flag.startsWith("no-") ? false : explicitValue === undefined ? true : parseScalar(explicitValue);
      continue;
    }

    const value = explicitValue ?? rest[index + 1];
    if (value === undefined || (explicitValue === undefined && value.startsWith("--"))) {
      throw new SemanticGateError(cliMessages().missingOptionValue(flag), "usage");
    }
    if (explicitValue === undefined) {
      index += 1;
    }

    // The config-key spellings accept a whole list, while the singular flags append one item.
    if (kind === "array" && flag === option.name) {
      const existing = options[key];
      options[key] = [...(Array.isArray(existing) ? existing : []), value];
    } else {
      options[key] = parseScalar(value);
    }
  }

  if (command === "config" || command === "auth" || command === "models") {
    const [subcommand, ...remaining] = positional;
    if (!subcommand) {
      throw new SemanticGateError(`Missing ${command} subcommand.`, "usage");
    }
    return { command, subcommand, positional: remaining, options };
  }

  return { command, positional, options };
}

function normalizeCommand(rawCommand: string | undefined): ParsedCli["command"] {
  if (!rawCommand || rawCommand === "help" || rawCommand === "--help" || rawCommand === "-h") {
    return "help";
  }
  if (rawCommand === "--version" || rawCommand === "-v" || rawCommand === "version") {
    return "version";
  }
  if (
    rawCommand === "run" ||
    rawCommand === "init" ||
    rawCommand === "config" ||
    rawCommand === "setup" ||
    rawCommand === "status" ||
    rawCommand === "prompts"
  ) {
    return rawCommand;
  }
  if (rawCommand === "auth" || rawCommand === "models") {
    return rawCommand;
  }
  throw new SemanticGateError(`Unknown command: ${rawCommand}`, "usage");
}

export function parseScalar(value: string): unknown {
  const trimmed = value.trim();
  if (trimmed === "true") {
    return true;
  }
  if (trimmed === "false") {
    return false;
  }
  if (trimmed === "null") {
    return null;
  }
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }
  if (
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}"))
  ) {
    return JSON.parse(trimmed);
  }
  return value;
}
