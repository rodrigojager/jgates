// The AI-review settings of a Contributor review in a repository that has none of its own: the provider, the model and
// the limits the person keeps in their preferences (config.json > contributor, next to the provider preferences of
// core/providers), set on the Providers and keys screen or with `jgates providers contributor`. They apply only when
// the workspace has no extensions.semantic-gate block and the assessment is Contributor (readSemanticState): a project
// with its own AI-review settings keeps them, and a governed use keeps its policy. Nothing is written to the repository.
//
//   "contributor": { "provider": "<provider or connection>", "model"?, "reasoningEffort"?, "timeoutSeconds"?, "maxCalls"? }
//
// The entry goes through the same checks as a project's block (semanticStateOfBlock), so a provider, a model or a
// limit means the same wherever it is set.
import path from "node:path";
import { semanticStateOfBlock, type SemanticState } from "../../adapters/semantic-gate/index.js";
import { preferencesPath, readPreferencesEntry, userPreferencesBlocked, writePreferencesEntry } from "../providers/index.js";

/** The key of the entry in config.json. */
export const CONTRIBUTOR_PREFERENCES_KEY = "contributor";
/** What the entry may hold: the provider, its model and the limits of a review. */
export const CONTRIBUTOR_FIELDS = ["provider", "model", "reasoningEffort", "timeoutSeconds", "maxCalls"] as const;

export interface ContributorPreference {
  provider: string;
  model: string | null;
  reasoningEffort: string | null;
  timeoutSeconds: number | null;
  maxCalls: number | null;
}

/** A change of the entry: a value sets the field, null removes it. A null provider removes the whole entry. */
export interface ContributorPatch {
  provider?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  timeoutSeconds?: number | null;
  maxCalls?: number | null;
}

export class ContributorSettingsError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join("; "));
    this.name = "ContributorSettingsError";
  }
}

const isRec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** The block a review reads: only the fields of the entry, an unknown one left for the check to name. */
function blockOf(entry: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) if (value !== undefined && value !== null) out[key] = value;
  return out;
}

function stateOf(entry: Record<string, unknown>, env: NodeJS.ProcessEnv, preferences: boolean): SemanticState {
  const problems: string[] = [];
  for (const key of Object.keys(entry)) if (!(CONTRIBUTOR_FIELDS as readonly string[]).includes(key)) problems.push(`${CONTRIBUTOR_PREFERENCES_KEY}.${key} is not a field of the contributor settings (${CONTRIBUTOR_FIELDS.join(", ")})`);
  const state = semanticStateOfBlock(blockOf(entry), { configDir: path.dirname(preferencesPath(env)), env, preferences, prefix: CONTRIBUTOR_PREFERENCES_KEY });
  const all = [...problems, ...state.problems];
  return { ...state, problems: all, state: all.length > 0 ? "invalid" : state.state, source: "contributor-preferences" };
}

/**
 * The settings of a Contributor review from the person's preferences. With nothing set (or the preferences not read:
 * jgates ci) the state is off, and the plan refuses with CONTRIBUTOR_NEEDS_PROVIDER.
 */
export function contributorSettings(env: NodeJS.ProcessEnv, options: { preferences?: boolean } = {}): SemanticState {
  const off: SemanticState = { state: "off", disabled: false, provider: null, model: null, settings: null, effective: null, problems: [], source: "contributor-preferences" };
  const use = options.preferences !== false && !userPreferencesBlocked();
  if (!use) return off;
  let entry: unknown;
  try {
    entry = readPreferencesEntry(CONTRIBUTOR_PREFERENCES_KEY, { env });
  } catch {
    return { ...off, state: "invalid", problems: [`the preferences file ${preferencesPath(env)} cannot be read`] };
  }
  if (entry === undefined || entry === null) return off;
  if (!isRec(entry)) return { ...off, state: "invalid", problems: [`${CONTRIBUTOR_PREFERENCES_KEY} must be a mapping`] };
  if (typeof entry.provider !== "string" || entry.provider.trim() === "") return off;
  return stateOf(entry, env, use);
}

/** The entry as the screens and the CLI show it (null when nothing is set), with the problems of the entry. */
export function readContributorPreference(env: NodeJS.ProcessEnv = process.env): { preference: ContributorPreference | null; problems: string[]; blocked: boolean } {
  if (userPreferencesBlocked()) return { preference: null, problems: [], blocked: true };
  const state = contributorSettings(env);
  let entry: unknown;
  try {
    entry = readPreferencesEntry(CONTRIBUTOR_PREFERENCES_KEY, { env });
  } catch {
    return { preference: null, problems: state.problems, blocked: false };
  }
  if (!isRec(entry) || typeof entry.provider !== "string" || entry.provider.trim() === "") return { preference: null, problems: state.problems, blocked: false };
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
  return {
    preference: { provider: entry.provider.trim(), model: str(entry.model), reasoningEffort: str(entry.reasoningEffort), timeoutSeconds: num(entry.timeoutSeconds), maxCalls: num(entry.maxCalls) },
    problems: state.problems,
    blocked: false,
  };
}

/**
 * Changes the entry. The result is checked as a review would read it before anything is written: a provider that is
 * neither known nor a connection, a model option the provider lacks or a limit below 1 is refused with its problems.
 */
export function setContributorPreference(patch: ContributorPatch, env: NodeJS.ProcessEnv = process.env): ContributorPreference | null {
  if (patch.provider === null) {
    writePreferencesEntry(CONTRIBUTOR_PREFERENCES_KEY, undefined, { env });
    return null;
  }
  const current = readPreferencesEntry(CONTRIBUTOR_PREFERENCES_KEY, { env });
  const next: Record<string, unknown> = isRec(current) ? { ...current } : {};
  for (const field of CONTRIBUTOR_FIELDS) {
    const value = patch[field];
    if (value === undefined) continue;
    if (value === null || (typeof value === "string" && value.trim() === "")) delete next[field];
    else next[field] = typeof value === "string" ? value.trim() : value;
  }
  if (typeof next.provider !== "string" || next.provider === "") throw new ContributorSettingsError([`${CONTRIBUTOR_PREFERENCES_KEY}.provider is required`]);
  const state = stateOf(next, env, true);
  if (state.problems.length > 0) throw new ContributorSettingsError(state.problems);
  writePreferencesEntry(CONTRIBUTOR_PREFERENCES_KEY, next, { env });
  return readContributorPreference(env).preference;
}
