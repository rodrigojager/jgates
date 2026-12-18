// The settings of the AI review (jgates.yml > extensions.semantic-gate) and the provider package behind it. The review
// itself is the tool-enabled investigation of an independent Semantic run (core/semantic, core/semantic-executor):
// nothing here calls a model. It is off unless the project declares a provider; `jgates init` writes none.
// What a review reads is filtered (sensitive files, excludes, include) and masked on every read (mask.ts, masking.ts):
// secrets always, the PII entities and the project's patterns as configured. The providers come from the
// semantic-gate package, loaded on demand.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { parseInclude, parseMasking, type MaskingSettings } from "./masking.js";
import { baseUrlProblem, knownProvider, resolveProviderSettings, type ProviderResolution } from "../../core/providers/index.js";
import { savedRunOptions } from "../../core/semantic/run-options.js";
import { contributorSettings } from "../../core/semantic-contributor/settings.js";
import { modeOf } from "../../core/policy/mode.js";

export const EXTENSION_KEY = "semantic-gate";
export const ROOT_CONFIG = "jgates.yml";

/** What the project declared under extensions.semantic-gate (credentials are never here: only the env var name). */
export interface SemanticSettings {
  provider: string;
  model: string | null;
  reasoningEffort: string | null;
  variant: string | null;
  excludes: string[];
  /** Allow list: when not empty, only these paths go to the provider (excludes and secret files still leave). */
  include: string[];
  masking: MaskingSettings;
  /** Limit of each call to the provider, in seconds. */
  timeoutSeconds: number;
  /** Largest number of provider calls of one review, when the run asks for no other budget. */
  maxCalls: number;
  baseUrl: string | null;
  /** The project's explicit confirmation that a plain http baseUrl that is not loopback is accepted. */
  allowInsecureHttp: boolean;
  apiKeyEnv: string | null;
  /** The executable of an agent CLI provider, instead of the CLI's own command name. */
  command: string | null;
  /** Cost per call when the project knows it (currency units); null when not informed. */
  costPerCall: number | null;
  /** The project's defaults of the saved run options (defaults.<id>), by option ID; only valid values. */
  defaults: Record<string, string>;
}

export interface SemanticState {
  /** off: nothing configured (the default); configured: a provider is set; invalid: the block has problems. */
  state: "off" | "configured" | "invalid";
  /** Whether the project explicitly switched AI review off. */
  disabled: boolean;
  provider: string | null;
  model: string | null;
  settings: SemanticSettings | null;
  /**
   * The provider fields in effect (baseUrl, model, apiKeyEnv), each with its origin: the project, the user's
   * preferences (a provider's preference or a named connection), or the provider's default. null when off.
   */
  effective: ProviderResolution | null;
  problems: string[];
  /** Set when the settings come from the person's preferences of a Contributor review, not from the project. */
  source?: "contributor-preferences";
}

const isRec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
export const MODEL_OPTION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const REASONING_PROVIDERS = new Set(["codex-cli", "claude-code", "anthropic", "openai", "openai-compatible", "openrouter"]);
const KNOWN = new Set(["enabled", "provider", "model", "reasoningEffort", "variant", "excludes", "include", "masking", "timeoutSeconds", "maxCalls", "baseUrl", "allowInsecureHttp", "apiKeyEnv", "command", "costPerCall", "defaults"]);

/**
 * The project's defaults of the saved run options (`defaults.<id>`, core/semantic/run-options.ts): an option that is not
 * saved, an unknown option or a value the option does not have is a problem of the block, never ignored.
 */
function parseRunDefaults(raw: unknown, prefix: string, problems: string[]): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (!isRec(raw)) {
    problems.push(`${prefix}.defaults must be a mapping`);
    return {};
  }
  const out: Record<string, string> = {};
  for (const [id, value] of Object.entries(raw)) {
    const spec = savedRunOptions().find((o) => o.id === id);
    if (!spec) problems.push(`${prefix}.defaults.${id} is not a run option a project keeps a default of`);
    else if (typeof value !== "string" || !spec.values.includes(value)) problems.push(`${prefix}.defaults.${id} must be one of ${spec.values.join(", ")}`);
    else out[id] = value;
  }
  return out;
}

