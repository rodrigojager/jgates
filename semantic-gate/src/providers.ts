import path from "node:path";
import { SemanticGateError } from "./errors.js";
import { runCommand } from "./shell.js";
import { resolveApiKey, secretNameForProvider } from "./credentials.js";
import { baseUrlProblem, headerProblem } from "./config.js";
import {
  fromAnthropicResponse,
  fromOpenAiResponse,
  loadToolScript,
  scriptedTurn,
  toAnthropicMessages,
  toAnthropicTools,
  toOpenAiMessages,
  toOpenAiTools,
  type ToolTurnRequest,
  type ToolTurnResponse,
  type TurnUsage,
} from "./tools.js";
import type { ProviderModel, SemanticGateConfig } from "./types.js";

// ---- tool-enabled turns (bounded investigation) ------------------------------------------------------------------------

/** Providers whose HTTP API takes tools: the Anthropic Messages kind, the OpenAI-compatible kind and the scripted mock. */
const ANTHROPIC_KINDS = new Set(["anthropic", "claude", "claude-api"]);
const OPENAI_KINDS = new Set(["openai", "openrouter", "openai-compatible", "opencode-api"]);

/** Whether a provider can run a tool loop (a named connection is OpenAI-compatible). */
export function supportsToolCalling(provider: string | undefined, connection?: string): boolean {
  if (connection) return true;
  return provider === "mock" || (provider !== undefined && (ANTHROPIC_KINDS.has(provider) || OPENAI_KINDS.has(provider)));
}

/**
 * One turn of a tool conversation: the model answers with text and/or tool calls, and the usage it reported. The
 * tools are only offered; the caller (the host) decides and executes every call. A provider without tool support is
 * refused before anything is sent.
 */
export async function callProviderTurn(request: ToolTurnRequest): Promise<ToolTurnResponse> {
  const provider = request.config.provider;
  if (!provider) throw new SemanticGateError("No provider configured.", "provider");
  if (request.config.connection) return openAiToolTurn(request, connectionTarget(request.config));
  if (provider === "mock") {
    const source = request.script ?? process.env.SEMANTIC_GATE_MOCK_TOOL_SCRIPT;
    if (!source) throw new SemanticGateError("The mock provider needs a tool script for a tool loop (SEMANTIC_GATE_MOCK_TOOL_SCRIPT).", "provider");
    return scriptedTurn(typeof source === "string" ? loadToolScript(source) : source, request);
  }
  if (ANTHROPIC_KINDS.has(provider)) return anthropicToolTurn(request);
  switch (provider) {
    case "openrouter":
      return openAiToolTurn(request, { provider, baseUrl: request.config.baseUrl ?? "https://openrouter.ai/api/v1", apiKeyEnv: request.config.apiKeyEnv ?? "OPENROUTER_API_KEY" });
    case "openai":
      return openAiToolTurn(request, { provider, baseUrl: request.config.baseUrl ?? "https://api.openai.com/v1", apiKeyEnv: request.config.apiKeyEnv ?? "OPENAI_API_KEY" });
    case "openai-compatible":
      return openAiToolTurn(
        request,
        request.config.baseUrl === undefined
          ? { provider, apiKeyEnv: request.config.apiKeyEnv ?? "SEMANTIC_GATE_API_KEY" }
          : { provider, baseUrl: request.config.baseUrl, apiKeyEnv: request.config.apiKeyEnv ?? "SEMANTIC_GATE_API_KEY" },
      );
    case "opencode-api":
      return openAiToolTurn(request, { provider, baseUrl: request.config.baseUrl ?? OPENCODE_ZEN_CHAT_BASE_URL, apiKeyEnv: request.config.apiKeyEnv ?? "OPENCODE_API_KEY" });
    default:
      throw new SemanticGateError(`The ${provider} provider does not support tool calling; a tool-enabled investigation needs an Anthropic, OpenAI-compatible or agent CLI backend.`, "provider");
  }
}

async function openAiToolTurn(request: ToolTurnRequest, target: OpenAiCompatibleTarget): Promise<ToolTurnResponse> {
  if (!target.baseUrl) throw new SemanticGateError(`${target.provider} provider requires a baseUrl.`, "provider");
  const apiKey = target.keyOptional ? readOptionalApiKey(target.provider, target.apiKeyEnv, request.config) : readApiKey(target.provider, target.apiKeyEnv, request.config);
  const response = await fetch(`${target.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { ...(target.headers ?? {}), "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify({
      model: requireModel(request.config),
      ...openAiEffortField(request.config.reasoningEffort, target.provider),
      ...(request.maxOutputTokens ? { max_tokens: request.maxOutputTokens } : {}),
      messages: toOpenAiMessages(request.system, request.messages),
      ...(request.tools.length > 0 ? { tools: toOpenAiTools(request.tools), tool_choice: request.toolChoice ?? "auto" } : {}),
    }),
    ...(request.signal ? { signal: request.signal } : {}),
  });
  return fromOpenAiResponse(await parseHttpJson(response));
}

async function anthropicToolTurn(request: ToolTurnRequest): Promise<ToolTurnResponse> {
  const apiKey = readApiKey("anthropic", request.config.apiKeyEnv ?? "ANTHROPIC_API_KEY", request.config);
  const response = await fetch(`${anthropicBaseUrl(request.config)}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION },
    body: JSON.stringify({
      model: requireModel(request.config),
      max_tokens: request.maxOutputTokens ?? ANTHROPIC_MAX_TOKENS,
      ...anthropicEffortField(request.config.reasoningEffort),
      system: request.system,
      messages: toAnthropicMessages(request.messages),
      ...(request.tools.length > 0 ? { tools: toAnthropicTools(request.tools), tool_choice: { type: request.toolChoice ?? "auto" } } : {}),
    }),
    ...(request.signal ? { signal: request.signal } : {}),
  });
  return fromAnthropicResponse(await parseHttpJson(response));
}

