// The bounded investigation executor: runs a Semantic module as staged work inside one Semantic run. JGates owns the
// stages and their order, the budget (calls, tokens, time) with the validation reserve set aside before any
// exploration, the usage the providers really reported, the ordered events, the artifacts, their validation and the
// cancellation; the backend (provider tool loop or agent CLI) only talks to the model inside those limits.
//
// Every stage runs in its own fresh context(s): an exploration stage in one conversation, a per-candidate stage in one
// conversation per candidate that never sees how the candidate was found. Reads go through the host tools and the
// scope guard only. A context that ends without a valid artifact leaves its work unresolved; exhausted budget leaves
// candidates unresolved and lists the coverage gaps; nothing incomplete is ever reported as favorable.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { emptyCounts, maskText, strictMaskRules, totalCount, type MaskCounts } from "../../adapters/semantic-gate/mask.js";
import { readSemanticState, type SemanticProgress, type SemanticState } from "../../adapters/semantic-gate/index.js";
import { investigationBackendOf, publicResolution, userPreferencesBlocked, type ProviderResolution } from "../providers/index.js";
import { normalizeLocale, translator } from "../../i18n/index.js";
import { vaultBlocked } from "../secrets/index.js";
import { normalizeScopePath, toRepositoryPath, type ScopeRunPreparation, type SemanticRigor } from "../semantic-scope/index.js";
import { leavesUnfinished } from "../semantic-scope/absent.js";
import type { ResultSemantic } from "../run/types.js";
import { decideApplicability, type UnmetPrerequisite } from "./applicability.js";
import type { ExplorationArtifact, VerdictArtifact } from "./artifacts.js";
import { agentCliBackend, agentCliStart, providerToolBackend, type AgentCliGate, type AgentCliOptions, type CallTurn, type ContextRunResult, type ContextRunSpec, type InvestigationBackend, type TranscriptEntry } from "./backends.js";
import { BudgetMeter, budgetLimits, DEFAULT_TURNS, reserveFor, type UsageSnapshot } from "./budget.js";
import { examinationEvidence } from "./coverage.js";
import { HostTools, LIMITING_REFUSALS, type CandidateInput, type ContextState } from "./host-tools.js";
import { recoverArtifact } from "./recovery.js";
import { promptTexts, systemPrompt } from "./system-prompt.js";
import { INSTRUCTIONS_FOLDER, instructionProblemMessage } from "../semantic-instructions/files.js";
import { resolveInstructions } from "../semantic-instructions/resolve.js";
import type { ArtifactCandidate, ArtifactCheck, ArtifactVerdict, BudgetDimension, Candidate, Confirmation, InvestigationModule, InvestigationStageSpec, Limitation, ReviewUnit } from "./types.js";
import { credits } from "./types.js";
import { renameWithRetry } from "../fs-retry/index.js";
import { repositorySummaryBrief, type RepositorySummary } from "../semantic-contributor/repository-summary.js";

export const INVESTIGATION_RECORD = "evidence/investigation.json";
export const CONTEXTS_DIR = "evidence/contexts";
const REVIEW_STEP = "semantic-review";
/** The refusal code of a subject the backend keeps from its agent: the agent CLI would follow the file as instructions. */
export const AGENT_WOULD_FOLLOW = "AGENT_WOULD_FOLLOW_AS_INSTRUCTIONS";
const MAX_CANDIDATES = 50;
/** How many unread files one context of a coverage pass is asked to read. */
const COVERAGE_BATCH = 40;
/** Severities that never block a review: judged after the others, and not work left undone when the budget stops them. */
const MINOR_SEVERITIES: ReadonlySet<string> = new Set(["suggestion", "nit"]);
const SEVERITY_ORDER = ["blocking", "important", "suggestion", "nit"];
/** The candidates in the order they are judged: the most severe first, otherwise as they were found. */
const byBlockingFirst = (list: Candidate[]): Candidate[] =>
  list.map((c, i) => ({ c, i })).sort((a, b) => (SEVERITY_ORDER.indexOf(a.c.severity) - SEVERITY_ORDER.indexOf(b.c.severity)) || a.i - b.i).map(({ c }) => c);

/**
 * What a coverage pass did (coverage.pass of the record): the files it was the first to read and why it stopped with
 * files of the method's focus still unread (the budget ended, or a context read none of the files it was given).
 */
interface CoveragePass {
  stage: string;
  contexts: number;
  read: string[];
  stopped: "budget" | "no-progress" | null;
  reason?: string;
}

/** The parts of the semantic-gate package the executor uses (loaded on demand). */
export interface ExecutorGate extends AgentCliGate {
  defaultConfig: Record<string, unknown>;
  callProviderTurn: CallTurn;
}

export interface InvestigationDeps {
  /** Replaces the provider turn entirely (tests that need no package call). */
  callTurn?: CallTurn;
  /** The scripted model handed to the mock provider with every turn (a script object or function, or a file path). */
  script?: unknown;
  loadGate?: () => Promise<ExecutorGate>;
}

export type InvestigationEventType = "stage" | "process-started" | "process-finished";

export interface InvestigationOptions {
  module: InvestigationModule;
  workspacePath: string;
  /**
   * Where the review's configuration is read from when it is not the workspace (a CI policy, in governed use): the
   * semantic settings and the project's own instructions (.jgates/ai-review) then come only from this folder.
   */
  configDir?: string;
  runDir: string;
  env?: NodeJS.ProcessEnv;
  signal: AbortSignal;
  /** The resolved scope of the run: its guard decides every read. */
  scope: ScopeRunPreparation;
  rigor: SemanticRigor;
  budget: { maxCalls: number | null; maxTokens: number | null; maxSeconds?: number | null };
  onProgress?: SemanticProgress;
  emit?: (type: InvestigationEventType, data: Record<string, unknown>) => void;
  deps?: InvestigationDeps;
  /** The agent CLI executable and arguments put before its restricted ones (a wrapper script); settings.command otherwise. */
  agentCli?: { command?: string; prefixArgs?: string[] };
  /** false: the user's provider preferences are not read (jgates ci). */
  preferences?: boolean;
  /** The assessment of the run (core/semantic-contributor): Contributor reads the person's settings where the project has none. */
  assessment?: string;
  /** A Contributor review's repository summary (plan.contributor.summary): every stage gets it as one quoted data block. */
  repositorySummary?: RepositorySummary;
  /**
   * An earlier run of the same method to continue: its completed stages stand here when the method, the backend, the
   * rigor and the files in scope are the same, and only the stages after them run. Anything else is refused.
   */
  resume?: { runId: string; dir: string };
  now?: () => Date;
}

function distCandidates(env: NodeJS.ProcessEnv): string[] {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return [env.JGATES_SEMANTIC_GATE_DIST, path.resolve(here, "..", "..", "..", "..", "semantic-gate", "dist"), path.resolve(here, "..", "..", "..", "node_modules", "semantic-gate", "dist")].filter((p): p is string => !!p);
}

export async function loadExecutorGate(env: NodeJS.ProcessEnv = process.env): Promise<ExecutorGate> {
  for (const dir of distCandidates(env)) {
    if (!fs.existsSync(path.join(dir, "tools.js"))) continue;
    const load = (name: string): Promise<any> => import(pathToFileURL(path.join(dir, name)).href);
    const [config, providers] = await Promise.all([load("config.js"), load("providers.js")]);
    if (typeof providers.callProviderTurn !== "function") throw new Error(`the semantic-gate package at ${dir} has no tool calling; rebuild it`);
    return {
      defaultConfig: config.defaultConfig,
      callProviderTurn: providers.callProviderTurn,
      agentCliInvocation: providers.agentCliInvocation,
      agentCliStdin: providers.agentCliStdin,
      parseAgentCliOutput: providers.parseAgentCliOutput,
      CLI_REQUIREMENTS: providers.CLI_REQUIREMENTS,
      parseVersion: providers.parseVersion,
      compareVersions: providers.compareVersions,
    };
  }
  throw new Error("the semantic-gate package with tool calling is not built (semantic-gate/dist)");
}

// Long enough for a reason that says what happened, the limit that applied, what to do and where the log is.
const brief = (text: string): string => maskText(text, {}, strictMaskRules()).replace(/\s+/g, " ").slice(0, 500);
const sha256 = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

function writeAtomic(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  renameWithRetry(tmp, file);
}

/** The provider configuration handed to the package (only the project's and the user's values). */
function providerConfig(gate: ExecutorGate, state: SemanticState): Record<string, unknown> {
  const s = state.settings!;
  const eff = state.effective as ProviderResolution;
  return {
    ...gate.defaultConfig,
    provider: s.provider,
    timeoutMs: s.timeoutSeconds * 1000,
    ...(eff.model.value ? { model: eff.model.value } : {}),
    ...(s.reasoningEffort ? { reasoningEffort: s.reasoningEffort } : {}),
    ...(eff.baseUrl.value && eff.baseUrl.origin !== "default" ? { baseUrl: eff.baseUrl.value } : {}),
    ...(eff.apiKeyEnv.value && eff.apiKeyEnv.origin !== "default" ? { apiKeyEnv: eff.apiKeyEnv.value } : {}),
    ...(eff.kind === "connection" ? { connection: s.provider, headers: eff.headerValues } : {}),
    ...((eff.baseUrl.origin === "project" && s.allowInsecureHttp) || eff.allowInsecureHttp ? { allowInsecureHttp: true } : {}),
    // A run that must use only the environment (jgates ci) never reads the user's key store.
    ...(vaultBlocked() ? { secretStore: false } : {}),
  };
}

interface StageRecord {
  id: string;
  label: string;
  role: string;
  required: boolean;
  state: "pending" | "running" | "completed" | "budget-exhausted" | "invalid" | "timeout" | "error" | "cancelled" | "not-run";
  reason?: string;
  contexts: ContextRecord[];
  limitations: Limitation[];
  /** The stage was not run here: its completed record comes from the run this one resumes. */
  reused?: { runId: string };
}

