// The request one validation is built from: what "Escolher" collects and "Revisar" turns into a plan. Hash routes carry no
// query string in this application, so the request travels in memory (and in sessionStorage, to survive a reload).
import { commandLine, LEGACY_REQUEST_FIELDS, requestFlags, type RequestFlags } from "../../../../src/core/plan/request-args.js";
import { isWindowsBrowser } from "../../app/shell-quote";

/**
 * What is validated: the whole workspace, what the last commit changed, what the branch changed against its base, a
 * comparison of two references, a pull request (its branch against the one it merges into), or a folder. "commit"
 * (the project at one commit) is no longer offered; a request saved by an older screen is read as a comparison.
 */
export type TargetKind = "full" | "last-commit" | "changed" | "compare" | "pr" | "paths" | "commit";

/** Which gate(s) the user chose: Quality (deterministic), Semantic (AI review) or both, one run each. */
export type GateChoice = "quality" | "semantic" | "both";

export interface ValidationRequest {
  /** The gates to run; "both" is two separate runs, Semantic after an approved Quality. */
  gates: GateChoice;
  /** With both gates: stop after the Quality approval and wait for an explicit advance. */
  manualAdvance: boolean;
  profile: string | null;
  target: TargetKind;
  /** Directories (target "paths"). */
  paths: string[];
  /** Commit reference (target "commit") or the head of a comparison. */
  head: string;
  /** Base reference of a comparison. */
  base: string;
  /** Selectors switched off for this run only. */
  skip: string[];
  only: string[];
  templates: string[];
  /** Fields unavailable when replaying a result that predates the stored request. */
  lacking: string[];
  /** With both gates: the purpose of the AI review (CLI --purpose); null leaves the server's default (general review). */
  purpose: SemanticPurpose | null;
  /** With both gates: the rigor of the AI review (CLI --rigor); null leaves the server's default. */
  rigor: SemanticRigor | null;
  /** With both gates: reuse an equivalent finished Quality run instead of running Quality again (CLI --reuse-quality). */
  reuseQuality: boolean;
}

/** The purposes and rigors POST /api/sequences accepts (core/semantic-scope SEMANTIC_PURPOSES and SEMANTIC_RIGORS). */
export const SEMANTIC_PURPOSES = ["general-review", "security"] as const;
export const SEMANTIC_RIGORS = ["quick", "standard", "deep"] as const;
export type SemanticPurpose = (typeof SEMANTIC_PURPOSES)[number];
export type SemanticRigor = (typeof SEMANTIC_RIGORS)[number];
/** Model calls of one AI review when its plan sets no limit, by rigor (core/semantic-executor/budget.ts DEFAULT_CALLS). */
export const RIGOR_DEFAULT_CALLS: Readonly<Record<SemanticRigor, number>> = { quick: 12, standard: 24, deep: 48 };

export const EMPTY_REQUEST: ValidationRequest = { gates: "quality", manualAdvance: false, profile: null, target: "full", paths: [], head: "", base: "", skip: [], only: [], templates: [], lacking: [], purpose: null, rigor: null, reuseQuality: false };

const KEY = "jgates.validation.request";
let memory: ValidationRequest = EMPTY_REQUEST;

export function readRequest(): ValidationRequest {
  try {
    const raw = window.sessionStorage.getItem(KEY);
    if (raw) {
      const { path, ...draft } = JSON.parse(raw) as Partial<ValidationRequest> & { path?: string };
      const legacyPath = typeof path === "string" ? path.trim() : "";
      return { ...EMPTY_REQUEST, ...draft, paths: draft.paths ?? (legacyPath ? [legacyPath] : []) };
    }
  } catch {
    // Storage may be blocked; the in-memory copy is enough.
  }
  return memory;
}

export function writeRequest(request: ValidationRequest): void {
  memory = request;
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify(request));
  } catch {
    // Not persisted; the in-memory copy still serves the next screen.
  }
}

/** The body of POST /api/plans for a request. */
export function planBody(request: ValidationRequest): RequestFlags {
  const body: RequestFlags = {};
  if (request.profile) body.profile = request.profile;
  switch (request.target) {
    case "changed":
      body.scope = "changed";
      if (request.base.trim() !== "") body.base = request.base.trim();
      break;
    case "last-commit":
      body.scope = "changed";
      body.base = "HEAD~1";
      body.head = "HEAD";
      break;
    case "full":
      body.scope = "full";
      break;
    case "paths":
      body.scope = "paths";
      body.paths = request.paths.filter((path) => path !== "");
      if (request.head.trim() !== "") body.head = request.head.trim();
      break;
    case "commit":
      body.scope = "full";
      if (request.head.trim() !== "") body.head = request.head.trim();
      break;
    case "compare":
    case "pr":
      body.scope = "changed";
      if (request.base.trim() !== "") body.base = request.base.trim();
      if (request.head.trim() !== "") body.head = request.head.trim();
      break;
  }
  if (request.skip.length > 0) body.skip = request.skip;
  if (request.only.length > 0) body.only = request.only;
  if (request.templates.length > 0) body.templates = request.templates;
  return body;
}