// ---- agent CLI wrapper (bounded investigation) -------------------------------------------------------------------------

/** Agent CLIs a bounded investigation can wrap: launched per stage with read-only tools, in a staged copy of the scope. */
export const AGENT_CLI_BACKENDS = ["claude-code", "codex-cli", "antigravity-cli", "opencode"] as const;
export type AgentCliBackend = (typeof AGENT_CLI_BACKENDS)[number];

export function isAgentCliBackend(provider: string | undefined): provider is AgentCliBackend {
  return provider !== undefined && (AGENT_CLI_BACKENDS as readonly string[]).includes(provider);
}

/**
 * How an agent CLI speaks: `claude-json` is Claude Code's JSON result, `text` a plain final message (Codex),
 * `antigravity-stream-json` Antigravity's NDJSON events, which is also how its prompt is sent (see agentCliStdin), and
 * `opencode-json` the NDJSON events of `opencode run --format json`.
 */
export type AgentCliOutput = "claude-json" | "antigravity-stream-json" | "opencode-json" | "text";

/** Built-in tools the wrapped Claude Code may use: read-only ones; editing, shell and network tools are never offered. */
export const CLAUDE_CODE_INVESTIGATION_TOOLS = "Read,Grep,Glob";
export const CLAUDE_CODE_DENIED_TOOLS = "Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch,Task";

/** Antigravity CLI: what a review session may never do, as rules of the CLI's own permissions (a deny rule wins in every mode). */
export const ANTIGRAVITY_DENIED_ACTIONS: readonly string[] = ["write_file(*)", "command(*)", "read_url(*)", "execute_url(*)", "download_url(*)", "mcp(*)"];

/**
 * Antigravity CLI: the settings of one review session, given with `--settings` (this session only, never saved). The
 * CLI has no read-only mode, so its own permission rules make one: reading is allowed inside the staged folder, and
 * writing, shell commands, every URL action and MCP tools are denied. `agentMode: ""` pins the default mode, in which
 * nothing is approved automatically; anything a rule does not allow is refused, because nobody can approve it.
 */
export function antigravityReviewSettings(workdir: string): string {
  const folder = path.resolve(workdir).replace(/\\/g, "/");
  return JSON.stringify({ agentMode: "", permissions: { allow: [`read_file(${folder})`], deny: [...ANTIGRAVITY_DENIED_ACTIONS] } });
}

/** The OpenCode agent an investigation runs as: defined by openCodeInvestigationConfig, read-only inside the folder it starts in. */
export const OPENCODE_INVESTIGATION_AGENT = "semantic-gate-investigation";

/** The title of an investigation session in OpenCode's own session store, so a person who finds it there knows what it was. */
export const OPENCODE_INVESTIGATION_TITLE = "Semantic gate review";

/** One rule of OpenCode's permissions: the rules are read in order and the last one that matches a call decides. */
export interface OpenCodePermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny";
}

/**
 * OpenCode: what an investigation session may do, as rules of the CLI's own permissions. An agent starts from a rule
 * that allows everything, so the first rule here denies everything (editing, the shell, the web, subagents, skills,
 * questions, MCP tools, anything a later version adds: a denied tool is not even offered to the model) and the next
 * ones give back reading a file or a folder, finding paths and searching text. OpenCode reads outside the folder it
 * starts in without asking, so `external_directory` is denied, and so is reading through `..`: a path of the Git
 * repository around the folder is not external to OpenCode. (No rule keeps its search tools out of that repository:
 * their rules see the pattern, not the folder searched. The host must not start a session inside a repository.) No
 * rule asks: nobody could answer.
 */
export const OPENCODE_INVESTIGATION_PERMISSIONS: readonly OpenCodePermissionRule[] = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "read", resource: "*", effect: "allow" },
  { action: "glob", resource: "*", effect: "allow" },
  { action: "grep", resource: "*", effect: "allow" },
  { action: "external_directory", resource: "*", effect: "deny" },
  { action: "read", resource: "..", effect: "deny" },
  { action: "read", resource: "../*", effect: "deny" },
];

/**
 * OpenCode: the configuration of one investigation session, given in the OPENCODE_CONFIG_CONTENT variable (this
 * process only, never saved): the agent the session runs as, with the rules above. Nothing of a configuration the
 * person passes the same way is kept: an investigation follows only what its host gives it.
 */