/** What a later run needs to continue this one: written after every stage while all stages so far completed. */
export const RESUME_STATE = "evidence/resume-state.json";

/** What has to be the same for the completed stages of one run to stand in another. */
export interface ResumeIdentity {
  module: { id: string; version: string; promptSha256: string };
  backend: { kind: string; provider: string; model: string | null; reasoningEffort: string | null };
  rigor: string;
  scopeHash: string;
  /** The readable files of the scope with the hash of each one's content. */
  filesSha256: string;
}

interface ResumeState {
  schemaVersion: 1;
  kind: "semantic-resume-state";
  identity: ResumeIdentity;
  completedStages: string[];
  stages: StageRecord[];
  candidates: Candidate[];
  accepted: Record<string, Record<string, unknown>>;
  claimed: string[];
  declaredGaps: Array<{ path?: string; reason: string; stage: string }>;
  contextsSeen: string[][];
  contextsObserved?: string[][];
  transcripts: string[];
  refusals: unknown[];
  expansions: Array<{ path: string; reason: string; bytes: number }>;
  masked: MaskCounts;
  usage: UsageSnapshot;
  /** The coverage pass of a completed coverage stage (absent: the method has none, or it did not complete). */
  coveragePass?: CoveragePass;
}

export type ResumeDifference = "method" | "instructions" | "provider" | "model" | "effort" | "rigor" | "scope" | "files";

/** The parts of two identities that differ (each has a text for people in the semantic catalogue). */
export function resumeDifferences(before: ResumeIdentity, now: ResumeIdentity): ResumeDifference[] {
  const out: ResumeDifference[] = [];
  if (before.module.id !== now.module.id) out.push("method");
  else if (before.module.version !== now.module.version || before.module.promptSha256 !== now.module.promptSha256) out.push("instructions");
  if (before.backend.kind !== now.backend.kind || before.backend.provider !== now.backend.provider) out.push("provider");
  if (before.backend.model !== now.backend.model) out.push("model");
  if (before.backend.reasoningEffort !== now.backend.reasoningEffort) out.push("effort");
  if (before.rigor !== now.rigor) out.push("rigor");
  if (before.scopeHash !== now.scopeHash) out.push("scope");
  else if (before.filesSha256 !== now.filesSha256) out.push("files");
  return out;
}

/** The resume state a run left, or null when it has none (an older JGates, or no stage completed). */
export function readResumeState(runDir: string): { identity: ResumeIdentity; completedStages: string[] } | null {
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(runDir, RESUME_STATE), "utf8")) as Partial<ResumeState>;
    if (doc.kind !== "semantic-resume-state" || !doc.identity || !Array.isArray(doc.completedStages) || doc.completedStages.length === 0) return null;
    return { identity: doc.identity, completedStages: doc.completedStages.map(String) };
  } catch {
    return null;
  }
}

/** The canonical ID of a context: lowercase, safe as an agent ID ("refute:C1" -> "refute-c1"). */
export function contextAgentId(label: string): string {
  const id = label.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 64);
  if (id === "") return "context";
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(id) ? `${id}-context` : id;
}

interface ContextRecord {
  label: string;
  agentId: string;
  candidate: string | null;
  /** The review unit of a per-unit context. */
  unit?: string;
  status: ContextRunResult["status"] | "not-run";
  turns: number;
  artifact: { valid: boolean; code?: string; problems: string[] } | null;
  refused: Array<{ path: string; code: string }>;
  notes: string[];
  error?: string;
  budget?: { dimension: string; message: string };
  tokens?: ContextRunResult["tokens"];
  transcript: string | null;
  /** The accepted value of a custom artifact. */
  accepted?: Record<string, unknown>;
  /** Why the host asked the context to conclude on its last call (its budget share, or the turn limit). */
  forced?: "budget-share" | "max-turns";
}

