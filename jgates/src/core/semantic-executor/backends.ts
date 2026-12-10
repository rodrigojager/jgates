// The two backends of an investigation. Each runs one context (a fresh conversation, or a fresh process) of one
// stage inside the limits JGates gives it, and returns the final text for JGates to validate.
//
// provider tool loop: one conversation per context with the provider's tool calling (Anthropic Messages or
// OpenAI-compatible chat, or the scripted mock); every tool call is executed by the host tools, inside the scope
// guard. agent CLI: one restricted process per context (Claude Code with read-only tools, Codex in its read-only
// sandbox) started in a staged copy of the readable scope; its process status is reported as it is, and its claims
// count only from the validated final artifact. Both stop on the run's signal; the agent CLI's process tree is owned by
// the run and stopped with it (core/runner), nothing else.
import fs from "node:fs";
import path from "node:path";
import { translator } from "../../i18n/index.js";
import { npmShimTarget, resolveCliExecutable } from "../providers/cli-status.js";
import { DEFAULT_ENV_ALLOWLIST, runSpec, type ExecutionResult } from "../runner/process.js";
import { runInScope } from "../runner/scope.js";
import { estimateTokens, turnAllowance, type BudgetMeter, type CallUsage } from "./budget.js";
import type { ContextState, HostTools, ToolCallInput, ToolResultOutput, ToolSpec } from "./host-tools.js";
import type { InvestigationStageSpec } from "./types.js";

/** One message of a tool conversation (the semantic-gate package's provider-neutral shape). */
export type ToolMessage =
  | { role: "user"; text: string }
  | { role: "assistant"; text: string; toolCalls: ToolCallInput[] }
  | { role: "tool"; results: ToolResultOutput[] };

export interface TurnRequest {
  system: string;
  messages: ToolMessage[];
  tools: ToolSpec[];
  toolChoice: "auto" | "none";
  config: Record<string, unknown>;
  contextLabel: string;
  signal: AbortSignal;
  script?: unknown;
  maxOutputTokens?: number;
}

export interface TurnResponse {
  text: string;
  toolCalls: ToolCallInput[];
  usage: { inputTokens: number; outputTokens: number } | null;
  stopReason?: string;
}

export type CallTurn = (request: TurnRequest) => Promise<TurnResponse>;

export interface TranscriptEntry {
  turn: number;
  at: string;
  role: "system" | "user" | "assistant" | "tool" | "process";
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  results?: Array<{ callId: string; name: string; isError: boolean; content: string }>;
  usage?: CallUsage;
  final?: boolean;
  process?: Record<string, unknown>;
}

export interface ContextRunSpec {
  stage: InvestigationStageSpec;
  label: string;
  system: string;
  brief: string;
  state: ContextState;
  tools: HostTools;
  meter: BudgetMeter;
  maxTurns: number;
  callTimeoutMs: number;
  signal: AbortSignal;
  transcript: TranscriptEntry[];
  /** After every model call (events and checkpoints). */
  onCall: (info: { turn: number; usage: CallUsage }) => void;
  /** After a reviewer receives the source in the brief or tool replies. */
  onObserved?: (paths: ReadonlySet<string>) => void;
  now: () => Date;
}

export type ContextStatus = "answered" | "budget" | "cancelled" | "error" | "timeout";

export interface ContextRunResult {
  status: ContextStatus;
  text: string | null;
  turns: number;
  budget?: { dimension: string; message: string };
  tokens?: { allowance: number; estimatedInput: number; hardCap: boolean; overrun: number };
  error?: string;
  notes: string[];
  /** The last call was a forced conclusion: the stage's budget share or the context's turn limit was reached. */
  forced?: "budget-share" | "max-turns";
}

export interface InvestigationBackend {
  kind: "provider-tools" | "agent-cli";
  describe: Record<string, unknown>;
  /** For the CLI, availability is determined by successful staging. */
  stagedFiles?: ReadonlySet<string>;
  /** Runs before the first context (the agent CLI stages its folder and checks the CLI version). */
  prepare?(signal: AbortSignal): Promise<{ ok: true } | { ok: false; reason: string }>;
  runContext(spec: ContextRunSpec): Promise<ContextRunResult>;
  dispose?(): void;
}