export function openCodeInvestigationConfig(): string {
  return JSON.stringify({
    agents: {
      [OPENCODE_INVESTIGATION_AGENT]: {
        description: "Semantic gate investigation: reads the files of the folder it starts in, and nothing else.",
        mode: "primary",
        permissions: OPENCODE_INVESTIGATION_PERMISSIONS,
      },
    },
  });
}

/**
 * How one stage of an investigation launches an agent CLI: its default command and the restricted arguments (the
 * prompt goes on stdin). Claude Code gets only read-only built-in tools, no MCP server and a JSON result with its
 * usage; Codex runs `exec` in its read-only sandbox inside the staged folder; Antigravity runs headless on the NDJSON
 * stream with the session settings above and no slash-command or skill expansion of the prompt. Antigravity names the
 * effort in the model itself, so it gets no effort argument. OpenCode runs `run` on a private server (`--standalone`:
 * the background service would not see this process's variables) as the read-only agent above, which travels in
 * `env`; its session is archived, so it stays out of the person's session lists, and nothing is approved by itself
 * (`--auto` is never given). It names the effort as a variant of the model (`provider/model#variant`). The host adds
 * what keeps the person's and the project's own OpenCode setup out (OPENCODE_CONFIG_DIR, OPENCODE_DISABLE_PROJECT_CONFIG,
 * OPENCODE_DISABLE_CLAUDE_CODE). Arguments a caller puts before these (a script path for a wrapper) can never remove
 * them, and the variables in `env` replace the caller's own.
 */
export function agentCliInvocation(
  provider: AgentCliBackend,
  options: { model?: string; workdir: string; reasoningEffort?: string; variant?: string },
): { command: string; args: string[]; output: AgentCliOutput; env?: Record<string, string> } {
  if (provider === "opencode") {
    const model = options.model && options.variant ? `${options.model.split("#")[0]}#${options.variant}` : options.model;
    return {
      command: "opencode",
      args: ["run", "--standalone", "--archived", "--title", OPENCODE_INVESTIGATION_TITLE, "--agent", OPENCODE_INVESTIGATION_AGENT, ...(model ? ["--model", model] : []), "--format", "json"],
      output: "opencode-json",
      env: { OPENCODE_CONFIG_CONTENT: openCodeInvestigationConfig() },
    };
  }
  if (provider === "antigravity-cli") {
    return {
      command: "agy",
      args: [
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        ...(options.model ? ["--model", options.model] : []),
        "--disable-slash-commands",
        "--settings",
        antigravityReviewSettings(options.workdir),
      ],
      output: "antigravity-stream-json",
    };
  }
  if (provider === "claude-code") {
    return {
      command: "claude",
      args: [
        "--print",
        "--output-format",
        "json",
        ...(options.model ? ["--model", options.model] : []),
        ...(options.reasoningEffort ? ["--effort", options.reasoningEffort] : []),
        "--tools",
        CLAUDE_CODE_INVESTIGATION_TOOLS,
        "--disallowedTools",
        CLAUDE_CODE_DENIED_TOOLS,
        "--strict-mcp-config",
        "--permission-mode",
        "default",
        ...CLAUDE_CODE_NO_HOOKS,
        CLAUDE_CODE_SAFE_MODE,
      ],
      output: "claude-json",
    };
  }
  return {
    command: "codex",
    args: [
      "exec",
      "--sandbox",
      "read-only",
      "--skip-git-repo-check",
      "--cd",
      options.workdir,
      ...(options.model ? ["-m", options.model] : []),
      ...(options.reasoningEffort ? ["-c", `model_reasoning_effort=${JSON.stringify(options.reasoningEffort)}`] : []),
      ...CODEX_NO_HOOKS,
      "-",
    ],
    output: "text",
  };
}

// A review is a restricted, read-only session: the person's own hooks (commands their agent runs after each tool and
// at the end of each turn) do not run inside it. They would run outside the restrictions, slow every stage and fire
// the person's automations once per stage.
/** Codex: the hooks feature off for this invocation. The `-c` form is accepted by a version that has no such feature. */
export const CODEX_NO_HOOKS: readonly string[] = ["-c", "features.hooks=false"];
/** Claude Code: the setting that disables every hook, layered over the person's settings for this invocation. */
export const CLAUDE_CODE_NO_HOOKS: readonly string[] = ["--settings", JSON.stringify({ disableAllHooks: true })];
/**
 * Claude Code: no customization of the person or of the reviewed project (CLAUDE.md, skills, plugins, hooks, MCP
 * servers); login, model, the built-in tools the invocation names and permissions work as usual. Since 2.1.169.
 */
export const CLAUDE_CODE_SAFE_MODE = "--safe-mode";

/**
 * What is written to the CLI's stdin for a prompt. Claude Code, Codex and OpenCode read the prompt as plain text
 * (`opencode run` without a message argument takes its message from stdin). Antigravity reads a prompt from stdin only
 * as an NDJSON message (`--input-format stream-json`): one user message per line, one turn for the single line it gets
 * here. The prompt never travels as an argument: a review prompt passes the 32 KiB of a whole Windows command line.
 */
