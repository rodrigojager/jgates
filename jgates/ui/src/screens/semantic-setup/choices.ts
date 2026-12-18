// The run-only choices of a Semantic run: the methods (at least one), rigor, budget and context limits (configuration screen) plus the scope
// (setup screen). None of them is written to jgates.yml: the saved settings (provider, model, limits) are edited in the
// semantic gate card. They are kept in this browser's localStorage only as the defaults of the next setup, and travel
// as the body of POST /api/semantic/scope/preview and POST /api/semantic/runs.

import { writeRequest, type ValidationRequest } from "../validations-review/request";

export type Rigor = "quick" | "standard" | "deep";
export type ScopeMode = "full" | "selected" | "incremental";
export type DirtyMode = "none" | "all" | "paths";

export interface RunChoices {
  /** The methods to run, in order (at least one). Each one runs as its own Semantic run. */
  methods: string[];
  rigor: Rigor;
  /** Empty: the saved settings' limit applies. */
  maxCalls: string;
  maxTokens: string;
  contextPolicy: "strict" | "bounded";
  maxFiles: string;
  maxDepth: string;
  maxBytes: string;
  /** The run options the person chose, by option ID: only overrides (an option left alone inherits and is not sent). */
  options: Record<string, string>;
}

export interface ScopeChoices {
  mode: ScopeMode;
  /** One path, folder or glob per line (selected mode). */
  subjects: string;
  /** One subsystem of .jgates/architecture.yml per line (selected mode). */
  subsystems: string;
  /** One glob per line, never examined nor read. */
  exclusions: string;
  base: string;
  target: string;
  /** A dependent series: one Git reference per line, in order after the base (incremental mode; empty: none). */
  series: string;
  dirty: DirtyMode;
  dirtyPaths: string;
  /** Reuse prior evidence of the latest Semantic run (after current checks). */
  baseline: boolean;
}

export const DEFAULT_CHOICES: RunChoices = { methods: ["general-review"], rigor: "standard", maxCalls: "", maxTokens: "", contextPolicy: "strict", maxFiles: "", maxDepth: "", maxBytes: "", options: {} };
export const DEFAULT_SCOPE: ScopeChoices = { mode: "full", subjects: "", subsystems: "", exclusions: "", base: "", target: "", series: "", dirty: "none", dirtyPaths: "", baseline: false };

const CHOICES_KEY = "jgates.semantic.choices";
/** The method started only from a finding of an earlier run ("Try to reproduce"), never chosen for a new review. */
const FINDING_ONLY_METHOD = "confirm-by-reproduction";
const SCOPE_KEY = "jgates.semantic.scope";

function read<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw) return { ...fallback, ...(JSON.parse(raw) as Partial<T>) };
  } catch {
    // Storage blocked or unreadable: the defaults serve.
  }
  return fallback;
}

function write(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Not kept; the current screen still uses the value.
  }
}

export const readChoices = (): RunChoices => {
  const c = read(CHOICES_KEY, DEFAULT_CHOICES);
  // Choices kept by an earlier version may have no methods (the purpose decided) or a purpose; anything that is not a list of IDs is dropped.
  // confirm-by-reproduction is never a method of a new review (it starts from a finding), so a choice kept before it
  // left the method list is dropped too.
  const methods = Array.isArray(c.methods) ? c.methods.filter((m): m is string => typeof m === "string" && /^[a-z][a-z0-9-]{1,63}$/.test(m) && m !== FINDING_ONLY_METHOD) : [];
  const { purpose: _legacyPurpose, ...rest } = c as RunChoices & { purpose?: unknown };
  return { ...rest, methods: methods.length > 0 ? methods : DEFAULT_CHOICES.methods, options: overridesOf(c.options) };
};
export const writeChoices = (c: RunChoices): void => write(CHOICES_KEY, c);

/** The run option overrides kept in storage: option ID to value, anything else dropped. */
function overridesOf(raw: unknown): Record<string, string> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter((e): e is [string, string] => /^[a-z][a-z0-9-]{0,63}$/.test(e[0]) && typeof e[1] === "string" && e[1] !== ""));
}

/** Remembers the run option overrides as the defaults of the next setup, leaving the other kept choices as they are. */
export const rememberOptions = (options: Record<string, string>): void => writeChoices({ ...readChoices(), options: overridesOf(options) });
export const readScope = (): ScopeChoices => read(SCOPE_KEY, DEFAULT_SCOPE);
export const writeScope = (s: ScopeChoices): void => write(SCOPE_KEY, s);

