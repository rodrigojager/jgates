// The plan of an independent Semantic run: what will run (the methods), with which provider, model and limits,
// what it needs first (its own prerequisites: a configured provider and the semantic-gate package) and which Quality
// report, if any, is attached as evidence. A Semantic-only run never needs a Quality run: the Quality history is not a
// prerequisite. The plan is deterministic for the same settings (planHash); building it never calls a provider.
import fs from "node:fs";
import path from "node:path";
import { listRuns } from "../artifacts/index.js";
import { resolveHome } from "../home/index.js";
import { contentHash, workspaceId } from "../ids/index.js";
import { computeSourceIdentity } from "../gates/source.js";
import { readSemanticState, semanticPackageAvailable } from "../../adapters/semantic-gate/index.js";
import { investigationBackendOf, type InvestigationBackendKind } from "../providers/index.js";
import { cliLoginForPlan, isCliProviderId } from "../providers/cli-status.js";
import { resolveSecret } from "../secrets/index.js";
import { translator } from "../../i18n/index.js";
// The registry of investigation modules (importing it registers every built-in module, the security-audit baseline too).
import { investigationModuleFor, SEMANTIC_MODULES, unavailableModules } from "../semantic-modules/index.js";
import { REPRODUCTION_METHOD, confirmByReproductionModule } from "../semantic-modules/reproduction/index.js";
import { ASVS_REVIEW_METHOD, ASVS_REVIEW_REFUSALS } from "../semantic-modules/asvs-review/index.js";
import { decideApplicability, DEFAULT_CALLS, settingsRefusalOf, type InvestigationModule, type UnmetPrerequisite } from "../semantic-executor/index.js";
import { TEST_RECIPES } from "../regressions/runner.js";
import { matchesPath, prepareScopeRun, resolveWithWorkspace, scopeControls, type ScopeControls, type ScopeRequest, type SemanticPurpose, type SemanticRigor, type SemanticScopeResolution } from "../semantic-scope/index.js";
import { semanticRunsDir } from "./store.js";
import { qualityInputFreshness, type QualityInputFreshness } from "./quality.js";
import { checkInstructions, instructionProblemMessage, type CustomizedPart, type InstructionSource } from "../semantic-instructions/index.js";
import { instructionLocation, instructionMethods } from "./instructions.js";
import { resolveRunOptions, runOptionsIdentity, type EffectiveRunOption } from "./run-options.js";
import { semanticPolicyFor } from "../policy/semantic.js";
import { validationForecast, type ValidationForecast } from "../regressions/validation-plan.js";
import { CONTRIBUTOR_NEEDS_PROVIDER, assessmentOf, requestedAssessment } from "../semantic-contributor/mode.js";
import { repositorySummary, type RepositorySummary } from "../semantic-contributor/repository-summary.js";
import { isExcluded } from "../../adapters/semantic-gate/mask.js";

const t = translator("semantic");
const ts = translator("semantic-scope");
const tOptions = translator("run-options");

/** The general review: the method of the general-review purpose. */
export const GENERAL_REVIEW = "general-review";
/** The security-audit baseline (its module arrives with the security baseline; until then a plan names it as unavailable). */
export const SECURITY_AUDIT = "security-audit";

/** The methods each purpose plans; the scope controls are the same for all of them. */
export const PURPOSE_METHODS: Readonly<Record<SemanticPurpose, readonly string[]>> = { "general-review": [GENERAL_REVIEW], security: [SECURITY_AUDIT] };
/** Whether this build can execute a method: its investigation module is registered. */
export function methodAvailable(id: string): boolean {
  return investigationModuleFor([id]) !== null;
}
/** Methods that read the review context from the working tree (through the module's host tools). */
const WORKING_TREE_METHODS: ReadonlySet<string> = new Set([GENERAL_REVIEW, SECURITY_AUDIT]);
/**
 * At most this many methods in one selection (each one becomes its own Semantic run): every method of the catalog, so
 * a method added to the registry is selectable together with the others without touching this limit.
 */
export const MAX_SELECTED_METHODS = SEMANTIC_MODULES.length;
/** A method ID as the CLI, the API and the UI accept it. */
export const METHOD_ID_PATTERN = "^[a-z][a-z0-9-]{1,63}$";

