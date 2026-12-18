import type { Disabled, Decision, StageResult, StageState } from "../contract/index.js";
import type { CacheSubject } from "../cache/index.js";
import type { RunStep } from "../runner/executor.js";
import type { Provenance, SemanticPromptsProvenance } from "../provenance/index.js";
import type { AnalyzedState } from "./analysis.js";
import type { GateKind } from "../gates/types.js";
import type { ResultWaivers } from "../results/waivers.js";
import type { ArchitecturePolicies } from "../architecture/types.js";
import type { ExaminationEvidence } from "../semantic-executor/types.js";
import type { RevisionRef } from "../snapshot/revision.js";
import type { PlanBudgets } from "../plan/types.js";
import type { ExecutionBudgets } from "../runner/budgets.js";

/** A step that can be served from the cache of results: it says what its result depends on. */
export type CacheableStep = RunStep & { cacheSubject?: CacheSubject };

export type StageKind = "composite" | "subcheck" | "evidence" | "step";

/** Why a planned stage did not start. */
export type NotRunCause = "preflight" | "dependency" | "fail-fast" | "cancelled" | "budget";

/** How the step that produced a stage was executed ($defs.execution). */
export interface StageExecution {
  /** Executor step the stage belongs to (one step per invocation of the plan). */
  step: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  /** Facts of the last process of the step. */
  exitCode?: number | null;
  signal?: string | null;
  timedOut?: boolean;
  cancelled?: boolean;
  stdoutBytes?: number;
  stderrBytes?: number;
  logTruncated?: boolean;
  /** Number of processes the step started. */
  processes?: number;
  /** Shared reason code of the catalogue when the step ended for a reason of the environment (ENGINE_LOST). */
  reasonCode?: string;
  notRun?: { cause: NotRunCause; detail: string; steps?: string[]; problems?: Array<{ code: string; message: string }> };
}

/** Whether the stage was run or served from the cache of results, and why ($defs.stageCache). */
export interface StageCacheInfo {
  /** reused: served from a previous run; executed: ran and may be reused next time; uncacheable: never reused, see code and reason. */
  status: "reused" | "executed" | "uncacheable";
  /** reused: the run that produced the result and when it was stored. */
  runId?: string;
  at?: string;
  key?: string;
  /** uncacheable: why the inputs are not demonstrable. */
  code?: string;
  reason?: string;
}

/** Stage as written in result.json (schemas/result/result.schema.json, $defs.stage). */
export interface ResultStage extends StageResult {
  label?: string;
  kind?: StageKind;
  /** Composite stage this one belongs to. */
  parentId?: string;
  adapter?: string;
  /** Status in the tool's own vocabulary, for traceability. */
  nativeStatus?: string;
  /** Number of findings attributed to this stage. */
  findings?: number;
  execution?: StageExecution;
  cache?: StageCacheInfo;
  /** What the analysis read besides the code, as the tool reports it (the vulnerability database of a scanner). */
  analysisInput?: StageAnalysisInput;
  /** Semgrep stage: files of each language the scan covered (`{ language: files }`), from the scanner's scanned paths. */
  scannedLanguages?: Record<string, number>;
  /**
   * Semgrep stage with the bundled pack: for every tag of a signal rule of the pack, how many results its rules had
   * (`{ tag: matches }`, 0 when none). The results of signal rules are this record, never findings.
   */
  signals?: Record<string, number>;
}

/** $defs.stage.analysisInput: the vulnerability database a scanner used (source, date when the tool says it). */
export interface StageAnalysisInput {
  database?: {
    source: string;
    updatedAt: string | null;
    nextUpdate?: string | null;
    downloadedAt?: string | null;
    /** false: the tool does not report the date of its data; only the source is known. */
    reported: boolean;
    networkRequired: boolean;
  };
}

export type NormalizedSeverity = "critical" | "high" | "medium" | "low" | "info" | "unknown";
export type BlockingReason = "critical" | "blocking-category" | "blocking-tool" | "score-below-threshold" | "legacy-verdict" | "policy-severity";