/** Translate the validation target into the setup scope, keeping the user's other review settings. */
export function semanticScopeOf(request: ValidationRequest, current: ScopeChoices): ScopeChoices {
  switch (request.target) {
    case "paths":
      return { ...current, mode: "selected", subjects: request.paths.filter((path) => path !== "").join("\n"), subsystems: "" };
    case "changed":
      return { ...current, mode: "incremental", base: request.base.trim() || "HEAD", target: "", series: "", dirty: "all" };
    case "last-commit":
      return { ...current, mode: "incremental", base: "HEAD~1", target: "HEAD", series: "" };
    case "compare":
    case "pr":
      return { ...current, mode: "incremental", base: request.base.trim(), target: request.head.trim(), series: "" };
    default:
      return { ...current, mode: "full" };
  }
}

export function handOffToSemanticSetup(request: ValidationRequest, navigate: (destination: string) => void): void {
  writeRequest(request);
  writeScope(semanticScopeOf(request, readScope()));
  navigate("/semantic/setup");
}

const lines = (text: string): string[] =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

const int = (text: string): number | undefined => {
  if (text.trim() === "") return undefined;
  const n = Number(text);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
};

/** The references of a series, one per line, in order. */
export const seriesOf = (scope: ScopeChoices): string[] => lines(scope.series);

/** Problems the server would refuse, said before asking it (keys of the setup screen's catalog). */
export function problemsOf(choices: RunChoices, scope: ScopeChoices): string[] {
  const out: string[] = [];
  if (choices.methods.length === 0) out.push("semsetup_problem_methods");
  for (const [field, value] of [["maxCalls", choices.maxCalls], ["maxTokens", choices.maxTokens], ["maxFiles", choices.maxFiles], ["maxDepth", choices.maxDepth], ["maxBytes", choices.maxBytes]] as const) {
    if (value.trim() !== "" && int(value) === undefined) out.push(`semsetup_problem_number_${field}`);
  }
  if (scope.mode === "selected" && lines(scope.subjects).length + lines(scope.subsystems).length === 0) out.push("semsetup_problem_subjects");
  if (scope.mode === "incremental" && scope.base.trim() === "") out.push("semsetup_problem_base");
  const series = seriesOf(scope);
  if (scope.mode === "incremental" && series.length === 0 && scope.dirty === "paths" && lines(scope.dirtyPaths).length === 0) out.push("semsetup_problem_dirty");
  if (scope.mode === "incremental" && series.some((ref) => /\s/.test(ref))) out.push("semsetup_problem_series_lines");
  return out;
}

/** The request body shared by the preview and the start of a run (the same JSON Schema on the server). */
export function requestBody(choices: RunChoices, scope: ScopeChoices): Record<string, unknown> {
  const budget: Record<string, number> = {};
  const maxCalls = int(choices.maxCalls);
  const maxTokens = int(choices.maxTokens);
  if (maxCalls !== undefined) budget.maxCalls = maxCalls;
  if (maxTokens !== undefined) budget.maxTokens = maxTokens;
  const context: Record<string, unknown> = { policy: choices.contextPolicy };
  for (const [key, value] of [["maxFiles", choices.maxFiles], ["maxDepth", choices.maxDepth], ["maxBytes", choices.maxBytes]] as const) {
    const n = int(value);
    if (n !== undefined) context[key] = n;
  }
  const request: Record<string, unknown> = { mode: scope.mode, context };
  const exclusions = lines(scope.exclusions);
  if (exclusions.length > 0) request.exclusions = exclusions;
  if (scope.mode === "selected") {
    request.subjects = [...lines(scope.subjects).map((value) => ({ kind: "path", value })), ...lines(scope.subsystems).map((value) => ({ kind: "subsystem", value }))];
  }
  if (scope.mode === "incremental") {
    request.base = scope.base.trim();
    const series = seriesOf(scope);
    if (series.length > 0) {
      // A series is committed work only and ends at its last reference: no target and no uncommitted changes are sent.
      request.series = series;
    } else {
      if (scope.target.trim() !== "") request.target = scope.target.trim();
      request.dirty = scope.dirty === "paths" ? lines(scope.dirtyPaths) : scope.dirty;
    }
  }
  if (scope.baseline) request.baseline = "latest";
  // Only the options the person chose: an option left on "inherit" is not sent, so the server resolves it.
  const options = overridesOf(choices.options);
  return { methods: choices.methods, rigor: choices.rigor, ...(Object.keys(budget).length > 0 ? { budget } : {}), ...(Object.keys(options).length > 0 ? { options } : {}), scope: request };
}