/** One selectable Semantic method: a built-in module, available or not. */
export interface SemanticMethodInfo {
  id: string;
  title: string;
  /** Whether this build can execute it (its module was built). */
  available: boolean;
  /** Why it cannot run (its module's material is missing). */
  reason: string | null;
  /** The purposes that plan it by default (empty: only an explicit selection runs it). */
  purposes: SemanticPurpose[];
  /** Whether the method checks its own applicability before any context starts. */
  checksApplicability: boolean;
}

/** Every Semantic method this build knows, in the registry's order. */
export function semanticMethodCatalog(): SemanticMethodInfo[] {
  const purposesOf = (id: string): SemanticPurpose[] => (Object.entries(PURPOSE_METHODS) as Array<[SemanticPurpose, readonly string[]]>).filter(([, ids]) => ids.includes(id)).map(([p]) => p);
  return SEMANTIC_MODULES.map((entry) => {
    const module = investigationModuleFor([entry.method]);
    const missing = unavailableModules.find((u) => u.method === entry.method);
    return {
      id: entry.method,
      title: module?.title ?? entry.method,
      available: methodAvailable(entry.method),
      reason: missing ? missing.reason : null,
      purposes: purposesOf(entry.method),
      checksApplicability: typeof module?.applicability === "function",
    };
  });
}

/** Whether a method of the plan applies to this scope, as its module's own check answers before any context starts. */
export interface MethodApplicability {
  /** always: the module has no check. unchecked: not previewed (method unavailable, or the scope is blocked). */
  state: "applicable" | "not-applicable" | "always" | "unchecked" | "error" | "unavailable";
  unmet?: UnmetPrerequisite[];
  withheld?: Array<{ path: string; code: string; reason: string }>;
  code?: string;
  missing?: string;
  reason?: string;
}

export interface PlannedMethod {
  id: string;
  title: string;
  available: boolean;
  /** purpose: the purpose's default; explicit: named by --method / methods. */
  selectedBy: "purpose" | "explicit";
  /** The preview of the method's applicability check (the run checks it again with its own settings). */
  applicability: MethodApplicability;
  /**
   * Whether the project changes what the method is told (.jgates/ai-review) and which parts: the file and the hash of
   * each, never the text. The run reads the files again and records what it used.
   */
  instructions: PlannedInstructions;
}

export interface PlannedInstructions {
  customized: boolean;
  /** project: the workspace's own files. policy: the files of the CI policy the configuration is read from. */
  source: InstructionSource;
  parts: CustomizedPart[];
}

/** Which earlier run (and, optionally, which of its findings) confirm-by-reproduction starts from (CLI --from, --finding). */
export interface ReproductionSelection {
  /** The earlier Semantic run (sem_...); null: the newest earlier run with a needs-validation finding. */
  from: string | null;
  /** Candidate IDs of that run (C1...); empty: every needs-validation finding. */
  findings: string[];
}

/**
 * What a confirm-by-reproduction run will do, shown before it starts: how many findings it will try, the model calls it
 * may spend (the budget of the run) and that it runs the project's tests in a container without network.
 */
export interface ReproductionPlan extends ReproductionSelection {
  /** The earlier run the preview resolved (null when none could be). */
  seedRun: string | null;
  /** Findings the run will try (the run narrows it again to those with prepared dependencies). */
  findingsToTry: number;
  /** Findings of the earlier run it will not try, with the reason code each. */
  skipped: Array<{ candidateId: string; code: string }>;
  /** The model calls (and tokens) the run may spend at most. */
  budget: { maxCalls: number; maxTokens: number | null };
  /** Where the reproducers run: an ephemeral container of the tools image, without network, never on the host. */
  execution: { where: "container"; network: "none"; host: false; runners: string[] };
}

/**
 * What an asvs-review run will review, shown before it starts (the cost confirmation): the requirements of the project's
 * ASVS level that the latest Quality run's map does not show as examined by a deterministic check and that are not
 * recorded as not applicable, by chapter (one review context each), and the model calls the run may spend.
 */
export interface AsvsReviewPlan {
  /** The Quality run whose map decided what is not examined (null when the plan was refused). */
  qualityRun: string | null;
  /** Freshness of the Quality input used by this preview, when a run was selected. */
  qualityInput?: QualityInputFreshness;
  asvsVersion: string | null;
  level: number | null;
  /** How many requirements the run will review. */
  count: number;
  /** The requirement ids, in the order of the release file. */
  requirements: string[];
  /** The review units: one chapter each, one fresh context each. */
  units: Array<{ id: string; requirements: string[] }>;
  /** The model calls (and tokens) the run may spend at most. */
  budget: { maxCalls: number; maxTokens: number | null };
}