export function agentCliStdin(output: AgentCliOutput, prompt: string): string {
  return output === "antigravity-stream-json" ? `${JSON.stringify({ event: "user", message: { content: prompt } })}\n` : prompt;
}

/**
 * One action the CLI's own permissions refused during a session, as the CLI names it (Antigravity: `read_file`,
 * `command`...; OpenCode: the tool that was called, `read`, `grep`...), and its target when the CLI says it.
 */
export interface AgentCliRefusal {
  action: string;
  target: string | null;
}

export interface AgentCliResult {
  text: string;
  usage: TurnUsage | null;
  isError: boolean;
  costUsd: number | null;
  turns: number | null;
  /**
   * Tool calls the CLI refused (Antigravity and OpenCode). In Antigravity a refused call ends the session, so its text
   * is not a final answer. In OpenCode the model is told of the refusal and goes on, so `text` may hold an answer: the
   * host decides what an answer is worth when its session tried what a review may not do.
   */
  refused?: AgentCliRefusal[];
  /**
   * Codex: how many commands of the session ran (whatever their exit code), read from its log. With `refused`, it
   * tells a session in which one command was rejected from one that could run none.
   */
  commandsRun?: number;
  /** The CLI's own error text, when it reported one. */
  error?: string;
}

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
const asRecord = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/**
 * The NDJSON events of one Antigravity session (`--output-format stream-json`): `init`, one `step_update` per model
 * answer and tool call, and one `result` with the final text, the status and the usage. Tokens read from the cache
 * are reported apart from the input tokens and are counted with them; the thinking tokens are already part of the
 * output tokens (its total is input plus output), so they are not added again. The turns are the model answers of
 * the session (its `num_turns` counts prompts, which is always one here). A tool call the session's permissions
 * refused is listed in `denied_actions`; the failed step says which target it was.
 */
function parseAntigravityStream(stdout: string): AgentCliResult | null {
  let result: Record<string, unknown> | null = null;
  let answers = 0;
  const targets = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    let event: Record<string, unknown> | null;
    try {
      event = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (event?.event === "result") result = asRecord(event.result) ?? result;
    const step = event?.event === "step_update" ? asRecord(event.step_update) : null;
    if (!step) continue;
    if (step.step_type === "agent_response" && step.state === "DONE") answers++;
    const message = step.state === "ERROR" ? asRecord(asRecord(step.tool_info)?.error)?.message : undefined;
    const denied = typeof message === "string" ? /denied permission for ([a-z_]+)\(([^\r\n]*?)\)\s*(?:\r?\n|$)/.exec(message) : null;
    if (denied?.[1] && !targets.has(denied[1])) targets.set(denied[1], (denied[2] ?? "").slice(0, 300));
  }
  if (!result || typeof result.response !== "string") return null;
  const u = asRecord(result.usage);
  const usage = u && typeof u.input_tokens === "number" && typeof u.output_tokens === "number" ? { inputTokens: count(u.input_tokens) + count(u.cache_read_tokens), outputTokens: count(u.output_tokens) } : null;
  const prompts = typeof result.num_turns === "number" && Number.isSafeInteger(result.num_turns) && result.num_turns >= 0 ? result.num_turns : null;
  const refused = (Array.isArray(result.denied_actions) ? result.denied_actions : []).flatMap((item): AgentCliRefusal[] => {
    const action = asRecord(item)?.action;
    return typeof action === "string" && action !== "" ? [{ action: action.slice(0, 80), target: targets.get(action) ?? null }] : [];
  });
  return {
    text: result.response,
    usage,
    turns: answers > 0 ? answers : prompts,
    isError: result.status !== "SUCCESS",
    costUsd: null,
    ...(refused.length > 0 ? { refused } : {}),
    ...(typeof result.error === "string" && result.error.trim() !== "" ? { error: result.error.trim().slice(0, 300) } : {}),
  };
}

/** What a refused OpenCode tool call was aimed at: the path, pattern or id it was given. */
function openCodeTarget(input: Record<string, unknown> | null): string | null {
  for (const name of ["path", "pattern", "id"]) {
    const value = input?.[name];
    if (typeof value === "string" && value !== "") return value.slice(0, 300);
  }
  return null;
}

/**
 * The NDJSON events of one OpenCode session (`opencode run --format json`): `step_start` and `step_finish` around
 * each model answer, `text` for what the model wrote in it, `tool_use` for each tool call with its outcome, and
 * `error` when the session failed. There is no result event: the final answer is the text of the last model answer,
 * and only when that answer did not end in a tool call (a session cut there has no answer). Each `step_finish`
 * carries the tokens of its answer: the input apart from what was read from or written to the cache, and the output
 * apart from the reasoning, so each pair is added up; `cost` is in US dollars. A tool call the session's permissions
 * refused is a `tool_use` whose state is an error saying "Permission denied: <rule>": the model is told and the
 * session goes on, with exit code 0.
 */