/** Finding as written in result.json ($defs.finding). Never carries raw evidence. */
export interface ResultFinding {
  stageId: string;
  tool: string;
  toolVersion?: string;
  ruleId: string;
  category?: string;
  severity: string;
  normalizedSeverity: NormalizedSeverity;
  message: string;
  location?: { path: string; line?: number; column?: number };
  fingerprint?: string;
  origin?: string;
  blocking: boolean;
  blockingReason?: BlockingReason;
  /** The policy key that raised this finding to blocking. */
  policyRule?: string;
  /** The tool reported it as informational (it never blocks and cannot be waived); shown and counted apart. */
  informational?: boolean;
  /** A finding to review: never blocking and mutually exclusive with informational. */
  review?: boolean;
  waived: boolean;
  waiverReason?: string;
  /** Fingerprint the tool or the sidecar gave (kept so old waiver files still match). */
  nativeFingerprint?: string;
  /** Stable native identifier for the subject of the finding, such as a test case name. */
  identity?: string;
  /** Component attributed from the run inventory. */
  component?: string;
  /** A Semantic finding: the candidate of the run's investigation it concludes. */
  candidateId?: string;
  fingerprintVersion?: number;
  /** Masked evidence, never the raw value. */
  evidence?: string;
  remediation?: string;
  docsUrl?: string;
  waiverId?: string;
  /** Where the waiver that waived the finding came from: the project's file, --waiver or the CI policy. */
  waiverSource?: "project" | "flag" | "policy";
  /** End date of that waiver, when it has one (YYYY-MM-DD). */
  waiverExpires?: string;
  /**
   * jga1 anchor (waivers only): tool, rule, path, the flagged line's text with white space collapsed and the position
   * among the findings on equal lines, hashed. Absent without a line, for a file that cannot be read, and for the secrets
   * and personal-data categories. Never in the SARIF export.
   */
  anchor?: string;
  /** Against the baseline run: new or kept. */
  baselineState?: "new" | "unchanged";
  baseState?: "new" | "pre-existing" | "unknown";
  /** The ASVS requirement ids the rule of a bundled pack was written for: a label, never a statement that one is met. */
  asvsRequirements?: string[];
}

export interface ResultMetric {
  id: string;
  label?: string;
  unit: "percent" | "count" | "bytes" | "ms" | "ratio" | "lines";
  /** Absent only when `measured` is false: a metric that was not measured has no value (never 0). */
  value?: number;
  /** false: the tool could not measure it (no report, plugin missing); `reason` says why and there is no value. */
  measured?: boolean;
  reason?: string;
  numerator?: number;
  denominator?: number;
  component?: string;
  /** What the numbers count: "lines", "lines+branches"... */
  basis?: string;
  /** What was left out of the measurement (excluded lines, omitted paths, the measured source). */
  exclusions?: string[];
  /** Format of the report the numbers came from. */
  format?: string;
  scope: string;
  origin: string;
  scoreAppliesTo?: "changed-files" | "entire-project" | "selected-paths";
}

export type ComparisonDimension = "same" | "different" | "unknown";
export type ComparisonFindingClass = "blocking" | "informational" | "review";
export type ComparisonClassCounts = Record<ComparisonFindingClass, { new: number; kept: number; resolved: number }>;

interface BaselineFinding {
  fingerprint: string;
  ruleId: string;
  tool?: string;
  path?: string;
  /** The baseline finding's line, when it had one. */
  line?: number;
  class?: ComparisonFindingClass;
}

export interface BaselineComparison {
  runId: string;
  comparable: boolean;
  warnings: Array<{ code: string; message: string }>;
  /** Blocking findings (a waived one counts here: it blocked before the waiver). Informational findings are counted apart. */
  new: number;
  kept: number;
  /** The informational findings (they do not block) that are new, kept and resolved against the baseline. */
  newInformational?: number;
  keptInformational?: number;
  resolvedInformational?: number;
  /** Open Review findings, counted apart from blocking and informational findings. */
  newReview?: number;
  keptReview?: number;
  resolvedReview?: number;
  resolved: BaselineFinding[];
  unverified?: BaselineFinding[];
  unverifiedCount?: number;
  dimensions?: Record<"policy" | "rules" | "scope", ComparisonDimension>;
  classes?: ComparisonClassCounts;
  /** How findings were matched across groups, with "mixed" when groups used different keys. */
  matchedBy?: "identity" | "anchor" | "fingerprint" | "mixed";
}