/** Runs one module of the investigation and returns its outcome (the evidence record is written as it goes). */
export async function runInvestigation(options: InvestigationOptions): Promise<ResultSemantic> {
  const started = Date.now();
  const env = options.env ?? process.env;
  const repairMessage = translator("semantic", normalizeLocale(env.JGATES_LOCALE) ?? undefined);
  const now = options.now ?? (() => new Date());
  const emit = (type: InvestigationEventType, data: Record<string, unknown>): void => {
    try {
      options.emit?.(type, data);
    } catch {
      // An event listener never breaks the investigation.
    }
  };
  const progress: SemanticProgress = (phase, status, data) => {
    try {
      options.onProgress?.(phase, status, data);
    } catch {
      // Same for progress.
    }
  };
  const { scope: prep } = options;
  // The user's provider preferences fill what the project leaves out, unless the process blocked them (jgates ci).
  const preferences = options.preferences !== false && !userPreferencesBlocked();
  // The folder the review's configuration is read from: the workspace, or a CI policy apart from it (governed use).
  const configDir = options.configDir ?? options.workspacePath;
  const state = readSemanticState(options.workspacePath, { env, preferences, ...(options.assessment ? { assessment: options.assessment } : {}), ...(options.configDir ? { configDir: options.configDir } : {}) });
  const s = state.settings;
  // The instructions in effect: the method's own, or with the replacements and additions of that folder's
  // .jgates/ai-review. Everything below uses this module, so the text sent, its hash and the record agree.
  const instructions = resolveInstructions({ configDir, governed: path.resolve(configDir) !== path.resolve(options.workspacePath) }, options.module);
  const module = instructions.module;
  const instructionsRecord = { customized: instructions.customized, source: instructions.source, parts: instructions.parts };
  const base = (extra: Partial<ResultSemantic>): ResultSemantic => ({
    requested: true,
    state: "not-configured",
    separateFromDecision: true,
    provider: state.provider,
    model: state.model,
    scope: prep.resolution.mode,
    limits: s ? { timeoutSeconds: s.timeoutSeconds, maxCalls: options.budget.maxCalls ?? s.maxCalls } : null,
    cost: { reported: s?.costPerCall != null, perCall: s?.costPerCall ?? null, total: null },
    calls: 0,
    ...(state.effective ? { effective: publicResolution(state.effective) } : {}),
    instructions: instructionsRecord,
    ...extra,
    durationMs: Date.now() - started,
  });
  if (state.state === "off" || !s) return base({ state: "not-configured", reason: "No provider is configured (jgates.yml > extensions.semantic-gate.provider); nothing was sent." });
  if (state.state === "invalid") return base({ state: "not-configured", reason: `The semantic-gate settings are invalid: ${state.problems.join("; ")}` });
  if (s.masking.tools.length > 0) {
    return base({ state: "unavailable", code: "MASKING_TOOLS_UNSUPPORTED", reason: "The project masks with external tools (.jgates/pii.yml); a tool-enabled investigation cannot apply them to each read, so nothing was sent." });
  }
  // A file of the project's instructions that cannot be used stops the run before anything is sent: a review never
  // goes on with instructions the person believes are customized and are not.
  const tInstructions = translator("semantic-instructions");
  if (instructions.problems.length > 0) {
    const problems = instructions.problems.map((p) => instructionProblemMessage(p, tInstructions)).join(" ");
    return base({ state: "blocked", code: "SEMANTIC_INSTRUCTIONS_INVALID", reason: brief(tInstructions("instructions_run_refused", { folder: INSTRUCTIONS_FOLDER, problems })) });
  }
  const eff = state.effective as ProviderResolution;
  const provider = s.provider;
  const backendKind = options.deps?.callTurn ? "provider-tools" : investigationBackendOf(provider, eff.kind === "connection");
  const t = translator("semantic");
  // Gap reasons join English diagnostics (budget stops, coverage-pass notes) in the run's own record, so they stay English.
  const recordText = translator("semantic", "en");

  // ---- budget, record, tools ----
  const validates = module.stages.some((st) => st.role === "validate" && st.required);
  const limits = budgetLimits({ rigor: options.rigor, maxCalls: options.budget.maxCalls, maxTokens: options.budget.maxTokens, maxSeconds: options.budget.maxSeconds ?? null, callTimeoutSeconds: s.timeoutSeconds });
  const reserve = reserveFor(limits, options.rigor, validates);
  const meter = new BudgetMeter(limits, reserve);
  const counts: MaskCounts = emptyCounts(s.masking);
  // A Contributor review's repository summary goes to every stage masked by the project's own rules, like every read.
  const summaryBrief = options.repositorySummary ? maskText(repositorySummaryBrief(options.repositorySummary), counts, s.masking) : null;
  const candidates: Candidate[] = [];
  const contextsSeen: Array<Set<string>> = [];
  const contextsObserved: Array<Set<string>> = [];
  const claimed = new Set<string>();
  const declaredGaps: Array<{ path?: string; reason: string; stage: string }> = [];
  let exhausted: { dimension: BudgetDimension | string; stage: string; message: string } | null = null;
  // The accepted artifacts of the one-context stages, by stage ID (later stages and the module's reporting use them).
  const accepted: Record<string, Record<string, unknown>> = {};
  const moduleGaps: Array<{ code: string; reason: string; path?: string }> = [];
  // The coverage pass, when the method has one and it ran, and why each file it left unread was not read.
  let coveragePass: CoveragePass | null = null;
  const passReasons = new Map<string, string>();
  let moduleReport: Record<string, unknown> | null = null;
  // Every evidence file the module wrote, with its digest: a file that no longer matches is reported as changed.
  const moduleFiles: Array<{ path: string; sha256: string }> = [];
  // Host-only reads for a module (hashes, line checks, prior records); never sent to a model.
  const hostRead = (p: string): string | null => {
    try {
      return tools.readable(p) ? prep.guard.read(p) : null;
    } catch {
      return null;
    }
  };
  // The inputs the module's applicability check established (set before any context starts).
  let applied: Record<string, unknown> | undefined;
  let applicability: Record<string, unknown> | null = null;
  const runFacts = { runDir: options.runDir, scope: prep, rigor: options.rigor, readFile: hostRead, get inputs() { return applied; } };
  const addCandidate = (input: CandidateInput & { details?: Record<string, unknown> }, ctx: ContextState): { id: string } | { problems: string[] } => {
    const same = candidates.find((c) => c.path === input.path && c.line === input.line && c.title.toLowerCase() === input.title.toLowerCase());
    if (same) return { id: same.id };
    if (candidates.length >= MAX_CANDIDATES) return { problems: [`the investigation keeps at most ${MAX_CANDIDATES} candidates`] };
    const c: Candidate = { id: `C${candidates.length + 1}`, ...input, reportedBy: { stage: ctx.stage, context: ctx.label }, status: "open", confirmation: null, validation: null, limitations: [] };
    candidates.push(c);
    return { id: c.id };
  };
  const policy = prep.resolution.policy;
  const tools = new HostTools({
    guard: prep.guard,
    masking: s.masking,
    counts,
    excludes: s.excludes,
    include: s.include,
    recommended: prep.resolution.impact.recommendedExpansion.map((r) => r.path),
    policy: { context: policy.context, maxFiles: policy.maxFiles, maxBytes: policy.maxBytes },
    now,
    onCandidate: addCandidate,
  });

  const stages: StageRecord[] = module.stages.map((st) => ({ id: st.id, label: st.label, role: st.role, required: st.required, state: "pending", contexts: [], limitations: [] }));
  const transcripts: string[] = [];
  let backend: InvestigationBackend;
  const applicabilityInput = {
    scope: prep, rigor: options.rigor, runDir: options.runDir, workspacePath: options.workspacePath, env,
    readableFiles: () => tools.readableFiles(), readable: (p: string) => tools.readable(p), readFile: hostRead,
    protectBase: (p: string, text: string) => tools.protectBase(p, text),
  };
  const decision = decideApplicability(module, applicabilityInput, backendKind);
  const inFocus = new Set(decision.subjectsInFocus ?? []);
  // Code in scope the checkout does not hold (semantic-scope/absent.ts): a gap of every method, and work left undone
  // only for a method whose focus holds it (no focus: the whole scope; a focus rule: what the rule keeps by its path),
  // and never for a link, which is not followed by rule.
  const absentInScope = (prep.resolution.absent ?? []).map((entry) => {
    let held = !module.focus;
    if (module.focus && module.inFocus) {
      try {
        held = module.inFocus({ path: entry.path, readFile: () => null }) !== false;
      } catch {
        held = true;
      }
    }
    return { ...entry, inFocus: held, leavesIncomplete: held && leavesUnfinished(entry.kind) };
  });
  const removed = new Set(module.examinesRemoved ? prep.removed : []);
  const subjects = [...prep.toExamine, ...removed];

  const usageOf = (): UsageSnapshot => meter.snapshot();
  const observedPaths = (): Set<string> => {
    const observed = new Set<string>();
    for (const context of contextsObserved) for (const p of context) observed.add(p);
    return observed;
  };
  const evidenceOf = (subjects: string[], observed = observedPaths()) => {
    const unavailable = new Set<string>();
    for (const refusal of tools.refusals()) {
      if (refusal.path && (refusal.code === "MASKING_BLOCKED" || refusal.code === "NOT_FOUND")) unavailable.add(refusal.path);
    }
    const available = backend?.stagedFiles ?? new Set(subjects.filter((p) => !unavailable.has(p) && tools.readable(p)));
    return examinationEvidence({ subjects, removed, available, declared: claimed, observed });
  };
  const readPaths = (): string[] => {
    const observed = observedPaths();
    return [...evidenceOf([...new Set([...claimed, ...observed])], observed)].filter(([, evidence]) => credits(evidence)).map(([p]) => p).sort();
  };
  const recordDoc = (): Record<string, unknown> => ({
    schemaVersion: 1,
    kind: "semantic-investigation",
    module: {
      id: module.id,
      version: module.version,
      title: module.title,
      promptSha256: sha256(promptTexts(module, backend?.kind ?? backendKind)),
      // Whether the project changed what the method is told, and which parts: the file and the hash, never the text.
      instructions: instructionsRecord,
      // A method adapted from pinned upstream material no longer runs that text alone once the project customized it.
      ...(module.provenance ? { provenance: instructions.customized ? { ...module.provenance, customized: true } : module.provenance } : {}),
    },
    backend: backend?.describe ?? { kind: backendKind, provider },
    rigor: options.rigor,
    ...(applicability ? { applicability } : {}),
    stages,
    candidates,
    coverage: coverageOf(),
    boundary: { policy: { ...policy }, refusals: tools.refusals(), expansions: prep.guard.expansions() },
    usage: usageOf(),
    budget: { limits, reserve, exhausted },
    masked: { total: totalCount(counts), ...counts },
    ...(moduleReport ? { report: moduleReport } : {}),
    // The run this one continues: which stages stand from it, and what it had spent (this run's usage is its own).
    ...(resumed ? { resumedFrom: resumed } : {}),
  });
  const coverageOf = (): Record<string, unknown> => {
    const read = new Set(readPaths());
    const files = [...evidenceOf(subjects)].map(([path, evidence]) => ({ path, evidence }));
    const evidence = { observed: 0, declared: 0, available: 0 };
    for (const file of files) if (file.evidence !== null) evidence[file.evidence]++;
    const { withheld, due, outside } = subjectsOf();
    const mustRead = new Set(due);
    const sendable = new Set([...due, ...outside]);
    const notExamined = subjects.filter((p) => sendable.has(p) && !read.has(p));
    const refused = new Map<string, string>();
    for (const r of tools.refusals()) if (r.path) refused.set(r.path, r.code);
    const gaps: Array<Record<string, unknown>> = [
      // A file the host never sends to a model, by its own rule, or that the backend keeps from its agent (the agent
      // CLI would follow it as instructions): this run cannot examine it, and it is said so with the reason.
      ...withheld.map(({ path: p, refusal }) => ({ code: "WITHHELD", path: p, refusal: refusal.code, reason: refusal.message })),
      // A method with a focus is measured against it: the rest of the scope is outside what it examines. A subject it
      // had to read and did not is work left undone, with the reason the coverage pass gives when it stopped before it.
      ...notExamined
        .slice(0, 500)
        .map((p) =>
          mustRead.has(p)
            ? { code: "NOT_EXAMINED", path: p, reason: removed.has(p) ? t("semantic_deleted_not_examined") : passReasons.get(p) ?? recordText("semantic_subject_not_read") }
            : { code: "OUT_OF_METHOD_FOCUS", path: p, reason: `outside what this method examines (${module.focus})` },
        ),
      // A suggestion or nit the budget left unjudged is said apart: it never blocks, so it is not work left undone.
      ...candidates.filter((c) => c.status === "unresolved" || c.status === "open").map((c) => ({ code: minorLeftByBudget.has(c.id) ? "MINOR_NOT_VALIDATED" : "NOT_VALIDATED", candidate: c.id, path: c.path, reason: c.reason ?? "the candidate was not validated" })),
      ...[...refused.entries()].map(([p, code]) => ({ code: "CONTEXT_REFUSED", path: p, refusal: code, reason: `the host refused it (${code}); claims that needed it are limited` })),
      ...stages.filter((st) => st.state !== "completed").map((st) => ({ code: "STAGE_INCOMPLETE", stage: st.id, state: st.state, reason: st.reason ?? st.state })),
      ...declaredGaps.map((g) => ({ code: "DECLARED_BY_MODEL", ...(g.path ? { path: g.path } : {}), stage: g.stage, reason: g.reason })),
      ...moduleGaps.map((g) => ({ ...g, source: "module" })),
      // Code the checkout does not hold: named, with what it is and whether this method's focus holds it.
      ...absentInScope.map((e) => ({ code: "NOT_HELD_BY_CHECKOUT", path: e.path, kind: e.kind, inFocus: e.inFocus, leavesIncomplete: e.leavesIncomplete, reason: e.detail })),
    ];
    return {
      basis: (backend?.kind ?? backendKind) === "agent-cli" ? "agent-cli-validated-claims" : "host-observed-reads",
      subjects: subjects.length,
      // The subjects this method had to read, and how many of them were read: files, counted apart from any unit.
      due: mustRead.size,
      dueRead: [...mustRead].filter((p) => read.has(p)).length,
      examined: evidence.observed + evidence.declared,
      notExamined: notExamined.length,
      withheld: withheld.length,
      ...(module.focus ? { focus: module.focus } : {}),
      read: read.size,
      evidence,
      files: files.slice(0, 500),
      ...(coveragePass ? { pass: coveragePass } : {}),
      gaps,
    };
  };
  /**
   * The subjects of the scope: the ones the host never sends (by its own rule), the ones the method must read (due)
   * and the ones outside what it examines.
   */
  function subjectsOf(): { withheld: Array<{ path: string; refusal: { code: string; message: string } }>; due: string[]; outside: string[] } {
    const withheld: Array<{ path: string; refusal: { code: string; message: string } }> = [];
    const due: string[] = [...removed];
    const outside: string[] = [];
    for (const p of prep.toExamine) {
      const refusal = tools.withheld(p);
      // A file the backend keeps from its agent (an agent CLI would follow it as its own instructions) is withheld
      // like one the host never sends: no context is asked to read it, its gap names it with the reason, and the
      // work can still be whole. Another provider can review it.
      const kept = backend?.withheldFiles?.get(p);
      if (refusal) withheld.push({ path: p, refusal });
      else if (kept !== undefined) withheld.push({ path: p, refusal: { code: AGENT_WOULD_FOLLOW, message: kept } });
      else if (inFocus.has(p)) due.push(p);
      else outside.push(p);
    }
    return { withheld, due, outside };
  }
  /** The subjects the method must read that no context read so far. */
  const unreadDue = (): string[] => {
    const read = new Set(readPaths());
    return subjectsOf().due.filter((p) => !read.has(p));
  };
  const checkpoint = (): void => {
    try {
      writeAtomic(path.join(options.runDir, INVESTIGATION_RECORD), `${JSON.stringify(recordDoc(), null, 2)}\n`);
    } catch {
      // The final write reports a failure; a checkpoint never stops the work.
    }
  };

  // ---- resume: what makes the completed stages of one run stand in another, and the state a later run restores ----
  const identityOf = (): ResumeIdentity => ({
    // The hash covers the text in effect: a customization that changed since the earlier run is a difference.
    module: { id: module.id, version: module.version, promptSha256: sha256(promptTexts(module, backend.kind)) },
    backend: { kind: backend.kind, provider, model: eff.model.value ?? null, reasoningEffort: s.reasoningEffort ?? null },
    rigor: options.rigor,
    scopeHash: prep.resolution.scopeHash,
    filesSha256: sha256(
      tools
        .readableFiles()
        .map((p) => `${p}\u0000${sha256(hostRead(p) ?? "")}`)
        .join("\n"),
    ),
  });
  /** Written after a stage while every stage so far completed: a later run restores it and runs what follows. */
  const writeResumeState = (upTo: number): void => {
    const done = stages.slice(0, upTo + 1);
    if (!done.every((st) => st.state === "completed" && !st.limitations.some((item) => item.code === "CONTEXT_ARTIFACT_INVALID"))) return;
    const doc: ResumeState = {
      schemaVersion: 1,
      kind: "semantic-resume-state",
      identity: identityOf(),
      completedStages: done.map((st) => st.id),
      stages: done,
      candidates,
      accepted,
      claimed: [...claimed].sort(),
      declaredGaps,
      contextsSeen: contextsSeen.map((seen) => [...seen].sort()),
      contextsObserved: contextsObserved.map((observed) => [...observed].sort()),
      transcripts,
      refusals: tools.refusals(),
      expansions: prep.guard.expansions(),
      masked: counts,
      usage: usageOf(),
      // Only with its stage among the completed ones: a pass that stopped half way runs again in the resumed run.
      ...(coveragePass && done.some((st) => st.id === coveragePass?.stage) ? { coveragePass } : {}),
    };
    try {
      writeAtomic(path.join(options.runDir, RESUME_STATE), `${JSON.stringify(doc, null, 2)}\n`);
    } catch {
      // Without it this run cannot be resumed; its own work is not affected.
    }
  };
  let resumed: { runId: string; stages: string[]; usage: UsageSnapshot } | null = null;
  /** Restores the completed stages of the run to resume; returns why it cannot, or null when it did. */
  const restoreFrom = (from: { runId: string; dir: string }): string | null => {
    const tr = translator("semantic");
    let doc: ResumeState;
    try {
      doc = JSON.parse(fs.readFileSync(path.join(from.dir, RESUME_STATE), "utf8")) as ResumeState;
    } catch {
      return tr("semantic_resume_no_state", { runId: from.runId });
    }
    if (doc.kind !== "semantic-resume-state" || !Array.isArray(doc.stages) || doc.stages.length === 0) return tr("semantic_resume_no_state", { runId: from.runId });
    const differs = resumeDifferences(doc.identity, identityOf());
    if (differs.length > 0) return tr("semantic_resume_changed", { runId: from.runId, what: differs.map((d) => tr(`semantic_resume_diff_${d}`)).join(", ") });
    // The stages must be the first stages of this method, in order.
    const ids = doc.stages.map((st) => st.id);
    if (ids.length > stages.length || ids.some((id, i) => stages[i]?.id !== id)) return tr("semantic_resume_changed", { runId: from.runId, what: tr("semantic_resume_diff_instructions") });
    // Files the earlier contexts were allowed beyond the previewed context are asked for again: the guard decides.
    for (const e of doc.expansions ?? []) {
      if (!prep.guard.requestExpansion(e.path, e.reason).allowed) return tr("semantic_resume_changed", { runId: from.runId, what: tr("semantic_resume_diff_scope") });
    }
    try {
      for (const file of doc.transcripts ?? []) {
        const rel = normalizeScopePath(file);
        if (!rel || !rel.startsWith("evidence/") || rel.split("/").includes("..")) continue;
        fs.mkdirSync(path.dirname(path.join(options.runDir, rel)), { recursive: true, mode: 0o700 });
        fs.copyFileSync(path.join(from.dir, rel), path.join(options.runDir, rel));
        transcripts.push(rel);
      }
    } catch (error) {
      return tr("semantic_resume_evidence", { runId: from.runId, detail: brief(error instanceof Error ? error.message : String(error)) });
    }
    doc.stages.forEach((st, i) => Object.assign(stages[i] as StageRecord, st, { reused: { runId: from.runId } }));
    candidates.push(...doc.candidates);
    Object.assign(accepted, doc.accepted);
    for (const p of doc.claimed ?? []) claimed.add(p);
    declaredGaps.push(...(doc.declaredGaps ?? []));
    for (const seen of doc.contextsSeen ?? []) contextsSeen.push(new Set(seen));
    for (const observed of doc.contextsObserved ?? []) contextsObserved.push(new Set(observed));
    tools.restoreRefusals(doc.refusals ?? []);
    for (const [entity, n] of Object.entries(doc.masked ?? {})) if (typeof n === "number") counts[entity] = (counts[entity] ?? 0) + n;
    if (doc.coveragePass && typeof doc.coveragePass.stage === "string") coveragePass = doc.coveragePass;
    // What the earlier run spent in all, the stage that did not finish included (its record), not only up to the state.
    let spent: UsageSnapshot = doc.usage;
    try {
      const earlier = JSON.parse(fs.readFileSync(path.join(from.dir, INVESTIGATION_RECORD), "utf8")) as { usage?: UsageSnapshot };
      if (earlier.usage && typeof earlier.usage.calls === "number") spent = earlier.usage;
    } catch {
      // The state's own figure stands.
    }
    resumed = { runId: from.runId, stages: ids, usage: spent };
    return null;
  };

  const refuseApplicability = (unmet: UnmetPrerequisite[]): ResultSemantic => {
    const first = unmet[0]!;
    const unavailable = first.kind === "backend";
    const { code, missing, reason } = first;
    applicability = { state: unavailable ? "unavailable" : "not-applicable", code, missing, reason, unmet };
    for (const rec of stages) {
      rec.state = "not-run";
      rec.reason = reason;
      emit("stage", { step: REVIEW_STEP, stageId: `${module.id}/${rec.id}`, state: rec.state, role: rec.role, contexts: 0, reason });
    }
    const record = recordDoc();
    record.complete = false;
    record.artifacts = { record: INVESTIGATION_RECORD, contexts: [] };
    try {
      writeAtomic(path.join(options.runDir, INVESTIGATION_RECORD), `${JSON.stringify(record, null, 2)}\n`);
    } catch {
      // The outcome below still carries the record.
    }
    const reasons = unmet.map((item) => item.reason).join(" ");
    return base({ state: "unavailable", code: unavailable ? code : "METHOD_NOT_APPLICABLE", reason: unavailable ? reasons : t("semantic_applicability_refused", { method: module.title, reason: reasons }), investigation: record });
  };

  // A provider without a tool-enabled backend is one of the unmet prerequisites (NO_TOOL_BACKEND): no method runs on it.
  if (!decision.applicable) return refuseApplicability(decision.unmet);

  let gate: ExecutorGate | null = null;
  try {
    gate = await (options.deps?.loadGate ?? (() => loadExecutorGate(env)))();
  } catch (error) {
    if (!options.deps?.callTurn) return base({ state: "unavailable", reason: brief(error instanceof Error ? error.message : String(error)) });
  }

  applied = decision.inputs ?? {};
  let applicabilityRecord = decision.record ?? {};
  // Machine prerequisites are checked only at execution time, after the shared decision.
  if (module.prerequisites) {
    try {
      const missing = await module.prerequisites({ ...applicabilityInput, inputs: applied, signal: options.signal });
      if (missing && "code" in missing) return refuseApplicability([{ kind: "method-input", ...missing }]);
      if (missing && "inputs" in missing) {
        applied = missing.inputs;
        applicabilityRecord = { ...applicabilityRecord, ...missing.record };
      }
    } catch (error) {
      return refuseApplicability([{ kind: "method-input", code: "APPLICABILITY_CHECK_FAILED", missing: "prerequisites", reason: t("semantic_applicability_prerequisites_failed", { detail: brief(String(error)) }) }]);
    }
  }

  let seeded: ArtifactCandidate[];
  try {
    seeded = module.seedCandidates?.({ inputs: applied }) ?? [];
  } catch (error) {
    return refuseApplicability([{ kind: "method-input", code: "APPLICABILITY_CHECK_FAILED", missing: "seed candidates", reason: t("semantic_applicability_seeds_failed", { detail: brief(String(error)) }) }]);
  }
  applicability = { ...applicabilityRecord, state: "applicable", unmet: decision.unmet };
  const host: ContextState = { stage: "host", label: "host", seen: new Set(), observed: new Set(), baseDelivered: new Set(), refused: [] };
  const dropped: string[] = [];
  for (const c of seeded) {
    const p = normalizeScopePath(c.path);
    if (!p || !tools.readable(p) || (c.line !== null && (tools.lines(p) ?? Infinity) < c.line)) {
      dropped.push(brief(`${String(c.path)}${c.line !== null ? `:${c.line}` : ""}: not readable in this scope, or no such line`));
      continue;
    }
    const r = addCandidate({ title: c.title, path: p, line: c.line, severity: c.severity, category: c.category, rationale: c.rationale, ...(c.details ? { details: c.details } : {}) }, host);
    if ("problems" in r) dropped.push(brief(r.problems.join("; ")));
  }
  if (dropped.length > 0) applicability.seedsDropped = dropped;

  const configForProvider = gate ? providerConfig(gate, state) : { provider };
  if (backendKind === "agent-cli") {
    const cliProvider = provider as AgentCliOptions["provider"];
    backend = agentCliBackend({
      provider: cliProvider,
      gate: gate as ExecutorGate,
      command: agentCliStart(options.agentCli?.command ?? s.command ?? (gate as ExecutorGate).agentCliInvocation(cliProvider, { workdir: "." }).command, env),
      prefixArgs: options.agentCli?.prefixArgs ?? [],
      model: eff.model.value,
      ...(s.reasoningEffort ? { reasoningEffort: s.reasoningEffort } : {}),
      ...(s.variant ? { variant: s.variant } : {}),
      workdir: path.join(options.runDir, "work", "scope"),
      logsDir: path.join(options.runDir, "logs", "agent-cli"),
      env,
      // CODEX_HOME reaches Codex as the backend sets it (the JGates Codex home), never the person's own. Antigravity
      // needs none of these: its home variables are in the default list, and the backend points them at its own folder.
      extraEnv: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", ...(s.apiKeyEnv ? [s.apiKeyEnv] : [])],
      tools,
      emit: (type, data) => emit(type, data),
    });
  } else {
    const call: CallTurn = options.deps?.callTurn ?? ((req) => (gate as ExecutorGate).callProviderTurn(req));
    backend = providerToolBackend({ callTurn: call, config: configForProvider, ...(options.deps?.script !== undefined ? { script: options.deps.script } : env.SEMANTIC_GATE_MOCK_TOOL_SCRIPT ? { script: env.SEMANTIC_GATE_MOCK_TOOL_SCRIPT } : {}), provider, model: eff.model.value });
  }

  // The review units of the per-unit stages (one fresh context per unit), from the applicable inputs.
  let reviewUnits: ReviewUnit[] = [];
  if (module.stages.some((st) => st.contexts === "per-unit")) {
    try {
      const seen = new Set<string>();
      for (const u of module.reviewUnits?.({ inputs: applied ?? {} }) ?? []) {
        if (!u || typeof u.id !== "string" || u.id === "" || seen.has(u.id)) continue;
        seen.add(u.id);
        reviewUnits.push({ id: u.id, label: typeof u.label === "string" && u.label !== "" ? u.label : u.id });
      }
    } catch (error) {
      reviewUnits = [];
      moduleGaps.push({ code: "REVIEW_UNITS_FAILED", reason: `the review units could not be established: ${brief(error instanceof Error ? error.message : String(error))}` });
    }
  }

  progress("context", "started", {});
  progress("context", "finished", { files: tools.readableFiles().length, policy: policy.context });
  // A resumed run restores the completed stages before anything starts; a run that cannot be resumed sends nothing.
  if (options.resume) {
    const refused = restoreFrom(options.resume);
    if (refused) {
      backend.dispose?.();
      return base({ state: "blocked", code: "RESUME_NOT_APPLICABLE", reason: brief(refused), investigation: recordDoc() });
    }
  }
  if (backend.prepare) {
    const ready = await backend.prepare(options.signal);
    if (!ready.ok) {
      backend.dispose?.();
      return base({ state: "unavailable", reason: brief(ready.reason), investigation: recordDoc() });
    }
  }
  progress("review", "started", { module: module.id, backend: backend.kind, stages: module.stages.map((st) => st.id) });
  checkpoint();

  let calls = 0;
  let stopAll: "cancelled" | "error" | "timeout" | null = null;
  let stopReason = "";
  let invalid: { code: string; problems: string[] } | null = null;
  // The module's budget gate: when the limits cannot fund its minimum, no context starts (nothing is thinned silently).
  const min = module.minimum;
  const budgetGate =
    min && (limits.maxCalls - reserve.calls < min.exploreCalls || reserve.calls < min.reserveCalls)
      ? `the budget cannot fund the ${module.id} minimum before any work starts (${min.exploreCalls} exploration call(s) and ${min.reserveCalls} reserved validation call(s); ${limits.maxCalls - reserve.calls} and ${reserve.calls} available)`
      : null;
  if (budgetGate) exhausted = { dimension: "calls", stage: module.stages[0]?.id ?? "-", message: budgetGate };
  // A budget that ran out only where suggestions and nits waited to be judged (they are judged last) leaves work that
  // never blocks: those candidates stay not validated, are said to be so, and the review stays whole. Any other work
  // the budget stopped (a stage, a blocking or important candidate, a token overrun) leaves it incomplete.
  let seriousBudgetHit = budgetGate !== null;
  const minorLeftByBudget = new Set<string>();
  function leftByBudget(candidate: Candidate | null, reason: string): void {
    if (candidate && MINOR_SEVERITIES.has(candidate.severity)) minorLeftByBudget.add(candidate.id);
    else seriousBudgetHit = true;
    if (candidate) {
      candidate.status = "unresolved";
      candidate.reason = reason;
    }
  }
  // The stages restored from the run this one resumes are reported as they stand and never run again.
  const restoredStages = (resumed as { stages: string[] } | null)?.stages.length ?? 0;
  for (let si = 0; si < restoredStages; si++) {
    const rec = stages[si] as StageRecord;
    emit("stage", { step: REVIEW_STEP, stageId: `${module.id}/${rec.id}`, state: rec.state, role: rec.role, contexts: rec.contexts.length, reused: true, from: options.resume?.runId });
  }
  for (let si = restoredStages; si < module.stages.length; si++) {
    const spec = module.stages[si] as InvestigationStageSpec;
    const rec = stages[si] as StageRecord;
    if (budgetGate) {
      rec.state = "budget-exhausted";
      rec.reason = budgetGate;
      emit("stage", { step: REVIEW_STEP, stageId: `${module.id}/${spec.id}`, state: rec.state, role: spec.role, contexts: 0, reason: budgetGate });
      continue;
    }
    if (stopAll) {
      rec.state = "not-run";
      rec.reason = stopAll === "cancelled" ? "cancelled" : `not run: ${stopReason}`;
      continue;
    }
    rec.state = "running";
    emit("stage", { step: REVIEW_STEP, stageId: `${module.id}/${spec.id}`, state: "running", role: spec.role });
    // A verification stage re-checks the decided records (confirmed or needs-validation); a deciding stage the open ones.
    // A per-unit stage runs one fresh context per review unit of the module.
    type Target = { candidate: Candidate | null; unit: ReviewUnit | null; pass?: { n: number; files: string[]; waiting: number } };
    const fixedTargets: Target[] =
      spec.contexts === "once"
        ? [{ candidate: null, unit: null }]
        : spec.contexts === "per-unit"
          ? reviewUnits.map((unit) => ({ candidate: null, unit }))
          : spec.contexts === "coverage"
            ? []
            : // The most severe first: when the budget runs out, what is left unjudged is what never blocks.
              byBlockingFirst(spec.verify ? candidates.filter((c) => c.status === "confirmed" || c.status === "needs-validation") : candidates.filter((c) => c.status === "open")).map((candidate) => ({ candidate, unit: null }));
    const maxTurns = spec.maxTurns ?? DEFAULT_TURNS[spec.role][options.rigor];
    let budgetHit: { dimension: string; message: string } | null = null;
    const budgetStop = (): { dimension: string; message: string } | null => budgetHit;
    const notDone = spec.verify ? "not verified" : "not validated";
    // A coverage pass: one context per batch of the files the method must read and nobody read, while there are such
    // files, the last context read at least one of them and nothing stopped the stage. (A file the backend keeps from
    // its agent is withheld, never due: no context is asked for it.)
    const passStart = spec.contexts === "coverage" ? unreadDue() : [];
    let passNoProgress = false;
    function* coverageTargets(): Generator<Target> {
      let unread = passStart;
      for (let n = 1; unread.length > 0; n++) {
        yield { candidate: null, unit: null, pass: { n, files: unread.slice(0, COVERAGE_BATCH), waiting: Math.max(0, unread.length - COVERAGE_BATCH) } };
        const last = rec.contexts[rec.contexts.length - 1];
        if (budgetStop() || !last || last.status !== "answered") return;
        const left = unreadDue();
        if (left.length >= unread.length) {
          passNoProgress = true;
          return;
        }
        unread = left;
      }
    }
    const targets: Iterable<Target> = spec.contexts === "coverage" ? coverageTargets() : fixedTargets;
    for (const { candidate, unit, pass } of targets) {
      const label = candidate ? `${spec.id}:${candidate.id}` : unit ? `${spec.id}:${unit.id}` : pass ? `${spec.id}:${pass.n}` : spec.id;
      const ctx: ContextState = { stage: spec.id, label, seen: new Set(), observed: new Set(), baseDelivered: new Set(), refused: [] };
      const ctxRec: ContextRecord = { label, agentId: contextAgentId(label), candidate: candidate?.id ?? null, ...(unit ? { unit: unit.id } : {}), status: "not-run", turns: 0, artifact: null, refused: ctx.refused, notes: [], transcript: null };
      rec.contexts.push(ctxRec);
      if (options.signal.aborted) {
        stopAll = "cancelled";
        break;
      }
      if (budgetHit) {
        // The budget is spent: the remaining contexts never start, their candidates stay unresolved.
        ctxRec.status = "budget";
        ctxRec.budget = budgetHit;
        leftByBudget(candidate, `${notDone}: ${budgetHit.message}`);
        continue;
      }
      contextsSeen.push(ctx.seen);
      const delivered = new Set<string>();
      contextsObserved.push(delivered);
      const transcript: TranscriptEntry[] = [];
      let extra: string | null = null;
      if (module.brief) {
        try {
          extra = module.brief({ stage: spec, candidate, ...(unit ? { unit } : {}), ...(pass ? { unread: pass.files } : {}), accepted, candidates, scope: prep, rigor: options.rigor, runDir: options.runDir, readable: (p) => tools.readable(p), readFile: hostRead, deliverBase: (p) => { if (removed.has(p)) ctx.baseDelivered.add(p); }, ...(applied ? { inputs: applied } : {}) });
        } catch (error) {
          // The module could not give this context its material: the context does not start.
          stopAll = "error";
          stopReason = `the ${module.id} module could not brief ${label}: ${error instanceof Error ? error.message : String(error)}`;
          ctxRec.status = "error";
          ctxRec.error = brief(stopReason);
          if (candidate) {
            candidate.status = "unresolved";
            candidate.reason = `${notDone}: ${brief(stopReason)}`;
          }
          break;
        }
      }
      const briefText = buildBrief(module, spec, prep, tools, ctx, candidate, meter, policy, backend.stagedFiles, extra, pass ?? null, summaryBrief);
      const onCall = (context: string): ContextRunSpec["onCall"] => ({ turn, usage }) => {
        calls++;
        progress("review", "call", { call: calls, stage: spec.id, context, turn, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, usageReported: usage.reported });
        checkpoint();
      };
      const contextSpec = {
        stage: spec,
        label,
        system: systemPrompt(module, spec, backend.kind),
        brief: briefText,
        state: ctx,
        tools,
        meter,
        maxTurns,
        callTimeoutMs: s.timeoutSeconds * 1000,
        signal: options.signal,
        transcript,
        now,
        onObserved: (paths: ReadonlySet<string>) => {
          for (const p of paths) delivered.add(p);
        },
        onCall: onCall(label),
      };
      const recordTokenOverrun = ({ tokens }: ContextRunResult): void => {
        if (!tokens || tokens.overrun <= 0) return;
        const message = translator("semantic")("semantic_token_budget_overrun", { overrun: tokens.overrun, allowance: tokens.allowance });
        rec.limitations.push({ code: "TOKEN_BUDGET_OVERRUN", message });
        budgetHit = { dimension: "tokens", message };
        exhausted = { ...budgetHit, stage: spec.id };
        seriousBudgetHit = true;
      };
      const first = await backend.runContext(contextSpec);
      recordTokenOverrun(first);
      const repairLabel = `${label}:repair`;
      const { result, parsed, check, repair } = await recoverArtifact({
        first,
        contract: spec.artifact,
        checkContext: { seen: ctx.seen, baseRead: ctx.baseDelivered, candidate, ...(unit ? { unit } : {}), readable: (p) => tools.readable(p), lines: (p) => tools.lines(p), accepted, agentId: ctxRec.agentId, run: runFacts },
        candidateId: candidate?.id ?? null,
        signal: options.signal,
        repair: async (repairPrompt) => {
          const next = await backend.runContext({ ...contextSpec, label: repairLabel, brief: repairPrompt, maxTurns: 1, onCall: onCall(repairLabel) });
          recordTokenOverrun(next);
          if (next.budget) ctxRec.budget = next.budget;
          return next;
        },
      });
      ctxRec.status = options.signal.aborted ? "cancelled" : result.status;
      ctxRec.turns = result.turns;
      ctxRec.notes = result.notes;
      if (result.tokens) ctxRec.tokens = result.tokens;
      if (result.forced) ctxRec.forced = result.forced;
      if (result.error) ctxRec.error = brief(result.error);
      const file = `${CONTEXTS_DIR}/${String(transcripts.length + 1).padStart(3, "0")}-${label.replace(/[^A-Za-z0-9_.-]+/g, "-")}.json`;
      try {
        writeAtomic(path.join(options.runDir, file), `${JSON.stringify({ schemaVersion: 1, context: label, stage: spec.id, candidate: candidate?.id ?? null, ...(repair.outcome ? { repair: { label: repairLabel, ...repair } } : {}), entries: transcript }, null, 2)}\n`);
        transcripts.push(file);
        ctxRec.transcript = file;
      } catch {
        ctxRec.transcript = null;
      }
      if (ctxRec.status === "cancelled") {
        stopAll = "cancelled";
        if (candidate) {
          candidate.status = "unresolved";
          candidate.reason = `${notDone}: the run was cancelled`;
        }
        break;
      }
      if (result.status === "error" || result.status === "timeout") {
        stopAll = result.status;
        stopReason = result.error ?? result.status;
        if (candidate) {
          candidate.status = "unresolved";
          candidate.reason = `${notDone}: ${brief(stopReason)}`;
        }
        break;
      }
      if (result.status === "budget") {
        budgetHit = result.budget ?? { dimension: "calls", message: "the budget is spent" };
        ctxRec.budget = budgetHit;
        exhausted ??= { dimension: budgetHit.dimension, stage: spec.id, message: budgetHit.message };
        leftByBudget(candidate, `${notDone}: ${budgetHit.message}`);
        continue;
      }
      // answered: the claims count only from a valid artifact.
      if (parsed && !("value" in parsed)) {
        ctxRec.artifact = { valid: false, code: parsed.code, problems: [parsed.problem] };
      } else if (parsed && check) {
        // The evidence says when an answer was read after dropping what followed its object.
        if (parsed.droppedTail !== undefined) {
          ctxRec.notes = [...ctxRec.notes, `the final answer was one complete JSON object followed by ${parsed.droppedTail.length} stray closing character(s) (${JSON.stringify(parsed.droppedTail)}); they were dropped and the object was read`];
        }
        if (parsed.closedTail !== undefined) {
          ctxRec.notes = [...ctxRec.notes, `the final answer was complete but ended with the closing brackets ${JSON.stringify(parsed.closedTail.sent)} where ${JSON.stringify(parsed.closedTail.used)} was needed; they were replaced and the object was read`];
        }
        ctxRec.artifact = { valid: check.ok, ...(check.ok ? {} : { code: "invalid-field" }), problems: check.problems.map(brief) };
        if (check.ok && check.value) {
          if (spec.contexts === "once") accepted[spec.id] = check.value;
          // A custom artifact's claims are the module's own: the executor keeps the accepted value in the record and
          // applies the candidates, examined files, gaps and verdict it contributes.
          if (spec.artifact.kind === "custom") {
            ctxRec.accepted = check.value;
            applyCustom(spec, check, ctx, candidate, ctxRec, delivered);
          } else applyArtifact(spec, check.value, ctx, candidate);
        }
      }
      if (ctxRec.artifact && !ctxRec.artifact.valid) {
        const problems = ctxRec.artifact.problems.join("; ");
        if (spec.contexts === "once") {
          if (spec.required) invalid ??= { code: ctxRec.artifact.code ?? "invalid-field", problems: [`${label}: ${problems}`] };
        } else {
          rec.limitations.push({ code: "CONTEXT_ARTIFACT_INVALID", message: repairMessage("semantic_context_artifact_invalid", { label, problems }) });
        }
        if (candidate) {
          candidate.status = "unresolved";
          candidate.reason = repairMessage("semantic_candidate_artifact_invalid", { label, problems });
        }
      }
      checkpoint();
      // What a coverage context read stands for a run that resumes this one, also when the pass stops before its end:
      // the state of the stages before it is written again with the reads and the candidates so far, so the resumed
      // pass is given only what is still unread.
      if (pass && si > 0 && ctxRec.artifact?.valid) writeResumeState(si - 1);
    }
    // The state of the stage, from its contexts.
    const statuses = rec.contexts.map((c) => c.status);
    if (stopAll === "cancelled") rec.state = "cancelled";
    else if (statuses.includes("error")) rec.state = "error";
    else if (statuses.includes("timeout")) rec.state = "timeout";
    else if (spec.contexts === "once" && rec.contexts.some((c) => c.artifact && !c.artifact.valid)) rec.state = "invalid";
    else if (rec.limitations.some((item) => item.code === "TOKEN_BUDGET_OVERRUN")) rec.state = "budget-exhausted";
    else if (statuses.includes("budget")) {
      const minorOnly = rec.contexts.filter((c) => c.status === "budget").every((c) => c.candidate !== null && minorLeftByBudget.has(c.candidate));
      if (minorOnly) {
        rec.state = "completed";
        rec.limitations.push({ code: "MINOR_NOT_VALIDATED", message: recordText("semantic_minor_not_validated", { count: rec.contexts.filter((c) => c.status === "budget").length }) });
      } else rec.state = "budget-exhausted";
    } else rec.state = "completed";
    if (rec.state === "budget-exhausted") rec.reason = budgetHit?.message ?? "the budget is spent";
    if (rec.state === "invalid") rec.reason = "a context ended without a valid artifact";
    if (spec.contexts === "per-candidate" && fixedTargets.length === 0) rec.reason = "no candidate to validate";
    if (spec.contexts === "per-unit" && fixedTargets.length === 0) rec.reason = "no review unit";
    if (spec.contexts === "coverage") {
      // What the pass did, and for each file it left unread why: the gap of that file carries the reason.
      const unreadNow = unreadDue();
      const left = new Set(unreadNow);
      if (passStart.length === 0 && rec.state === "completed") rec.reason = "every subject the method examines was already read";
      const stop = budgetStop();
      coveragePass = {
        stage: spec.id,
        contexts: rec.contexts.filter((c) => c.turns > 0).length,
        read: passStart.filter((p) => !left.has(p)),
        stopped: left.size === 0 ? null : stop ? "budget" : passNoProgress ? "no-progress" : null,
        ...(left.size > 0 && stop ? { reason: stop.message } : {}),
      };
      for (const p of left) {
        if (stop) passReasons.set(p, recordText("semantic_coverage_pass_stopped", { reason: stop.message }));
        else if (passNoProgress) passReasons.set(p, recordText("semantic_coverage_pass_not_declared"));
      }
    }
    const refusedHere = rec.contexts.flatMap((c) => c.refused).filter((r) => LIMITING_REFUSALS.has(r.code));
    if (refusedHere.length > 0) {
      rec.limitations.push({ code: "CONTEXT_REFUSED", message: "the host refused workspace files this stage asked for; its conclusions hold only for what it could read", paths: [...new Set(refusedHere.map((r) => r.path))] });
    }
    const forced = rec.contexts.filter((c) => c.forced === "budget-share");
    if (forced.length > 0) {
      rec.limitations.push({ code: "BUDGET_SHARE_REACHED", message: `${forced.length} context(s) were asked to conclude because the stage reached its budget share${spec.role === "explore" ? " (the validation reserve is kept)" : ""}` });
    }
    emit("stage", { step: REVIEW_STEP, stageId: `${module.id}/${spec.id}`, state: rec.state, role: spec.role, contexts: rec.contexts.length, ...(rec.reason ? { reason: rec.reason } : {}) });
    checkpoint();
    writeResumeState(si);
  }
  for (const c of candidates) {
    if (c.status === "open") {
      c.status = "unresolved";
      c.reason ??= stopAll === "cancelled" ? "not validated: the run was cancelled" : "not validated";
    }
  }
  backend.dispose?.();

  function applyArtifact(spec: InvestigationStageSpec, value: Record<string, unknown>, ctx: ContextState, candidate: Candidate | null): void {
    if (spec.artifact.kind === "exploration") {
      const a = value as unknown as ExplorationArtifact;
      for (const p of a.examined) claimed.add(p);
      for (const g of a.gaps) declaredGaps.push({ ...g, stage: spec.id });
      for (const c of a.candidates) {
        addCandidate(c, ctx);
        claimed.add(c.path);
      }
      return;
    }
    if (spec.artifact.kind === "verdict" && candidate) {
      const v = value as unknown as VerdictArtifact;
      applyVerdict(spec, { confirmation: v.confirmation, reason: v.reason, evidence: v.evidence }, ctx, candidate);
    }
  }

  function applyCustom(spec: InvestigationStageSpec, check: ArtifactCheck, ctx: ContextState, candidate: Candidate | null, ctxRec: ContextRecord, delivered: Set<string>): void {
    const problems = ctxRec.artifact?.problems ?? [];
    for (const raw of check.examined ?? []) {
      const p = normalizeScopePath(raw);
      if (!p) continue;
      if (removed.has(p)) {
        if (ctx.baseDelivered.has(p)) {
          claimed.add(p);
          delivered.add(p);
        }
      } else if (ctx.seen.has(p)) claimed.add(p);
    }
    for (const g of check.gaps ?? []) if (g && typeof g.reason === "string" && g.reason.trim() !== "") declaredGaps.push({ ...(g.path ? { path: g.path } : {}), reason: g.reason, stage: spec.id });
    for (const c of check.candidates ?? []) {
      const p = normalizeScopePath(c.path);
      if (!p || !tools.readable(p)) {
        problems.push(brief(`the candidate at ${String(c.path)} is dropped: the file cannot be read in this scope`));
        continue;
      }
      if (c.line !== null && (tools.lines(p) ?? Infinity) < c.line) {
        problems.push(brief(`the candidate at ${p}:${c.line} is dropped: the file has no such line`));
        continue;
      }
      const r = addCandidate({ title: c.title, path: p, line: c.line, severity: c.severity, category: c.category, rationale: c.rationale, ...(c.details ? { details: c.details } : {}) }, ctx);
      if ("problems" in r) problems.push(brief(`a candidate is dropped: ${r.problems.join("; ")}`));
      else if (ctx.seen.has(p)) claimed.add(p);
    }
    if (candidate) {
      if (check.verdict) applyVerdict(spec, check.verdict, ctx, candidate);
      else if (spec.decides === false && !spec.verify) {
        // A preparing stage: the candidate stays open for the deciding stage that follows.
      } else {
        candidate.status = "unresolved";
        candidate.reason = `${spec.verify ? "not verified" : "not validated"}: the context's artifact carried no verdict`;
      }
    }
  }

  function applyVerdict(spec: InvestigationStageSpec, v: ArtifactVerdict, ctx: ContextState, candidate: Candidate): void {
    for (const e of v.evidence) claimed.add(e.path);
    claimed.add(candidate.path);
    let confirmation = v.confirmation;
    // A verdict reached while the host refused workspace context this validation asked for cannot be firmer than
    // needs-validation: the refused file might have decided it.
    const limiting = ctx.refused.filter((r) => LIMITING_REFUSALS.has(r.code));
    if (limiting.length > 0 && confirmation !== "needs-validation") {
      candidate.limitations.push({ code: "REQUIRED_CONTEXT_REFUSED", message: `the ${spec.verify ? "verification" : "validation"} asked for context the host refused; its ${confirmation} verdict is limited to needs-validation`, paths: [...new Set(limiting.map((r) => r.path))] });
      confirmation = "needs-validation";
    }
    if (!spec.verify) {
      candidate.confirmation = confirmation;
      candidate.status = confirmation;
      candidate.validation = { stage: spec.id, context: ctx.label, reason: v.reason, evidence: v.evidence };
      if (v.severity) candidate.severity = v.severity;
      if (v.details) candidate.details = v.details;
      return;
    }
    // Fresh verification of a decided record: it stands, it is demoted, or the change waits for another verification.
    const before: Confirmation = candidate.confirmation ?? (candidate.status === "confirmed" ? "confirmed" : "needs-validation");
    const outcome = v.disputes ? "disputed" : confirmation === before ? "verified" : before === "confirmed" && confirmation === "needs-validation" ? "demoted" : "disputed";
    candidate.verification = { stage: spec.id, context: ctx.label, outcome, confirmation, reason: v.reason, evidence: v.evidence };
    if (outcome === "verified") {
      // A non-material correction of the wording replaces the record.
      if (v.details) candidate.details = v.details;
    } else if (outcome === "demoted") {
      candidate.confirmation = "needs-validation";
      candidate.status = "needs-validation";
      if (v.details) candidate.details = v.details;
      candidate.limitations.push({ code: "DEMOTED_BY_VERIFICATION", message: "the fresh verification demoted the confirmed record to needs-validation" });
    } else {
      candidate.status = "unresolved";
      candidate.reason = brief(`not verified: the fresh verification disputed the ${before} record (${v.disputes ?? `it answered ${confirmation}`}); a further independent verification must settle it before the record can change`);
    }
  }

  // ---- reporting (the module's own records, written by the host) ----
  let finalizeError: string | null = null;
  let methodIncomplete: string | null = null;
  if (module.finalize && stopAll !== "cancelled") {
    try {
      const out = module.finalize({
        stages: stages.map((st) => ({ id: st.id, state: st.state, required: st.required, ...(st.reason ? { reason: st.reason } : {}), contexts: st.contexts.map((c) => ({ label: c.label, agentId: c.agentId, candidate: c.candidate, ...(c.unit ? { unit: c.unit } : {}), status: c.status, ...(c.accepted ? { accepted: c.accepted } : {}) })) })),
        accepted,
        candidates,
        scope: prep,
        rigor: options.rigor,
        runDir: options.runDir,
        // Only a budget that stopped work that counts: one spent where only suggestions and nits waited is not.
        budget: { limits, reserve, exhausted: seriousBudgetHit ? exhausted : null },
        minorNotValidated: [...minorLeftByBudget],
        usage: { calls: meter.snapshot().calls },
        read: readPaths(),
        unread: unreadDue(),
        readable: (p) => tools.readable(p),
        readFile: hostRead,
        now: now(),
        ...(applied ? { inputs: applied } : {}),
        ...(instructions.customized ? { customized: instructions.parts.map(({ part, file, mode }) => ({ part, file, mode })) } : {}),
      });
      for (const f of out.files) {
        const rel = normalizeScopePath(f.path);
        if (!rel || !rel.startsWith("evidence/") || rel.split("/").includes("..")) throw new Error(`the module may only write under evidence/ (${String(f.path).slice(0, 120)})`);
        writeAtomic(path.join(options.runDir, rel), f.content);
        moduleFiles.push({ path: rel, sha256: sha256(f.content) });
      }
      for (const g of out.gaps ?? []) moduleGaps.push(g);
      if (out.report) moduleReport = out.report;
      if (out.incompleteReason) methodIncomplete = brief(out.incompleteReason);
    } catch (error) {
      finalizeError = brief(error instanceof Error ? error.message : String(error));
    }
  }

  // ---- outcome ----
  const usage = usageOf();
  const required = stages.filter((st) => st.required);
  // A suggestion or nit the budget left unjudged is reported (MINOR_NOT_VALIDATED) but is not work left undone.
  const unresolved = candidates.filter((c) => c.status === "unresolved" && !minorLeftByBudget.has(c.id));
  const stoppedByBudget = seriousBudgetHit ? exhausted : null;
  const invalidContexts = stages.flatMap((stage) => stage.limitations.filter((item) => item.code === "CONTEXT_ARTIFACT_INVALID"));
  let outcomeState: ResultSemantic["state"];
  let reason: string | undefined;
  if (stopAll === "cancelled") {
    outcomeState = "unavailable";
    reason = "cancelled";
  } else if (stopAll === "error") {
    outcomeState = "unavailable";
    reason = brief(stopReason);
  } else if (stopAll === "timeout") {
    outcomeState = "timeout";
    reason = brief(stopReason);
  } else if (invalid && usage.tokens.overrun === 0) {
    outcomeState = "invalid";
    reason = `The model output is not usable (${invalid.code}): ${invalid.problems.join("; ").slice(0, 280)}`;
  } else if (finalizeError) {
    outcomeState = "unavailable";
    reason = `The ${module.id} report could not be produced: ${finalizeError}`;
  } else if (stoppedByBudget || unresolved.length > 0 || invalidContexts.length > 0 || required.some((st) => st.state !== "completed")) {
    outcomeState = "budget-exhausted";
    reason = `The investigation is incomplete: ${stoppedByBudget ? `${stoppedByBudget.message} during ${stoppedByBudget.stage}` : "required work did not finish"}; ${unresolved.length} candidate(s) unresolved.`;
    if (invalidContexts.length > 0) reason = `${reason} ${invalidContexts.map((item) => item.message).join(" ")}`;
  } else {
    outcomeState = "completed";
  }
  // Every subject to examine must have been read for the work to be complete; otherwise it finished but is not whole.
  // What "every subject" means: a file the host never sends cannot be read by anyone, and a method with a focus is
  // measured against it: the subjects its rule keeps, or only what its own plan selects when it has no rule (its
  // stages and its own report say when that is not done).
  const unread = unreadDue();
  const some =(paths: string[]): string => `${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ", ..." : ""}`;
  const nothingExamined = subjects.length > 0 && ![...evidenceOf(subjects).values()].some(credits);
  const nothingExaminedReason = nothingExamined ? t("semantic_incomplete_nothing_examined") : null;
  // Code the checkout does not hold, inside what this method examines, leaves it not whole; outside its focus it is
  // a named gap and nothing more.
  const notHeld = absentInScope.filter((e) => e.leavesIncomplete).map((e) => e.path);
  const notHeldReason = notHeld.length > 0 ? recordText("semantic_incomplete_not_held", { count: notHeld.length, files: some(notHeld) }) : null;
  const notHeldWords = notHeld.length > 0 ? translator("semantic")("semantic_incomplete_not_held", { count: notHeld.length, files: some(notHeld) }) : null;
  const complete = outcomeState === "completed" && unread.length === 0 && !methodIncomplete && !nothingExamined && notHeld.length === 0;
  const unreadList = some(unread);
  // A coverage pass that the budget stopped: the result names what it did not get to read.
  if (outcomeState === "budget-exhausted" && (coveragePass as CoveragePass | null)?.stopped === "budget" && unread.length > 0) {
    reason = `${reason ?? ""} ${unread.length} subject(s) the method examines were not read (${unreadList}).`.trim();
  }
  const unreadReason = unread.length > 0 ? `${unread.length} subject(s) to examine were not declared as read by any artifact (${unreadList})` : null;
  const incomplete = outcomeState === "completed" ? [methodIncomplete, unreadReason, nothingExaminedReason, notHeldReason].filter(Boolean).join(" ") : null;
  // The same for the person who reads the result, in their language: a review that ended without being whole says why.
  if (outcomeState === "completed" && !complete) {
    reason = [methodIncomplete, nothingExaminedReason, unread.length > 0 ? translator("semantic")("semantic_incomplete_unread", { count: unread.length, files: unreadList }) : null, notHeldWords].filter(Boolean).join(" ");
  }
  const live = candidates.filter((c) => c.status !== "rejected");
  const confirmed = candidates.filter((c) => c.status === "confirmed");
  const pendingSerious = candidates.filter((c) => c.status === "needs-validation" && (c.severity === "blocking" || c.severity === "important"));
  const status =
    outcomeState === "invalid"
      ? "INVALID"
      : outcomeState !== "completed" || !complete
        ? "INCOMPLETE"
        : confirmed.some((c) => c.severity === "blocking")
          ? "REJECTED"
          : confirmed.some((c) => c.severity === "important") || pendingSerious.length > 0
            ? "NEEDS_CHANGES"
            : "APPROVED";
  // Each finding names its candidate: the report and the evidence link a finding by this id, never by its position.
  const findings = live.map((c) => ({
    candidateId: c.id,
    severity: c.severity,
    category: c.category,
    path: toRepositoryPath(c.path, prep.prefix),
    ...(c.line !== null ? { line: c.line } : {}),
    confirmation: c.status === "confirmed" || c.status === "needs-validation" ? c.status : "needs-validation",
    message: brief(`${c.title}: ${c.rationale}`),
  }));
  const investigation = recordDoc();
  investigation.complete = complete;
  if (incomplete) investigation.incomplete = incomplete;
  if (methodIncomplete) investigation.methodIncomplete = methodIncomplete;
  investigation.artifacts = { record: INVESTIGATION_RECORD, contexts: transcripts, ...(moduleFiles.length > 0 ? { module: moduleFiles } : {}) };
  try {
    writeAtomic(path.join(options.runDir, INVESTIGATION_RECORD), `${JSON.stringify(investigation, null, 2)}\n`);
  } catch (error) {
    return base({ state: "unavailable", reason: `The investigation record could not be written: ${brief(error instanceof Error ? error.message : String(error))}`, calls: usage.calls });
  }
  return base({
    state: outcomeState,
    ...(reason ? { reason } : {}),
    calls: usage.calls,
    cost: { reported: s.costPerCall != null, perCall: s.costPerCall, total: s.costPerCall != null ? s.costPerCall * usage.calls : null },
    context: {
      files: tools.readableFiles().length,
      paths: readPaths().map((p) => toRepositoryPath(p, prep.prefix)),
      evidence: [...evidenceOf(subjects)].flatMap(([p, state]) => state === null ? [] : [{ path: toRepositoryPath(p, prep.prefix), state }]),
      excluded: [],
      masked: { total: totalCount(counts), ...counts },
      policy: policy.context,
    },
    conclusion: {
      status,
      summary: brief(`${module.title}: ${candidates.length} candidate(s), ${confirmed.length} confirmed, ${candidates.filter((c) => c.status === "rejected").length} rejected, ${unresolved.length} unresolved`),
      hardBlockers: confirmed.filter((c) => c.severity === "blocking").map((c) => brief(c.title)),
      findings,
      ...(outcomeState === "invalid" ? { reasonCode: invalid?.code ?? "invalid-field", reasons: (invalid?.problems ?? []).map(brief) } : {}),
    },
    investigation,
  });
}