/** The candidate ID form --finding accepts. */
export const FINDING_ID_PATTERN = "^C[0-9]{1,4}$";

export interface SemanticBudget {
  maxCalls: number | null;
  maxTokens: number | null;
}

export interface SemanticPrerequisite {
  id: "provider" | "package" | "quality-history";
  ok: boolean;
  /** false: informative only (the Quality history is never required). */
  required: boolean;
  message: string;
}

export interface SemanticPlan {
  schemaVersion: 1;
  gate: "semantic";
  /** sha256 of what decides the run (methods, settings, attached Quality run), never of when it was built. */
  planHash: string;
  createdAt: string;
  workspace: { id: string; path: string };
  /** The purpose shortcut that picked the methods (CLI --purpose / API purpose); null when methods were named, and for the UI. */
  purpose: SemanticPurpose | null;
  /** Depth of the examination; independent of the scope. */
  rigor: SemanticRigor;
  /** Consumption limits asked for this run (null: the settings' limits apply); independent of the scope. */
  budget: SemanticBudget;
  /** The value of every run option this run uses, with where it came from (policy, request, project or default). */
  effectiveOptions: EffectiveRunOption[];
  /**
   * What the validation option will run, forecast before any proposal exists: its mode, at most how many proposals and
   * with which runners. What was selected and what ran is in the result.
   */
  validation: ValidationForecast;
  /** The resolved scope (subjects, context, impact, reuse, inherited coverage) and the controls that produced it. */
  scope: { controls: ScopeControls; resolution: SemanticScopeResolution };
  /** The methods to run, in order; with more than one, each one runs as its own Semantic run (one sem_ ID each). */
  methods: PlannedMethod[];
  /** purpose: the purpose decided the methods; explicit: the caller named them. */
  methodSelection: "purpose" | "explicit";
  settings: {
    state: "off" | "configured" | "invalid";
    provider: string | null;
    model: string | null;
    limits: { timeoutSeconds: number; maxCalls: number } | null;
    costPerCall: number | null;
    problems: string[];
  };
  prerequisites: SemanticPrerequisite[];
  /** none: a Semantic-only run needs no Quality run. attached: the Quality run given as evidence (or null). */
  quality: { requirement: "none"; attached: string | null };
  ready: boolean;
  blockers: Array<{ code: string; message: string }>;
  /** Only when confirm-by-reproduction is planned: what it starts from and what it will cost (absent in older plans). */
  reproduction?: ReproductionPlan | null;
  /** Only when asvs-review is planned: which requirements it reviews and what it may cost (absent in older plans). */
  asvsReview?: AsvsReviewPlan | null;
  /**
   * Only for a Contributor review whose scope resolved: what the repository expects of the change, read from the base
   * (core/semantic-contributor/repository-summary.ts). Shown in the preview and given to every stage as quoted data.
   */
  contributor?: { summary: RepositorySummary } | null;
}

export interface SemanticPlanRequest {
  workspacePath: string;
  /**
   * Where the review's configuration is read from when it is not the workspace (a CI policy, in governed use): the
   * semantic settings and the instruction files (.jgates/ai-review) then come only from it.
   */
  configDir?: string | null;
  home?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  /** A Quality run to attach as evidence: its run ID, or "latest" for the newest finished Quality run. */
  quality?: string | null;
  purpose?: SemanticPurpose;
  rigor?: SemanticRigor;
  budget?: Partial<SemanticBudget> | null;
  /** The scope to resolve (full, the recommended default, when absent). */
  scope?: ScopeRequest | null;
  /** Methods named explicitly (in order); absent or empty: the purpose's methods. */
  methods?: readonly string[] | null;
  /** The earlier run (and findings) confirm-by-reproduction starts from; only with that method. */
  reproduction?: Partial<ReproductionSelection> | null;
  /** The run options the person chose, by option ID (only overrides: an absent option inherits). */
  options?: Record<string, string> | null;
}

