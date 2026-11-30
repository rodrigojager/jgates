import fs from "node:fs";
import path from "node:path";
import type { CommandContext, CommandModule } from "../command.js";
import { EXIT_USAGE, errorPayload, reportError, writeJson } from "../output.js";
import { translator, type Translator } from "../../i18n/index.js";
import { executeRun, isLegacyPlan, legacyPlan, legacySteps, validateLegacyPlan, type RunOptions, type RunResult } from "../../core/run/index.js";
import { planDisabled, planSteps } from "../../core/run/plan-run.js";
import { SnapshotError } from "../../core/snapshot/index.js";
import type { RunEvent } from "../../core/events/index.js";
import { buildAgentContext } from "../../core/agent-context/index.js";
import { RunProgress, formatElapsed, paint, terminalStyle, type Paint, type TerminalStyle } from "../terminal.js";
import { readSemanticState, semanticHook } from "../../adapters/semantic-gate/index.js";
import { ADAPTER_ID, selectionFromOptions } from "../../adapters/quality-bridge/index.js";
import { BuiltinError } from "../../builtin/index.js";
import { ROOT_FILE } from "../../core/config/load/index.js";
import { encodePointer, resolveConfig } from "../../core/config/resolve/index.js";
import { combineWaivers, findingLines, resultSummary, loadWaiverFile, parseWaiverFlag, waiverLines, WAIVERS_FILE, type Waiver } from "../../core/results/index.js";
import { assessEnvironment, lineTerminal, NO_TERMINAL, isYes, offerInstall, type InstallExecutor, type InstallTerminal } from "../../core/install/index.js";
import { buildPlan, planStops, readPlanFile, validatePlanAgainstWorkspace, type Plan, type PlanScopeKind } from "../../core/plan/index.js";
import type { BridgeSelection } from "../../adapters/quality-bridge/requirements.js";
import type { GateKind } from "../../core/gates/types.js";
import { SEMANTIC_PURPOSES, SEMANTIC_RIGORS, type SemanticPurpose, type SemanticRigor } from "../../core/semantic-scope/index.js";
import { executeSemanticRun, SemanticRunError } from "../../core/semantic/index.js";
import {
  SequenceError,
  advanceSequence,
  buildGatePlan,
  executeSequence,
  parseGatesFlag,
  resolveGateSelection,
  type GatePlan,
  type QualityPlanRequest,
  type SemanticPlanChoices,
  type SequenceOutcome,
  type SequenceRequest,
} from "../../core/sequence/index.js";

function summarize(t: Translator, r: RunResult): string {
  return resultSummary(r, t);
}


/** Flags that describe the plan (a plan received with --plan already carries them). */
const PLAN_OPTIONS = ["profile", "scope", "path", "base", "head", "skip", "only", "template"] as const;
/** Flags of the option-driven bridge run (valid only while the project has no JGates configuration). */
const LEGACY_OPTIONS = ["bridge-mode", "enable-pii", "enable-secrets", "disable-iac", "run-project-tests", "enable-coverage"] as const;
/** Flags of a gate selection that includes Semantic (or of its dry run); none of them applies to a Quality-only run. */
const SEQUENCE_OPTIONS = ["dry-run", "sequence-id", "advance", "manual-advance", "reuse-quality", "quality", "purpose", "rigor", "semantic-settings-hash"] as const;
/** Quality plan flags that mean nothing to a Semantic-only run. */
const SEMANTIC_ONLY_REJECTS = ["skip", "only", "template", "plan", ...LEGACY_OPTIONS] as const;

/** The Quality plan flags as a plan request (the same request the server route receives). */
function qualityFlags(ctx: CommandContext): QualityPlanRequest {
  const scope = str(ctx, "scope");
  const base = str(ctx, "base");
  const head = str(ctx, "head");
  return {
    ...(scope !== undefined ? { scope: scope as PlanScopeKind } : {}),
    ...(base !== undefined ? { base } : {}),
    ...(head !== undefined ? { head } : {}),
    paths: many(ctx, "path"),
    skip: many(ctx, "skip"),
    only: many(ctx, "only"),
    templates: many(ctx, "template"),
  };
}

/**
 * The profile a received plan was built with (`selection.request.profile`); undefined when the plan asked for none
 * (the project's default applied) or the document is not a plan. `--profile` cannot be given next to `--plan`, so this
 * is where a run of a received plan learns which profile's gates and sequence policy apply.
 */
export function planRequestProfile(doc: unknown): string | undefined {
  const profile = (doc as { selection?: { request?: { profile?: unknown } } } | null | undefined)?.selection?.request?.profile;
  return typeof profile === "string" && profile !== "" ? profile : undefined;
}

/** --purpose and --rigor of the Semantic gate, validated. */
function semanticFlags(ctx: CommandContext): { ok: true; value: SemanticPlanChoices } | { ok: false; code: string; key: string; params: Record<string, string> } {
  const purpose = str(ctx, "purpose");
  if (purpose !== undefined && !(SEMANTIC_PURPOSES as readonly string[]).includes(purpose)) return { ok: false, code: "BAD_PURPOSE", key: "run_bad_purpose", params: { value: purpose, allowed: SEMANTIC_PURPOSES.join(", ") } };
  const rigor = str(ctx, "rigor");
  if (rigor !== undefined && !(SEMANTIC_RIGORS as readonly string[]).includes(rigor)) return { ok: false, code: "BAD_RIGOR", key: "run_bad_rigor", params: { value: rigor, allowed: SEMANTIC_RIGORS.join(", ") } };
  return { ok: true, value: { ...(purpose !== undefined ? { purpose: purpose as SemanticPurpose } : {}), ...(rigor !== undefined ? { rigor: rigor as SemanticRigor } : {}) } };
}

