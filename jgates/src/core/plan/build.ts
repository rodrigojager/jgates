import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { translator, type Translator } from "../../i18n/index.js";
import { readVersion } from "../../cli/version.js";
import { toolMissingReason, toolsImageGateEnabled, toolsImagePreflight, toolsImageTarget, toolsMissingFromImage } from "../tools-image/index.js";
import { inspectImageSync } from "../engine/index.js";
import { resolveReason } from "../reasons/index.js";
import { planImages } from "../extension/pins.js";
import { listBuiltinProfiles, listBuiltinTemplates, getBuiltinTemplate, isBuiltinRef } from "../../builtin/index.js";
import { qualityBridgeManifest } from "../../adapters/quality-bridge/manifest.js";
import { createCoreCatalog, subcheckLabel } from "../catalog/index.js";
import { emptyAction, explainMissing, missingSettings, prepareAction } from "./availability.js";
import { buildRequest } from "../../adapters/quality-bridge/index.js";
import { bridgeToolConfigs, effectiveCommand, isConfigurable } from "../../adapters/quality-bridge/tool-configs.js";
import { ADAPTER_ID, planSubchecks, type BridgeSelection, type SubcheckPlan } from "../../adapters/quality-bridge/requirements.js";
import { duplicateLinters, duplicateScanners, supersededPairs } from "../../adapters/quality-bridge/superseded.js";
import { sidecarAvailability } from "../bridge/index.js";
import { loadProjectConfig, parseYamlFile, ROOT_FILE } from "../config/load/index.js";
import { discoverFor, encodePointer, resolveConfig, type CallOverride, type ResolvedField, type ResolveResult } from "../config/resolve/index.js";
import { ARCHITECTURE_FILE, readArchitecture } from "../architecture/index.js";
import type { Classification, Inventory } from "../discovery/types.js";
import { canonicalDigest, canonicalWorkspacePath, contentHash, sha256Digest, workspaceId } from "../ids/index.js";
import { resolveHome } from "../home/index.js";
import { gitContext, guardRefusalOf, materializeCommit, removeSnapshot, resolveCommit, resolveComparisonBase, snapshotsDir, SnapshotError } from "../snapshot/index.js";
import {
  resolveSelection,
  skipOverrides,
  type LockInfo,
  type PairState,
  type SelectionDecision,
  type SelectionIssue,
  type SelectionItem,
  type SelectionResult,
  type UniverseTool,
} from "../selection/index.js";
import { externalAdapter, type ExternalAdapter, type ExternalPlan } from "./adapters.js";
import { entityStates } from "../../adapters/builtin-pii/settings.js";
import { profileLabelText } from "../profiles/index.js";
import { invalidToolConfigs } from "./config-validity.js";
import { governExternalPlan, governedNetworkExclusion } from "../governed/plan.js";
import { readPolicyRules } from "../policy/rules.js";
import { diffPlans } from "./diff.js";
import { validatePlanDocument } from "./schema-check.js";
import { readLastPlan } from "./store.js";
import { structuralStops } from "./stops.js";
import { resolvePlanTarget } from "./target-default.js";
import { newSinceLastRun } from "./arrivals.js";
import { planDependencies } from "../deps/plan.js";
import { planServices } from "../services/plan.js";
import { readExecutionBudgets } from "../runner/budgets.js";
import { stepMode } from "../runner/in-image.js";
import { databaseOfItem, readDataTimestampsSync, type DatabaseId } from "../data/index.js";
import {
  PLAN_KIND,
  PLAN_SCOPES,
  PLAN_SCHEMA_VERSION,
  type BuildPlanOptions,
  type BuildPlanResult,
  type ContainerInputs,
  type Inclusion,
  type NotApplicableRequirement,
  type Plan,
  type PlanBlocker,
  type PlanBody,
  type PlanBudgets,
  type PlanArchitecture,
  type PlanCommand,
  type PlanComponentRef,
  type PlanError,
  type PlanItem,
  type PlanOrigin,
  type PlanRequest,
  type PlanRequirement,
  type PlanScopeKind,
  type SelectionOverride,
  type StateOrigin,
  type TargetOrigin,
  type TemplateIncompatibility,
  type UncoveredRequirement,
} from "./types.js";