/**
 * The body of POST /api/sequence/plan for a request that selects both gates, with the AI review's choices (POST
 * /api/sequences adds execution controls and the identities checked at start).
 */
export function sequenceBody(request: ValidationRequest) {
  return { ...planBody(request), gates: ["quality", "semantic"] as const, ...(request.purpose ? { purpose: request.purpose } : {}), ...(request.rigor ? { rigor: request.rigor } : {}) };
}

/** The body of POST /api/sequences, including the reviewed identities of both gates. */
export function sequenceStartBody(request: ValidationRequest, planHash: string, semanticSettingsHash: string): Record<string, unknown> {
  return { ...sequenceBody(request), ...(request.manualAdvance ? { manualAdvance: true } : {}), ...(request.reuseQuality ? { reuseQuality: true } : {}), planHash, semanticSettingsHash };
}

interface CommandBody extends RequestFlags {
  gates: readonly ("quality" | "semantic")[];
  manualAdvance?: boolean;
  reuseQuality?: boolean;
  purpose?: SemanticPurpose;
  rigor?: SemanticRigor;
}

/**
 * The body the equivalent command is written from: the plan request with the gates always named. A Quality-only
 * command says `--gates quality` too, or the CLI would apply the project's saved gate selection (which may include the
 * AI review) instead of what was chosen on screen.
 */
export function commandBody(request: ValidationRequest): CommandBody {
  if (request.gates !== "both") return { ...planBody(request), gates: ["quality"] };
  return { ...sequenceBody(request), ...(request.manualAdvance ? { manualAdvance: true } : {}), ...(request.reuseQuality ? { reuseQuality: true } : {}) };
}

/**
 * Rebuild the validation from its stored plan request. Legacy results can still supply a profile, scope and known
 * comparison base from their summary.
 */
export function requestFromResult(result: any): ValidationRequest {
  const selection = result?.selection ?? {};
  const recorded = selection.request && typeof selection.request === "object" ? (selection.request as Record<string, unknown>) : null;
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x !== "") : []);
  const profile = str(recorded ? recorded.profile : selection.profile) || null;
  const base: ValidationRequest = {
    ...EMPTY_REQUEST,
    profile,
    paths: strings(recorded?.paths),
    skip: strings(recorded?.skip),
    only: strings(recorded?.only),
    templates: strings(recorded?.templates),
    lacking: recorded ? [] : [...LEGACY_REQUEST_FIELDS],
  };
  if (!recorded) {
    const scope = str(selection.scope) || "full";
    const target: TargetKind = scope === "changed" ? "changed" : scope === "paths" ? "paths" : "full";
    const gitBase = target === "changed" ? str(result?.analyzed?.git?.base) : "";
    return { ...base, target, base: gitBase };
  }
  const scope = str(recorded.scope) || "full";
  const refBase = str(recorded.base);
  const refHead = str(recorded.head);
  if (scope === "paths") return { ...base, target: "paths", head: refHead };
  if (scope === "changed") {
    if (refBase === "HEAD~1" && refHead === "HEAD") return { ...base, target: "last-commit" };
    if (refHead !== "") return { ...base, target: "compare", base: refBase, head: refHead };
    return { ...base, target: "changed", base: refBase };
  }
  // The whole project at another commit: the older "commit" target, which the plan request still expresses.
  if (refHead !== "") return { ...base, target: "commit", head: refHead };
  return { ...base, target: "full" };
}

/** "Validar de novo" of a result (every button with that name): the plan of the same validation, ready to review. */
export function validateAgain(result: any): void {
  writeRequest(requestFromResult(result));
  window.location.hash = "#/validations/review";
}

/** The command that runs exactly this validation from a terminal; its plan has the same hash. */
export function equivalentCommand(body: CommandBody, workspacePath: string): string {
  const parts = ["jgates", "run", "--cwd", workspacePath, "--gates", body.gates.join(",")];
  if (body.manualAdvance === true) parts.push("--manual-advance");
  if (body.reuseQuality === true) parts.push("--reuse-quality");
  if (typeof body.purpose === "string") parts.push("--purpose", body.purpose);
  if (typeof body.rigor === "string") parts.push("--rigor", body.rigor);
  return commandLine([...parts, ...requestFlags(body), "--json"], isWindowsBrowser());
}