function parseOpenCodeEvents(stdout: string): AgentCliResult {
  const texts = new Map<string, string[]>();
  const refused: AgentCliRefusal[] = [];
  let steps = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let reported = false;
  let cost: number | null = null;
  let last: { message: string; reason: string } | null = null;
  let error: string | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    let event: Record<string, unknown> | null;
    try {
      event = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (!event) continue;
    const part = asRecord(event.part);
    const message = typeof part?.messageID === "string" ? part.messageID : "";
    if (event.type === "error") {
      const failure = asRecord(event.error);
      const said = [failure?.type, failure?.message].filter((v): v is string => typeof v === "string" && v !== "" && v !== "unknown").join(": ");
      error = (said || "the session reported an error").slice(0, 300);
    } else if (event.type === "text" && typeof part?.text === "string") {
      texts.set(message, [...(texts.get(message) ?? []), part.text]);
    } else if (event.type === "tool_use") {
      const state = asRecord(part?.state);
      if (state?.status === "error" && typeof state.error === "string" && /^permission denied\b/i.test(state.error.trim())) {
        refused.push({ action: typeof part?.tool === "string" && part.tool !== "" ? part.tool.slice(0, 80) : "tool", target: openCodeTarget(asRecord(state.input)) });
      }
    } else if (event.type === "step_finish" && part) {
      steps++;
      last = { message, reason: typeof part.reason === "string" ? part.reason : "" };
      const tokens = asRecord(part.tokens);
      if (tokens && typeof tokens.input === "number" && typeof tokens.output === "number") {
        const cache = asRecord(tokens.cache);
        reported = true;
        inputTokens += count(tokens.input) + count(cache?.read) + count(cache?.write);
        outputTokens += count(tokens.output) + count(tokens.reasoning);
      }
      if (typeof part.cost === "number" && Number.isFinite(part.cost) && part.cost >= 0) cost = (cost ?? 0) + part.cost;
    }
  }
  const text = last && last.reason !== "tool-calls" ? (texts.get(last.message) ?? []).join("\n").trim() : "";
  if (error === null && text === "") error = "the session ended without a final answer";
  return {
    text,
    usage: reported ? { inputTokens, outputTokens } : null,
    turns: steps > 0 ? steps : null,
    isError: error !== null,
    costUsd: cost,
    ...(refused.length > 0 ? { refused } : {}),
    ...(error !== null ? { error } : {}),
  };
}

/**
 * What the log of one `codex exec` session (its stderr) says about the commands the model asked for: how many ran,
 * whatever their exit code, and the ones Codex wanted a person to approve. A headless session has nobody to ask, so
 * Codex rejects such a command at once and tells the model, and the session goes on. Codex asks for every command when
 * its sandbox is not active (on Windows the sandbox is off until its configuration turns it on): such a session reads
 * no file at all. The log prints `exec` and the command on the next line, then ` succeeded in 165ms:` or
 * ` exited 1 in 207ms:` for a command that ran, or an error line saying the approval request failed.
 */
export function codexSessionCommands(log: string): { ran: number; rejected: AgentCliRefusal[] } {
  let ran = 0;
  const rejected: AgentCliRefusal[] = [];
  let command: string | null = null;
  let commandLine = false;
  for (const line of log.split(/\r?\n/)) {
    if (commandLine) {
      command = line.trim().slice(0, 160) || null;
      commandLine = false;
    } else if (line === "exec") {
      commandLine = true;
    } else if (/^\s*(?:succeeded|exited -?\d+) in \d/.test(line)) {
      ran++;
    } else if (/^\d{4}-\d\d-\d\dT\S+\s+ERROR\s.*exec_command failed: .*Rejected\(/.test(line)) {
      // Codex's own error line (it opens with the timestamp): the same words inside a file a command printed do not count.
      rejected.push({ action: "command", target: command });
    }
  }
  return { ran, rejected };
}

/**
 * The final text and the usage of one agent CLI invocation. Claude Code's JSON result, Antigravity's result event and
 * OpenCode's step events carry both; a plain text output carries no usage (reported as null, never estimated here).
 * Progress lines a CLI prints are not parsed: only the final artifact counts. Codex's log (`stderr`) says which of
 * its commands ran and which were rejected for want of a person's approval.
 */
export function parseAgentCliOutput(output: AgentCliOutput, stdout: string, stderr = ""): AgentCliResult {
  if (output === "antigravity-stream-json") {
    // The events are never an answer themselves: a stream without its result event is an error, not text to judge.
    return parseAntigravityStream(stdout) ?? { text: "", usage: null, isError: true, costUsd: null, turns: null, error: "the session printed no result event" };
  }
  if (output === "opencode-json") return parseOpenCodeEvents(stdout);
  if (output === "claude-json") {
    try {
      const doc = JSON.parse(stdout.trim()) as Record<string, unknown>;
      if (doc && typeof doc === "object" && typeof doc.result === "string") {
        const u = doc.usage && typeof doc.usage === "object" ? (doc.usage as Record<string, unknown>) : null;
        const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
        const usage = u && typeof u.input_tokens === "number" && typeof u.output_tokens === "number" ? { inputTokens: n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens), outputTokens: n(u.output_tokens) } : null;
        const turns = typeof doc.num_turns === "number" && Number.isSafeInteger(doc.num_turns) && doc.num_turns >= 0 ? doc.num_turns : null;
        return { text: doc.result, usage, turns, isError: doc.is_error === true, costUsd: typeof doc.total_cost_usd === "number" ? doc.total_cost_usd : null };
      }
    } catch {
      // Not the JSON result: the text is judged as it is (and fails validation if it is not an artifact).
    }
  }
  const commands = output === "text" ? codexSessionCommands(stderr) : null;
  return {
    text: stdout.trim(),
    usage: null,
    isError: false,
    costUsd: null,
    turns: null,
    ...(commands && commands.rejected.length > 0 ? { refused: commands.rejected, commandsRun: commands.ran } : {}),
  };
}