/**
 * Reads the block of the workspace. Missing file, missing block or no provider means off. `configDir` is where
 * jgates.yml and .jgates/pii.yml are read from when it is not the workspace (a CI policy, in governed mode).
 * The provider fields the project leaves out come from the user's preferences (core/providers), unless
 * `preferences` is false or the process blocked them (jgates ci), then from the provider's default.
 */
export function readSemanticState(
  workspacePath: string,
  options: { configDir?: string; env?: NodeJS.ProcessEnv; preferences?: boolean; assessment?: string } = {},
): SemanticState {
  const configDir = options.configDir ?? workspacePath;
  const off: SemanticState = { state: "off", disabled: false, provider: null, model: null, settings: null, effective: null, problems: [] };
  let block: unknown;
  try {
    const doc = parseYaml(fs.readFileSync(path.join(configDir, ROOT_CONFIG), "utf8")) as unknown;
    block = isRec(doc) && isRec(doc.extensions) ? doc.extensions[EXTENSION_KEY] : undefined;
  } catch {
    block = undefined;
  }
  if (block === undefined || block === null) {
    // A Contributor review of a workspace without AI-review settings takes them from the person's own preferences. A
    // governed use (a policy folder apart from the workspace, or JGATES_POLICY_DIR in the environment) keeps its policy:
    // the preferences never stand in for it.
    const env = options.env ?? process.env;
    const governed = path.resolve(configDir) !== path.resolve(workspacePath) || modeOf(env).mode === "governed";
    if (options.assessment === "contributor" && !governed) return contributorSettings(env, { preferences: options.preferences !== false });
    return off;
  }
  return semanticStateOfBlock(block, { configDir, env: options.env ?? process.env, preferences: options.preferences !== false, prefix: `extensions.${EXTENSION_KEY}` });
}

/**
 * The state of one AI-review block: the project's (extensions.semantic-gate) or one built from the person's
 * preferences (core/semantic-contributor/settings.ts). Every check is the same, and each problem names `prefix`.
 */