export const FINAL_NOTE =
  "HOST NOTICE: this is the last model call your budget allows for this context. Do not call tools now: answer only with the final JSON artifact described in your instructions, stating in it what you could not examine.";

export function deadlineSignal(parent: AbortSignal, ms: number): { signal: AbortSignal; timedOut(): boolean; dispose(): void } {
  const deadline = new AbortController();
  const signal = AbortSignal.any([parent, deadline.signal]);
  const expires = performance.now() + ms;
  const expire = (): void => {
    if (!signal.aborted) deadline.abort(new Error(translator("semantic")("semantic_provider_deadline", { ms: Math.round(ms) })));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (): void => {
    if (signal.aborted) return;
    const remaining = expires - performance.now();
    if (remaining <= 0) expire();
    else timer = setTimeout(schedule, Math.min(2_147_483_647, Math.ceil(remaining)));
  };
  schedule();
  return {
    signal,
    timedOut() {
      if (performance.now() >= expires) expire();
      return deadline.signal.aborted && signal.reason === deadline.signal.reason;
    },
    dispose: () => clearTimeout(timer),
  };
}

/** Even a transport that ignores abort cannot deliver an answer after the request is closed. */
export async function raceRequest<T>(signal: AbortSignal, send: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    // Attach the race before dispatch, so synchronous abort and send errors both have handlers.
    const response = await Promise.race([aborted, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return send();
    })]);
    signal.throwIfAborted();
    return response;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

const chars = (messages: ToolMessage[]): number =>
  messages.reduce((n, m) => n + (m.role === "user" ? m.text.length : m.role === "assistant" ? m.text.length + JSON.stringify(m.toolCalls).length : m.results.reduce((k, r) => k + r.content.length, 0)), 0);

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 300);

// ---- provider tool loop ---------------------------------------------------------------------------------------------