interface OpenAiCompatibleTarget {
  provider: string;
  baseUrl?: string;
  apiKeyEnv: string;
  /** Extra headers of a connection (already checked: no credential among them). */
  headers?: Record<string, string>;
  /** A connection without a declared key name may have no key at all (a local gateway); a provider always needs one. */
  keyOptional?: boolean;
}

/**
 * Where a named connection of the user's preferences points: its base URL, its key name (default <NAME>_API_KEY) and
 * its extra headers. The rules of the preferences are checked again here, so a hand-edited value never goes out.
 */
function connectionTarget(config: SemanticGateConfig): OpenAiCompatibleTarget {
  const name = config.connection as string;
  if (!config.baseUrl) {
    throw new SemanticGateError(`Connection ${name} has no baseUrl.`, "provider");
  }
  const urlProblem = baseUrlProblem(config.baseUrl, config.allowInsecureHttp === true);
  if (urlProblem) {
    throw new SemanticGateError(
      urlProblem === "INSECURE_HTTP"
        ? `Connection ${name}: plain http to a host that is not loopback would send the key in clear text; use https or confirm it with allowInsecureHttp.`
        : `Connection ${name}: the baseUrl is refused (${urlProblem}).`,
      "provider",
    );
  }
  const headers = config.headers ?? {};
  for (const [header, value] of Object.entries(headers)) {
    const problem = headerProblem(header, value);
    if (problem) {
      throw new SemanticGateError(`Connection ${name}: the header ${header} is refused (${problem}); a credential goes in the key store.`, "provider");
    }
  }
  return {
    provider: name,
    baseUrl: config.baseUrl,
    apiKeyEnv: config.apiKeyEnv ?? secretNameForProvider(name),
    headers,
    keyOptional: config.apiKeyEnv === undefined,
  };
}

function openAiEffortField(effort: string | undefined, provider: string) {
  if (!effort) return {};
  if (provider === "openrouter") return { reasoning: { effort } };
  return { reasoning_effort: effort };
}

function anthropicEffortField(effort: string | undefined) {
  return effort ? { output_config: { effort } } : {};
}

/**
 * What each agent CLI needs from the installed CLI. `minimum` is the oldest release whose documented flags and
 * headless behavior match its invocation (checked against the official docs and changelogs on 2026-10-27).
 */
export interface CliRequirement {
  provider: string;
  name: string;
  minimum: string;
  update: string;
  install: string;
}

/** Antigravity CLI is installed by Google's own script, one per shell (https://antigravity.google/docs/install/). */
const ANTIGRAVITY_INSTALL = process.platform === "win32" ? "irm https://antigravity.google/cli/install.ps1 | iex" : "curl -fsSL https://antigravity.google/cli/install.sh | bash";

export const CLI_REQUIREMENTS: Readonly<Record<string, CliRequirement>> = {
  "codex-cli": {
    provider: "codex-cli",
    name: "Codex CLI",
    minimum: "0.122.0",
    update: "npm install -g @openai/codex@latest",
    install: "npm install -g @openai/codex",
  },
  "claude-code": {
    provider: "claude-code",
    name: "Claude Code",
    // --safe-mode (no CLAUDE.md, skills, plugins or hooks of the person or the project) exists since 2.1.169.
    minimum: "2.1.169",
    update: "claude update",
    install: "npm install -g @anthropic-ai/claude-code",
  },
  "antigravity-cli": {
    provider: "antigravity-cli",
    name: "Antigravity CLI",
    // `agy login` and `agy login --status` (the login a person does and the state JGates asks for) exist since 1.5.28.
    minimum: "1.5.28",
    update: "agy update",
    install: ANTIGRAVITY_INSTALL,
  },
  opencode: {
    provider: "opencode",
    name: "OpenCode",
    // OpenCode 2 only: its ordered permission rules, the agents key and the variables that keep the person's and the
    // project's own setup out of a review were verified with 2.3.0. OpenCode 2 is the npm package @opencode/cli
    // (opencode-ai is OpenCode 1).
    minimum: "2.3.0",
    update: "opencode upgrade",
    install: "npm install -g @opencode/cli",
  },
};

/** First `major.minor.patch` in the output; a prerelease suffix is ignored. */
export function parseVersion(output: string): string | undefined {
  const match = /(?:^|[^\d.])v?(\d+)\.(\d+)\.(\d+)/.exec(output);
  return match ? `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}` : undefined;
}

export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) {
      return diff < 0 ? -1 : 1;
    }
  }
  return 0;
}