export function semanticStateOfBlock(block: unknown, options: { configDir: string; env: NodeJS.ProcessEnv; preferences: boolean; prefix: string }): SemanticState {
  const { configDir, prefix } = options;
  const off: SemanticState = { state: "off", disabled: false, provider: null, model: null, settings: null, effective: null, problems: [] };
  if (!isRec(block)) return { ...off, state: "invalid", problems: [`${prefix} must be a mapping`] };
  const problems: string[] = [];
  for (const key of Object.keys(block)) if (!KNOWN.has(key)) problems.push(`${prefix}.${key} is not a known option`);
  const num = (key: string, fallback: number, min: number): number => {
    const v = block[key];
    if (v === undefined) return fallback;
    if (typeof v !== "number" || !Number.isFinite(v) || v < min) {
      problems.push(`${prefix}.${key} must be a number >= ${min}`);
      return fallback;
    }
    return v;
  };
  const include = parseInclude(block.include, prefix, problems);
  const masking = parseMasking(block.masking, prefix, configDir, problems);
  const defaults = parseRunDefaults(block.defaults, prefix, problems);
  const provider = typeof block.provider === "string" && block.provider.trim() !== "" ? block.provider.trim() : null;
  const disabled = block.enabled === false;
  if (disabled || provider === null) return { ...off, disabled, problems, state: problems.length > 0 ? "invalid" : "off" };
  const cost = block.costPerCall;
  const modelOption = (key: "reasoningEffort" | "variant"): string | null => {
    const value = block[key];
    if (value == null) return null;
    if (typeof value === "string" && MODEL_OPTION.test(value)) return value;
    problems.push(`${prefix}.${key} must be a model option identifier`);
    return null;
  };
  const settings: SemanticSettings = {
    provider,
    model: typeof block.model === "string" && block.model !== "" ? block.model : null,
    reasoningEffort: modelOption("reasoningEffort"),
    variant: modelOption("variant"),
    excludes: strings(block.excludes),
    include,
    masking,
    timeoutSeconds: num("timeoutSeconds", 120, 1),
    maxCalls: num("maxCalls", 4, 1),
    baseUrl: typeof block.baseUrl === "string" && block.baseUrl.trim() !== "" ? block.baseUrl.trim() : null,
    allowInsecureHttp: block.allowInsecureHttp === true,
    apiKeyEnv: typeof block.apiKeyEnv === "string" ? block.apiKeyEnv : null,
    command: typeof block.command === "string" ? block.command : null,
    costPerCall: typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null,
    defaults,
  };
  if (settings.baseUrl !== null) {
    const problem = baseUrlProblem(settings.baseUrl, settings.allowInsecureHttp);
    if (problem) problems.push(`${prefix}.baseUrl is refused (${problem}): ${BASE_URL_RULE}`);
  }
  const effective = resolveProviderSettings(
    provider,
    { baseUrl: settings.baseUrl, model: settings.model, apiKeyEnv: settings.apiKeyEnv },
    { env: options.env, ...(options.preferences === false ? { preferences: false } : {}) },
  );
  if (effective.kind === "unknown") {
    problems.push(
      `${prefix}.provider ${provider} is neither a provider of the semantic gate nor a connection of the user's preferences${effective.preferences === "ignored" ? " (the user's preferences are not used here: jgates ci uses only the project and the environment)" : " (jgates providers add <name> creates one)"}`,
    );
  }
  const known = knownProvider(provider);
  const providerId = known?.id ?? provider;
  if (settings.reasoningEffort && effective.kind !== "connection" && !REASONING_PROVIDERS.has(providerId)) {
    problems.push(`${prefix}.reasoningEffort is unavailable for this provider`);
  }
  if (settings.variant && (providerId !== "opencode" || !effective.model.value)) {
    problems.push(`${prefix}.variant requires an OpenCode model`);
  }
  return { state: problems.length > 0 ? "invalid" : "configured", disabled, provider, model: effective.model.value, settings, effective, problems };
}

const BASE_URL_RULE = "http or https only, no user, password, query or fragment in it, and plain http only for loopback unless allowInsecureHttp: true confirms it (the key would travel in clear text)";

// ---- the semantic-gate package (loaded on demand) ----------------------------------------------------------------------

function distCandidates(env: NodeJS.ProcessEnv): string[] {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return [env.JGATES_SEMANTIC_GATE_DIST, path.resolve(here, "..", "..", "..", "..", "semantic-gate", "dist"), path.resolve(here, "..", "..", "..", "node_modules", "semantic-gate", "dist")].filter((p): p is string => !!p);
}

/** The model listing of the semantic-gate package (jgates secrets test): lists the models with the key, no token spent. */
export interface ModelLister {
  defaultConfig: Record<string, unknown>;
  listProviderModels(config: Record<string, unknown>): Promise<Array<{ id: string; reasoningEfforts?: string[] }>>;
}

export async function loadModelLister(env: NodeJS.ProcessEnv = process.env): Promise<ModelLister> {
  for (const dir of distCandidates(env)) {
    if (!fs.existsSync(path.join(dir, "providers.js"))) continue;
    const load = (name: string): Promise<any> => import(pathToFileURL(path.join(dir, name)).href);
    const [config, providers] = await Promise.all([load("config.js"), load("providers.js")]);
    return { defaultConfig: config.defaultConfig, listProviderModels: providers.listProviderModels };
  }
  throw new Error("the semantic-gate package is not built (semantic-gate/dist)");
}

/**
 * Progress of one review, for the run that reports it (a Semantic run turns it into events): the scope is prepared,
 * then the review calls the provider.
 */
export type SemanticProgress = (phase: "context" | "review", status: "started" | "finished" | "call", data: Record<string, unknown>) => void;

/** Whether the semantic-gate package is built where the loaders look for it (nothing is imported). */
export function semanticPackageAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return distCandidates(env).some((dir) => fs.existsSync(path.join(dir, "providers.js")));
}
