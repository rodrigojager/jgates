// Reading the user's key store: one file per user, outside every project (globalSecretsPath(): SEMANTIC_GATE_HOME,
// %APPDATA%\semantic-gate or $XDG_CONFIG_HOME/semantic-gate; folder 0700, file 0600), indexed by the name of the
// environment variable that holds the key (OPENROUTER_API_KEY, ANTHROPIC_API_KEY, a name of the user's own).
// JGates writes the file (jgates/src/core/secrets, `jgates secrets`); this package only reads it, in this format:
//
//   { "schemaVersion": 2, "secrets": { "<NAME>": { "value": "...", "updatedAt": "<ISO date>" } } }
//
// The first format was a flat map by provider ({ "openrouter": "..." }); those entries are still read, under the name
// of the provider's key variable.
// Precedence: the environment variable always wins over the store. No message ever carries a value.
import fs from "node:fs";
import { globalSecretsPath } from "./config.js";
import { SemanticGateError } from "./errors.js";

export const SECRET_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

// ---- names ---------------------------------------------------------------------------------------------------------------

export function isValidSecretName(name: string): boolean {
  return SECRET_NAME_PATTERN.test(name);
}

/** The name a provider's key has in the store: its default variable, or <PROVIDER>_API_KEY for any other provider. */
export function secretNameForProvider(provider: string): string {
  const known = defaultApiKeyEnv(provider);
  if (known) {
    return known;
  }
  const derived = `${normalizeProviderKey(provider).toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;
  return /^[0-9]/.test(derived) ? `_${derived}` : derived;
}

// ---- the file ------------------------------------------------------------------------------------------------------------

function readStore(filePath = globalSecretsPath()): Map<string, string> {
  const entries = new Map<string, string>();
  if (!fs.existsSync(filePath)) {
    return entries;
  }
  let parsed: unknown;
  try {
    const text = fs.readFileSync(filePath, "utf8");
    parsed = text.trim() ? JSON.parse(text) : {};
  } catch (error) {
    throw new SemanticGateError(
      `The key store ${filePath} cannot be read (${error instanceof Error ? error.message.split("\n")[0] : String(error)}).`,
      "usage",
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SemanticGateError(`The key store ${filePath} must hold a JSON object.`, "usage");
  }
  const record = parsed as Record<string, unknown>;
  // First format: { "<provider>": "<value>" }. Read under the provider's key name; the new entries win on a clash.
  for (const [key, value] of Object.entries(record)) {
    if (typeof value !== "string" || !value) {
      continue;
    }
    entries.set(isValidSecretName(key) ? key : secretNameForProvider(key), value);
  }
  const secrets = record.secrets;
  if (secrets && typeof secrets === "object" && !Array.isArray(secrets)) {
    for (const [name, raw] of Object.entries(secrets as Record<string, unknown>)) {
      if (!isValidSecretName(name) || !raw || typeof raw !== "object" || Array.isArray(raw)) {
        continue;
      }
      const entry = raw as Record<string, unknown>;
      if (typeof entry.value !== "string" || !entry.value) {
        continue;
      }
      entries.set(name, entry.value);
    }
  }
  return entries;
}

// ---- reading -------------------------------------------------------------------------------------------------------------

export interface ResolvedApiKey {
  value: string;
  source: "env" | "stored";
  /** The variable (or store name) the value came from. */
  name: string;
}

/**
 * The key of a provider: the environment first (the declared name, the provider's default name, its alternates), then
 * the store under the same names unless `store` is false (a run that must use only the environment).
 */
export function resolveApiKeySource(options: {
  provider: string;
  envName?: string;
  env?: NodeJS.ProcessEnv;
  store?: boolean;
}): ResolvedApiKey | undefined {
  const env = options.env ?? process.env;
  const keyProvider = normalizeProviderKey(options.provider);
  const defaultEnv = defaultApiKeyEnv(keyProvider);
  const envNames = uniqueStrings(
    [options.envName, defaultEnv, ...alternateApiKeyEnvs(keyProvider)].filter((name): name is string => Boolean(name)),
  );
  for (const name of envNames) {
    const value = env[name];
    if (value) {
      return { value, source: "env", name };
    }
  }
  if (options.store === false) {
    return undefined;
  }
  const storeNames = uniqueStrings(
    [options.envName, secretNameForProvider(keyProvider), ...alternateApiKeyEnvs(keyProvider)].filter(
      (name): name is string => Boolean(name) && isValidSecretName(name as string),
    ),
  );
  const store = readStore();
  for (const name of storeNames) {
    const value = store.get(name);
    if (value) {
      return { value, source: "stored", name };
    }
  }
  return undefined;
}

export function resolveApiKey(options: {
  provider: string;
  envName?: string;
  env?: NodeJS.ProcessEnv;
  store?: boolean;
}): string | undefined {
  return resolveApiKeySource(options)?.value;
}

export function defaultApiKeyEnv(provider: string): string | undefined {
  switch (normalizeProviderKey(provider)) {
    case "openrouter":
      return "OPENROUTER_API_KEY";
    case "openai":
      return "OPENAI_API_KEY";
    case "anthropic":
      return "ANTHROPIC_API_KEY";
    case "openai-compatible":
      return "SEMANTIC_GATE_API_KEY";
    case "opencode-api":
      return "OPENCODE_API_KEY";
    default:
      return undefined;
  }
}

export function alternateApiKeyEnvs(provider: string): string[] {
  return normalizeProviderKey(provider) === "anthropic" ? ["CLAUDE_API_KEY"] : [];
}

export function normalizeProviderKey(provider: string): string {
  const normalized = provider.trim().toLowerCase();
  return normalized === "claude" || normalized === "claude-api" ? "anthropic" : normalized;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}