/** The module of a planned method: confirm-by-reproduction with the plan's selection, else the registered module. */
export function moduleForMethod(id: string, reproduction: ReproductionSelection | null | undefined): InvestigationModule | null {
  const registered = investigationModuleFor([id]);
  if (id !== REPRODUCTION_METHOD || !registered || !reproduction) return registered;
  return confirmByReproductionModule({ ...(reproduction.from ? { from: reproduction.from } : {}), ...(reproduction.findings.length > 0 ? { findings: reproduction.findings } : {}) });
}

/** The module a plan runs (one method per run), with the plan's reproduction selection. */
export function moduleForPlan(plan: Pick<SemanticPlan, "methods" | "reproduction">): InvestigationModule | null {
  const ids = plan.methods.map((m) => m.id);
  if (ids.length === 1 && ids[0] === REPRODUCTION_METHOD) return moduleForMethod(REPRODUCTION_METHOD, plan.reproduction ?? null);
  return investigationModuleFor(ids);
}

/** The selection of a request, normalized (null when nothing was named), or the problem it has. */
function reproductionSelection(raw: SemanticPlanRequest["reproduction"]): { value: ReproductionSelection | null } | { problem: string } {
  if (!raw) return { value: null };
  const from = typeof raw.from === "string" && raw.from.trim() !== "" ? raw.from.trim() : null;
  const findings = [...new Set((raw.findings ?? []).map((f) => String(f).trim()).filter((f) => f !== ""))];
  if (from !== null && !/^sem_[0-9]{8}T[0-9]{6}Z_[0-9a-f]{8}$/.test(from)) return { problem: from };
  const bad = findings.find((f) => !new RegExp(FINDING_ID_PATTERN).test(f));
  if (bad !== undefined) return { problem: bad };
  if (from === null && findings.length === 0) return { value: null };
  return { value: { from, findings } };
}

/**
 * The applicability of each method, as its module's own check answers on this scope (host-only, nothing is sent): the
 * same decision the run uses before starting its contexts.
 */
function previewApplicability(
  ids: readonly string[],
  options: { workspacePath: string; resolution: SemanticScopeResolution; rigor: SemanticRigor; env: NodeJS.ProcessEnv; home: string; wsId: string; reproduction: ReproductionSelection | null; backend: InvestigationBackendKind | null; settings: Parameters<typeof settingsRefusalOf>[1]; records?: Map<string, Record<string, unknown>> },
): Map<string, MethodApplicability> {
  const out = new Map<string, MethodApplicability>();
  const modules = new Map(ids.map((id) => [id, moduleForMethod(id, options.reproduction)]));
  const checked = ids.filter((id) => modules.get(id));
  for (const id of ids) {
    if (!methodAvailable(id)) out.set(id, { state: "unchecked", reason: "the method is not available in this build" });
  }
  if (checked.length === 0) return out;
  if (options.resolution.blockers.length > 0) {
    for (const id of checked) out.set(id, { state: "unchecked", reason: "the scope is blocked" });
    return out;
  }
  let prep: ReturnType<typeof prepareScopeRun>;
  try {
    prep = prepareScopeRun({ workspacePath: options.workspacePath, resolution: options.resolution, methods: ids, env: options.env });
  } catch (error) {
    for (const id of checked) out.set(id, { state: "unchecked", reason: `the scope could not be prepared: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}` });
    return out;
  }
  const withheld = prep.toExamine.flatMap((path) => {
    const refusal = settingsRefusalOf(path, options.settings);
    return refusal ? [{ path, code: refusal.code, reason: refusal.message }] : [];
  });
  const allowedBySettings = (p: string): boolean => settingsRefusalOf(p, options.settings) === null;
  const readable = (p: string): boolean => prep.guard.check(p).allowed && allowedBySettings(p);
  const readFile = (p: string): string | null => {
    try {
      return readable(p) ? prep.guard.read(p) : null;
    } catch {
      return null;
    }
  };
  // A folder that is never created: a module that looks at earlier runs sees the workspace's Semantic history.
  const runDir = path.join(semanticRunsDir(options.home, options.wsId), "plan-preview");
  for (const id of checked) {
    const module = modules.get(id)!;
    const answer = decideApplicability(module, { scope: prep, rigor: options.rigor, runDir, workspacePath: options.workspacePath, env: options.env, home: options.home, readableFiles: () => prep.guard.readable().filter(allowedBySettings), readable, readFile }, options.backend);
    if (answer.record) options.records?.set(id, answer.record);
    const first = answer.unmet[0];
    const state = !first ? (module.applicability || module.inFocus ? "applicable" : "always")
      : first.kind === "backend" ? "unavailable"
      : first.code === "APPLICABILITY_CHECK_FAILED" ? "error" : "not-applicable";
    out.set(id, {
      state,
      unmet: answer.unmet,
      ...(first ? { code: first.code, missing: first.missing, reason: first.reason } : {}),
      ...(withheld.length > 0 ? { withheld } : {}),
    });
  }
  return out;
}

