import { encodePointer, resolveConfig, type Origin, type ResolveOptions } from "../config/resolve/index.js";
import { PLAN_SCOPES, type BuildPlanOptions, type PlanScopeKind, type TargetOrigin } from "./types.js";

export interface TargetDefault {
  scope: PlanScopeKind;
  paths: string[];
  base: string | null;
  origin: Origin;
}

export function savedTargetDefault(
  workspacePath: string,
  options: Pick<ResolveOptions, "profile" | "configDir" | "templates" | "inventory"> = {},
  resolved = resolveConfig(workspacePath, options),
): TargetDefault | null {
  if (!resolved.ok) return null;
  const field = (key: string) => resolved.fields[encodePointer(["selection", key])];
  const scopeField = field("scope");
  if (!scopeField || !PLAN_SCOPES.includes(scopeField.value as PlanScopeKind)) return null;
  const { value, layer, source, file, path } = scopeField;
  const paths: unknown = field("paths")?.value;
  const base: unknown = field("base")?.value;
  return {
    scope: value as PlanScopeKind,
    paths: value === "paths" && Array.isArray(paths) ? paths.filter((entry): entry is string => typeof entry === "string") : [],
    base: value === "changed" && typeof base === "string" ? base : null,
    origin: { layer, source, file, path },
  };
}

function hasCallTarget(options: BuildPlanOptions): boolean {
  return options.scope !== undefined || (options.paths?.length ?? 0) > 0 || options.base !== undefined;
}

function usesSavedPathScope(options: BuildPlanOptions): boolean {
  return options.scope === undefined && options.base === undefined && (options.paths?.length ?? 0) > 0;
}

export function applyTargetDefault(
  options: BuildPlanOptions,
  saved: TargetDefault | null,
): { options: BuildPlanOptions; origin: TargetOrigin } {
  if (hasCallTarget(options)) {
    return {
      options: usesSavedPathScope(options) && saved?.scope === "paths" ? { ...options, scope: "paths" } : options,
      origin: { from: "call", source: null, file: null, path: null },
    };
  }
  if (!saved) return { options, origin: { from: "builtin", source: null, file: null, path: null } };
  const { scope, paths, base, origin: { source, file, path } } = saved;
  return {
    options: { ...options, scope, paths, ...(base === null ? {} : { base }) },
    origin: { from: "saved", source, file, path },
  };
}

export function resolvePlanTarget(workspacePath: string, options: BuildPlanOptions): ReturnType<typeof applyTargetDefault> {
  const projectConfig = options.configDir === undefined || options.configIsProject === true;
  const saved = projectConfig && (!hasCallTarget(options) || usesSavedPathScope(options))
    ? savedTargetDefault(workspacePath, options)
    : null;
  return applyTargetDefault(options, saved);
}