export async function listProviderModels(config: SemanticGateConfig): Promise<ProviderModel[]> {
  const provider = config.provider;
  if (!provider) {
    throw new SemanticGateError("No provider configured for model listing.", "provider");
  }
  if (config.connection) {
    const target = connectionTarget(config);
    return listOpenAiCompatibleModels(config, {
      provider: target.provider,
      baseUrl: target.baseUrl as string,
      apiKeyEnv: target.apiKeyEnv,
      requireApiKey: !target.keyOptional,
      ...(target.headers ? { headers: target.headers } : {}),
    });
  }
  switch (provider) {
    case "openrouter":
      return listOpenAiCompatibleModels(config, {
        provider: "openrouter",
        baseUrl: config.baseUrl ?? "https://openrouter.ai/api/v1",
        apiKeyEnv: config.apiKeyEnv ?? "OPENROUTER_API_KEY",
        requireApiKey: false,
      });
    case "openai":
      return listOpenAiCompatibleModels(config, {
        provider: "openai",
        baseUrl: config.baseUrl ?? "https://api.openai.com/v1",
        apiKeyEnv: config.apiKeyEnv ?? "OPENAI_API_KEY",
        requireApiKey: true,
      });
    case "openai-compatible":
      if (!config.baseUrl) {
        throw new SemanticGateError("openai-compatible model listing requires baseUrl.", "provider");
      }
      return listOpenAiCompatibleModels(config, {
        provider: "openai-compatible",
        baseUrl: config.baseUrl,
        apiKeyEnv: config.apiKeyEnv ?? "SEMANTIC_GATE_API_KEY",
        requireApiKey: true,
      });
    case "opencode-api":
      return listOpenAiCompatibleModels(config, {
        provider: "opencode-api",
        baseUrl: config.baseUrl ?? OPENCODE_ZEN_MODELS_BASE_URL,
        apiKeyEnv: config.apiKeyEnv ?? "OPENCODE_API_KEY",
        requireApiKey: true,
      });
    case "anthropic":
    case "claude":
    case "claude-api":
      return listAnthropicModels(config);
    case "codex-cli":
      return listCodexCliModels(config);
    case "opencode":
      return listOpenCodeModels(config);
    default:
      throw new SemanticGateError(`Provider does not support model listing: ${provider}`, "provider");
  }
}

async function listOpenAiCompatibleModels(
  config: SemanticGateConfig,
  defaults: { provider: string; baseUrl: string; apiKeyEnv: string; requireApiKey: boolean; headers?: Record<string, string> },
): Promise<ProviderModel[]> {
  const apiKey = readOptionalApiKey(defaults.provider, defaults.apiKeyEnv, config);
  if (defaults.requireApiKey && !apiKey) {
    throw new SemanticGateError(
      `Missing API key for ${defaults.provider}. Set ${defaults.apiKeyEnv} in the environment, or store it: jgates secrets set ${defaults.apiKeyEnv}`,
      "provider",
    );
  }
  const headers: Record<string, string> = { ...(defaults.headers ?? {}) };
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  const response = await fetch(`${defaults.baseUrl.replace(/\/$/, "")}/models`, {
    headers,
  });
  const json = await parseHttpJson(response);
  const data = jsonPath(json, ["data"]);
  if (!Array.isArray(data)) {
    throw new SemanticGateError("Provider model list response has no data array.", "provider", json);
  }
  return data
    .map((item) => {
      const model = modelFromObject(item, "id");
      if (!model) return undefined;
      const levels = jsonPath(item, ["supported_reasoning_levels"]);
      if (Array.isArray(levels)) {
        const ids = levels.map((level) => typeof level === "string" ? level : jsonPath(level, ["effort"]));
        model.reasoningEfforts = ids.filter((id): id is string => typeof id === "string");
      } else if (defaults.provider === "openrouter") {
        const reasoning = jsonPath(item, ["reasoning"]);
        if (reasoning && typeof reasoning === "object" && !Array.isArray(reasoning)) {
          const supported = jsonPath(reasoning, ["supported_efforts"]);
          const efforts = supported === null
            ? ["max", "xhigh", "high", "medium", "low", "minimal", "none"]
            : Array.isArray(supported) ? supported : [];
          const mandatory = jsonPath(reasoning, ["mandatory"]) === true;
          model.reasoningEfforts = efforts.filter((id): id is string => typeof id === "string" && !(mandatory && id === "none"));
        } else {
          const params = jsonPath(item, ["supported_parameters"]);
          if (Array.isArray(params) && !params.includes("reasoning")) model.reasoningEfforts = [];
        }
      }
      return model;
    })
    .filter((model): model is ProviderModel => Boolean(model));
}