export function providerToolBackend(options: { callTurn: CallTurn; config: Record<string, unknown>; script?: unknown; maxOutputTokens?: number; provider: string | null; model: string | null }): InvestigationBackend {
  return {
    kind: "provider-tools",
    describe: { kind: "provider-tools", provider: options.provider, model: options.model },
    async runContext(spec) {
      const notes: string[] = [];
      const messages: ToolMessage[] = [{ role: "user", text: spec.brief }];
      const toolSpecs = spec.tools.specs(spec.stage.reportsCandidates === true);
      spec.transcript.push({ turn: 0, at: spec.now().toISOString(), role: "system", text: spec.system });
      spec.transcript.push({ turn: 0, at: spec.now().toISOString(), role: "user", text: spec.brief });
      let tokens: ContextRunResult["tokens"];
      for (let turn = 1; ; turn++) {
        if (spec.signal.aborted) return { status: "cancelled", text: null, turns: turn - 1, notes };
        const check = spec.meter.check(spec.stage.role);
        if (!check.ok) return { status: "budget", text: null, turns: turn - 1, budget: { dimension: check.dimension, message: check.message }, notes, ...(tokens ? { tokens } : {}) };
        const final = check.finalCall || turn >= spec.maxTurns;
        const sent: ToolMessage[] = final ? [...messages, { role: "user", text: FINAL_NOTE }] : messages;
        const estimatedInput = estimateTokens(spec.system.length + chars(sent));
        const allowance = turnAllowance(check.tokensLeft, estimatedInput, options.maxOutputTokens);
        if (!allowance.send) return { status: "budget", text: null, turns: turn - 1, budget: { dimension: "tokens", message: allowance.message }, notes, ...(tokens ? { tokens } : {}) };
        if (final) spec.transcript.push({ turn, at: spec.now().toISOString(), role: "user", text: FINAL_NOTE, final: true });
        let response: TurnResponse;
        const call = deadlineSignal(spec.signal, Math.min(spec.callTimeoutMs, check.timeLeftMs));
        try {
          response = await raceRequest(call.signal, () => options.callTurn({
            system: spec.system,
            messages: sent,
            tools: toolSpecs,
            toolChoice: final ? "none" : "auto",
            config: options.config,
            contextLabel: spec.label,
            signal: call.signal,
            ...(options.script !== undefined ? { script: options.script } : {}),
            ...(allowance.maxOutputTokens !== undefined ? { maxOutputTokens: allowance.maxOutputTokens } : {}),
          }));
          if (call.timedOut()) call.signal.throwIfAborted();
        } catch (error) {
          const timedOut = call.timedOut();
          if (call.signal.aborted && !timedOut) return { status: "cancelled", text: null, turns: turn - 1, notes };
          // A call that started counts against the budget even without an answer.
          spec.meter.record(spec.stage.id, { unit: "turn", observedTurns: null, inputTokens: estimatedInput, outputTokens: 0, reported: false });
          return { status: timedOut ? "timeout" : "error", text: null, turns: turn, error: errorText(timedOut ? call.signal.reason : error), notes };
        } finally {
          call.dispose();
        }
        const usage: CallUsage = {
          unit: "turn",
          observedTurns: 1,
          ...(response.usage ?? { inputTokens: estimatedInput, outputTokens: estimateTokens(response.text.length + JSON.stringify(response.toolCalls).length) }),
          reported: response.usage !== null,
        };
        const overrun = spec.meter.record(spec.stage.id, usage, check.tokensLeft);
        spec.onObserved?.(spec.state.observed);
        spec.state.observed?.clear();
        tokens = check.tokensLeft === null ? undefined : { allowance: check.tokensLeft, estimatedInput, hardCap: true, overrun };
        spec.transcript.push({ turn, at: spec.now().toISOString(), role: "assistant", text: response.text, toolCalls: response.toolCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })), usage, ...(final ? { final: true } : {}) });
        spec.onCall({ turn, usage });
        if (final || response.toolCalls.length === 0) {
          if (response.toolCalls.length > 0) notes.push(`${response.toolCalls.length} tool call(s) on the final turn were not executed`);
          const forced = final ? (check.finalCall ? "budget-share" : "max-turns") : undefined;
          return { status: "answered", text: response.text, turns: turn, notes, ...(forced ? { forced } : {}), ...(tokens ? { tokens } : {}) };
        }
        const results = response.toolCalls.map((c) => spec.tools.execute(c, spec.state));
        messages.push({ role: "assistant", text: response.text, toolCalls: response.toolCalls }, { role: "tool", results });
        spec.transcript.push({ turn, at: spec.now().toISOString(), role: "tool", results: results.map((r) => ({ callId: r.callId, name: r.name, isError: r.isError, content: r.content })) });
      }
    },
  };
}

// ---- agent CLI wrapper ----------------------------------------------------------------------------------------------

export interface AgentCliGate {
  agentCliInvocation(provider: string, options: { model?: string; workdir: string; reasoningEffort?: string }): { command: string; args: string[]; output: "claude-json" | "text" };
  parseAgentCliOutput(output: "claude-json" | "text", stdout: string): { text: string; usage: { inputTokens: number; outputTokens: number } | null; isError: boolean; costUsd: number | null; turns: number | null };
  CLI_REQUIREMENTS: Record<string, { name: string; minimum: string; update: string; install: string }>;
  parseVersion(output: string): string | undefined;
  compareVersions(a: string, b: string): number;
}

export interface AgentCliOptions {
  provider: "claude-code" | "codex-cli";
  gate: AgentCliGate;
  /** The executable (the CLI, or a wrapper such as node). */
  command: string;
  /** Arguments put before the restricted ones (a wrapper's script); they can never remove the restrictions. */
  prefixArgs: string[];
  model: string | null;
  reasoningEffort?: string;
  /** The staged copy of the readable scope (the CLI's working folder). */
  workdir: string;
  /** Where each invocation's stdout/stderr are logged. */
  logsDir: string;
  env: NodeJS.ProcessEnv;
  /** Variables the CLI may receive besides the default allowlist (its login and key names). */
  extraEnv: string[];
  tools: HostTools;
  /** Process events (process-started / process-finished) for the run's event stream. */
  emit: (type: "process-started" | "process-finished", data: Record<string, unknown>) => void;
}