/** Placeholder of the run folder in commands: the runner creates it outside the workspace. */
export const RUN_DIR_TOKEN = "{runDir}";
const BRIDGE_ARGS = ["-m", "quality_sidecar", "bridge"];
export const DEFAULT_TIMEOUT_SECONDS = 30 * 60;
/** Bridge subchecks that need mode full (external tools). */
const FULL_ONLY = ["megalinter", "semgrep", "trivy", "osv-scanner", "jscpd", "checkov", "gitleaks"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

const uniqueSorted = (values: Iterable<string>): string[] => [...new Set(values)].sort();

const sortedRecord = <T>(record: Record<string, T> | undefined): Record<string, T> =>
  Object.fromEntries(Object.entries(record ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/**
 * The container-first inputs of the plan: the content digest of the tools image the engine has (the same image the
 * steps will run), plus what the caller knows (extension images, dependency keys, data timestamps, services). Sorted,
 * so the same inputs always give the same plan hash.
 */
function containerInputs(env: NodeJS.ProcessEnv, given: BuildPlanOptions["container"]): ContainerInputs {
  const toolsImage = given?.toolsImage !== undefined ? given.toolsImage : (inspectImageSync(toolsImageTarget(env).reference, { runnerOptions: { parentEnv: env } })?.id ?? null);
  return {
    toolsImage,
    extensionImages: [...(given?.extensionImages ?? [])].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    dependencyKeys: sortedRecord(given?.dependencyKeys),
    dataTimestamps: sortedRecord(given?.dataTimestamps),
    services: uniqueSorted(given?.services ?? []),
  };
}

/** Body of the plan without the fields outside the hash. */
export function planBody(plan: Plan | PlanBody): PlanBody {
  const { planHash: _h, createdAt: _c, changes: _d, newSinceLastRun: _n, ...body } = plan as Plan;
  return body as PlanBody;
}

/** Hash of the plan: content hash of everything except planHash, createdAt, changes and newSinceLastRun. */
export function computePlanHash(plan: Plan | PlanBody): string {
  return contentHash(planBody(plan));
}

/** Normalizes the request of a plan (defaults, order kept: flags are applied in the order given). */
export function normalizeRequest(options: BuildPlanOptions): PlanRequest {
  const split = (values: readonly string[] | undefined): string[] =>
    (values ?? []).flatMap((v) => v.split(",")).map((s) => s.trim()).filter((s) => s !== "");
  return {
    profile: options.profile ?? null,
    scope: options.scope ?? "full",
    paths: [...(options.paths ?? [])],
    base: options.base ?? null,
    head: options.head ?? null,
    skip: [...new Set(split(options.skip))],
    only: [...new Set(split(options.only))],
    templates: [...new Set(options.templates ?? [])],
  };
}

export function checkPlanRequest(request: PlanRequest, t: Translator): PlanError | null {
  if (!PLAN_SCOPES.includes(request.scope)) {
    return { code: "BAD_SCOPE", message: t("plan_bad_scope", { value: String(request.scope), allowed: PLAN_SCOPES.join(", ") }), fix: t("plan_bad_scope_fix", { allowed: PLAN_SCOPES.join(", ") }) };
  }
  if (request.scope === "paths" && request.paths.length === 0) return { code: "PATHS_REQUIRED", message: t("plan_paths_required"), fix: t("plan_paths_required_fix") };
  if (request.scope !== "paths" && request.paths.length > 0) return { code: "PATHS_NOT_ALLOWED", message: t("plan_paths_not_allowed", { scope: request.scope }), fix: t("plan_paths_not_allowed_fix") };
  // --head names the commit to analyze (in a snapshot), with any scope; --base only bounds a changed scope.
  if (request.scope !== "changed" && request.base !== null) {
    return { code: "REFS_NOT_ALLOWED", message: t("plan_refs_not_allowed", { scope: request.scope }), fix: t("plan_refs_not_allowed_fix") };
  }
  return null;
}

/** The python and sidecar the bridge would use (the tools image's sidecar), found without starting anything. */
function bridgeRuntime(env: NodeJS.ProcessEnv): { interpreter: string | null; logical: string; sidecarDir: string | null; toolVersion: string | null; available: boolean; pythonMissing: boolean } {
  const sidecar = sidecarAvailability(env);
  return {
    interpreter: sidecar.interpreter,
    logical: sidecar.tried.join(", ") || "python",
    sidecarDir: sidecar.pythonPath,
    toolVersion: sidecar.version,
    available: sidecar.problem === null,
    pythonMissing: sidecar.problem === "python_missing",
  };
}

/** Hashes of the configuration files of the plan, relative to the configuration folder `dir`. */
function fileHashes(dir: string, effective: ResolveResult): Map<string, string | null> {
  const files = new Set<string>();
  for (const d of loadProjectConfig(dir).documents) files.add(d.file);
  for (const n of effective.templates.nodes) files.add(n.file);
  for (const link of effective.profile?.chain ?? []) files.add(link.file);
  for (const f of Object.values(effective.fields)) if (f.file) files.add(f.file);
  const builtins = new Map<string, unknown>();
  for (const item of [...listBuiltinTemplates(), ...listBuiltinProfiles()]) builtins.set(item.file, item.value);
  const out = new Map<string, string | null>();
  for (const file of [...files].sort()) {
    if (file.startsWith("builtin:")) out.set(file, builtins.has(file) ? contentHash(builtins.get(file)) : null);
    else {
      try {
        out.set(file, sha256Digest(fs.readFileSync(path.join(dir, file))));
      } catch {
        out.set(file, null);
      }
    }
  }
  return out;
}

interface TemplateMatch {
  languages: string[];
  frameworks: string[];
}

/** Support declared by a built-in template (level and what it does not cover), or nothing. */
function supportOf(source: string): { support?: { level: string; uncovered: string[] } } {
  const declared = isBuiltinRef(source) ? getBuiltinTemplate(source)?.value.support : undefined;
  if (!isPlainObject(declared) || typeof declared.level !== "string") return {};
  return { support: { level: declared.level, uncovered: stringList(declared.uncovered) } };
}

function templateMatch(dir: string, effective: ResolveResult, entryId: string, source: string, identity: string): TemplateMatch | null {
  const entries = isPlainObject(effective.config.templates) ? effective.config.templates : {};
  const entry = isPlainObject(entries[entryId]) ? (entries[entryId] as Record<string, unknown>) : {};
  let match: unknown = entry.match;
  if (match === undefined) {
    if (isBuiltinRef(source)) match = getBuiltinTemplate(source)?.value.match;
    else {
      const node = effective.templates.nodes.find((n) => n.ref === identity);
      if (node) {
        const parsed = parseYamlFile(path.join(dir, node.file), node.file);
        match = isPlainObject(parsed.value) ? parsed.value.match : undefined;
      }
    }
  }
  if (!isPlainObject(match)) return null;
  const languages = stringList(match.languages);
  const frameworks = stringList(match.frameworks);
  return languages.length === 0 && frameworks.length === 0 ? null : { languages, frameworks };
}

function fits(c: Classification, m: TemplateMatch): boolean {
  return (m.languages.length === 0 || (c.language !== null && m.languages.includes(c.language))) && (m.frameworks.length === 0 || (c.framework !== null && m.frameworks.includes(c.framework)));
}

function originOf(decision: SelectionDecision | null, reason: string): PlanOrigin {
  if (!decision) return { kind: "none", selector: null, layer: null, source: null, file: null, path: null, pointer: null };
  return {
    kind: stateOrigin(decision, reason) ?? "none",
    selector: decision.selector,
    layer: decision.layer,
    source: decision.source,
    file: decision.file,
    path: decision.path,
    pointer: decision.pointer === "" ? null : decision.pointer,
  };
}

function stateOrigin(decision: SelectionDecision | null, reason: string): StateOrigin | null {
  if (!decision) return null;
  if (reason === "LOCKED_REQUIRED" || decision.pointer.startsWith("/policy/rules/")) return "policy";
  return decision.layer === "call" ? "run" : decision.layer;
}

const where = (d: SelectionDecision | null): string => (d ? (d.file ? `${d.file}${d.path ? `#${d.path}` : ""}` : d.source) : "-");

/** Selectors that reach one item: the instance, its composite parent, its capabilities and their categories, its component. */
export function coverSelectors(item: Pick<PlanItem, "tool" | "capabilities" | "category" | "components" | "granularity">, parent: string | null): string[] {
  const out = [`tool:${item.tool}`];
  if (parent) out.push(`tool:${parent}`);
  for (const c of item.capabilities) out.push(`capability:${c}`);
  if (item.category) out.push(`category:${item.category}`);
  if (item.granularity === "component") for (const c of item.components) out.push(`component:${c.id}`);
  return out;
}

/**
 * Deduplicates items by semantic identity (what runs and how), never by tool name: the first one stays and
 * collects the inclusions and components of the others. Two instances of one tool on different components have
 * different identities and both stay.
 */
export function dedupeItems(items: PlanItem[]): PlanItem[] {
  const byIdentity = new Map<string, PlanItem>();
  for (const item of items) {
    const kept = byIdentity.get(item.identity);
    if (!kept) {
      byIdentity.set(item.identity, { ...item, includedBy: [...item.includedBy], components: [...item.components] });
      continue;
    }
    for (const inc of item.includedBy) {
      if (!kept.includedBy.some((k) => k.kind === inc.kind && k.entry === inc.entry && k.source === inc.source)) kept.includedBy.push(inc);
    }
    for (const c of item.components) if (!kept.components.some((k) => k.id === c.id)) kept.components.push(c);
    kept.configFiles = [...new Map([...kept.configFiles, ...item.configFiles].map((f) => [f.file, f])).values()].sort((a, b) => a.file.localeCompare(b.file));
  }
  return [...byIdentity.values()];
}

interface PairEval {
  tool: UniverseTool;
  capability: string;
  base: PairState | undefined;
  eff: PairState;
  onlyExcluded: boolean;
}

function selectionError(issues: SelectionIssue[]): BuildPlanResult {
  const first = issues[0] as SelectionIssue;
  return { ok: false, error: { code: first.code, message: first.message, fix: first.fix ?? null }, errors: issues, diagnostics: [] };
}

function resolveError(result: ResolveResult, t: Translator): BuildPlanResult {
  const first = result.errors[0];
  const error: PlanError = first
    ? { code: first.code, message: first.message, fix: first.fix ?? null }
    : { code: "RESOLVE_FAILED", message: t("plan_resolve_failed"), fix: null };
  return { ok: false, error, errors: result.errors.map((e) => ({ code: e.code, message: e.message, fix: e.fix ?? null })), diagnostics: result.diagnostics };
}

/** The architecture rules with their state: `enabled: false` in architecture.yml shows as disabled, with the place. */
function architectureOf(dir: string): PlanArchitecture | null {
  const { declaration } = readArchitecture(dir);
  if (!declaration) return null;
  return {
    file: ARCHITECTURE_FILE,
    rules: (declaration.contract.rules ?? []).map((rule, index) => ({
      id: rule.id,
      kind: rule.kind,
      enabled: rule.enabled !== false,
      blocking: rule.blocking !== false,
      owner: rule.owner ?? "source",
      origin: { file: ARCHITECTURE_FILE, path: `architecture.rules[${index}].enabled` },
    })),
  };
}

type PlanRefs = Pick<PlanBody["scope"], "base" | "head"> & { baseKind: "commit" | "empty-tree" | null };

/** Resolves the requested revisions to immutable commits or an empty comparison tree. */
export function resolvePlanRefs(workspace: string, request: PlanRequest, env: NodeJS.ProcessEnv): PlanRefs | PlanError {
  if (request.scope !== "changed" && request.base === null && request.head === null) return { base: null, baseKind: null, head: null };
  const t = translator("plan");
  const git = gitContext(workspace, env);
  if (!git.repository) {
    const refused = guardRefusalOf(git);
    if (refused) return { code: refused.code, message: refused.message, fix: refused.fix };
    const code = git.available ? "NOT_A_GIT_REPOSITORY" : "GIT_UNAVAILABLE";
    return { code, message: t(`plan_${code.toLowerCase()}`), fix: t(`plan_${code.toLowerCase()}_fix`) };
  }
  const unknown = (ref: string): PlanError => ({ code: "REF_UNKNOWN", message: t("plan_ref_unknown", { ref }), fix: t("plan_ref_unknown_fix") });
  const head = request.head === null ? null : resolveCommit(git, workspace, request.head, env);
  if (request.head !== null && !head) return unknown(request.head);
  const baseRef = request.base ?? (request.scope === "changed" ? (head ? `${head}~1` : "HEAD") : null);
  const comparison = baseRef === null ? null : resolveComparisonBase(git, workspace, baseRef, env);
  if (comparison && !comparison.ok) {
    if (comparison.code === "REF_UNKNOWN") return unknown(comparison.ref);
    return {
      code: comparison.code,
      message: t("plan_base_parent_not_fetched", { ref: comparison.ref, commit: comparison.commit ?? "" }),
      fix: t("plan_base_parent_not_fetched_fix"),
    };
  }
  const revision = comparison?.revision;
  const base = revision?.kind === "empty-tree" ? revision.tree : revision?.commit ?? null;
  return { base, baseKind: revision?.kind ?? null, head };
}

function snapshotConfigError(result: Extract<BuildPlanResult, { ok: false }>, snapshot: string, workspace: string, commit: string, t: Translator): BuildPlanResult {
  const config = loadProjectConfig(snapshot);
  const files = new Set([ROOT_FILE, ...config.documents.map(({ file }) => file), ...config.diagnostics.map(({ file }) => file)]);
  const root = config.byKind.root?.value;
  const fragments = isPlainObject(root) && Array.isArray(root.extends) ? root.extends : [];
  for (const diagnostic of config.diagnostics) {
    const [field, index] = diagnostic.pathSegments;
    if (diagnostic.code !== "REF_MISSING_FILE" || field !== "extends" || typeof index !== "string") continue;
    const fragment: unknown = fragments[Number(index)];
    if (typeof fragment === "string") files.add(fragment);
  }
  const descriptions = [...files].map((file) => {
    const inSnapshot = fs.existsSync(path.join(snapshot, file));
    const key = inSnapshot ? "plan_snapshot_config_present"
      : fs.existsSync(path.join(workspace, file)) ? "plan_snapshot_config_working_tree_only"
        : "plan_snapshot_config_missing";
    return t(key, { file });
  });
  const error = {
    ...result.error,
    message: t("plan_snapshot_config_invalid", { commit, files: descriptions.join(", ") }),
    fix: t("plan_snapshot_config_fix", { commit }),
  };
  return { ...result, error, errors: [error, ...result.errors.slice(1)] };
}

/**
 * Builds the plan of a workspace. Reads the configuration, the discovery and the selection; installs nothing,
 * runs nothing and writes nothing (the CLI saves the plan in the data folder afterwards). Never throws for
 * configuration problems: they come back as an error result.
 */
export function buildPlan(projectDir: string, options: BuildPlanOptions = {}, preserveWorkspaceSpelling = false): BuildPlanResult {
  const t = translator("plan");
  // Replay can retain the spelling of an older plan after workspace identity has been checked.
  const workspace = preserveWorkspaceSpelling ? path.resolve(projectDir) : canonicalWorkspacePath(projectDir);
  const env = options.env ?? process.env;
  const target = resolvePlanTarget(workspace, options);
  const request = normalizeRequest(target.options);
  const fail = (error: PlanError): BuildPlanResult => ({ ok: false, error, errors: [error], diagnostics: [] });
  const problem = checkPlanRequest(request, t);
  if (problem) return fail(problem);
  const refs = resolvePlanRefs(workspace, request, env);
  if ("code" in refs) return fail(refs);
  const { head } = refs;
  if (head === null) return buildPlanFrom(workspace, workspace, options, request, refs, target.origin);

  // Another commit: its configuration is read from a snapshot in the data folder, never by a checkout in the user's
  // work tree. The planning snapshot is removed right after; the run writes its own one.
  const home = options.home ?? resolveHome({ env });
  const dest = path.join(snapshotsDir(home, workspaceId(workspace)), `plan-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  try {
    materializeCommit(gitContext(workspace, env), head, dest, env);
  } catch (error) {
    if (!(error instanceof SnapshotError)) throw error;
    return fail({ code: error.code, message: t("plan_snapshot_failed", { commit: head, detail: error.message }), fix: t("plan_snapshot_failed_fix") });
  }
  try {
    const result = buildPlanFrom(dest, workspace, options, request, refs, target.origin);
    if (!result.ok && result.error.code === "CONFIG_INVALID" && options.configDir === undefined) {
      return snapshotConfigError(result, dest, workspace, head, t);
    }
    return result;
  } finally {
    removeSnapshot(dest);
  }
}

/**
 * Builds the plan from the files of `source` (the workspace, or the snapshot of the commit asked with --head) for the
 * workspace `workspaceDir`, which gives the plan its identity, its bridge target and its previous plan.
 */
function buildPlanFrom(source: string, workspaceDir: string, options: BuildPlanOptions, request: PlanRequest, refs: PlanRefs, origin: TargetOrigin): BuildPlanResult {
  const t = translator("plan");
  const dir = source;
  const env = options.env ?? process.env;
  // The configuration folder: the analyzed files themselves, or an external policy that replaces their configuration.
  const configDir = options.configDir === undefined ? dir : path.resolve(options.configDir);
  // A CI policy replaces the project's configuration; a stand-in for the project's own one (the wizard's draft) does not.
  const policy = configDir !== dir && options.configIsProject !== true;

  // The caller's inventory is the work tree's: a plan of another commit (a snapshot) discovers its own files.
  const inventory: Inventory = options.inventory !== undefined && dir === workspaceDir ? options.inventory : discoverFor(dir, configDir);
  const common = {
    inventory,
    ...(configDir !== dir ? { configDir } : {}),
    ...(request.profile !== null ? { profile: request.profile } : {}),
    // Governed CI keeps the quality gate's bridge; the interactive plans run the individual scanners.
    ...(options.bridgePolicy ? { legacyBridge: true } : {}),
    ...(request.templates.length > 0 ? { templates: request.templates } : {}),
  };
  const baseline = resolveConfig(dir, common);
  if (!baseline.ok) return resolveError(baseline, t);
  const overrides: CallOverride[] = [
    ...request.only.map((selector) => ({ pointer: encodePointer(["checks", selector, "enabled"]), value: true, source: "--only" })),
    ...skipOverrides(request.skip),
  ];
  const effective = overrides.length > 0 ? resolveConfig(dir, { ...common, overrides }) : baseline;
  if (!effective.ok) return resolveError(effective, t);

  const selEff = resolveSelection(effective, { inventory });
  if (!selEff.ok) return selectionError(selEff.errors);
  const selBase = overrides.length > 0 ? resolveSelection(baseline, { inventory }) : selEff;
  if (!selBase.ok) return selectionError(selBase.errors);

  const universe = selEff.universe;
  const capCategory = new Map(universe.capabilities.map((c) => [c.id, c.category]));
  const toolItem = (sel: SelectionResult, id: string): SelectionItem | undefined => sel.items.find((i) => i.kind === "tool" && i.id === id);
  const manifestIds = new Set([qualityBridgeManifest.id]);
  const subchecks = new Map((qualityBridgeManifest.subchecks ?? []).map((s) => [s.id, s]));

  // 1. Every runnable pair (tool instance x capability), with this run's --only filter.
  const pairs: PairEval[] = [];
  const onlyLockErrors: SelectionIssue[] = [];
  for (const tool of universe.tools) {
    if (manifestIds.has(tool.id)) continue; // the composite stands for its subchecks
    const effItem = toolItem(selEff, tool.id);
    const baseItem = toolItem(selBase, tool.id);
    for (const pair of effItem?.capabilities ?? []) {
      const capability = pair.capability ?? "";
      const covers = [`tool:${tool.id}`, ...(tool.parent ? [`tool:${tool.parent}`] : []), `capability:${capability}`];
      const cat = capCategory.get(capability);
      if (cat) covers.push(`category:${cat}`);
      if (tool.component) covers.push(`component:${tool.component}`);
      const onlyExcluded = request.only.length > 0 && pair.enabled && !covers.some((c) => request.only.includes(c));
      if (onlyExcluded && (pair.locked?.length ?? 0) > 0) {
        const lock = (pair.locked as LockInfo[])[0] as LockInfo;
        onlyLockErrors.push({
          code: "LOCKED_REQUIREMENT",
          selector: lock.selector,
          message: t("plan_only_locked", { item: `${tool.id}#${capability}`, lock: lock.selector, reason: lock.reason }),
          fix: t("plan_only_locked_fix", { lock: lock.selector }),
          file: lock.file,
          path: lock.path,
          lock,
          items: [`tool:${tool.id}`],
        });
      }
      pairs.push({ tool, capability, base: baseItem?.capabilities?.find((p) => p.capability === pair.capability), eff: pair, onlyExcluded });
    }
  }
  if (onlyLockErrors.length > 0) return selectionError(onlyLockErrors);

  const selectedPair = (p: PairEval): boolean => p.eff.enabled && !p.onlyExcluded;
  const bridgePairs = pairs.filter((p) => p.tool.parent === ADAPTER_ID);
  const subOf = (p: PairEval): string => p.tool.id.slice(ADAPTER_ID.length + 1);
  // A bridge subcheck whose tool an individual adapter runs for the same capability is left out (the same
  // tool never runs twice); the item says which one replaces it.
  const configuredTools = isPlainObject(effective.config.tools) ? effective.config.tools : {};
  const adapterOfTool = (id: string): string | null => {
    const body = configuredTools[id];
    return isPlainObject(body) && typeof body.adapter === "string" ? body.adapter : null;
  };
  const superseded = supersededPairs(
    bridgePairs.filter(selectedPair).map((p) => ({ subcheck: subOf(p), capability: p.capability })),
    pairs.filter((p) => p.tool.parent === null && selectedPair(p)).map((p) => ({ tool: p.tool.id, adapter: adapterOfTool(p.tool.id), capability: p.capability })),
  );
  const supersededOf = (p: PairEval) => (p.tool.parent === ADAPTER_ID ? superseded.get(`${subOf(p)}#${p.capability}`) : undefined);
  const isOn = (p: PairEval): boolean => selectedPair(p) && supersededOf(p) === undefined;
  const subOn = (sub: string, cap?: string): boolean => bridgePairs.some((p) => p.tool.id === `${ADAPTER_ID}.${sub}` && (cap === undefined || p.capability === cap) && isOn(p));

  // 2. The bridge request this selection needs, and what the bridge process runs with it.
  const selection: BridgeSelection = {
    mode: "quick",
    pii: false,
    secrets: subOn("gitleaks"),
    iac: subOn("checkov") || subOn("trivy", "iac"),
    projectTests: subOn("project-tests"),
    coverage: subOn("coverage"),
  };
  // A governed run always asks for the complete mode (the subchecks list still says what runs).
  selection.mode = options.bridgePolicy || FULL_ONLY.some((s) => subOn(s)) ? "full" : "quick";
  const anyBridge = bridgePairs.some(isOn);
  // The request names the subchecks to run, so a subcheck the plan turned off is not run by the bridge at all.
  const requestedSubs = [...subchecks.keys()].filter((s) => subOn(s));
  selection.subchecks = requestedSubs;
  // Project configuration files of the scanners that will run (local mode only: with an external configuration
  // folder the analyzed files never choose the scanners' configuration, so the packaged ones are used).
  const bridgeConfigs = bridgeToolConfigs(dir, anyBridge && !policy ? requestedSubs : []);
  if (Object.keys(bridgeConfigs.toolConfigs).length > 0) selection.toolConfigs = { ...bridgeConfigs.toolConfigs };
  const subPlans = new Map<string, SubcheckPlan>(planSubchecks(selection, [...subchecks.keys()]).map((p) => [p.subcheckId, p]));
  const runtime = bridgeRuntime(env);
  const command: PlanCommand | null = anyBridge
    ? {
        invocation: ADAPTER_ID,
        executable: runtime.interpreter ?? runtime.logical,
        args: [...BRIDGE_ARGS],
        cwd: RUN_DIR_TOKEN,
        env: runtime.sidecarDir ? { PYTHONPATH: runtime.sidecarDir } : {},
        stdin: {
          ...buildRequest(selection, workspaceDir, `${RUN_DIR_TOKEN}/outputs/${ADAPTER_ID}`),
          // The governed request: the policy's quality policy, and the closed, forced list of MegaLinter's linters.
          ...(options.bridgePolicy ? { policyFile: options.bridgePolicy.file, policySha256: options.bridgePolicy.sha256, requirePolicy: true, hardened: true } : {}),
        },
      }
    : null;
  const invoked = new Set(anyBridge ? [...subPlans.values()].filter((p) => p.required).map((p) => p.subcheckId) : []);

  // 3. Components and the templates that apply to each.
  const approvable = inventory.classifications.filter((c) => c.approvable);
  const matches = new Map<string, TemplateMatch | null>();
  for (const a of effective.templates.active) matches.set(a.id, templateMatch(configDir, effective, a.id, a.source, a.chain[a.chain.length - 1] ?? a.source));
  const componentTemplates = (c: Classification): string[] =>
    effective.templates.active.filter((a) => {
      const m = matches.get(a.id);
      return m === null || m === undefined ? true : fits(c, m);
    }).map((a) => a.id);
  const components = inventory.classifications.map((c) => ({
    id: c.id,
    root: c.componentRoot,
    language: c.language,
    framework: c.framework,
    status: c.classificationStatus,
    approvable: c.approvable,
    templates: c.approvable ? componentTemplates(c) : [],
  }));
  const componentRefs: PlanComponentRef[] = approvable.map((c) => ({ id: c.id, root: c.componentRoot, language: c.language }));

  // 4. Inputs.
  const hashes = fileHashes(configDir, effective);
  for (const f of bridgeConfigs.files) hashes.set(f.file, canonicalDigest(f.sha256));
  const fileRef = (file: string): { file: string; sha256: string | null } => ({ file, sha256: hashes.get(file) ?? null });
  const config = effective.config;
  const execution = isPlainObject(config.execution) ? config.execution : {};
  const timeoutSeconds = typeof execution.timeoutSeconds === "number" ? execution.timeoutSeconds : DEFAULT_TIMEOUT_SECONDS;
  const networkPolicy = typeof execution.network === "string" ? execution.network : "explicit";

  // Tool instances of the adapters that run their own process (not the composite bridge): planned before the items.
  const toolsConfig = isPlainObject(config.tools) ? config.tools : {};
  /** The time limit of a tool: its own `tools.<id>.timeoutSeconds` when set, else the global `execution.timeoutSeconds`. */
  const timeoutOf = (toolId: string): number => {
    const body = toolsConfig[toolId];
    const own = isPlainObject(body) ? body.timeoutSeconds : undefined;
    return typeof own === "number" && Number.isFinite(own) && own >= 1 ? own : timeoutSeconds;
  };
  const externals = new Map<string, { adapter: ExternalAdapter; plan: ExternalPlan }>();
  /** The image.json name of an item's tool (the adapter manifest's toolName). */
  const imageToolOf = (i: PlanItem): string => externals.get(i.tool)?.plan.imageTool ?? externals.get(i.tool)?.adapter.manifest.toolName ?? i.versions.tool ?? i.tool;
  for (const tool of universe.tools) {
    if (tool.parent) continue;
    const body = toolsConfig[tool.id];
    const adapter = externalAdapter(isPlainObject(body) && typeof body.adapter === "string" ? body.adapter : null);
    const first = pairs.find((p) => p.tool.id === tool.id);
    if (!adapter || !first) continue;
    const componentRoot = tool.component ? (inventory.classifications.find((c) => c.id === tool.component)?.componentRoot ?? null) : null;
    // Beyond the common input, adapters that read the resolved configuration get it with its selection.
    const planInput = {
      dir,
      env,
      tool: tool.id,
      capability: first.capability,
      componentRoot,
      timeoutSeconds: timeoutOf(tool.id),
      config: effective.config,
      selection: selEff,
      // Under a CI policy the discovery settings are the policy's: an adapter discovers the project's own way itself.
      ...(policy ? { policyDir: configDir } : { inventory }),
    };
    // Under a CI policy the trust table of the governed path decides what an adapter may do (core/governed).
    const planned = policy ? governExternalPlan(adapter.manifest.id, tool.id, adapter.plan(planInput)) : adapter.plan(planInput);
    externals.set(tool.id, { adapter, plan: planned });
    for (const f of planned.configFiles) hashes.set(f.file, canonicalDigest(f.sha256));
  }
  /**
   * A pair switched on only "when available" whose tool is not available here (an adapter that runs its own process
   * and reports unavailable at planning). Required pairs keep today's behaviour (blocker or run-time block).
   */
  const missingHere = (p: PairEval): boolean => {
    if (p.eff.when !== "available" || p.tool.parent !== null) return false;
    const ext = externals.get(p.tool.id);
    return ext !== undefined && ext.plan.availability.status !== "available";
  };

  const inclusionOf = (toolId: string): Inclusion[] => {
    const field: ResolvedField | undefined =
      effective.fields[encodePointer(["tools", toolId, "adapter"])] ??
      Object.values(effective.fields).find((f) => f.pointer.startsWith(`${encodePointer(["tools", toolId])}/`));
    if (!field) return [{ kind: "adapter", entry: null, source: `adapter:${toolId}`, file: null, reason: null, matched: [] }];
    if (field.layer === "template") {
      const entries = effective.templates.active.filter((a) => a.chain.includes(field.source));
      if (entries.length > 0) {
        return entries.map((a) => ({ kind: "template" as const, entry: a.id, source: field.source, file: field.file, reason: a.reason, matched: [...(a.matched ?? [])] }));
      }
    }
    return [{ kind: field.layer === "template" ? "template" : field.layer === "defaults" ? "adapter" : "project", entry: null, source: field.source, file: field.file, reason: null, matched: [] }];
  };

  // 5. Items.
  const items: PlanItem[] = [];
  /** Items whose capability claim has no verifiable contract: they run, but never cover a capability or a category. */
  const uncredited = new Map<string, string>();
  for (const p of pairs) {
    const bridge = p.tool.parent === ADAPTER_ID;
    const subId = bridge ? p.tool.id.slice(ADAPTER_ID.length + 1) : null;
    const sub = subId ? subchecks.get(subId) : undefined;
    const subPlan = subId ? subPlans.get(subId) : undefined;
    // On only "when available" with its tool missing here: it does not run and never blocks (reported apart).
    const ext = externals.get(p.tool.id);
    const networkExclusion = policy && ext && isOn(p) ? governedNetworkExclusion(ext.adapter.manifest.id, ext.plan, networkPolicy) : null;
    const notHere = isOn(p) && missingHere(p);
    const on = isOn(p) && !notHere && networkExclusion === null;
    const onlyDecision: SelectionDecision = { selector: "--only", value: false, layer: "call", source: "--only", file: null, path: null, pointer: "", specificity: 0 };
    const decision = p.onlyExcluded ? onlyDecision : p.eff.decision;
    const reason = p.onlyExcluded ? "ONLY_EXCLUDED" : p.eff.reason;
    const origin = stateOrigin(decision, reason);
    const executable = bridge || ext !== undefined;
    const adapterId = bridge ? ADAPTER_ID : (ext?.adapter.manifest.id ?? null);
    const id = `${p.tool.id}#${p.capability}`;
    let reasonCode: string;
    let reasonMessage: string;
    if (networkExclusion !== null) {
      reasonCode = "GOVERNED_NETWORK_EXCLUDED";
      reasonMessage = networkExclusion;
    } else if (notHere) {
      reasonCode = "NOT_AVAILABLE_HERE";
      reasonMessage = t("plan_reason_not_available_here", { tool: p.tool.id, reason: ext?.plan.availability.reason ?? "-" });
    } else if (on && !executable) {
      reasonCode = "NO_EXECUTABLE_ADAPTER";
      reasonMessage = t("plan_reason_no_adapter", { tool: p.tool.id, where: where(decision) });
    } else if (supersededOf(p)) {
      const replaced = supersededOf(p)!;
      reasonCode = replaced.reason.code;
      reasonMessage = replaced.reason.message;
    } else if (on) {
      reasonCode = reason === "LOCKED_REQUIRED" ? "LOCKED" : "SELECTED";
      reasonMessage = t(reason === "LOCKED_REQUIRED" ? "plan_reason_locked" : "plan_reason_selected", { selector: decision?.selector ?? "-", where: where(decision) });
    } else if (reason === "ONLY_EXCLUDED") {
      reasonCode = "ONLY_EXCLUDED";
      reasonMessage = t("plan_reason_only", { only: request.only.join(", ") });
    } else if (reason === "ABOVE_TIER") {
      // Above the profile's tier (ADR-0022): listed, off, with the profile that runs it and the way to switch it on.
      reasonCode = "ABOVE_PROFILE_TIER";
      reasonMessage = t(p.tool.tier === "main" ? "plan_reason_above_tier_main" : "plan_reason_above_tier_extended", { tool: p.tool.id });
    } else if (reason === "NOT_SELECTED" || !decision) {
      reasonCode = "NOT_SELECTED";
      reasonMessage = t("plan_reason_not_selected");
    } else {
      reasonCode = "DISABLED";
      reasonMessage = t("plan_reason_disabled", { selector: decision.selector, where: where(decision) });
    }
    const includedBy = inclusionOf(bridge ? ADAPTER_ID : p.tool.id);
    const files = new Set<string>();
    /** Files of the configuration folder (relative to it), as opposed to the files an adapter names. */
    const fromConfig = new Set<string>();
    for (const d of [decision, ...p.eff.overridden]) if (d?.file) fromConfig.add(d.file);
    for (const inc of includedBy) if (inc.file) fromConfig.add(inc.file);
    for (const f of fromConfig) files.add(f);
    for (const f of ext?.plan.configFiles ?? []) files.add(f.file);
    const bridgeConfig = bridge && subId ? bridgeConfigs.files.find((f) => f.subcheck === subId) : undefined;
    if (bridgeConfig) files.add(bridgeConfig.file);
    const effectiveCmd = bridge && on && subId && isConfigurable(subId) && invoked.has(subId) ? effectiveCommand(subId, { config: bridgeConfig?.file ?? null, secrets: selection.secrets }) : null;
    const unproven = ext?.plan.uncredited?.[p.capability];
    if (unproven !== undefined) uncredited.set(id, unproven);
    const limitations = [...(sub?.limitations ?? []), ...(ext?.plan.limitations ?? []), ...(unproven !== undefined ? [unproven] : [])];
    const network = ext ? ext.plan.network : bridge && limitations.some((l) => /network/i.test(l));
    const itemCommand: PlanCommand | null = ext
      ? on
        ? { invocation: p.tool.id, ...ext.plan.command, args: [...ext.plan.command.args], env: { ...ext.plan.command.env } }
        : null
      : on && executable && command
        ? { ...command, args: [...command.args], env: { ...command.env }, stdin: command.stdin ? { ...command.stdin } : null }
        : null;
    const granularity: PlanItem["granularity"] = p.tool.component ? "component" : "workspace";
    const languages = ext?.adapter.manifest.languages;
    const refs = (p.tool.component ? componentRefs.filter((c) => c.id === p.tool.component) : componentRefs).filter((c) => !languages || (c.language !== null && languages.includes(c.language)));
    const available = runtime.available;
    items.push({
      id,
      identity: contentHash({
        tool: p.tool.id,
        capability: p.capability,
        adapter: adapterId,
        granularity,
        components: refs.map((c) => c.id),
        command: itemCommand ? { executable: itemCommand.executable, args: itemCommand.args, stdin: itemCommand.stdin } : null,
      }),
      tool: p.tool.id,
      ...(p.tool.tier !== "core" ? { tier: p.tool.tier } : {}),
      adapter: adapterId,
      subcheck: subId,
      label: (sub ? subcheckLabel(ADAPTER_ID, sub) : null) ?? ext?.plan.label ?? p.tool.id,
      category: capCategory.get(p.capability) ?? null,
      capabilities: [p.capability],
      components: refs,
      languages: uniqueSorted(refs.map((c) => c.language).filter((l): l is string => l !== null)),
      granularity,
      scope: { requested: request.scope, effective: bridge || ext ? "full" : request.scope, context: bridge ? [...(qualityBridgeManifest.minimumContext ?? ["workspace"])] : [granularity] },
      requirement: !on ? "optional" : subPlan?.skipMeans === "not_applicable" ? "conditional" : "required",
      conditions: [...(sub?.conditions ?? []), ...(ext?.plan.conditions ?? [])],
      limitations,
      ...(unproven !== undefined ? { uncredited: unproven } : {}),
      reason: { code: reasonCode, message: reasonMessage },
      origin: originOf(decision, reason),
      includedBy,
      state: {
        enabled: on,
        origin,
        originLabel: origin ? t(`plan_origin_${origin}`, { source: (decision?.source ?? "-").replace(/^profile:/, ""), file: decision?.file ?? "-" }) : t("plan_origin_none"),
        reason,
        decision,
        overridden: p.eff.overridden,
        runOnly: decision?.layer === "call" && decision.source !== "--profile",
        locked: p.eff.locked ?? [],
        ...(p.eff.when && !p.onlyExcluded ? { when: p.eff.when } : {}),
      },
      command: itemCommand,
      runtime: ext ? ext.plan.runtime : bridge ? { name: "python", interpreter: runtime.interpreter, available } : null,
      versions: {
        adapter: bridge ? qualityBridgeManifest.adapterVersion : (ext?.adapter.manifest.adapterVersion ?? null),
        tool: bridge ? qualityBridgeManifest.toolName : (ext?.adapter.manifest.toolName ?? null),
        toolVersion: bridge ? runtime.toolVersion : (ext?.plan.toolVersion ?? null),
        rules: null,
      },
      // Under a CI policy the configuration folder is not the analyzed one: its files are named by absolute path, so the
      // run checks them where they are (the policy), never in the snapshot of the commit.
      configFiles: [...files].sort().map(fileRef).map((f) => (configDir !== dir && fromConfig.has(f.file) && !isBuiltinRef(f.file) && !path.isAbsolute(f.file) ? { ...f, file: path.join(configDir, ...f.file.split("/")) } : f)),
      network,
      networkKind: network ? "bridge" : "none",
      networkReason: t(network ? (ext ? "plan_network_reason_declared" : "plan_network_reason_subcheck") : "plan_network_reason_none"),
      effects: {
        readsCode: true,
        writesOutputs: bridge || ext !== undefined,
        mayChangeCode: false,
        executesProjectCode: limitations.some((l) => /executes project code/i.test(l)),
        workspaceWrites: bridge ? [...(qualityBridgeManifest.redirection?.unavoidableWorkspaceWrites ?? [])] : [],
        ...(bridge && qualityBridgeManifest.redirection?.workspaceWriteNotes
          ? { workspaceWriteNotes: { ...qualityBridgeManifest.redirection.workspaceWriteNotes } }
          : {}),
        ...(ext?.plan.effects ?? {}),
      },
      limits: { timeoutSeconds: ext ? timeoutOf(p.tool.id) : timeoutSeconds },
      output: ext ? ext.plan.output : { format: "json", schema: bridge ? "bridge-response.schema.json" : null },
      dependsOn: [],
      availability: !executable
        ? { status: "not_executable", reason: t("plan_reason_no_adapter", { tool: p.tool.id, where: where(decision) }) }
        : ext
          ? ext.plan.availability
          : available
          ? { status: "available", reason: null }
          : { status: "unavailable", reason: runtime.pythonMissing ? t("plan_python_missing", { python: runtime.logical }) : t("plan_sidecar_missing") },
      bridge: bridge && subPlan ? { skipMeans: subPlan.skipMeans, invoked: invoked.has(subId as string), ...(effectiveCmd ? { effectiveCommand: effectiveCmd } : {}) } : null,
    });
  }
  const unique = dedupeItems(items);
  const willRun = unique.filter((i) => i.state.enabled && i.availability.status !== "not_executable");
  const notApplicable = unique.filter((i) => !willRun.includes(i));

  // 6. Requirements (what the profile, templates, project and policy select, without this run's flags) and coverage.
  const parentOf = (toolId: string): string | null => universe.tools.find((x) => x.id === toolId)?.parent ?? null;
  const claims = (i: PlanItem, selector: string): boolean => {
    if (!coverSelectors(i, parentOf(i.tool)).includes(selector)) return false;
    return !(uncredited.has(i.id) && /^(capability|category):/.test(selector));
  };
  const coveredBy = (selector: string, pool: PlanItem[]): string[] => pool.filter((i) => claims(i, selector)).map((i) => i.id);
  const requirements: PlanRequirement[] = [];
  for (const cap of selBase.items.filter((i) => i.kind === "capability" && i.enabled)) {
    let requiredBy = cap.decision;
    if (!requiredBy) {
      const pair = pairs.find((p) => p.capability === cap.id && p.base?.enabled);
      requiredBy = pair?.base?.decision ?? null;
    }
    requirements.push({
      selector: cap.selector,
      kind: "capability",
      category: capCategory.get(cap.id) ?? null,
      requiredBy,
      coveredBy: coveredBy(cap.selector, willRun),
      ...(cap.when ? { when: cap.when } : {}),
    });
  }
  for (const lock of selBase.locks) {
    if (requirements.some((r) => r.selector === lock.selector)) continue;
    requirements.push({ selector: lock.selector, kind: "lock", category: null, requiredBy: lock, coveredBy: coveredBy(lock.selector, willRun) });
  }
  const uncovered: UncoveredRequirement[] = [];
  const notApplicableHere: NotApplicableRequirement[] = [];
  const capLabel = new Map(createCoreCatalog().toDocument().capabilities.map((c) => [c.id, c.label]));
  const projectLanguages = uniqueSorted(componentRefs.map((c) => c.language).filter((l): l is string => l !== null));
  for (const r of requirements) {
    if (r.coveredBy.length > 0) continue;
    const candidates = unique.filter((i) => i.availability.status !== "not_executable" && claims(i, r.selector));
    const unproven = unique.filter((i) => i.availability.status !== "not_executable" && i.state.enabled && uncredited.has(i.id) && coverSelectors(i, parentOf(i.tool)).includes(r.selector));
    const effCap = r.kind === "capability" ? selEff.items.find((i) => i.selector === r.selector) : undefined;
    const runDecision = candidates.find((i) => i.state.runOnly)?.state.decision ?? (effCap?.decision?.layer === "call" ? effCap.decision : null);
    let reason: UncoveredRequirement["reason"];
    let disabledBy: SelectionDecision | null = null;
    if (unproven.length > 0 && !candidates.some((c) => c.state.enabled)) reason = "EVIDENCE_MISSING";
    else if (candidates.length === 0) reason = "NO_EXECUTABLE_CHECK";
    else if (runDecision) {
      reason = "DISABLED_FOR_RUN";
      disabledBy = runDecision;
    } else {
      reason = "CHECKS_DISABLED";
      disabledBy = candidates.map((i) => i.state.decision).find((d): d is SelectionDecision => d !== null) ?? null;
    }
    const key = { NO_EXECUTABLE_CHECK: "plan_uncovered_no_check", DISABLED_FOR_RUN: "plan_uncovered_for_run", CHECKS_DISABLED: "plan_uncovered_checks_disabled", EVIDENCE_MISSING: "plan_uncovered_evidence_missing" }[reason];
    if (r.when === "available") {
      // On only where available: not applicable here, with the reason and the action; never a blocker.
      const capability = r.selector.startsWith("capability:") ? r.selector.slice("capability:".length) : r.selector;
      const label = capLabel.get(capability) ?? r.selector;
      const base = { ...r, when: r.when, label, languages: projectLanguages, candidates: candidates.map((i) => i.id), disabledBy };
      const missing = candidates.filter((i) => i.reason.code === "NOT_AVAILABLE_HERE");
      // A declared instance without a setting JGates cannot guess (a target URL, a reference revision): configure it
      // first (the options form), and say when the tool must still be prepared after that.
      const unset = missing.map((i) => ({ item: i, settings: missingSettings(i.adapter, configuredTools[i.tool]) })).find((u) => u.settings.length > 0);
      // An e2e or migration check without the project's compose services: one cause (SERVICES_REQUIRED) and one action
      // (set the services up), never a missing tool.
      const withoutServices = missing.filter((i) => externals.get(i.tool)?.plan.requires === "services");
      if (withoutServices.length > 0) {
        const tools = uniqueSorted(withoutServices.map((i) => i.tool));
        const cause = resolveReason("SERVICES_REQUIRED");
        notApplicableHere.push({
          ...base,
          disabledBy: null,
          reasonCode: "SERVICES_REQUIRED",
          message: t("plan_na_services_required", { label, tools: tools.join(", ") }),
          adapters: [],
          action: { ...emptyAction("configure-services"), adapter: withoutServices[0]?.adapter ?? null, tools, ...(cause.action.route ? { route: cause.action.route } : {}), label: cause.action.label },
        });
      } else if (unset) {
        const tools = [unset.item.tool];
        const prepareNext = unset.item.runtime !== null && !unset.item.runtime.available;
        const what = unset.settings.map((s) => t(`plan_na_setting_${s}`)).join("; ");
        notApplicableHere.push({
          ...base,
          disabledBy: null,
          reasonCode: "SETUP_REQUIRED",
          message: t(prepareNext ? "plan_na_configure_then_prepare" : "plan_na_configure_instance", { label, tool: unset.item.tool, settings: unset.settings.join(", "), what }),
          adapters: [],
          action: { ...prepareAction(unset.item.adapter, tools), kind: "configure-tool", settings: unset.settings, prepareNext },
        });
      } else if (missing.some((i) => i.adapter === "codeql")) {
        // CodeQL is customer supplied and prepared into its own volume after the user accepts its terms: one cause
        // (CUSTOMER_SUPPLIED) and one action (prepare it), never a TOOL_MISSING offer of the tools image.
        const tools = uniqueSorted(missing.filter((i) => i.adapter === "codeql").map((i) => i.tool));
        const cause = resolveReason("CUSTOMER_SUPPLIED", { tool: "CodeQL" });
        notApplicableHere.push({
          ...base,
          disabledBy: null,
          reasonCode: "CUSTOMER_SUPPLIED",
          message: cause.message,
          adapters: [],
          action: { ...prepareAction("codeql", tools), kind: "prepare-codeql", command: cause.action.command ?? "", label: cause.action.label },
        });
      } else if (missing.length > 0 && toolsMissingFromImage(missing.map(imageToolOf), env).length > 0) {
        // The tools image lacks the tool: one shared cause and action (the image of this release), never a per-tool
        // install offer.
        const tools = uniqueSorted(missing.map((i) => i.tool));
        const cause = toolMissingReason(toolsMissingFromImage(missing.map(imageToolOf), env), env);
        notApplicableHere.push({
          ...base,
          disabledBy: null,
          reasonCode: "TOOL_MISSING",
          message: t("plan_na_tool_not_in_image", { label, tools: tools.join(", "), reason: cause.message }),
          adapters: [],
          action: { ...emptyAction("prepare-image"), adapter: missing[0]?.adapter ?? null, tools },
        });
      } else if (missing.length > 0) {
        const tools = uniqueSorted(missing.map((i) => i.tool));
        notApplicableHere.push({
          ...base,
          disabledBy: null,
          reasonCode: "TOOL_MISSING",
          message: t("plan_na_tool_missing", { label, tools: tools.join(", "), reason: missing.map((i) => i.availability.reason ?? i.tool).join("; ") }),
          adapters: [],
          action: prepareAction(missing[0]?.adapter ?? null, tools),
        });
      } else if (reason === "NO_EXECUTABLE_CHECK") {
        const explained = explainMissing({ capability, label, languages: projectLanguages, templates: effective.templates, dir, roots: componentRefs.map((c) => c.root) }, t);
        notApplicableHere.push({ ...base, ...explained });
      } else {
        const naKey = { DISABLED_FOR_RUN: "plan_na_for_run", CHECKS_DISABLED: "plan_na_checks_disabled", EVIDENCE_MISSING: "plan_na_evidence_missing" }[reason];
        const tools = uniqueSorted(candidates.map((i) => i.tool));
        notApplicableHere.push({
          ...base,
          reasonCode: reason,
          message: t(naKey, { label, by: disabledBy ? (disabledBy.file ? where(disabledBy) : disabledBy.source) : "-", detail: unproven.map((i) => uncredited.get(i.id)).join("; ") }),
          adapters: [],
          action: reason === "EVIDENCE_MISSING"
            ? { ...emptyAction("configure-tool"), tools }
            : {
                ...emptyAction("enable-check"),
                tools,
                // A tool selector reaches its other capability rows and its composite children.
                affects: uniqueSorted(unique.filter((item) => {
                  const parent = parentOf(item.tool);
                  return tools.includes(item.tool) || (parent !== null && tools.includes(parent));
                }).flatMap((item) => item.capabilities)),
              },
        });
      }
      continue;
    }
    uncovered.push({
      ...r,
      reason,
      message: t(key, { selector: r.selector, by: disabledBy ? (disabledBy.file ? where(disabledBy) : disabledBy.source) : "-", detail: unproven.map((i) => uncredited.get(i.id)).join("; ") }),
      disabledBy,
      runOnly: reason === "DISABLED_FOR_RUN",
      candidates: candidates.map((i) => i.id),
    });
  }

  // 7. What --skip and --only changed, relative to the plan without them.
  const baseOn = new Map(pairs.map((p) => [`${p.tool.id}#${p.capability}`, p.base?.enabled ?? false]));
  const overridesOut: SelectionOverride[] = [];
  for (const selector of request.only) {
    overridesOut.push({
      source: "--only",
      selector,
      value: true,
      items: unique.filter((i) => i.state.enabled && i.state.decision?.selector === selector && i.state.decision.source === "--only" && baseOn.get(i.id) !== true).map((i) => i.id),
    });
  }
  if (request.only.length > 0) {
    overridesOut.push({ source: "--only", selector: null, value: false, items: unique.filter((i) => i.state.reason === "ONLY_EXCLUDED" && baseOn.get(i.id) === true).map((i) => i.id) });
  }
  // A PII entity is not a plan item of its own: --skip pii:<entity> narrows the builtin-pii item when the entity ran.
  const piiEntityRan = (sel: SelectionResult, config: Record<string, unknown>, entity: string): boolean =>
    entityStates(config, sel).some((e) => e.id === entity && e.enabled);
  for (const selector of request.skip) {
    const piiEntity = selector.startsWith("pii:") ? selector.slice(4) : null;
    const piiItems =
      piiEntity !== null && piiEntityRan(selBase, baseline.config, piiEntity) && !piiEntityRan(selEff, effective.config, piiEntity)
        ? unique.filter((i) => i.adapter === "builtin-pii" && i.state.enabled).map((i) => i.id)
        : [];
    overridesOut.push({
      source: "--skip",
      selector,
      value: false,
      items:
        piiEntity !== null
          ? piiItems
          : unique.filter((i) => !i.state.enabled && i.state.decision?.selector === selector && i.state.decision.source === "--skip" && baseOn.get(i.id) === true).map((i) => i.id),
    });
  }
  const reduced = overridesOut.some((o) => !o.value && o.items.length > 0) || uncovered.some((u) => u.reason === "DISABLED_FOR_RUN");

  // 8. Forced templates without a compatible component.
  const incompatibilities: TemplateIncompatibility[] = [];
  for (const a of effective.templates.active) {
    if (a.reason !== "ALWAYS" && a.reason !== "REQUESTED") continue;
    const m = matches.get(a.id);
    if (!m) continue;
    if (approvable.some((c) => fits(c, m))) continue;
    const listed = approvable.map((c) => ({ id: c.id, language: c.language, framework: c.framework }));
    incompatibilities.push({
      code: "TEMPLATE_INCOMPATIBLE",
      template: a.id,
      source: a.source,
      activation: a.reason,
      match: m,
      components: listed,
      message: t("plan_template_incompatible", {
        template: a.id,
        source: a.source,
        activation: t(`plan_activation_${a.reason}`),
        match: [...m.languages, ...m.frameworks].join(", "),
        components: listed.length > 0 ? listed.map((c) => `${c.id} (${c.language ?? "-"}${c.framework ? `/${c.framework}` : ""})`).join(", ") : t("plan_no_components"),
      }),
    });
  }

  // 9. Network, approvability and blocking (fail-closed).
  const networkItems = unique.filter((i) => i.network && (i.state.enabled || i.bridge?.invoked)).map((i) => i.id);
  const policyRules = readPolicyRules(effective, policy);
  const warnings: PlanBody["warnings"] = policyRules.effects.map((effect) => {
    const reason = effect.reason === "raises" && !effect.applied ? "severity_selector" : effect.reason;
    return {
      code: effect.applied ? "POLICY_RULE_APPLIED" : "POLICY_RULE_NOT_APPLIED",
      message: t("plan_policy_rule_effect", {
        key: effect.key, field: effect.field, file: effect.file ?? effect.path ?? "-",
        reason: t(`plan_policy_rule_reason_${reason}`),
      }),
    };
  });
  const blockers: PlanBlocker[] = [];
  const runsAnyway = [...invoked].filter((s) => !bridgePairs.some((p) => p.tool.id === `${ADAPTER_ID}.${s}` && isOn(p))).sort();
  warnings.push(...duplicateScanners(superseded, bridgePairs.filter(isOn).map((p) => ({ subcheck: subOf(p), capability: p.capability }))));
  warnings.push(
    ...duplicateLinters(
      pairs.filter((p) => p.tool.parent === null && selectedPair(p)).map((p) => ({ tool: p.tool.id, adapter: adapterOfTool(p.tool.id), capability: p.capability })),
      bridgePairs.filter(isOn).map((p) => ({ subcheck: subOf(p), capability: p.capability })),
    ),
  );
  if (runsAnyway.length > 0) warnings.push({ code: "BRIDGE_RUNS_DISABLED", message: t("plan_runs_anyway", { subchecks: runsAnyway.join(", "), mode: selection.mode }) });
  const effectiveScope: PlanScopeKind = willRun.length > 0 && willRun.every((i) => i.scope.effective === "full") ? "full" : request.scope;
  const baseItems = request.scope === "changed" ? willRun.filter((i) => i.scope.effective === "full") : [];
  const againstBase = refs.base && refs.baseKind && baseItems.length
    ? { base: refs.base, baseKind: refs.baseKind, items: baseItems.map((i) => i.id) }
    : null;
  if (againstBase) for (const item of baseItems) item.scope.against = "base";
  const scopeNote = againstBase ? t("plan_scope_against_base") : effectiveScope !== request.scope ? t("plan_scope_widened", { scope: request.scope }) : null;
  if (scopeNote) warnings.push({ code: "SCOPE_WIDENED", message: scopeNote });
  // Settings an older configuration had that the current schema dropped (the migration reader's notices).
  for (const w of effective.warnings.filter((x) => x.code === "CONFIG_MIGRATED")) warnings.push({ code: w.code, message: w.message });
  const hard = uncovered.filter((u) => u.reason !== "DISABLED_FOR_RUN");
  if (hard.length > 0) blockers.push({ code: "REQUIREMENT_UNCOVERED", message: t("plan_blocker_uncovered", { count: hard.length, selectors: hard.map((u) => u.selector).join(", ") }), items: hard.map((u) => u.selector) });
  // A missing late tool may record an incomplete run. An explicit, required project check must be ready at start.
  const lateOnly = (i: PlanItem): boolean => i.adapter === ADAPTER_ID || externals.get(i.tool)?.plan.blocksPlan === false;
  const unavailableLateItems = willRun.filter((i) => i.availability.status !== "available" && lateOnly(i));
  const structural = structuralStops({ incompatibilities, requirements, willRun, unavailableLateItems, t });
  blockers.push(...structural);
  const blockedLateItems = new Set(structural.filter((b) => b.code === "TOOL_UNAVAILABLE" || b.code === "VERSION_OUT_OF_RANGE").flatMap((b) => b.items ?? []));
  const warnLateItems = unavailableLateItems.filter((i) => !blockedLateItems.has(i.id));
  const lateWarned = new Set<string>();
  // Tools of these items the image does not have: one shared TOOL_MISSING warning (the image's cause and action).
  const lateMissing = toolsMissingFromImage(warnLateItems.map(imageToolOf), env);
  if (lateMissing.length > 0) warnings.push({ code: "TOOL_MISSING", message: toolMissingReason(lateMissing, env).message });
  for (const i of warnLateItems) {
    if (!lateMissing.includes(imageToolOf(i))) {
      const message = i.availability.reason ?? i.tool;
      // One warning per reason: the bridge's subchecks share the same missing runtime.
      if (lateWarned.has(message)) continue;
      lateWarned.add(message);
      warnings.push({ code: "TOOL_UNAVAILABLE", message });
    }
  }
  const unavailable = willRun.filter((i) => i.availability.status !== "available" && !lateOnly(i));
  // Tools the image does not have: one shared TOOL_MISSING blocker with the image's action, whatever their number.
  const notInImage = toolsMissingFromImage(unavailable.map(imageToolOf), env);
  const imageless = unavailable.filter((i) => notInImage.includes(imageToolOf(i)));
  if (imageless.length > 0) {
    const cause = toolMissingReason(notInImage, env);
    blockers.push({ code: "TOOL_MISSING", message: cause.message, items: imageless.map((i) => i.id), action: cause.action });
  }
  const otherwise = unavailable.filter((i) => !imageless.includes(i));
  if (otherwise.length > 0) blockers.push({ code: "TOOL_UNAVAILABLE", message: otherwise[0]?.availability.reason ?? t("plan_sidecar_missing"), items: otherwise.map((i) => i.id) });
  // A configuration file a planned tool reads that does not parse blocks the plan, with the file and the line.
  const configTools = [...new Set(willRun.map((i) => i.tool))];
  const bridgeFileOf = (tool: string): string[] => bridgeConfigs.files.filter((f) => `${ADAPTER_ID}.${f.subcheck}` === tool).map((f) => f.file);
  const configExtra = Object.fromEntries(
    configTools.map((tool) => [tool, [...(externals.get(tool)?.plan.configFiles ?? []).map((f) => f.file), ...bridgeFileOf(tool)].map((f) => path.resolve(dir, f))]),
  );
  // The bindings are those of the configuration folder (the policy's, under a CI policy), never the analyzed files'.
  for (const bad of invalidToolConfigs(configDir, configTools, configExtra)) {
    blockers.push({
      code: "CONFIG_INVALID",
      message: t("plan_blocker_config_invalid", { file: bad.line === null ? bad.file : `${bad.file}:${bad.line}`, tools: bad.tools.join(", "), message: bad.message }),
      items: bad.tools,
    });
  }
  // A bound scanner configuration the sidecar would refuse blocks the plan here, with the binding that names it.
  for (const problem of bridgeConfigs.problems) {
    const items = willRun.filter((i) => i.tool === `${ADAPTER_ID}.${problem.subcheck}`).map((i) => i.id);
    blockers.push({ code: problem.code, message: t(`plan_blocker_${problem.code.toLowerCase()}`, { subcheck: problem.subcheck, file: problem.declared }), items });
  }
  if (networkPolicy === "deny" && networkItems.length > 0) blockers.push({ code: "NETWORK_DENIED", message: t("plan_network_denied", { items: networkItems.join(", ") }), items: networkItems });
  // The engine and the tools image (container-first): one blocker per problem with its reason and action, never one per item.
  if (willRun.length > 0 && toolsImageGateEnabled(env)) blockers.push(...toolsImagePreflight({ env, version: options.version ?? readVersion() }));
  // The project's dependencies (container-first): the key of every install unit a planned check needs, where each
  // check's tool comes from (the project's copy or JGates's), and the blockers of a governed plan (no lockfile).
  const container = toolsImageGateEnabled(env) ? containerInputs(env, options.container) : null;
  if (container) {
    const deps = planDependencies({
      dir,
      configDir,
      workspace: fs.existsSync(workspaceDir) ? workspaceId(workspaceDir) : "ws_unknown",
      classifications: inventory.classifications,
      items: unique,
      contractOf: (tool) => externals.get(tool)?.plan.contract,
      imageId: container.toolsImage,
      governed: options.bridgePolicy !== undefined,
      env,
    });
    for (const item of unique) {
      const source = deps.toolSources.get(item.id);
      if (source) item.toolSource = source;
    }
    if (options.container?.dependencyKeys === undefined) container.dependencyKeys = sortedRecord(deps.keys);
    // The fetch time of every advisory database a planned check reads (null: never fetched), so the plan hash and the
    // provenance of the results change when the data does.
    if (options.container?.dataTimestamps === undefined) {
      const needed = new Set(willRun.map((item) => databaseOfItem(item)).filter((id): id is DatabaseId => id !== null));
      if (needed.size > 0) {
        const fetched = readDataTimestampsSync(env, options.version ?? readVersion());
        container.dataTimestamps = sortedRecord(Object.fromEntries([...needed].map((id) => [id, fetched[id] ?? null])));
      }
    }
    blockers.push(...deps.blockers);
    // The images the custom tools run on: the project's extension image (out of date: EXTENSION_OUTDATED, with the
    // command that rebuilds it) and ready images named by reference. Their ids go into the plan, so the hash moves with them.
    const toolsRunning = new Set(willRun.map((i) => i.tool));
    const imageUses = [...externals.entries()]
      .filter(([id]) => toolsRunning.has(id))
      .map(([id, e]) => ({ tool: id, image: typeof e.plan.contract?.image === "string" ? e.plan.contract.image : "tools" }))
      .filter((u) => u.image !== "tools");
    if (imageUses.length > 0) {
      const planned = planImages({ projectDir: dir, workspace: fs.existsSync(workspaceDir) ? workspaceId(workspaceDir) : "ws_unknown", env, baseDigest: container.toolsImage, uses: imageUses });
      if (options.container?.extensionImages === undefined) container.extensionImages = planned.images;
      blockers.push(...planned.blockers);
    }
    // The project's compose services: the names the plan starts (part of the hash), the host effects the review lists,
    // and, in a governed plan, the effects the policy does not allow.
    const services = planServices({
      projectDir: dir,
      configDir,
      items: willRun,
      invocations: [...externals.entries()].map(([id, e]) => ({ id, ...(e.plan.contract ? { contract: e.plan.contract } : {}) })),
      governed: options.bridgePolicy !== undefined,
    });
    if (options.container?.services === undefined) container.services = services.services;
    warnings.push(...services.warnings);
    blockers.push(...services.blockers);
  }
  const blocked: PlanBlocker | null =
    willRun.length === 0
      ? requirements.length > 0
        ? { code: "PLAN_EMPTY", message: t("plan_blocked_empty", { count: requirements.length }), items: requirements.map((r) => r.selector) }
        : { code: "PLAN_EMPTY", message: t("plan_blocked_nothing") }
      : null;

  const limits = readExecutionBudgets(effective.config);
  const budgets: PlanBudgets = { ...limits, unbounded: [] };
  const containerLimits = (["memoryMegabytes", "processes"] as const).filter((key) => limits[key] !== null);
  if (containerLimits.length > 0) {
    const reportUnbounded = (subject: string, reason: string) => {
      budgets.unbounded.push({ subject, budgets: containerLimits, reason });
      const fields = containerLimits.map((key) => t(key === "memoryMegabytes" ? "plan_budget_memory" : "plan_budget_processes"));
      warnings.push({ code: "BUDGET_NOT_ENFORCED", message: t("plan_budget_unbounded", { subject, fields: fields.join(", "), reason }) });
    };
    const withoutStepContainer = stepMode(env) === "in-image" || !toolsImageGateEnabled(env);
    for (const item of willRun) {
      if (item.runtime?.name === "native") reportUnbounded(item.id, t("plan_budget_native"));
      else if (withoutStepContainer) reportUnbounded(item.id, t("plan_budget_no_step_container"));
    }
    for (const service of container?.services ?? []) reportUnbounded(`service:${service}`, t("plan_budget_compose"));
  }

  const wsId = fs.existsSync(workspaceDir) ? workspaceId(workspaceDir) : "ws_unknown";
  const body: PlanBody = {
    schemaVersion: PLAN_SCHEMA_VERSION,
    kind: PLAN_KIND,
    workspace: { path: workspaceDir, id: wsId },
    versions: {
      jgates: options.version ?? readVersion(),
      detector: inventory.detectorVersion,
      adapters: { ...(bridgePairs.length > 0 ? { [ADAPTER_ID]: qualityBridgeManifest.adapterVersion } : {}), ...Object.fromEntries([...externals.values()].map((e) => [e.adapter.manifest.id, e.adapter.manifest.adapterVersion])) },
      tools: { ...(bridgePairs.length > 0 ? { [qualityBridgeManifest.toolName]: runtime.toolVersion } : {}), ...Object.fromEntries([...externals.values()].map((e) => [e.adapter.manifest.toolName, e.plan.toolVersion])) },
    },
    profile: effective.profile ? { id: effective.profile.id, label: profileLabelText(effective.profile.id, effective.profile.label), chain: effective.profile.chain.map((c) => ({ ...c })), tier: selEff.tier } : null,
    // The plan pins the resolved objects and keeps the original references in the request.
    scope: { requested: request.scope, effective: effectiveScope, paths: request.paths, base: refs.base, baseKind: refs.baseKind, head: refs.head, note: scopeNote, origin, ...(request.scope === "changed" ? { againstBase } : {}) },
    selection: { request, overrides: overridesOut, reduced },
    components,
    templates: {
      active: effective.templates.active.map((a) => ({ id: a.id, source: a.source, reason: a.reason, matched: [...(a.matched ?? [])], chain: [...a.chain], ...supportOf(a.source) })),
      inactive: effective.templates.inactive.map((a) => ({ id: a.id, source: a.source, reason: a.reason })),
    },
    incompatibilities,
    invocations: [
      ...(command ? [{ id: ADAPTER_ID, adapter: ADAPTER_ID, command, subchecks: [...invoked].sort(), runsAnyway }] : []),
      ...[...externals.entries()]
        .filter(([id]) => pairs.some((p) => p.tool.id === id && isOn(p) && !missingHere(p)))
        .map(([id, e]) => ({ id, adapter: e.adapter.manifest.id, command: { invocation: id, ...e.plan.command, args: [...e.plan.command.args], env: { ...e.plan.command.env } }, subchecks: [], runsAnyway: [], ...(e.plan.contract ? { contract: e.plan.contract } : {}) })),
    ],
    groups: { willRun, notApplicableOrDisabled: notApplicable, uncoveredRequirements: uncovered, notApplicableRequirements: notApplicableHere },
    requirements,
    network: { policy: networkPolicy, required: networkItems.length > 0, items: networkItems },
    architecture: architectureOf(configDir),
    inputs: {
      configFiles: [...hashes.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([file, hash]) => ({ file, sha256: hash })),
      inventoryHash: contentHash({
        detectorVersion: inventory.detectorVersion,
        mode: inventory.mode,
        templatesActive: inventory.templatesActive,
        configFile: inventory.configFile,
        classifications: inventory.classifications,
        languages: inventory.languages,
        inconsistencies: inventory.inconsistencies,
      }),
      configHash: contentHash(effective.config),
      ...(container ? { container } : {}),
    },
    approvable: blocked === null && blockers.length === 0,
    blocked,
    blockers,
    warnings,
    ...(policyRules.effects.length > 0 ? { policyRules } : {}),
    ...(Object.values(limits).some((value) => value !== null) ? { budgets } : {}),
  };
  // JSON round trip: the hash is computed over exactly what is written and read back.
  const clean = JSON.parse(JSON.stringify(body)) as PlanBody;
  const plan: Plan = { ...clean, planHash: `sha256:${"0".repeat(64)}`, createdAt: (options.now ?? new Date()).toISOString(), changes: null };
  const schemaProblems = validatePlanDocument(plan);
  if (schemaProblems.length > 0) {
    plan.approvable = false;
    plan.blockers.push({
      code: "PLAN_SCHEMA_INVALID",
      message: t("plan_blocker_schema_invalid", { detail: schemaProblems.join("; ") }),
    });
  }
  plan.planHash = computePlanHash(plan);
  if (options.compare !== false) {
    const home = options.home ?? resolveHome({ env });
    const previous = readLastPlan(home, wsId);
    if (previous) plan.changes = diffPlans(previous, plan);
    // The tools that arrived since the last run (an upgrade brings new tools, ADR-0022); not part of the hash.
    plan.newSinceLastRun = newSinceLastRun(home, wsId, clean.groups.willRun);
  }
  return { ok: true, plan };
}