export interface ResultRequirement {
  id: string;
  required: boolean;
  reason?: string;
}

export interface ResultDisabled extends Disabled {
  reason?: string;
}

/** What the dependency extractor of an architecture check could see (result.architecture): coverage, never silence. */
export interface ArchitectureCoverageRecord {
  /** Adapter that extracted the graph. */
  tool: string;
  /** Tool instance that ran the check, absent from older results. */
  instance?: string;
  status: "complete" | "partial" | "empty";
  /** Whether the evaluator verified complete graph coverage. */
  verified: boolean;
  nodes: number;
  edges: number;
  /** Dependencies the extractor saw but could not resolve to a node. */
  unresolved: number;
  unresolvedSample: Array<{ from: string; specifier: string; reason?: string }>;
  policies?: ArchitecturePolicies;
  reason?: string;
}

/** What an adapter hands back to the run. */
export interface AdapterOutput {
  stages: ResultStage[];
  requirements: ResultRequirement[];
  disabled: ResultDisabled[];
  findings: ResultFinding[];
  /** Measurements of the adapter (tests that ran, coverage with its denominator); they land in result.metrics. */
  metrics?: ResultMetric[];
  /** Coverage of the dependency graph an architecture check judged. */
  architecture?: ArchitectureCoverageRecord[];
  /** Paths relative to the run folder. */
  logs: string[];
  outputs: string[];
}

export interface AdapterContext {
  workspacePath: string;
  runDir: string;
  logsDir: string;
  outputsDir: string;
  env: NodeJS.ProcessEnv;
  /** Aborted when the run is cancelled; runSpec already follows it through the execution scope. */
  signal?: AbortSignal;
}

export interface WorkspaceChanges {
  checked: boolean;
  truncated?: boolean;
  added: string[];
  modified: string[];
  removed: string[];
  /** The same files with the step that left them, when known (absent when the manifest was truncated). */
  entries?: WorkspaceChangeEntry[];
}

/** `git status` of the workspace: tracked changes (porcelain XY code) and untracked files that are not ignored. */
export interface GitStatusRecord {
  tracked: Array<{ path: string; status: string }>;
  untracked: string[];
  truncated: boolean;
}

export interface WorkspaceGitStatus {
  /** The workspace is a Git work tree; when false both records are null. */
  repository: boolean;
  before: GitStatusRecord | null;
  after: GitStatusRecord | null;
  /** The status after the run differs from the status before it. */
  changed: boolean;
}

export interface WorkspaceChangeEntry {
  path: string;
  change: "added" | "modified" | "removed";
  /** Id of the step after which the change was first seen; null when it cannot be told. */
  stage: string | null;
}

/** The result document (one per run): result.json and the --json stdout. */
/**
 * The outcome of an AI review: of an independent Semantic run ($.semanticRun.outcome) and, in results of earlier
 * versions, of the review once attached to a Quality run ($.semantic, no longer produced). It never feeds the decision
 * of a Quality run.
 */