/** Resolves a Quality run reference ("latest" or a run_ ID) in the Quality history; null when there is none. */
export function resolveQualityRun(home: string, wsId: string, ref: string): { runId: string; dir: string } | null {
  const runs = listRuns(home, wsId);
  const run = ref === "latest" ? runs.find((r) => !r.partial) : runs.find((r) => r.runId === ref);
  if (!run || !fs.existsSync(path.join(run.dir, "result.json"))) return null;
  return { runId: run.runId, dir: run.dir };
}

/**
 * An agent CLI provider (claude-code, codex-cli, opencode, antigravity-cli) that is not installed or not logged in as
 * JGates runs it: the review would end before its first stage, so it does not start (a queue as a whole). Checked
 * bounded in time (cliLoginForPlan); an unknown state does not block, the review's own check stays the last guard.
 * Other providers start no process here.
 */
function agentCliBlocker(provider: string | null, connection: boolean, command: string | null, env: NodeJS.ProcessEnv): { code: string; message: string } | null {
  if (connection || !provider || !isCliProviderId(provider) || investigationBackendOf(provider, false) !== "agent-cli") return null;
  const login = cliLoginForPlan(provider, { env, command });
  if (!login) return null;
  if (!login.installed) return { code: "SEMANTIC_AGENT_NOT_INSTALLED", message: t("semantic_blocker_agent_not_installed", { agent: login.name, install: login.install }) };
  if (login.state === "not-logged-in") return { code: "SEMANTIC_AGENT_NOT_LOGGED_IN", message: t("semantic_blocker_agent_not_logged_in", { agent: login.name, command: login.loginCommand.display }) };
  return null;
}

