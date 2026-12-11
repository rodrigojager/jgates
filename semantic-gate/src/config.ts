import os from "node:os";
import path from "node:path";
import type { SemanticGateConfig } from "./types.js";

export const defaultConfig: SemanticGateConfig = {
  timeoutMs: 300_000,
};

/** The user's configuration folder: where the key store lives (JGates keeps the provider preferences next to it). */
export function globalConfigDir(): string {
  if (process.env.SEMANTIC_GATE_HOME) {
    return process.env.SEMANTIC_GATE_HOME;
  }
  if (process.platform === "win32" && process.env.APPDATA) {
    return path.join(process.env.APPDATA, "semantic-gate");
  }
  const configHome = process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config");
  return path.join(configHome, "semantic-gate");
}

export function globalSecretsPath(): string {
  return path.join(globalConfigDir(), "secrets.json");
}

// ---- the providers and the rules of a connection --------------------------------------------------------------------------
//
// JGates keeps the user's provider preferences and named connections (jgates/src/core/providers) and hands the fields
// in effect to a call. The table and the rules below are the same as there; a test compares the two. A connection is
// of type openai-compatible; its key is the variable named by apiKeyEnv (default <NAME>_API_KEY), read from the
// environment or the key store.

export type PreferenceField = "baseUrl" | "model" | "apiKeyEnv";

/** A provider of the package: its id, the other names it answers to, its defaults and the fields a preference may set. */
export interface ProviderDefaults {
  id: string;
  aliases: readonly string[];
  kind: "http" | "cli";
  baseUrl: string | null;
  apiKeyEnv: string | null;
  fields: readonly PreferenceField[];
}

export const PROVIDER_DEFAULTS: readonly ProviderDefaults[] = [
  { id: "anthropic", aliases: ["claude", "claude-api"], kind: "http", baseUrl: "https://api.anthropic.com", apiKeyEnv: "ANTHROPIC_API_KEY", fields: ["baseUrl", "model", "apiKeyEnv"] },
  { id: "openai", aliases: [], kind: "http", baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", fields: ["baseUrl", "model", "apiKeyEnv"] },
  { id: "openai-compatible", aliases: [], kind: "http", baseUrl: null, apiKeyEnv: "SEMANTIC_GATE_API_KEY", fields: ["baseUrl", "model", "apiKeyEnv"] },
  { id: "opencode-api", aliases: [], kind: "http", baseUrl: "https://opencode.ai/inference/openai/v1", apiKeyEnv: "OPENCODE_API_KEY", fields: ["baseUrl", "model", "apiKeyEnv"] },
  { id: "openrouter", aliases: [], kind: "http", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", fields: ["baseUrl", "model", "apiKeyEnv"] },
  { id: "antigravity-cli", aliases: [], kind: "cli", baseUrl: null, apiKeyEnv: null, fields: ["model"] },
  { id: "claude-code", aliases: [], kind: "cli", baseUrl: null, apiKeyEnv: null, fields: ["model"] },
  { id: "codex-cli", aliases: [], kind: "cli", baseUrl: null, apiKeyEnv: null, fields: ["model"] },
  { id: "opencode", aliases: [], kind: "cli", baseUrl: null, apiKeyEnv: null, fields: ["model"] },
];

/** Every name the package already gives a meaning to: a connection never takes one of them. */
export const RESERVED_PROVIDER_NAMES: readonly string[] = [
  ...PROVIDER_DEFAULTS.flatMap((p) => [p.id, ...p.aliases]),
  "mock",
].sort();

/** true for localhost, *.localhost, 127.0.0.0/8 and ::1. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host.endsWith(".localhost") || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host === "::1";
}

/**
 * Why a base URL is refused, or undefined when it is accepted: http or https only, no user or password in it, no query
 * or fragment, and plain http only for loopback unless the user confirmed it (the key would travel in clear text).
 */
export function baseUrlProblem(value: unknown, allowInsecureHttp: boolean): string | undefined {
  if (typeof value !== "string" || value.trim() === "") {
    return "INVALID_URL";
  }
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return "INVALID_URL";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "URL_SCHEME";
  }
  if (url.username || url.password) {
    return "URL_CREDENTIALS";
  }
  if (url.search || url.hash) {
    return "URL_QUERY";
  }
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname) && !allowInsecureHttp) {
    return "INSECURE_HTTP";
  }
  return undefined;
}

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const RESERVED_HEADERS = new Set(["connection", "content-length", "content-type", "host", "transfer-encoding"]);

/** A header name that carries a credential: authorization, cookies, and the *-key, *-token, *-secret families. */
export function isCredentialHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === "authorization" ||
    lower === "proxy-authorization" ||
    lower === "cookie" ||
    /(^|[-_.])(key|token|secret|password|passwd|credential|credentials|auth|session)$/.test(lower) ||
    /api[-_]?key|secret|password|token|credential/.test(lower)
  );
}

/** Why an extra header is refused, or undefined when it is accepted. */
export function headerProblem(name: string, value: unknown): string | undefined {
  if (!HEADER_NAME.test(name)) {
    return "INVALID_HEADER_NAME";
  }
  if (isCredentialHeader(name)) {
    return "CREDENTIAL_HEADER";
  }
  if (RESERVED_HEADERS.has(name.toLowerCase())) {
    return "RESERVED_HEADER";
  }
  if (typeof value !== "string" || value.length > 1024 || /[\u0000-\u001f\u007f]/.test(value)) {
    return "INVALID_HEADER_VALUE";
  }
  if (/^(bearer|basic|token)\s/i.test(value.trim())) {
    return "CREDENTIAL_HEADER";
  }
  return undefined;
}