export interface ResultSemantic {
  requested: true;
  /**
   * blocked: masking.onMatch is block and the masking found something; nothing was sent. invalid: the provider answered
   * but its output was empty, malformed or failed validation (conclusion.status INVALID with its reasonCode); never
   * favorable.
   */
  state: "completed" | "not-configured" | "unavailable" | "timeout" | "budget-exhausted" | "blocked" | "invalid";
  separateFromDecision: true;
  provider: string | null;
  model: string | null;
  scope: string | null;
  /** maxContextChars: only in results of earlier versions. */
  limits: { timeoutSeconds: number; maxContextChars?: number; maxCalls: number } | null;
  cost: { reported: boolean; perCall: number | null; total: number | null };
  calls: number;
  durationMs?: number;
  reason?: string;
  /** Why nothing was sent, when the masking decided it: MASKING_COMMAND_FAILED, MASKING_UNRESOLVED or MASKING_BLOCKED. */
  code?: string;
  context?: Record<string, unknown> & { evidence?: Array<{ path: string; state: ExaminationEvidence }> };
  conclusion?: Record<string, unknown>;
  /** Results of earlier versions only: the prompts of the review attached to a Quality run (sha256 of each and of both). */
  prompts?: SemanticPromptsProvenance;
  /**
   * The provider fields in effect, each with where it came from: the project (jgates.yml), the user's preferences
   * (a provider's preference or a named connection; never read by jgates ci) or the provider's default.
   */
  effective?: SemanticEffective;
  /**
   * A tool-enabled investigation (core/semantic-executor): module, backend, stages and their contexts, candidates with
   * their validation, coverage and gaps, boundary refusals and expansions, real usage and the budget outcome. Its full
   * record is the run's evidence/investigation.json.
   */
  investigation?: Record<string, unknown>;
  /**
   * A tool-enabled investigation: whether the project changed what the method is told (.jgates/ai-review) and which
   * parts, each with its file and the sha256 of its text (never the text). source policy: the files of a CI policy
   * folder, in governed use.
   */
  instructions?: SemanticInstructionsRecord;
}

/** What a run records about the instructions of its method (also module.instructions of the investigation record). */
export interface SemanticInstructionsRecord {
  customized: boolean;
  source: "project" | "policy";
  /** part: objective, criteria, stage:<id>, stage-append:<id>, extra or global-extra. file: relative to the configuration folder. */
  parts: Array<{ method: string; part: string; file: string; mode: "replace" | "append"; sha256: string }>;
}

export interface SemanticFieldValue {
  value: string | null;
  origin: "project" | "user" | "default" | "unset";
}

export interface SemanticEffective {
  provider: string;
  kind: "provider" | "connection" | "other" | "unknown";
  preferences: "used" | "ignored";
  baseUrl: SemanticFieldValue;
  model: SemanticFieldValue;
  apiKeyEnv: SemanticFieldValue;
  /** Names of the extra headers of a connection (never a credential). */
  headers: string[];
  allowInsecureHttp: boolean;
}

/**
 * The block of an independent Semantic run (result.json with gate semantic, $.semanticRun). Its decision comes from this
 * review and binds nothing outside the run (enforcement advisory). A Quality report attached to it is evidence with its
 * freshness, never a current approval unless it is current, passed, complete and not reduced.
 */
export interface ResultSemanticRun {
  schemaVersion: 1;
  enforcement: "advisory";
  /** The methods the run executed, in order. */
  methods: string[];
  /** The value of every run option the run used, with where it came from (core/semantic/run-options.ts). */
  effectiveOptions?: Array<{ id: string; value: string; origin: "policy" | "request" | "project" | "default"; locked: string | null; allowed: string[]; notApplied: string | null }>;
  /** The outcome of the review (a ResultSemantic); null while nothing was reviewed. */
  outcome: ResultSemantic | null;
  /** The source identity the run judged (its full record is the run identity, run.json next to result.json). */
  source: { id: string; basis: string; traceable: boolean };
  /** A Quality report attached to the run, with its freshness against the source judged here. */
  quality: ResultSemanticQualityEvidence | null;
}

export interface ResultSemanticQualityEvidence {
  runId: string;
  decision: string | null;
  complete: boolean;
  reduced: boolean;
  freshness: "current" | "stale" | "unknown";
  /** SAME_SOURCE, DIFFERENT_SOURCE, SOURCE_UNTRACEABLE, SOURCE_LEGACY or QUALITY_RUN_NOT_FOUND. */
  code: string;
  reason: string;
  /** true only for a current, passed, complete and not reduced Quality run. */
  currentApproval: boolean;
}