export function buildSemanticPlan(request: SemanticPlanRequest): SemanticPlan {
  const env = request.env ?? process.env;
  const home = request.home ?? resolveHome({ env });
  const workspacePath = path.resolve(request.workspacePath);
  const wsId = workspaceId(workspacePath);
  // The folder the review's configuration is read from: the workspace, or a CI policy apart from it (governed use).
  const location = instructionLocation(workspacePath, request.configDir);
  // Contributor (an assessment, never saved) is known before the settings: in a workspace without AI-review settings it
  // takes them from the person's preferences (core/semantic-contributor).
  const assessment = requestedAssessment({ overrides: request.options ?? undefined, policy: semanticPolicyFor(workspacePath, location.configDir, env), rigor: request.rigor ?? "standard" });
  const state = readSemanticState(workspacePath, { env, assessment, ...(location.governed ? { configDir: location.configDir } : {}) });
  const s = state.settings;
  const settings: SemanticPlan["settings"] = {
    state: state.state,
    provider: state.provider,
    model: state.model,
    limits: s ? { timeoutSeconds: s.timeoutSeconds, maxCalls: s.maxCalls } : null,
    costPerCall: s?.costPerCall ?? null,
    problems: state.problems,
  };
  const blockers: SemanticPlan["blockers"] = [];
  const keyName = state.effective?.apiKeyEnv.value;
  if (state.disabled) blockers.push({ code: "SEMANTIC_DISABLED", message: t("semantic_blocker_disabled") });
  else if (state.state === "off" && state.source === "contributor-preferences") blockers.push({ code: CONTRIBUTOR_NEEDS_PROVIDER, message: tOptions("semopt_assessment_needs_provider") });
  else if (state.state === "off") blockers.push({ code: "SEMANTIC_NOT_CONFIGURED", message: t("semantic_blocker_not_configured") });
  else if (state.state === "invalid") blockers.push({ code: "SEMANTIC_SETTINGS_INVALID", message: t("semantic_blocker_invalid", { problems: state.problems.join("; ") }) });
  else if (keyName && !resolveSecret(keyName, { env })) blockers.push({ code: "SEMANTIC_CREDENTIAL_MISSING", message: t("semantic_blocker_credential_missing", { name: keyName }) });
  else {
    const agent = agentCliBlocker(state.provider, state.effective?.kind === "connection", s?.command ?? null, env);
    if (agent) blockers.push(agent);
  }
  const providerOk = blockers.length === 0;
  const packageOk = semanticPackageAvailable(env);
  if (!packageOk) blockers.push({ code: "SEMANTIC_PACKAGE_MISSING", message: t("semantic_blocker_package") });
  let attached: string | null = null;
  if (request.quality) {
    const found = resolveQualityRun(home, wsId, request.quality);
    if (found) attached = found.runId;
    else blockers.push({ code: "QUALITY_RUN_NOT_FOUND", message: t("semantic_blocker_quality_not_found", { ref: request.quality }) });
  }
  const prerequisites: SemanticPrerequisite[] = [
    { id: "provider", ok: providerOk, required: true, message: providerOk ? t("semantic_prereq_provider_ok", { provider: state.provider ?? "-" }) : (blockers[0]?.message ?? "") },
    { id: "package", ok: packageOk, required: true, message: t(packageOk ? "semantic_prereq_package_ok" : "semantic_blocker_package") },
    { id: "quality-history", ok: true, required: false, message: t("semantic_prereq_quality_none") },
  ];
  const purpose: SemanticPurpose = request.purpose ?? "general-review";
  const rigor: SemanticRigor = request.rigor ?? "standard";
  const budget: SemanticBudget = { maxCalls: request.budget?.maxCalls ?? null, maxTokens: request.budget?.maxTokens ?? null };
  const explicit = (request.methods ?? []).filter((m) => typeof m === "string" && m !== "");
  const methodSelection: SemanticPlan["methodSelection"] = explicit.length > 0 ? "explicit" : "purpose";
  const methodIds = methodSelection === "explicit" ? [...new Set(explicit)] : [...(PURPOSE_METHODS[purpose] ?? [GENERAL_REVIEW])];
  const catalog = semanticMethodCatalog();
  if (methodIds.length > MAX_SELECTED_METHODS) blockers.push({ code: "SEMANTIC_TOO_MANY_METHODS", message: t("semantic_blocker_too_many_methods", { count: methodIds.length, max: MAX_SELECTED_METHODS }) });
  for (const id of methodIds) {
    if (!catalog.some((m) => m.id === id)) blockers.push({ code: "SEMANTIC_METHOD_UNKNOWN", message: t("semantic_blocker_method_unknown", { method: id, known: catalog.map((m) => m.id).join(", ") }) });
    else if (!methodAvailable(id)) blockers.push({ code: "SEMANTIC_METHOD_UNAVAILABLE", message: ts("scope_plan_method_unavailable", { method: id }) });
  }
  // The project's own instructions (.jgates/ai-review of that folder). A file that cannot be used blocks the plan,
  // whichever method it is for: a review never starts with instructions the person believes are customized and are not.
  const instructions = checkInstructions(location, instructionMethods());
  for (const p of instructions.problems) blockers.push({ code: p.code, message: instructionProblemMessage(p) });
  const instructionsOf = (id: string): PlannedInstructions => {
    const resolved = instructions.methods.get(id);
    return { customized: resolved?.customized ?? false, source: instructions.source, parts: resolved?.parts ?? [] };
  };
  const backend = investigationBackendOf(state.provider, state.effective?.kind === "connection");
  // The scope is resolved from the scope request alone: purpose, rigor and budget never enter it.
  const resolved = resolveWithWorkspace({ workspacePath, request: request.scope ?? null, home, env, methods: methodIds });
  const resolution = resolved.resolution;
  for (const b of resolution.blockers) blockers.push(b);
  // Every run option, resolved once: the policy of the review's configuration, the request, the project's defaults
  // (the settings read above), then the option's default at this rigor.
  const options = resolveRunOptions({
    overrides: request.options ?? {},
    project: s?.defaults ?? {},
    policy: semanticPolicyFor(workspacePath, location.configDir, env),
    rigor,
    scope: request.scope ?? null,
  });
  for (const b of options.blockers) blockers.push(b);
  // A Contributor review reads what the repository expects of the change from the two ends its scope resolved, through
  // the same exclusions and settings that decide what the review may read; nothing is run or written.
  let contributor: SemanticPlan["contributor"] = null;
  if (assessmentOf(options.effective) === "contributor" && resolved.workspace) {
    const changed = resolution.impact.changes.flatMap((c) => [c.path, ...(c.previousPath ? [c.previousPath] : [])]);
    const excluded = new Set(resolution.exclusions.excluded.map((e) => e.path));
    const readable = (p: string): boolean => !excluded.has(p) && !resolution.exclusions.patterns.some((g) => matchesPath(p, g) || isExcluded(p, [g])) && settingsRefusalOf(p, s ?? { excludes: [], include: [] }) === null;
    contributor = { summary: repositorySummary(resolved.workspace.base, resolved.workspace.target, { changed, readable }) };
  }
  // A request that names its target commit and selects no uncommitted file (an explicit comparison, a cell of a series)
  // is read from that commit alone, so what is checked out does not matter; without a named target the person expects
  // what is on disk, and a working tree that is not the target is refused.
  const namesTarget = (typeof request.scope?.target === "string" && request.scope.target !== "") || (request.scope?.series?.length ?? 0) > 0;
  const namedCommittedTarget = namesTarget && resolution.target.kind === "commit" && resolution.target.overlay.length === 0;
  if (resolution.blockers.length === 0 && !resolution.workingTreeMatchesTarget && !namedCommittedTarget && methodIds.some((id) => WORKING_TREE_METHODS.has(id))) {
    blockers.push({ code: "SCOPE_TARGET_NOT_CHECKED_OUT", message: ts("scope_plan_target_not_checked_out") });
  }
  // confirm-by-reproduction starts from an earlier run only when asked for: the selection never turns the method on.
  const selected = reproductionSelection(request.reproduction);
  const reproductionPlanned = methodIds.includes(REPRODUCTION_METHOD);
  if ("problem" in selected) blockers.push({ code: "SEMANTIC_REPRODUCTION_BAD_SELECTION", message: t("semantic_blocker_reproduction_bad_selection", { value: selected.problem.slice(0, 90) }) });
  else if (selected.value && !reproductionPlanned) blockers.push({ code: "SEMANTIC_REPRODUCTION_WITHOUT_METHOD", message: t("semantic_blocker_reproduction_without_method", { method: REPRODUCTION_METHOD }) });
  const selection: ReproductionSelection | null = reproductionPlanned ? ("value" in selected && selected.value ? selected.value : { from: null, findings: [] }) : null;
  const records = new Map<string, Record<string, unknown>>();
  const applicability = previewApplicability(methodIds, { workspacePath, resolution, rigor, env, home, wsId, reproduction: selection, backend, settings: s ?? { excludes: [], include: [] }, records });
  let reproduction: ReproductionPlan | null = null;
  if (selection) {
    const record = records.get(REPRODUCTION_METHOD) ?? null;
    const seedRun = record && typeof record.seedRun === "object" && record.seedRun !== null ? (record.seedRun as { runId?: unknown }).runId : null;
    const skipped = Array.isArray(record?.skipped) ? (record.skipped as Array<{ candidateId?: unknown; code?: unknown }>) : [];
    reproduction = {
      ...selection,
      seedRun: typeof seedRun === "string" ? seedRun : null,
      findingsToTry: Array.isArray(record?.findings) ? record.findings.length : 0,
      skipped: skipped.map((s) => ({ candidateId: String(s.candidateId ?? "-"), code: String(s.code ?? "-") })),
      budget: { maxCalls: budget.maxCalls ?? DEFAULT_CALLS[rigor], maxTokens: budget.maxTokens },
      execution: { where: "container", network: "none", host: false, runners: Object.keys(TEST_RECIPES) },
    };
  }
  // asvs-review reviews what the latest Quality run's map left unexamined: without that run (or with nothing left) the
  // plan is refused with the reason, before anything is sent.
  let asvsReview: AsvsReviewPlan | null = null;
  if (methodIds.includes(ASVS_REVIEW_METHOD)) {
    const a = applicability.get(ASVS_REVIEW_METHOD);
    const record = records.get(ASVS_REVIEW_METHOD) ?? null;
    if (a?.state === "not-applicable" && a.code && (ASVS_REVIEW_REFUSALS as readonly string[]).includes(a.code)) {
      blockers.push({ code: a.code, message: t(`semantic_blocker_${a.code.toLowerCase()}`, { method: ASVS_REVIEW_METHOD, detail: a.reason ?? "-" }) });
    } else if (a?.state === "error") {
      blockers.push({ code: a.code ?? "APPLICABILITY_CHECK_FAILED", message: t("semantic_blocker_asvs_review_check_failed", { method: ASVS_REVIEW_METHOD, detail: a.reason ?? "-" }) });
    }
    const units = Array.isArray(record?.units) ? (record.units as Array<{ id?: unknown; requirements?: unknown }>).map((u) => ({ id: String(u.id ?? "-"), requirements: Array.isArray(u.requirements) ? u.requirements.map(String) : [] })) : [];
    const requirements = units.flatMap((u) => u.requirements);
    const qualityRun = typeof record?.qualityRun === "string" ? record.qualityRun : null;
    const quality = qualityRun === null ? null : resolveQualityRun(home, wsId, qualityRun);
    let qualityInput: QualityInputFreshness | undefined;
    if (qualityRun !== null) {
      let current: ReturnType<typeof computeSourceIdentity> | null = null;
      if (quality) {
        try {
          current = computeSourceIdentity(workspacePath, { env });
        } catch {
          // A failed source read leaves freshness unknown while settings can still be compared.
        }
      }
      qualityInput = quality ? qualityInputFreshness(quality, current, workspacePath) : { source: "unknown", settings: "unknown", changed: [] };
    }
    asvsReview = {
      qualityRun,
      ...(qualityInput ? { qualityInput } : {}),
      asvsVersion: typeof record?.asvsVersion === "string" ? record.asvsVersion : null,
      level: typeof record?.level === "number" ? record.level : null,
      count: requirements.length,
      requirements,
      units,
      budget: { maxCalls: budget.maxCalls ?? DEFAULT_CALLS[rigor], maxTokens: budget.maxTokens },
    };
  }
  const methods: PlannedMethod[] = methodIds.map((id) => {
    const info = catalog.find((m) => m.id === id);
    return { id, title: info?.title ?? id, available: methodAvailable(id), selectedBy: methodSelection, applicability: applicability.get(id) ?? { state: "unchecked" }, instructions: instructionsOf(id) };
  });
  const scope = { controls: scopeControls(purpose), resolution };
  // The instructions a project customized decide the run as well (only then: other plans keep their hash).
  const customized = methods.filter((m) => m.instructions.customized).map((m) => ({ id: m.id, source: m.instructions.source, parts: m.instructions.parts.map(({ part, mode, sha256 }) => ({ part, mode, sha256 })) }));
  // The hash covers what decides the run: the method IDs, never the applicability preview (the run checks it again).
  // The purpose is only a shortcut for a method list, so it never enters the hash: `--purpose security` and `--method security-audit` plan the same run.
  // The earlier run a reproduction starts from decides that run too (only then: other plans keep their hash).
  // The effective run options decide the run too (only when this build has any: other plans keep their hash).
  // A Contributor review's repository summary is given to every stage, so it decides the run too (only then).
  const planHash = contentHash({ v: 2, gate: "semantic", workspace: workspacePath, methods: methodIds.map((id) => ({ id })), settings, quality: attached, rigor, budget, scopeHash: resolution.scopeHash, ...(selection && (selection.from || selection.findings.length > 0) ? { reproduction: selection } : {}), ...(customized.length > 0 ? { instructions: customized } : {}), ...(options.effective.length > 0 ? { options: runOptionsIdentity(options.effective) } : {}), ...(contributor ? { repositorySummary: contentHash(contributor.summary) } : {}) });
  return {
    schemaVersion: 1,
    gate: "semantic",
    planHash,
    createdAt: (request.now ?? (() => new Date()))().toISOString(),
    workspace: { id: wsId, path: workspacePath },
    purpose: methodSelection === "explicit" || !request.purpose ? null : purpose,
    rigor,
    budget,
    effectiveOptions: options.effective,
    validation: validationForecast({ rigor, effectiveOptions: options.effective, methods, reproduction }),
    scope,
    methods,
    methodSelection,
    settings,
    prerequisites,
    quality: { requirement: "none", attached },
    ready: blockers.length === 0,
    blockers,
    ...(reproduction ? { reproduction } : {}),
    ...(asvsReview ? { asvsReview } : {}),
    ...(contributor ? { contributor } : {}),
  };
}