async function listAnthropicModels(config: SemanticGateConfig): Promise<ProviderModel[]> {
  const apiKey = readApiKey("anthropic", config.apiKeyEnv ?? "ANTHROPIC_API_KEY", config);
  const response = await fetch(`${anthropicBaseUrl(config)}/v1/models`, {
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
    },
  });
  const json = await parseHttpJson(response);
  const data = jsonPath(json, ["data"]);
  if (!Array.isArray(data)) {
    throw new SemanticGateError("Anthropic model list response has no data array.", "provider", json);
  }
  return data
    .map((item) => {
      const model = modelFromObject(item, "id");
      if (!model) return undefined;
      const effort = jsonPath(item, ["capabilities", "effort"]);
      if (effort && typeof effort === "object" && !Array.isArray(effort)) {
        model.reasoningEfforts = Object.keys(effort).filter((id) => jsonPath(effort, [id, "supported"]) === true);
      }
      return model;
    })
    .filter((model): model is ProviderModel => Boolean(model));
}

async function listCodexCliModels(config: SemanticGateConfig): Promise<ProviderModel[]> {
  const command = config.modelListCommand ?? "codex";
  const args = config.modelListArgs ?? ["debug", "models"];
  const result = await runCommand(command, args, {
    cwd: process.cwd(),
    timeoutMs: config.timeoutMs,
  });
  if (result.code !== 0) {
    throw new SemanticGateError(`Codex CLI model listing exited with ${result.code}.`, "provider", result.stderr);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new SemanticGateError("Codex CLI model listing did not return JSON.", "provider", result.stdout.slice(0, 1000));
  }
  const models = jsonPath(parsed, ["models"]);
  if (!Array.isArray(models)) {
    throw new SemanticGateError("Codex CLI model list response has no models array.", "provider", parsed);
  }
  return models
    .map((item) => {
      const model = modelFromObject(item, "slug");
      if (!model) {
        return undefined;
      }
      if (!model.name && item && typeof item === "object" && !Array.isArray(item)) {
        const displayName = (item as Record<string, unknown>).display_name;
        if (typeof displayName === "string") {
          model.name = displayName;
        }
      }
      return model;
    })
    .filter((model): model is ProviderModel => Boolean(model));
}

async function listOpenCodeModels(config: SemanticGateConfig): Promise<ProviderModel[]> {
  const command = config.modelListCommand ?? "opencode";
  const args = config.modelListArgs ?? ["models"];
  const result = await runCommand(command, args, {
    cwd: process.cwd(),
    timeoutMs: config.timeoutMs,
  });
  if (result.code !== 0) {
    throw new SemanticGateError(`OpenCode model listing exited with ${result.code}.`, "provider", result.stderr);
  }
  return result.stdout
    .split(/\r?\n/)
    .map((line) => stripAnsi(line).trim())
    .filter(Boolean)
    .map((id) => ({ id }));
}

function modelFromObject(item: unknown, idKey: string): ProviderModel | undefined {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return undefined;
  }
  const record = item as Record<string, unknown>;
  const id = record[idKey];
  if (typeof id !== "string" || !id) {
    return undefined;
  }
  const model: ProviderModel = { id, raw: item };
  if (typeof record.display_name === "string") {
    model.name = record.display_name;
  } else if (typeof record.name === "string" && record.name !== id) {
    model.name = record.name;
  }
  return model;
}

function readApiKey(provider: string, envName: string, config: SemanticGateConfig): string {
  const value = readOptionalApiKey(provider, envName, config);
  if (!value) {
    throw new SemanticGateError(
      `Missing API key for ${provider}. Set ${envName} in the environment, or store it: jgates secrets set ${envName}`,
      "provider",
    );
  }
  return value;
}

function readOptionalApiKey(provider: string, envName: string, config: SemanticGateConfig): string | undefined {
  return resolveApiKey({ provider, envName, store: config.secretStore !== false });
}

function requireModel(config: SemanticGateConfig): string {
  if (!config.model) {
    throw new SemanticGateError("Provider requires a configured model.", "provider");
  }
  return config.model;
}

async function parseHttpJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    throw new SemanticGateError(`Provider returned non-JSON HTTP response (${response.status}).`, "provider", text);
  }
  if (!response.ok) {
    throw new SemanticGateError(`Provider HTTP error ${response.status}.`, "provider", json);
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    throw new SemanticGateError("Provider HTTP response JSON must be an object.", "provider", json);
  }
  return json as Record<string, unknown>;
}

function jsonPath(value: unknown, path: Array<string | number>): unknown {
  let current = value;
  for (const segment of path) {
    if (typeof segment === "number") {
      if (!Array.isArray(current)) {
        return undefined;
      }
      current = current[segment];
      continue;
    }
    if (!current || typeof current !== "object" || Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function stripAnsi(value: string): string {
  return value.replace(/\u001b\[[0-9;]*m/g, "");
}

const OPENCODE_ZEN_CHAT_BASE_URL = "https://opencode.ai/inference/openai/v1";
// Zen lists every model under /inference/v1/models, outside the chat base.
const OPENCODE_ZEN_MODELS_BASE_URL = "https://opencode.ai/inference/v1";
const ANTHROPIC_VERSION = "2026-10-21";
// Adaptive thinking is on by default on current Claude models and counts toward max_tokens.
const ANTHROPIC_MAX_TOKENS = 16_000;

function anthropicBaseUrl(config: SemanticGateConfig): string {
  return (config.baseUrl ?? "https://api.anthropic.com").replace(/\/$/, "");
}