/** The CI policy a governed run (`jgates ci`) used ($.policy): the bundle hash, its files and where it came from. */
export interface ResultPolicy {
  /** sha256 of the canonical manifest of the bundle (the value JGATES_POLICY_SHA256 must hold). */
  sha256: string;
  /** The bundle files, policy-relative with "/", in manifest order. */
  files: Array<{ path: string; sha256: string; size: number }>;
  /** Absolute policy folder and how it was named (--policy or JGATES_POLICY_DIR). */
  source: { dir: string; from: "option" | "env" };
  /** The quality policy handed to the bridge: the policy's file, or the built-in default when the policy has none. */
  qualityPolicy: { file: string | null; sha256: string };
  /** execution.trustSelfReported of the policy: whether a self-reported stage may satisfy its requirement. */
  trustSelfReported?: boolean;
}

export interface BaseComparisonTool {
  stageId: string;
  state: "compared" | "unavailable";
  reason: string | null;
}

export interface AgainstBaseResult {
  base: RevisionRef;
  tree: string;
  reusedFrom: { runId: string; at: string } | null;
  runDir: string | null;
  tools: BaseComparisonTool[];
  newFindings: number;
  preExisting: number;
}

export interface RunResult {
  schemaVersion: 1;
  runId: string;
  /** The gate that produced the run; absent (results written before V2) means quality. Read it with gateOfResult. */
  gate?: GateKind;
  tool: "jgates";
  version: string;
  startedAt: string;
  finishedAt: string;
  workspace: { id: string; path: string; name?: string };
  runDir: string;
  selection: {
    adapter: string;
    options: Record<string, string | number | boolean>;
    overrides: Array<{ id: string; reason: string }>;
    /** The plan this run executed. */
    planHash?: string;
    /** built: assembled for this run; file: received with --plan; options: assembled from the option flags (no jgates.yml). */
    planSource?: "built" | "file" | "options";
    profile?: string | null;
    scope?: string;
    request?: Record<string, unknown>;
    planOverrides?: Array<Record<string, unknown>>;
  };
  decision: Decision;
  complete: boolean;
  reduced: boolean;
  exitCode: number;
  summary?: string;
  requirements: ResultRequirement[];
  stages: ResultStage[];
  findings: ResultFinding[];
  metrics?: ResultMetric[];
  /** Coverage of the architecture graph (complete, partial or empty) with the dependencies left unresolved. */
  architecture?: ArchitectureCoverageRecord[];
  baseline?: BaselineComparison;
  againstBase?: AgainstBaseResult;
  /** Compose project and files still needed after failed teardown. */
  servicesCleanup?: { project: string; files: string[]; error: string };
  /** What the waivers did in this run: applied, unmatched, stale, expired, refused, and a waiver file that could not be read. */
  waivers?: ResultWaivers;
  /** Results of earlier versions only: the AI review once attached to a Quality run, apart from its decision. No run writes it. */
  semantic?: ResultSemantic;
  /** Independent Semantic runs only (gate semantic): the review behind the decision, its source and attached evidence. */
  semanticRun?: ResultSemanticRun;
  unsatisfied: Array<{ requirementId: string; state: StageState | "missing" }>;
  warnings: Array<{ stageId: string; state: StageState }>;
  blockingViolations: number;
  disabled: ResultDisabled[];
  workspaceChanges: WorkspaceChanges;
  /** Git status of the workspace before and after the run, next to the file manifest (absent while the run is going). */
  workspaceGit?: WorkspaceGitStatus;
  artifacts: { result: string; logs: string[]; outputs: string[]; plan?: string; events?: string };
  /**
   * true in the copies written while the run is still going. A result.json that stays partial belongs to a run whose
   * process died: its decision is never passed (fail-closed).
   */
  partial?: boolean;
  /** Why the run stopped before running everything. */
  stopped?: { cause: "cancelled" | "fail-fast" | "budget"; stepId?: string; detail: string };
  budgets?: {
    limits: ExecutionBudgets;
    totalExceeded: boolean;
    log: { keptBytes: number; droppedBytes: number; reached: boolean } | null;
    unbounded: PlanBudgets["unbounded"];
  };
  /** What the run analyzed: target, snapshot, Git state, input manifest, hashes, identity and what it approves. */
  analyzed?: AnalyzedState;
  provenance?: Provenance;
  /** Governed runs only: the CI policy the run was held to. */
  policy?: ResultPolicy;
}