/** The host tools some stage instructions name: registered only in the provider tool loop. */
const HOST_TOOL_NAMES = "list_files, read_file, search_files, request_context, report_candidate";

/**
 * How an agent CLI process reads, said where the backend is known: the shared instructions say what to read, this says
 * with what. The host tools are not registered in the process; each CLI reads the staged folder with the tools its
 * invocation gives it. Claude Code has no shell, so it gets no permission to run commands; Codex reads through its
 * shell inside its read-only sandbox, so commands whose only purpose is reading are allowed and everything else is not.
 */
export function agentCliNote(provider: AgentCliOptions["provider"]): string {
  const tools =
    provider === "claude-code"
      ? "Your tools are read-only (Read, Grep, Glob). You have no shell: create, modify or delete nothing."
      : "Your session runs in a read-only sandbox. If you read through the shell, commands whose only purpose is to read the files of this folder or to list or search paths inside it are allowed (for example Get-Content, cat, type, ls, dir, rg, Select-String). Never run, build or test the project's code, install dependencies, create, modify or delete any file, or access the network.";
  return [
    `You run headless in a folder that holds only the files you may examine: a copy of the allowed scope that the host staged, with paths relative to it. The host tools these instructions may name (${HOST_TOOL_NAMES}) are not registered in this session: read, list and search the files of this folder with the tools this session gives you, and put every candidate in the final JSON artifact.`,
    tools,
    "Never claim to have read a file you did not read: a file you could not read is reported as not read. Your progress messages are not recorded: only the final JSON artifact counts, and it is validated by the host. End your answer with that JSON object alone.",
  ].join(" ");
}

/** How the provider tool loop reads: with the host tools offered on each call, inside the scope guard (the executor adds it to that backend's system prompt). */
export const PROVIDER_TOOLS_NOTE =
  "Your tools are the host's, offered with each call: read a file with read_file, list paths with list_files and search text with search_files.";

/**
 * What to start for an agent CLI named by its bare command. A process started without a shell does not get the
 * Windows search for `codex.cmd`: the command is found on PATH as the provider status finds it, and an npm shim is
 * replaced by the script it runs, which the runner hands to Node. A path or a name with an extension is used as given.
 */
export function agentCliStart(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32" || /[\\/]/.test(command) || path.extname(command) !== "") return command;
  const file = resolveCliExecutable(command, env, platform);
  if (!file) return command;
  return npmShimTarget(file) ?? file;
}


/**
 * Turns the absolute paths of the staged folder inside an answer into scope-relative ones: the folder itself, written
 * with either separator, with the backslashes doubled as JSON writes them, and in any letter case on Windows, followed
 * by a separator. A path outside the staged folder is left as it is (and the checks refuse it, as before).
 */
export function relativizeStagedPaths(text: string | null, workdir: string): { text: string | null; replaced: number } {
  if (!text || workdir.trim() === "") return { text, replaced: 0 };
  const forms = new Set<string>([path.resolve(workdir)]);
  try {
    forms.add(fs.realpathSync.native(workdir));
  } catch {
    // The folder as given is the only form known.
  }
  let out = text;
  let replaced = 0;
  for (const form of forms) {
    const segments = form.split(/[\\/]+/).filter((part) => part !== "");
    if (segments.length < 2) continue;
    const body = segments.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\\\/]+");
    const pattern = new RegExp(`(?:[\\\\/]+)?${body}[\\\\/]+`, process.platform === "win32" ? "gi" : "g");
    out = out.replace(pattern, () => {
      replaced++;
      return "";
    });
  }
  return { text: out, replaced };
}