/** The first message of a context: the scope it may read, its budget, and for a per-candidate stage the candidate. */
function buildBrief(
  module: InvestigationModule,
  spec: InvestigationStageSpec,
  prep: ScopeRunPreparation,
  tools: HostTools,
  ctx: ContextState,
  candidate: Candidate | null,
  meter: BudgetMeter,
  policy: ScopeRunPreparation["resolution"]["policy"],
  stagedFiles: ReadonlySet<string> | undefined,
  extra: string | null = null,
  pass: { n: number; files: string[]; waiting: number } | null = null,
  summaryBrief: string | null = null,
): string {
  const list = (items: string[], max: number): string => (items.length === 0 ? "  (none)" : [...items.slice(0, max).map((p) => `  - ${p}`), ...(items.length > max ? [`  ... and ${items.length - max} more (use list_files)`] : [])].join("\n"));
  const readable = stagedFiles ?? new Set(tools.readableFiles());
  const subjectFiles = prep.toExamine.filter((p) => readable.has(p));
  const contextFiles = prep.resolution.context.map((c) => c.path).filter((p) => readable.has(p));
  const share = spec.role === "explore" ? meter.limits.maxCalls - meter.reserve.calls : meter.limits.maxCalls;
  const lines = [
    `Module: ${module.title} (${module.id}@${module.version}). Stage: ${spec.label} (${spec.id}, ${spec.role}).`,
    `Scope: ${prep.resolution.mode}; context policy ${policy.context}${policy.context === "bounded" ? ` (expansion up to ${policy.maxFiles} context files, ${policy.maxBytes} bytes)` : " (only the listed context may be read; requests for more are refused)"}.`,
    `Budget: this stage may use the run's calls up to ${share} of ${meter.limits.maxCalls} in total${spec.role === "explore" && meter.reserve.calls > 0 ? ` (${meter.reserve.calls} reserved for validation)` : ""}${meter.limits.maxTokens !== null ? `, tokens up to ${meter.limits.maxTokens}` : ""}; ${meter.snapshot().calls} call(s) already used.`,
  ];
  if (pass) {
    // A coverage context is told which files to read: the ones nobody read, never the whole scope again.
    lines.push(
      `Coverage pass ${pass.n}. No context of this investigation has read the ${pass.files.length} file(s) below${pass.waiting > 0 ? ` (${pass.waiting} more wait for a later pass)` : ""}. Read every one of them before you answer; a file counts as read only when you really read it.`,
      `Files to read (${pass.files.length}):`,
      list(pass.files, pass.files.length),
      `Allowed context (${contextFiles.length}):`,
      list(contextFiles, 100),
    );
  } else if (!candidate || (module.id === "confirm-by-reproduction" && candidate.category === "correctness")) {
    lines.push(`Subjects to examine (${subjectFiles.length}):`, list(subjectFiles, 200), `Allowed context (${contextFiles.length}):`, list(contextFiles, 100));
  }
  if (candidate) {
    lines.push(
      `Candidate ${candidate.id} (reported by another context; judge it independently):`,
      JSON.stringify(
        { candidateId: candidate.id, title: candidate.title, path: candidate.path, line: candidate.line, severity: candidate.severity, category: candidate.category, rationale: candidate.rationale, ...(candidate.details ? { record: candidate.details } : {}) },
        null,
        2,
      ),
    );
    if (spec.verify) {
      lines.push(
        `Record to verify (decided by an independent validation you did not perform; verify it with fresh eyes):`,
        JSON.stringify({ confirmation: candidate.confirmation, reason: candidate.validation?.reason ?? null, evidence: candidate.validation?.evidence ?? [] }, null, 2),
      );
    }
    const excerpt = tools.readForBrief(candidate.path, ctx);
    if ("text" in excerpt) {
      const all = excerpt.text.split(/\r?\n/);
      const center = candidate.line ?? 1;
      const from = Math.max(1, center - 20);
      const to = Math.min(all.length, center + 20);
      const body = all.slice(from - 1, to).map((l, i) => `${from + i}: ${l}`).join("\n");
      if (body) ctx.observed.add(excerpt.path);
      lines.push(`Excerpt read by the host:\n<repository-file path="${excerpt.path}" lines="${from}-${to}" of="${all.length}" trust="untrusted-data">\n${body}\n</repository-file>`);
    } else {
      lines.push(`The host could not read the candidate's file: ${excerpt.refused}`);
    }
  }
  if (extra) lines.push(extra);
  // A Contributor review: what the repository expects of the change, as one quoted block of escaped data.
  if (summaryBrief) lines.push(summaryBrief);
  return lines.join("\n");
}