/** The run options of an option-driven (legacy) plan: the bridge request and requirement table of that run. */
function legacyRunOptions(workspacePath: string, version: string, plan: Plan, selection: BridgeSelection, failFast: boolean, summarizeResult: (r: RunResult) => string): RunOptions {
  const options: Record<string, string | boolean> = { bridgeMode: selection.mode };
  for (const key of ["pii", "secrets", "iac", "projectTests", "coverage"] as const) options[key] = selection[key];
  if (failFast) options.failFast = true;
  options.planHash = plan.planHash;
  options.planSource = "options";
  return {
    workspacePath,
    version,
    adapter: ADAPTER_ID,
    options,
    selection: {
      planHash: plan.planHash,
      planSource: "options",
      profile: null,
      scope: plan.scope.requested,
      request: plan.selection.request as unknown as Record<string, unknown>,
      planOverrides: [],
    },
    runFiles: { "plan.json": `${JSON.stringify(plan, null, 2)}\n` },
    plan,
    steps: (context) => legacySteps(context, plan),
    summarize: summarizeResult,
  };
}

/** The run options of a plan assembled now or received with --plan: the run executes exactly that plan. */
function plannedRunOptions(workspacePath: string, version: string, plan: Plan, source: "built" | "file", failFast: boolean, summarizeResult: (r: RunResult) => string): RunOptions {
  const request = plan.selection.request;
  return {
    workspacePath,
    version,
    adapter: ADAPTER_ID,
    options: { planHash: plan.planHash, planSource: source, profile: request.profile ?? plan.profile?.id ?? "", scope: request.scope, ...(failFast ? { failFast: true } : {}) },
    selection: {
      planHash: plan.planHash,
      planSource: source,
      profile: plan.profile?.id ?? request.profile,
      scope: plan.scope.requested,
      request: request as unknown as Record<string, unknown>,
      planOverrides: plan.selection.overrides as unknown as Array<Record<string, unknown>>,
    },
    runFiles: { "plan.json": `${JSON.stringify(plan, null, 2)}\n` },
    plan,
    // A plan assembled from the option flags keeps the step that built it (no jgates.yml to plan from).
    steps: (context, activePlan = plan) => (isLegacyPlan(activePlan) ? legacySteps(context, activePlan) : planSteps(context, activePlan)),
    ...(isLegacyPlan(plan) ? {} : { disabled: planDisabled(plan) }),
    summarize: summarizeResult,
  };
}

function many(ctx: CommandContext, name: string): string[] {
  const list = ctx.lists?.[name];
  if (list && list.length > 0) return [...list];
  const one = ctx.options[name];
  return typeof one === "string" ? [one] : [];
}

const str = (ctx: CommandContext, name: string): string | undefined => (typeof ctx.options[name] === "string" ? (ctx.options[name] as string) : undefined);

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** `execution.failFast` of the configuration (Configuração > Execução): the run behaves as if --fail-fast had been passed. */
function configuredFailFast(workspacePath: string): boolean {
  try {
    return resolveConfig(workspacePath).fields[encodePointer(["execution", "failFast"])]?.value === true;
  } catch {
    // A configuration that cannot be resolved is reported by the run itself; the flag alone decides here.
    return false;
  }
}

/**
 * The run controls every run of this command shares: cancellation, --fail-fast, --events-jsonl and the progress on
 * stderr (none with --json: stdout is the one JSON document).
 */
function runControls(signal: AbortSignal, failFast: boolean, eventsFile: string | undefined, progress: RunProgress | null) {
  return {
    signal,
    failFast,
    ownsProcess: true,
    ...(eventsFile !== undefined ? { eventsFile } : {}),
    ...(progress ? { onEvent: (event: RunEvent) => progress.onEvent(event) } : {}),
  };
}

/** The file a person or a coding agent reads to fix what the run found: the same safe summary as the UI's button. */
export const AGENT_CONTEXT_FILE = "agent-context.md";