export function agentCliBackend(options: AgentCliOptions): InvestigationBackend {
  const staged = new Set<string>();
  let invocation = 0;
  const run = async (args: string[], stdin: string | null, timeoutMs: number, signal: AbortSignal, label: string): Promise<ExecutionResult & { log: string }> => {
    invocation++;
    const n = String(invocation).padStart(3, "0");
    const safe = label.replace(/[^A-Za-z0-9_.-]+/g, "-");
    // Where a reader finds what the CLI printed, relative to the run folder.
    const log = `logs/agent-cli/${n}-${safe}.stderr.log`;
    const result = await runInScope(
      {
        stepId: label,
        signal,
        onProcessStart: (info) => options.emit("process-started", { step: "semantic-review", context: label, pid: info.pid, executable: path.basename(info.executable), limitSeconds: Math.round(timeoutMs / 1000) }),
        onProcessEnd: (r) => options.emit("process-finished", { step: "semantic-review", context: label, pid: r.pid, exitCode: r.exitCode, signal: r.signal, cancelled: r.cancelled, timedOut: r.timedOut, durationMs: r.durationMs, log }),
      },
      () =>
        runSpec(
          {
            executable: options.command,
            args: [...options.prefixArgs, ...args],
            cwd: options.workdir,
            stdin,
            timeoutMs,
            signal,
            stdoutFile: path.join(options.logsDir, `${n}-${safe}.stdout.log`),
            stderrFile: path.join(options.logsDir, `${n}-${safe}.stderr.log`),
          },
          { parentEnv: options.env, envAllowlist: [...DEFAULT_ENV_ALLOWLIST, ...options.extraEnv] },
        ),
    );
    return { ...result, log };
  };
  return {
    kind: "agent-cli",
    describe: { kind: "agent-cli", provider: options.provider, model: options.model, tools: "read-only", workdir: "staged copy of the readable scope" },
    async prepare(signal) {
      fs.mkdirSync(options.workdir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(options.logsDir, { recursive: true, mode: 0o700 });
      const requirement = options.gate.CLI_REQUIREMENTS[options.provider];
      const version = await run(["--version"], null, 30_000, signal, "version");
      if (version.cancelled) return { ok: false, reason: "cancelled" };
      const found = options.gate.parseVersion(`${version.stdout}\n${version.stderr}`);
      if (version.exitCode !== 0 || !found) return { ok: false, reason: `Could not read the ${requirement?.name ?? options.provider} version (${version.spawnError ? version.spawnError.message : `exit ${String(version.exitCode)}`}); install it with: ${requirement?.install ?? "-"}. The model was not called.` };
      if (requirement && options.gate.compareVersions(found, requirement.minimum) < 0) return { ok: false, reason: `${requirement.name} ${found} is older than the minimum ${requirement.minimum}; update with: ${requirement.update}. The model was not called.` };
      // The staged folder: only what the guard allows, masked, never a sensitive or excluded file.
      const stagingContext: ContextState = { stage: "staging", label: "staging", seen: new Set(), observed: new Set(), baseDelivered: new Set(), refused: [] };
      for (const p of options.tools.readableFiles()) {
        const r = options.tools.readForBrief(p, stagingContext);
        if (!("text" in r)) continue;
        const target = path.join(options.workdir, ...r.path.split("/"));
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        fs.writeFileSync(target, r.text, { mode: 0o600 });
        staged.add(r.path);
      }
      return { ok: true };
    },
    stagedFiles: staged,
    async runContext(spec) {
      const notes: string[] = [];
      if (spec.signal.aborted) return { status: "cancelled", text: null, turns: 0, notes };
      const check = spec.meter.check(spec.stage.role);
      if (!check.ok) return { status: "budget", text: null, turns: 0, budget: { dimension: check.dimension, message: check.message }, notes };
      const inv = options.gate.agentCliInvocation(options.provider, { ...(options.model ? { model: options.model } : {}), workdir: options.workdir, ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}) });
      const prompt = `${spec.system}\n\n${spec.brief}\n\n${agentCliNote(options.provider)}`;
      const estimatedInput = estimateTokens(prompt.length);
      if (check.tokensLeft !== null && estimatedInput > check.tokensLeft) {
        const message = translator("semantic")("semantic_token_process_does_not_fit", { estimatedInput, allowance: check.tokensLeft });
        return { status: "budget", text: null, turns: 0, budget: { dimension: "tokens", message }, notes };
      }
      spec.transcript.push({ turn: 1, at: spec.now().toISOString(), role: "user", text: prompt });
      // One process is the whole context: the CLI takes its own turns with its own tools. The provider loop gives each
      // of its turns the call limit, so the process gets that limit for the turns the context may take, inside what
      // the budget has left.
      const limitMs = Math.min(spec.callTimeoutMs * Math.max(1, spec.maxTurns), check.timeLeftMs);
      const result = await run(inv.args, prompt, limitMs, spec.signal, spec.label);
      const processInfo = { pid: result.pid, exitCode: result.exitCode, signal: result.signal, cancelled: result.cancelled, timedOut: result.timedOut, durationMs: result.durationMs, stdoutBytes: result.stdoutBytes, stderrBytes: result.stderrBytes };
      if (result.cancelled || spec.signal.aborted) {
        spec.transcript.push({ turn: 1, at: spec.now().toISOString(), role: "process", process: processInfo });
        return { status: "cancelled", text: null, turns: 1, notes };
      }
      const parsed = options.gate.parseAgentCliOutput(inv.output, result.stdout);
      const usage: CallUsage = {
        unit: "process",
        observedTurns: parsed.turns ?? null,
        ...(parsed.usage ?? { inputTokens: estimatedInput, outputTokens: estimateTokens(result.stdout.length) }),
        reported: parsed.usage !== null,
      };
      const overrun = spec.meter.record(spec.stage.id, usage, check.tokensLeft);
      const tokenDetails = check.tokensLeft === null ? {} : { tokens: { allowance: check.tokensLeft, estimatedInput, hardCap: false, overrun } };
      spec.transcript.push({ turn: 1, at: spec.now().toISOString(), role: "process", process: processInfo });
      spec.transcript.push({ turn: 1, at: spec.now().toISOString(), role: "assistant", text: parsed.text, usage, final: true });
      spec.onCall({ turn: 1, usage });
      if (result.timedOut) {
        // What happened, the limit that applied and where to read what the CLI was doing, in the user's language.
        const error = translator("semantic")("semantic_agent_timeout", {
          provider: options.provider,
          stage: spec.stage.label,
          seconds: Math.round(result.durationMs / 1000),
          limit: Math.round(limitMs / 1000),
          log: result.log,
        });
        return { status: "timeout", text: null, turns: 1, error, notes, ...tokenDetails };
      }
      if (result.spawnError) return { status: "error", text: null, turns: 1, error: `${options.provider} could not start: ${result.spawnError.message}`, notes, ...tokenDetails };
      if (result.exitCode !== 0 || parsed.isError) return { status: "error", text: null, turns: 1, error: `${options.provider} exited with ${String(result.exitCode)}${parsed.isError ? " (error result)" : ""}: ${result.stderr.trim().split(/\r?\n/).slice(-3).join(" | ").slice(0, 300)}`, notes, ...tokenDetails };
      spec.onObserved?.(spec.state.observed);
      spec.state.observed?.clear();
      // The CLI could open any staged file: those are what this context may cite.
      for (const p of staged) spec.state.seen.add(p);
      // A CLI whose read tool takes absolute paths (Claude Code) may cite a file by its place in the staged folder:
      // that is the scope-relative path of the same file, and is read as such by every stage's checks.
      const relative = relativizeStagedPaths(parsed.text, options.workdir);
      if (relative.replaced > 0) notes.push(`${relative.replaced} path(s) given by their place in the staged folder were read as scope-relative paths`);
      return { status: "answered", text: relative.text, turns: 1, notes, ...tokenDetails };
    },
    dispose() {
      fs.rmSync(options.workdir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    },
  };
}