function writeAgentContext(result: RunResult): string | null {
  try {
    const file = path.join(result.runDir, AGENT_CONTEXT_FILE);
    fs.writeFileSync(file, buildAgentContext(result).text, { encoding: "utf8", mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

const DECISION_COLOR: Record<string, Paint> = { passed: "green", failed: "red", invalid: "red", incomplete: "yellow", cancelled: "yellow" };

function stageLine(style: TerminalStyle, s: { id: string; state: string; reason?: string | null }): string {
  const text = `${s.state.padEnd(14)} ${s.id}${s.reason ? `  (${s.reason})` : ""}`;
  if (!style.color) return `  ${text}`;
  const color: Paint = s.state === "completed" ? "green" : ["failed", "error", "timeout", "blocked"].includes(s.state) ? "red" : ["disabled", "not_applicable"].includes(s.state) ? "dim" : "yellow";
  const mark = color === "green" ? "✓" : color === "red" ? "✗" : color === "dim" ? "–" : "!";
  return `  ${paint(style, color, `${mark} ${s.state.padEnd(14)}`)} ${s.id}${s.reason ? paint(style, "dim", `  (${s.reason})`) : ""}`;
}

/**
 * Runs with Ctrl+C (SIGINT), SIGTERM (the server's cancel) and SIGHUP turned into a cancellation of the run: the
 * running process tree is stopped, the partial result is written and the run exits with 130. A second signal while
 * the run is stopping exits at once with 130.
 */
async function withCancellation<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const signals: NodeJS.Signals[] = process.platform === "win32" ? ["SIGINT", "SIGBREAK"] : ["SIGINT", "SIGTERM", "SIGHUP"];
  const onSignal = (name: NodeJS.Signals): void => {
    if (controller.signal.aborted) process.exit(130);
    controller.abort(name);
  };
  for (const name of signals) process.on(name, onSignal);
  try {
    return await work(controller.signal);
  } finally {
    for (const name of signals) process.off(name, onSignal);
  }
}

// Descriptions resolved from the "run" catalog at load time: help shows plain text as is.
const tr = translator("run");

export const command: CommandModule = {
  name: "run",
  get description() { return tr("run_description"); },
  options: [
    { name: "cwd", type: "string", get description() { return tr("run_option_cwd"); } },
    { name: "profile", type: "string", get description() { return tr("run_option_profile"); } },
    { name: "scope", type: "string", get description() { return tr("run_option_scope"); } },
    { name: "path", type: "string", get description() { return tr("run_option_path"); } },
    { name: "base", type: "string", get description() { return tr("run_option_base"); } },
    { name: "head", type: "string", get description() { return tr("run_option_head"); } },
    { name: "skip", type: "string", get description() { return tr("run_option_skip"); } },
    { name: "only", type: "string", get description() { return tr("run_option_only"); } },
    { name: "template", type: "string", get description() { return tr("run_option_template"); } },
    { name: "plan", type: "string", get description() { return tr("run_option_plan"); } },
    { name: "bridge-mode", type: "string", get description() { return tr("run_option_bridge_mode"); } },
    { name: "enable-pii", type: "boolean", get description() { return tr("run_option_enable_pii"); } },
    { name: "enable-secrets", type: "boolean", get description() { return tr("run_option_enable_secrets"); } },
    { name: "disable-iac", type: "boolean", get description() { return tr("run_option_disable_iac"); } },
    { name: "run-project-tests", type: "boolean", get description() { return tr("run_option_run_project_tests"); } },
    { name: "enable-coverage", type: "boolean", get description() { return tr("run_option_enable_coverage"); } },
    { name: "semantic", type: "boolean", get description() { return tr("run_option_semantic"); } },
    { name: "no-cache", type: "boolean", get description() { return tr("run_option_no_cache"); } },
    { name: "waiver", type: "string", get description() { return tr("run_option_waiver"); } },
    { name: "no-waivers", type: "boolean", get description() { return tr("run_option_no_waivers"); } },
    { name: "fail-fast", type: "boolean", get description() { return tr("run_option_fail_fast"); } },
    { name: "events-jsonl", type: "string", get description() { return tr("run_option_events_jsonl"); } },
    { name: "ci", type: "boolean", get description() { return tr("run_option_ci"); } },
    { name: "no-interactive", type: "boolean", get description() { return tr("run_option_no_interactive"); } },
    { name: "plain", type: "boolean", get description() { return tr("run_option_plain"); } },
    { name: "pretty", type: "boolean", get description() { return tr("run_option_pretty"); } },
    { name: "gates", type: "string", get description() { return tr("run_option_gates"); } },
    { name: "dry-run", type: "boolean", get description() { return tr("run_option_dry_run"); } },
    { name: "manual-advance", type: "boolean", get description() { return tr("run_option_manual_advance"); } },
    { name: "advance", type: "string", get description() { return tr("run_option_advance"); } },
    { name: "reuse-quality", type: "boolean", get description() { return tr("run_option_reuse_quality"); } },
    { name: "sequence-id", type: "string", get description() { return tr("run_option_sequence_id"); } },
    { name: "semantic-settings-hash", type: "string", get description() { return tr("run_option_semantic_settings_hash"); } },
    { name: "quality", type: "string", get description() { return tr("run_option_quality"); } },
    { name: "purpose", type: "string", get description() { return tr("run_option_purpose"); } },
    { name: "rigor", type: "string", get description() { return tr("run_option_rigor"); } },
  ],
  async run(ctx) {
    // A run that ended for lack of a tool offers to install it and, when it did, to run again (D7).
    for (;;) {
      const holder: { result: RunResult | null } = { result: null };
      const code = await runOnce(ctx, holder);
      if (holder.result === null) return code;
      const workspace = path.resolve(str(ctx, "cwd") ?? process.cwd());
      if (!(await offerAfterMissingTools(ctx, holder.result, workspace))) return code;
    }
  },
};

/** Test seam: replaces the terminal, the executor of the recipes and the environment of the offer after a run. */
export const installHooks: { terminal?: InstallTerminal & { close?: () => void }; executor?: InstallExecutor; env?: NodeJS.ProcessEnv } = {};

/** Whether the run may ask: a TTY, and neither --json, --ci nor --no-interactive. */
function canAsk(ctx: CommandContext): boolean {
  return !ctx.json && ctx.options.ci !== true && ctx.options["no-interactive"] !== true && process.stdin.isTTY === true;
}

/**
 * When the run left a stage blocked and something it needs is missing: on a terminal, lists it, offers the recipes of
 * `jgates doctor` and, after installing, asks whether to run again (returns true). Anywhere else it asks nothing and
 * only points to `jgates doctor`. A tool is never installed on the host (container-first): what can be prepared is the
 * engine, the tools image and data. The exit code of the run is never changed here.
 */
async function offerAfterMissingTools(ctx: CommandContext, result: RunResult, workspacePath: string): Promise<boolean> {
  if (!result.stages.some((s) => s.state === "blocked")) return false;
  const env = installHooks.env ?? process.env;
  let assessment;
  try {
    assessment = assessEnvironment(workspacePath, { env });
  } catch {
    return false;
  }
  if (!assessment.items.some((i) => i.missing && i.classification !== "unused")) return false;
  const t = tr;
  const terminal: InstallTerminal & { close?: () => void } = installHooks.terminal ?? (canAsk(ctx) ? lineTerminal(process.stdin, process.stderr, true) : NO_TERMINAL);
  try {
    if (!terminal.interactive) {
      ctx.stderr(`${t("run_install_hint")}\n`);
      return false;
    }
    const session = await offerInstall(assessment, {
      fix: true,
      yes: false,
      includeOptional: false,
      terminal,
      out: (text) => ctx.stderr(text),
      env,
      ...(installHooks.executor ? { executor: installHooks.executor } : {}),
    });
    if (!session.ran || session.failed) return false;
    return isYes(await terminal.ask(t("run_install_again")));
  } finally {
    terminal.close?.();
  }
}

async function runOnce(ctx: CommandContext, holder: { result: RunResult | null }): Promise<number> {
  {
    const t = tr;
    const usage = (code: string, key: string, params: Record<string, string> = {}) =>
      reportError(ctx, ctx.json, code, t(key, params), t(`${key}_fix`, params), EXIT_USAGE);

    const extra = ctx.args[0];
    if (extra !== undefined) return usage("UNEXPECTED_ARGUMENT", "run_unexpected_argument", { name: extra });
    const workspacePath = path.resolve(str(ctx, "cwd") ?? process.cwd());
    let isDir = false;
    try {
      isDir = fs.statSync(workspacePath).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) return usage("BAD_CWD", "run_bad_cwd", { path: workspacePath });

    const eventsOption = str(ctx, "events-jsonl");
    const eventsFile = eventsOption !== undefined ? path.resolve(eventsOption) : undefined;
    if (eventsFile !== undefined && !isDirectory(path.dirname(eventsFile))) return usage("BAD_EVENTS_PATH", "run_bad_events_path", { path: eventsFile });
    const failFast = ctx.options["fail-fast"] === true || configuredFailFast(workspacePath);
    const style = terminalStyle(ctx.options);
    const progress = ctx.json ? null : new RunProgress((text) => ctx.stderr(text), style);

    // Waivers of the call come on top of .jgates/waivers.json; a spec that cannot be read stops the run before it starts.
    const flagWaivers: Waiver[] = [];
    for (const spec of many(ctx, "waiver")) {
      const parsed = parseWaiverFlag(spec);
      if (!("waiver" in parsed)) return usage("BAD_WAIVER", "run_bad_waiver", { spec, problem: parsed.problem });
      flagWaivers.push(parsed.waiver);
    }
    // --no-waivers accepts none: it cannot be given together with a waiver of the call.
    const noWaivers = ctx.options["no-waivers"] === true;
    if (noWaivers && flagWaivers.length > 0) return usage("NO_WAIVERS_WITH_WAIVER", "run_no_waivers_with_waiver");
    const noCache = ctx.options["no-cache"] === true;
    // The semantic gate is an optional integration: only this flag asks for it, never a profile or a template.
    const semantic = semanticHook(ctx.options.semantic === true);
    const waiverFile = loadWaiverFile(path.join(workspacePath, WAIVERS_FILE));
    // The project's file first, then every --waiver: the first match wins. A file that cannot be read is reported by the run.
    const waivers = flagWaivers.length > 0 ? combineWaivers(waiverFile.waivers, flagWaivers) : undefined;

    const planFile = str(ctx, "plan");
    const planFlags = PLAN_OPTIONS.filter((name) => ctx.options[name] !== undefined);
    const legacyFlags = LEGACY_OPTIONS.filter((name) => ctx.options[name] !== undefined);
    const plannedRun = planFile !== undefined || planFlags.length > 0 || fs.existsSync(path.join(workspacePath, ROOT_FILE));
    // The plan file is read once, here: its profile decides the gate selection below, before the path that validates
    // and runs the plan is known. A file that cannot be read is reported by that path, in its usual order of checks.
    let planDoc: { doc: unknown } | { unreadable: string } | null = null;
    if (planFile !== undefined) {
      try {
        planDoc = { doc: readPlanFile(planFile) };
      } catch (error) {
        planDoc = { unreadable: error instanceof Error ? error.message : String(error) };
      }
    }
    // The profile of this run: --profile, or the one the received plan was built with (the two never come together).
    // Without it a plan made with another profile would run with the default profile's gates and sequence policy.
    const selectionProfile = str(ctx, "profile") ?? (planDoc && "doc" in planDoc ? planRequestProfile(planDoc.doc) : undefined);

    // A commit that cannot be written as a snapshot stops the run before anything starts (no run is left).
    const execute = async (options: RunOptions): Promise<RunResult | number> => {
      try {
        return await withCancellation((signal) => executeRun({ ...options, ...(noCache ? { cache: false } : {}), ...(semantic ? { semantic } : {}), ...(waivers ? { waivers } : {}), ...(noWaivers ? { noWaivers: true } : {}), ...runControls(signal, failFast, eventsFile, progress) }));
      } catch (error) {
        if (!(error instanceof SnapshotError)) throw error;
        const commit = options.plan?.scope.head ?? "-";
        return reportError(ctx, ctx.json, error.code, t("run_snapshot_failed", { commit, detail: error.message }), t("run_snapshot_failed_fix"), EXIT_USAGE);
      }
    };

    // Gate selection (V2): Quality only (the default and every legacy invocation), Semantic only, or both in sequence.
    const gateValues = many(ctx, "gates");
    let gatesOverride: GateKind[] | undefined;
    if (gateValues.length > 0) {
      const parsed = parseGatesFlag(gateValues);
      if (!parsed.ok) return usage("BAD_GATES", "run_bad_gates", { value: parsed.problem.value });
      gatesOverride = parsed.gates;
    }
    const sequenceFlags = SEQUENCE_OPTIONS.filter((name) => ctx.options[name] !== undefined);
    const advanceId = str(ctx, "advance");
    if (advanceId !== undefined) {
      const other = [...sequenceFlags.filter((n) => n !== "advance"), ...PLAN_OPTIONS.filter((n) => ctx.options[n] !== undefined), ...(planFile !== undefined ? ["plan"] : []), ...(gateValues.length > 0 ? ["gates"] : [])];
      if (other.length > 0) return usage("OPTION_NOT_SUPPORTED", "run_option_with_advance", { name: `--${other[0]}` });
      return runAdvance(ctx, workspacePath, advanceId, style);
    }
    const choseGates = gatesOverride !== undefined || sequenceFlags.length > 0 || fs.existsSync(path.join(workspacePath, ROOT_FILE));
    const selection = choseGates ? resolveGateSelection(workspacePath, { ...(selectionProfile !== undefined ? { profile: selectionProfile } : {}), ...(gatesOverride ? { gates: gatesOverride } : {}) }) : null;
    const gates: GateKind[] = selection?.gates ?? ["quality"];
    if (ctx.options["dry-run"] === true || gates.includes("semantic")) {
      if (semantic && gates.includes("semantic")) return usage("OPTION_NOT_SUPPORTED", "run_semantic_flag_with_gates", { name: "--semantic" });
      const semanticChoices = semanticFlags(ctx);
      if (!semanticChoices.ok) return usage(semanticChoices.code, semanticChoices.key, semanticChoices.params);
      const combined = gates.includes("quality") && gates.includes("semantic");
      const misplaced = combined
        ? sequenceFlags.filter((n) => n === "quality")
        : gates.includes("semantic")
          ? [...sequenceFlags.filter((n) => ["manual-advance", "reuse-quality", "sequence-id", "semantic-settings-hash"].includes(n)), ...SEMANTIC_ONLY_REJECTS.filter((n) => ctx.options[n] !== undefined)]
          : sequenceFlags.filter((n) => n !== "dry-run");
      if (misplaced.length > 0) return usage("OPTION_NOT_SUPPORTED", "run_option_not_for_gates", { name: `--${misplaced[0]}`, gates: gates.join(",") });
      if (ctx.options["dry-run"] === true && ctx.options["semantic-settings-hash"] !== undefined) {
        return usage("OPTION_NOT_SUPPORTED", "run_settings_hash_with_dry_run");
      }
      let receivedPlan: Plan | undefined;
      if (planFile !== undefined && planDoc) {
        if (planFlags.length > 0) return usage("PLAN_WITH_FLAGS", "run_plan_with_flags", { name: `--${planFlags[0]}` });
        if ("unreadable" in planDoc) return usage("PLAN_UNREADABLE", "run_plan_unreadable", { path: path.resolve(planFile), detail: planDoc.unreadable });
        const doc = planDoc.doc;
        const check = validateLegacyPlan(doc, workspacePath, { version: ctx.version }) ?? validatePlanAgainstWorkspace(doc, workspacePath, { version: ctx.version });
        if (!check.ok) return usage(check.code ?? "PLAN_INVALID", "run_plan_unreadable", { path: path.resolve(planFile), detail: check.message ?? "" });
        receivedPlan = doc as Plan;
      }
      const legacySelection = selectionFromOptions(ctx.options);
      if ("kind" in legacySelection) return usage("INVALID_VALUE", "run_invalid_value", { name: legacySelection.name, value: legacySelection.value, allowed: legacySelection.allowed });
      const gatePlan = buildGatePlan({
        workspacePath,
        version: ctx.version,
        ...(gatesOverride ? { gates: gatesOverride } : {}),
        // With a received plan this profile only resolves the selection: the Quality plan is the received one.
        ...(selectionProfile !== undefined ? { profile: selectionProfile } : {}),
        quality: qualityFlags(ctx),
        ...(receivedPlan ? { qualityPlan: receivedPlan } : {}),
        legacySelection,
        semantic: semanticChoices.value,
        attachQuality: str(ctx, "quality") ?? null,
      });
      if (ctx.options["dry-run"] === true) {
        const advisory = semantic ? readSemanticState(workspacePath) : null;
        const advisoryReview = advisory ? { requested: true, state: advisory.state, problems: advisory.problems } : undefined;
        if (ctx.json) {
          writeJson(ctx, { schemaVersion: 1, status: "OK", tool: "jgates", version: ctx.version, plan: gatePlan, ...(advisoryReview ? { advisoryReview } : {}) });
        } else {
          gatePlanText(ctx, gatePlan);
          if (advisoryReview) {
            const state = t(`run_advisory_state_${advisoryReview.state}`);
            ctx.stdout(`${t("run_text_advisory_review", { state })}\n`);
            for (const problem of advisoryReview.problems) ctx.stdout(`  - ${problem}\n`);
          }
        }
        return 0;
      }
      if (!combined) return runSemanticOnly(ctx, gatePlan, eventsFile, style);
      return runCombined(ctx, {
        gatePlan,
        workspacePath,
        failFast,
        eventsFile,
        progress,
        style,
        noCache,
        waivers,
        noWaivers,
        summarize: (r) => summarize(t, r),
        legacySelection,
        request: {
          quality: {
            source: receivedPlan ? "file" : "built",
            profile: str(ctx, "profile") ?? null,
            scope: str(ctx, "scope") ?? null,
            paths: many(ctx, "path"),
            base: str(ctx, "base") ?? null,
            head: str(ctx, "head") ?? null,
            skip: many(ctx, "skip"),
            only: many(ctx, "only"),
            templates: many(ctx, "template"),
          },
          semantic: { purpose: gatePlan.semanticRequest?.purpose ?? null, rigor: gatePlan.semanticRequest?.rigor ?? null, scope: gatePlan.semanticRequest?.scope ?? null },
          manualAdvance: ctx.options["manual-advance"] === true,
          reuseQuality: ctx.options["reuse-quality"] === true,
        },
      });
    }
    if (sequenceFlags.length > 0) return usage("OPTION_NOT_SUPPORTED", "run_option_not_for_gates", { name: `--${sequenceFlags[0]}`, gates: gates.join(",") });

    let outcome: RunResult | number;
    if (!plannedRun) {
      // No JGates configuration and no plan flag: the option flags become an equivalent plan, which the run
      // writes to plan.json and executes; the bridge request and the requirement table are those of the option-driven run.
      const selection = selectionFromOptions(ctx.options);
      if ("kind" in selection) {
        return usage("INVALID_VALUE", "run_invalid_value", { name: selection.name, value: selection.value, allowed: selection.allowed });
      }
      const plan = legacyPlan(workspacePath, selection, { version: ctx.version });
      outcome = await execute(legacyRunOptions(workspacePath, ctx.version, plan, selection, failFast, (r) => summarize(t, r)));
    } else {
      // The run executes exactly one plan: the one assembled now or the one received with --plan.
      if (legacyFlags.length > 0) return usage("OPTION_NOT_SUPPORTED", "run_legacy_option_with_plan", { name: `--${legacyFlags[0]}` });
      if (planFile !== undefined && planFlags.length > 0) return usage("PLAN_WITH_FLAGS", "run_plan_with_flags", { name: `--${planFlags[0]}` });

      let plan: Plan;
      let source: "built" | "file" = "built";
      if (planFile !== undefined && planDoc) {
        source = "file";
        if ("unreadable" in planDoc) return usage("PLAN_UNREADABLE", "run_plan_unreadable", { path: path.resolve(planFile), detail: planDoc.unreadable });
        const doc = planDoc.doc;
        const check = validateLegacyPlan(doc, workspacePath, { version: ctx.version }) ?? validatePlanAgainstWorkspace(doc, workspacePath, { version: ctx.version });
        if (!check.ok) {
          const code = check.code ?? "PLAN_INVALID";
          if (ctx.json) {
            writeJson(ctx, { ...errorPayload(code, check.message ?? code, check.fix, EXIT_USAGE), executed: false, problems: check.problems, changes: check.changes });
          } else {
            ctx.stderr(`ERROR ${code}\n${check.message ?? ""}\n${check.fix ?? ""}\n`);
            for (const p of check.problems) ctx.stderr(`- ${p}\n`);
          }
          return EXIT_USAGE;
        }
        plan = doc as Plan;
      } else {
        const profile = str(ctx, "profile");
        const scope = str(ctx, "scope");
        const base = str(ctx, "base");
        const head = str(ctx, "head");
        let built;
        try {
          built = buildPlan(workspacePath, {
            ...(profile !== undefined ? { profile } : {}),
            ...(scope !== undefined ? { scope: scope as PlanScopeKind } : {}),
            ...(base !== undefined ? { base } : {}),
            ...(head !== undefined ? { head } : {}),
            paths: many(ctx, "path"),
            skip: many(ctx, "skip"),
            only: many(ctx, "only"),
            templates: many(ctx, "template"),
            version: ctx.version,
            compare: false,
          });
        } catch (error) {
          if (error instanceof BuiltinError) return reportError(ctx, ctx.json, "BUILTIN_INVALID", error.message, null, 4);
          throw error;
        }
        if (!built.ok) {
          const { code, message, fix } = built.error;
          if (ctx.json) writeJson(ctx, { ...errorPayload(code, message, fix ?? null, EXIT_USAGE), executed: false, errors: built.errors, diagnostics: built.diagnostics });
          else {
            ctx.stderr(`ERROR ${code}\n${message}\n${fix ?? ""}\n`);
            for (const e of built.errors.slice(1)) ctx.stderr(`- ${e.message}\n`);
          }
          return EXIT_USAGE;
        }
        plan = built.plan;
      }

      // A plan that cannot be approved (empty, uncovered requirement, tool unavailable) never runs.
      const blockers = planStops(plan);
      if (blockers.length > 0) {
        const code = "PLAN_NOT_APPROVABLE";
        const message = t("run_plan_not_approvable", { code: blockers[0]?.code ?? "-", detail: blockers.map((b) => b.message).join(" ") });
        const fix = t("run_plan_not_approvable_fix");
        if (ctx.json) writeJson(ctx, { ...errorPayload(code, message, fix, EXIT_USAGE), executed: false, blockers });
        else {
          ctx.stderr(`ERROR ${code}\n${message}\n`);
          for (const { action } of blockers) {
            if (!action) continue;
            const target = action.command ?? action.url ?? action.route;
            ctx.stderr(`- ${action.label}${target ? ` (${target})` : ""}\n`);
          }
          ctx.stderr(`${fix}\n`);
        }
        return EXIT_USAGE;
      }

      outcome = await execute(plannedRunOptions(workspacePath, ctx.version, plan, source, failFast, (r) => summarize(t, r)));
    }
    progress?.stop();
    if (typeof outcome === "number") return outcome;
    const result = outcome;
    holder.result = result;
    const fixFile = writeAgentContext(result);

    if (ctx.json) writeJson(ctx, result);
    else {
      ctx.stdout(`${t("run_text_decision", { decision: paint(style, DECISION_COLOR[result.decision] ?? "yellow", result.decision), summary: result.summary ?? "" })}\n`);
      // What the waivers did: the unreadable-file warning (never silent), what --no-waivers refused, the waivers that applied
      // (rule, file and line, reason, date) and the ones that did not.
      for (const line of waiverLines(result, { noWaivers }, t)) ctx.stdout(`${line.startsWith("Warning") || line.startsWith("Aviso") ? paint(style, "yellow", line) : line}\n`);
      const analyzed = result.analyzed;
      if (analyzed) {
        const ta = translator("analysis");
        const commit = analyzed.snapshot.commit ?? "-";
        const line =
          analyzed.target === "commit"
            ? ta("analysis_text_target_commit", { commit, path: analyzed.path })
            : analyzed.target === "working-tree"
              ? analyzed.snapshot.commit
                ? ta("analysis_text_target_tree", { commit, dirty: analyzed.dirty ? ta("analysis_text_dirty") : "" })
                : ta("analysis_text_target_tree_unborn", { dirty: analyzed.dirty ? ta("analysis_text_dirty") : "" })
              : ta("analysis_text_target_directory");
        ctx.stdout(`${line}\n${analyzed.approval.message}\n${ta("analysis_text_identity", { identity: analyzed.identity })}\n`);
      }
      for (const s of result.stages) ctx.stdout(`${stageLine(style, s)}\n`);
      for (const line of findingLines(result, t)) ctx.stdout(`${line}\n`);
      if (result.semantic) {
        const c = result.semantic.conclusion;
        const detail = c ? ` (${String(c.status)}, ${String(c.score)})` : result.semantic.reason ? ` (${result.semantic.reason})` : "";
        ctx.stdout(`${t("run_text_semantic", { state: result.semantic.state, detail })}\n`);
      }
      ctx.stdout(`${t("run_text_run", { runId: result.runId })}\n${t("run_text_folder", { path: result.runDir })}\n`);
      // Where to go next: the file to fix from (for a person or an agent), the full result, the same summary on demand.
      const duration = Date.parse(result.finishedAt) - Date.parse(result.startedAt);
      ctx.stdout(`${t("run_text_duration", { elapsed: formatElapsed(duration) })}\n`);
      if (fixFile) ctx.stdout(`${paint(style, "bold", t("run_text_fix_file", { path: fixFile }))}\n`);
      ctx.stdout(`${t("run_text_result_file", { path: path.join(result.runDir, "result.json") })}\n${paint(style, "dim", t("run_text_agent_command", { runId: result.runId }))}\n`);
      const changed = result.workspaceChanges.added.length + result.workspaceChanges.modified.length + result.workspaceChanges.removed.length;
      if (changed > 0) ctx.stdout(`${t("run_text_workspace_changes", { count: changed })}\n`);
    }
    return result.exitCode;
  }
}

/** The plan of a gate selection in text: the gates and their origin, each gate's plan in short, the blockers. */
function gatePlanText(ctx: CommandContext, plan: GatePlan): void {
  const t = tr;
  const target = plan.target;
  if (target) {
    const revision = target.head
      ? t("run_text_target_commit", target.head)
      : t("run_text_target_working_tree");
    const comparison = target.base ? t("run_text_target_base", target.base) : "";
    const subjects = target.paths.length > 0 ? ` [${target.paths.join(", ")}]` : "";
    ctx.stdout(`${t("run_text_target", { scope: target.scope, revision, comparison, subjects })}\n`);
  }
  const o = plan.selection.origin;
  ctx.stdout(`${t("run_text_gates", { gates: plan.selection.gates.join(", "), origin: `${o.layer}${o.source ? ` (${o.source})` : ""}`, scope: o.runOnly ? t("run_text_run_only") : t("run_text_saved") })}\n`);
  if (o.runOnly) {
    const s = plan.selection.saved;
    ctx.stdout(`  ${t("run_text_gates_saved", { gates: s.gates.join(", "), origin: `${s.origin.layer} (${s.origin.source})` })}\n`);
  }
  if (plan.quality) ctx.stdout(`  quality: ${plan.quality.planHash}  ${plan.quality.groups.willRun.map((i) => i.id).join(", ")}\n`);
  if (plan.semantic) ctx.stdout(`  semantic: ${plan.semantic.planHash}  ${plan.semantic.methods.map((m) => m.id).join(", ")}\n`);
  if (plan.advancement.condition === "quality-approved") ctx.stdout(`  ${t("run_text_advancement", { policy: plan.advancement.qualityCoverage })}\n`);
  for (const b of plan.blockers) ctx.stdout(`  -- ${b.gate} ${b.code}: ${b.message}\n`);
  ctx.stdout(`${plan.ready ? t("run_text_gates_ready") : t("run_text_gates_not_ready")}\n`);
}

/** A Semantic-only selection through `jgates run`: the independent Semantic service, as `jgates semantic run`. */
async function runSemanticOnly(ctx: CommandContext, gatePlan: GatePlan, eventsFile: string | undefined, style: TerminalStyle): Promise<number> {
  const t = tr;
  const plan = gatePlan.semantic;
  if (!plan || !plan.ready) {
    const first = gatePlan.blockers[0];
    return reportError(ctx, ctx.json, first?.code ?? "SEMANTIC_NOT_READY", gatePlan.blockers.map((b) => b.message).join(" "), t("run_gates_not_ready_fix"), EXIT_USAGE);
  }
  const progress = ctx.json
    ? undefined
    : (event: RunEvent): void => {
        if (event.type === "stage") ctx.stderr(`  ${String(event.data.state).padEnd(10)} ${String(event.data.stageId)}\n`);
      };
  let result: RunResult;
  try {
    result = await withCancellation((signal) =>
      executeSemanticRun({
        workspacePath: gatePlan.workspace.path,
        version: ctx.version,
        plan,
        signal,
        ownsProcess: true,
        ...(eventsFile !== undefined ? { eventsFile } : {}),
        ...(progress ? { onEvent: progress } : {}),
      }),
    );
  } catch (error) {
    if (error instanceof SemanticRunError) return reportError(ctx, ctx.json, error.code, error.message, t("run_gates_not_ready_fix"), EXIT_USAGE);
    throw error;
  }
  if (ctx.json) writeJson(ctx, result);
  else {
    ctx.stdout(`${t("run_text_decision", { decision: paint(style, DECISION_COLOR[result.decision] ?? "yellow", result.decision), summary: result.summary ?? "" })}\n`);
    const q = result.semanticRun?.quality;
    if (q) ctx.stdout(`${t("run_text_quality_evidence", { runId: q.runId, decision: q.decision ?? "-", freshness: q.freshness })}\n`);
    ctx.stdout(`${t("run_text_run", { runId: result.runId })}\n${t("run_text_folder", { path: result.runDir })}\n`);
  }
  return result.exitCode;
}

interface CombinedInput {
  gatePlan: GatePlan;
  workspacePath: string;
  failFast: boolean;
  eventsFile: string | undefined;
  progress: RunProgress | null;
  style: TerminalStyle;
  noCache: boolean;
  waivers: Waiver[] | undefined;
  noWaivers: boolean;
  summarize: (r: RunResult) => string;
  legacySelection: BridgeSelection;
  request: SequenceRequest;
}

/** The progress of a sequence on stderr: each status change once, with its reason. */
function sequenceProgress(ctx: CommandContext): (record: { sequenceId: string; status: string; reason?: { code: string } }) => void {
  let last = "";
  return (record) => {
    const line = `${record.status}${record.reason ? ` (${record.reason.code})` : ""}`;
    if (line === last) return;
    last = line;
    ctx.stderr(`${tr("run_text_sequence_status", { id: record.sequenceId, status: line })}\n`);
  };
}

/** Both gates: Quality, then Semantic only after the core decision approves the Quality run (core/sequence). */
async function runCombined(ctx: CommandContext, input: CombinedInput): Promise<number> {
  const { gatePlan, progress } = input;
  const sequenceId = str(ctx, "sequence-id");
  const settingsHash = str(ctx, "semantic-settings-hash");
  if (settingsHash !== undefined && !/^sha256:[0-9a-f]{64}$/.test(settingsHash)) {
    return reportError(ctx, ctx.json, "BAD_SEMANTIC_SETTINGS_HASH", tr("run_bad_semantic_settings_hash"), tr("run_gates_not_ready_fix"), EXIT_USAGE);
  }
  const onUpdate = ctx.json ? undefined : sequenceProgress(ctx);
  let outcome: SequenceOutcome;
  try {
    outcome = await withCancellation((signal) =>
      executeSequence({
        workspacePath: input.workspacePath,
        version: ctx.version,
        ...(sequenceId !== undefined ? { sequenceId } : {}),
        plan: gatePlan,
        request: { ...input.request, semantic: { ...input.request.semantic, ...(settingsHash !== undefined ? { settingsHash } : {}) } },
        ...(input.noWaivers ? { noWaivers: true } : {}),
        signal,
        ownsProcess: true,
        ...(onUpdate ? { onUpdate: (record) => onUpdate(record) } : {}),
        ...(ctx.json ? {} : { semantic: { onEvent: (event: RunEvent) => void (event.type === "stage" ? ctx.stderr(`  ${String(event.data.state).padEnd(10)} ${String(event.data.stageId)}\n`) : undefined) } }),
        runQuality: async ({ plan, signal: runSignal, onRunStarted }) => {
          const source = gatePlan.qualitySource ?? "built";
          const options = source === "options" ? legacyRunOptions(input.workspacePath, ctx.version, plan, input.legacySelection, input.failFast, input.summarize) : plannedRunOptions(input.workspacePath, ctx.version, plan, source, input.failFast, input.summarize);
          try {
            const result = await executeRun({
              ...options,
              ...(input.noCache ? { cache: false } : {}),
              ...(input.waivers ? { waivers: input.waivers } : {}),
              ...(input.noWaivers ? { noWaivers: true } : {}),
              ...runControls(runSignal, input.failFast, input.eventsFile, progress),
              onEvent: (event: RunEvent) => {
                if (event.type === "run-started") onRunStarted(event.runId);
                progress?.onEvent(event);
              },
            });
            progress?.stop();
            writeAgentContext(result);
            return result;
          } catch (error) {
            progress?.stop();
            if (!(error instanceof SnapshotError)) throw error;
            return { error: { code: error.code, message: tr("run_snapshot_failed", { commit: plan.scope.head ?? "-", detail: error.message }), exitCode: EXIT_USAGE } };
          }
        },
      }),
    );
  } catch (error) {
    if (error instanceof SequenceError) return reportError(ctx, ctx.json, error.code, error.message, null, EXIT_USAGE);
    throw error;
  }
  return reportSequence(ctx, outcome, input.style);
}

/** `jgates run --advance <seq_...>`: continues a sequence that waits after its Quality approval. */
async function runAdvance(ctx: CommandContext, workspacePath: string, sequenceId: string, style: TerminalStyle): Promise<number> {
  const onUpdate = ctx.json ? undefined : sequenceProgress(ctx);
  let outcome: SequenceOutcome;
  try {
    outcome = await withCancellation((signal) =>
      advanceSequence({
        workspacePath,
        version: ctx.version,
        sequenceId,
        signal,
        ownsProcess: true,
        ...(onUpdate ? { onUpdate: (record) => onUpdate(record) } : {}),
      }),
    );
  } catch (error) {
    if (error instanceof SequenceError) return reportError(ctx, ctx.json, error.code, error.message, tr("run_advance_fix"), EXIT_USAGE);
    throw error;
  }
  return reportSequence(ctx, outcome, style);
}

/** One JSON document for the sequence (stdout), or its text summary: both runs stay separate, each with its decision. */
function reportSequence(ctx: CommandContext, outcome: SequenceOutcome, style: TerminalStyle): number {
  const t = tr;
  if (ctx.json) {
    writeJson(ctx, {
      schemaVersion: 1,
      status: "OK",
      tool: "jgates",
      version: ctx.version,
      kind: "jgates-sequence",
      sequenceId: outcome.sequenceId,
      sequenceDir: outcome.dir,
      sequence: outcome.record,
      details: outcome.details,
      quality: outcome.quality,
      semantic: outcome.semantic,
      exitCode: outcome.exitCode,
    });
    return outcome.exitCode;
  }
  const q = outcome.quality;
  if (q) ctx.stdout(`${t("run_text_gate_result", { gate: "quality", runId: q.runId, decision: paint(style, DECISION_COLOR[q.decision] ?? "yellow", q.decision), summary: q.summary ?? "" })}\n`);
  // The same waiver lines as a Quality-only run (an unreadable waiver file included), then the findings to fix or waive.
  if (q) for (const line of [...waiverLines(q, { noWaivers: ctx.options["no-waivers"] === true }, t), ...findingLines(q, t)]) ctx.stdout(`${line}\n`);
  const a = outcome.details.assessment;
  if (a) ctx.stdout(`${t("run_text_transition", { code: a.code, message: a.message })}\n`);
  const s = outcome.semantic;
  if (s) ctx.stdout(`${t("run_text_gate_result", { gate: "semantic", runId: s.runId, decision: paint(style, DECISION_COLOR[s.decision] ?? "yellow", s.decision), summary: s.summary ?? "" })}\n`);
  const r = outcome.record;
  ctx.stdout(`${t("run_text_sequence", { id: r.sequenceId, status: r.status, reason: r.reason ? `${r.reason.code}: ${r.reason.message}` : "-" })}\n${t("run_text_sequence_folder", { path: outcome.dir })}\n`);
  for (const p of outcome.details.preflight) ctx.stdout(`  -- ${p.gate} ${p.code}: ${p.message}\n`);
  return outcome.exitCode;
}
