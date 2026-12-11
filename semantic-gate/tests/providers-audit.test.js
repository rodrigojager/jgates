import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { defaultConfig } from "../dist/config.js";
import {
  AGENT_CLI_BACKENDS,
  ANTIGRAVITY_DENIED_ACTIONS,
  CLI_REQUIREMENTS,
  OPENCODE_INVESTIGATION_AGENT,
  OPENCODE_INVESTIGATION_PERMISSIONS,
  agentCliInvocation,
  agentCliStdin,
  antigravityReviewSettings,
  callProviderTurn,
  codexSessionCommands,
  compareVersions,
  isAgentCliBackend,
  listProviderModels,
  openCodeInvestigationConfig,
  parseAgentCliOutput,
  parseVersion,
} from "../dist/providers.js";

// Every API here is a local server and no CLI is started: no test reaches a real provider or spends tokens.

const ANSWER = JSON.stringify({ summary: "ok", candidates: [] });

/** Runs `fn` with `binDir` (when given) first on PATH and the extra env set, restoring everything afterwards. */
async function withPath(binDir, fn, extraEnv = {}) {
  const saved = { PATH: process.env.PATH, Path: process.env.Path };
  for (const key of Object.keys(extraEnv)) saved[key] = process.env[key];
  if (binDir) {
    process.env.PATH = `${binDir}${path.delimiter}${saved.PATH ?? ""}`;
    if (process.platform === "win32") process.env.Path = `${binDir}${path.delimiter}${saved.Path ?? saved.PATH ?? ""}`;
  }
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** One tool turn without tools (the model answers with its final text) for `provider`. */
function turn(provider, extra = {}) {
  return {
    system: "SYSTEM PROMPT",
    messages: [{ role: "user", content: "Answer with the JSON object." }],
    tools: [],
    config: { ...defaultConfig, provider, timeoutMs: 20_000, ...extra },
  };
}

test("antigravity-cli is an agent CLI: headless on the NDJSON stream, read-only by its own permission rules", () => {
  assert.deepEqual([...AGENT_CLI_BACKENDS], ["claude-code", "codex-cli", "antigravity-cli", "opencode"]);
  assert.deepEqual([isAgentCliBackend("antigravity-cli"), isAgentCliBackend("opencode"), isAgentCliBackend("openai"), isAgentCliBackend(undefined)], [true, true, false, false]);
  const workdir = path.join(os.tmpdir(), "semantic-gate-agy-staged", "work", "scope");
  const staged = path.resolve(workdir).replace(/\\/g, "/");
  const inv = agentCliInvocation("antigravity-cli", { model: "gemini-4-carbon-low", workdir, reasoningEffort: "high" });
  assert.equal(inv.command, "agy");
  assert.equal(inv.output, "antigravity-stream-json");
  // No read-only mode exists: the session's own settings allow reading the staged folder and deny everything else.
  const settings = { agentMode: "", permissions: { allow: [`read_file(${staged})`], deny: ["write_file(*)", "command(*)", "read_url(*)", "execute_url(*)", "download_url(*)", "mcp(*)"] } };
  assert.deepEqual(inv.args, ["--input-format", "stream-json", "--output-format", "stream-json", "--model", "gemini-4-carbon-low", "--disable-slash-commands", "--settings", JSON.stringify(settings)]);
  assert.deepEqual(JSON.parse(antigravityReviewSettings(workdir)), settings);
  assert.deepEqual([...ANTIGRAVITY_DENIED_ACTIONS], settings.permissions.deny);
  // The effort is part of the model name: no effort argument. Nothing approves by itself, and no prompt argument.
  for (const flag of ["--effort", "-p", "--print", "--prompt", "--dangerously-skip-permissions", "--mode"]) assert.ok(!inv.args.includes(flag), flag);
  assert.deepEqual(agentCliInvocation("antigravity-cli", { workdir }).args.includes("--model"), false, "without a model the CLI uses its own default");

  // The prompt is one NDJSON user message on stdin, whatever its size or content; the other CLIs get it as text.
  const prompt = `line one\n"quoted" and a \\ backslash\n${"x".repeat(200_000)}`;
  const line = agentCliStdin("antigravity-stream-json", prompt);
  assert.equal(line.endsWith("\n") && !line.slice(0, -1).includes("\n"), true, "one line");
  assert.deepEqual(JSON.parse(line), { event: "user", message: { content: prompt } });
  assert.equal(agentCliStdin("claude-json", prompt), prompt);
  assert.equal(agentCliStdin("text", prompt), prompt);

  assert.deepEqual([CLI_REQUIREMENTS["antigravity-cli"].name, CLI_REQUIREMENTS["antigravity-cli"].minimum, CLI_REQUIREMENTS["antigravity-cli"].update], ["Antigravity CLI", "1.5.28", "agy update"]);
  assert.match(CLI_REQUIREMENTS["antigravity-cli"].install, /^(irm|curl -fsSL) https:\/\/antigravity\.google\/cli\/install\.(ps1 \| iex|sh \| bash)$/);

});

test("antigravity-cli output: the result event of the stream, its usage, its turns, and the tool calls the session refused", () => {
  const id = "c0ffee";
  const event = (kind, body) => JSON.stringify({ event: kind, [kind]: body });
  const step = (body) => event("step_update", { conversation_id: id, ...body });
  const artifact = '{"summary":"ok","candidates":[]}';
  const answered = [
    event("init", { model: "gemini-4-carbon-low", cwd: "C:\\staged", tools: ["read_file"], permission_mode: "request-review" }),
    step({ step_index: 0, state: "DONE", step_type: "user_input" }),
    step({ step_index: 1, state: "DONE", step_type: "agent_response", usage: { input_tokens: 9320, output_tokens: 89, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 9409 } }),
    step({ step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "C:\\staged\\a.txt" } } }),
    step({ step_index: 2, state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "C:\\staged\\a.txt" }, output: "1 lines, 19 bytes" } }),
    step({ step_index: 3, state: "ACTIVE", step_type: "agent_response", text_delta: '{"summary":' }),
    step({ step_index: 3, state: "DONE", step_type: "agent_response", text_delta: "\n", usage: { input_tokens: 2213, output_tokens: 44, thinking_tokens: 30, cache_read_tokens: 7271, total_tokens: 2257 } }),
    event("result", { conversation_id: id, status: "SUCCESS", response: artifact, duration_seconds: 8.1, num_turns: 1, usage: { input_tokens: 11533, output_tokens: 133, thinking_tokens: 30, cache_read_tokens: 7271, total_tokens: 11666 } }),
  ].join("\n");
  // Tokens read from the cache count as input. The thinking tokens are already inside the output tokens (the total is
  // input plus output), so they are not added again. The turns are the model answers.
  assert.deepEqual(parseAgentCliOutput("antigravity-stream-json", `${answered}\n`), { text: artifact, usage: { inputTokens: 11533 + 7271, outputTokens: 133 }, turns: 2, isError: false, costUsd: null });
  // A streamed delta is never the answer: without the result event there is no text to judge.
  const cut = parseAgentCliOutput("antigravity-stream-json", answered.split("\n").slice(0, -1).join("\n"));
  assert.deepEqual([cut.text, cut.isError, cut.error, cut.usage], ["", true, "the session printed no result event", null]);
  assert.deepEqual(parseAgentCliOutput("antigravity-stream-json", "").isError, true);

  // A refused tool call ends the session: an empty answer, exit code 0, status SUCCESS. The refusal is reported with
  // its action and, from the failed step, its target.
  const target = "D:/elsewhere/secret (1).txt";
  const refusedRun = [
    event("init", { model: "m", cwd: "C:\\staged", tools: [], permission_mode: "request-review" }),
    step({ step_index: 1, state: "DONE", step_type: "agent_response", usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 15 } }),
    step({ step_index: 2, state: "ERROR", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: target }, error: { type: "TOOL_ERROR", message: `permission check failed for read_file "${target}": user denied permission for read_file(${target})\nDo not attempt to circumvent this denial by rephrasing the command.` } } }),
    event("result", { conversation_id: id, status: "SUCCESS", response: "", duration_seconds: 5.5, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 15 }, denied_actions: [{ action: "read_file", display_name: "ReadFile" }, { action: "command", display_name: "RunCommand" }] }),
  ].join("\n");
  const refused = parseAgentCliOutput("antigravity-stream-json", refusedRun);
  assert.deepEqual([refused.text, refused.isError, refused.turns], ["", false, 1]);
  assert.deepEqual(refused.refused, [{ action: "read_file", target }, { action: "command", target: null }]);

  // A failed session says so in its status, with the CLI's own error text.
  const failed = parseAgentCliOutput("antigravity-stream-json", event("result", { conversation_id: id, status: "ERROR", response: "", error: "model not found: nope", num_turns: 0 }));
  assert.deepEqual([failed.isError, failed.error, failed.turns, failed.usage, failed.refused], [true, "model not found: nope", 0, null, undefined]);
});

test("opencode is an agent CLI: a private server, a read-only agent defined for the session alone, the prompt on stdin", () => {
  const workdir = path.join(os.tmpdir(), "semantic-gate-opencode-staged", "work", "scope");
  const inv = agentCliInvocation("opencode", { model: "my-provider/my-model", workdir, variant: "high", reasoningEffort: "max" });
  assert.equal(inv.command, "opencode");
  assert.equal(inv.output, "opencode-json");
  // `run` on a private server (the background service never sees this process's variables), as the agent the session
  // configuration defines, in an archived session, with the events as JSON. The variant is part of the model.
  assert.deepEqual(inv.args, ["run", "--standalone", "--archived", "--title", "Semantic gate review", "--agent", OPENCODE_INVESTIGATION_AGENT, "--model", "my-provider/my-model#high", "--format", "json"]);
  // Nothing approves by itself, no session is continued, and no prompt or effort argument exists.
  for (const flag of ["--auto", "--continue", "-c", "--session", "--fork", "--file", "--effort", "--variant"]) assert.ok(!inv.args.includes(flag), flag);
  assert.deepEqual(agentCliInvocation("opencode", { workdir }).args.includes("--model"), false, "without a model the CLI uses its own default");
  assert.equal(agentCliInvocation("opencode", { model: "p/m#old", workdir, variant: "low" }).args.includes("p/m#low"), true, "the chosen variant replaces one written in the model");
  assert.equal(agentCliInvocation("opencode", { model: "p/m", workdir }).args.includes("p/m"), true);

  // The agent travels in the process environment (OPENCODE_CONFIG_CONTENT), in OpenCode 2's form: the `agents` key
  // and an ordered list of permission rules, where the last rule that matches a call decides.
  assert.deepEqual(Object.keys(inv.env), ["OPENCODE_CONFIG_CONTENT"]);
  assert.equal(inv.env.OPENCODE_CONFIG_CONTENT, openCodeInvestigationConfig());
  const config = JSON.parse(inv.env.OPENCODE_CONFIG_CONTENT);
  assert.deepEqual(Object.keys(config), ["agents"], "nothing but the agent: no instructions, plugins, MCP servers or providers");
  assert.deepEqual(Object.keys(config.agents), [OPENCODE_INVESTIGATION_AGENT]);
  const agent = config.agents[OPENCODE_INVESTIGATION_AGENT];
  assert.equal(agent.mode, "primary");
  assert.equal("permission" in agent || "tools" in agent || "prompt" in agent, false, "none of OpenCode 1's agent fields");
  // An agent starts from a rule that allows everything: the first rule denies everything (editing, the shell, the
  // web, subagents, skills, questions, MCP tools), the next ones give reading, listing and searching back, and the
  // last ones keep them inside the folder (OpenCode reads outside it without asking). No rule asks.
  assert.deepEqual(agent.permissions, [
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "glob", resource: "*", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
    { action: "external_directory", resource: "*", effect: "deny" },
    { action: "read", resource: "..", effect: "deny" },
    { action: "read", resource: "../*", effect: "deny" },
  ]);
  assert.deepEqual([...OPENCODE_INVESTIGATION_PERMISSIONS], agent.permissions);
  /** The effect of the rules on one call, as OpenCode decides it: the last rule whose action and resource match. */
  const decide = (action, resource) => {
    const matches = (pattern, value) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "si").test(value);
    return agent.permissions.findLast((rule) => matches(rule.action, action) && matches(rule.resource, resource))?.effect;
  };
  for (const [action, resource] of [["read", "src/app.js"], ["read", "."], ["read", ".env"], ["glob", "**/*.ts"], ["grep", "password"]]) assert.equal(decide(action, resource), "allow", `${action} ${resource}`);
  for (const [action, resource] of [["edit", "src/app.js"], ["shell", "ls"], ["webfetch", "https://example.com"], ["websearch", "x"], ["subagent", "explore"], ["skill", "any"], ["question", "*"], ["execute", "*"], ["generate_image", "p/m"], ["some-server_tool", "*"], ["external_directory", "C:/elsewhere/*"], ["read", ".."], ["read", "../other/secret.txt"], ["read", "../../x"]]) {
    assert.equal(decide(action, resource), "deny", `${action} ${resource}`);
  }

  // The prompt is plain text on stdin, whatever its size.
  const prompt = `line one\n"quoted"\n${"x".repeat(200_000)}`;
  assert.equal(agentCliStdin("opencode-json", prompt), prompt);

  assert.deepEqual([CLI_REQUIREMENTS.opencode.name, CLI_REQUIREMENTS.opencode.minimum, CLI_REQUIREMENTS.opencode.update, CLI_REQUIREMENTS.opencode.install], ["OpenCode", "2.3.0", "opencode upgrade", "npm install -g @opencode/cli"]);
});

test("opencode output: the text of the last model answer, the usage added over the answers, the refused tool calls, and no answer from a session that did not end with one", () => {
  const event = (type, message, body) => JSON.stringify({ type, timestamp: 1, sessionID: "ses_x", part: { sessionID: "ses_x", messageID: message, ...body } });
  const tool = (message, name, state) => event("tool_use", message, { type: "tool", id: "call_1", tool: name, state: { ...state, metadata: {}, time: { start: 1, end: 2 } } });
  const finish = (message, reason, tokens, cost = 0) => event("step_finish", message, { type: "step-finish", reason, cost, tokens });
  const artifact = '{"summary":"ok","candidates":[]}';
  const answered = [
    event("step_start", "msg_1", { type: "step-start" }),
    event("text", "msg_1", { type: "text", text: "I'll start by reading the files." }),
    tool("msg_1", "read", { status: "completed", input: { path: "C:\\staged\\a.txt" }, output: "Read file C:\\staged\\a.txt, lines 1-2\n1: a\n2: b" }),
    tool("msg_1", "read", { status: "error", input: { path: "missing.txt" }, error: "File not found: missing.txt" }),
    finish("msg_1", "tool-calls", { input: 1574, output: 172, reasoning: 0, cache: { read: 0, write: 0 } }, 0.5),
    event("step_start", "msg_2", { type: "step-start" }),
    event("text", "msg_2", { type: "text", text: artifact }),
    finish("msg_2", "stop", { input: 421, output: 408, reasoning: 437, cache: { read: 1536, write: 64 } }, 0.25),
  ].join("\n");
  // There is no result event: the answer is the text of the last model answer, never the progress text of an earlier
  // one. Tokens read from or written to the cache count as input and the reasoning as output (each is reported apart).
  // A tool call that failed for another reason (a file that is not there) is not a refusal.
  assert.deepEqual(parseAgentCliOutput("opencode-json", `${answered}\n`), { text: artifact, usage: { inputTokens: 1574 + 421 + 1536 + 64, outputTokens: 172 + 408 + 437 }, turns: 2, isError: false, costUsd: 0.75 });

  // A session cut after a step of tool calls has no answer, although the model wrote text before it.
  const cut = parseAgentCliOutput("opencode-json", answered.split("\n").slice(0, 5).join("\n"));
  assert.deepEqual([cut.text, cut.isError, cut.error, cut.turns], ["", true, "the session ended without a final answer", 1]);
  assert.deepEqual(cut.usage, { inputTokens: 1574, outputTokens: 172 });
  const nothing = parseAgentCliOutput("opencode-json", "");
  assert.deepEqual([nothing.text, nothing.isError, nothing.error, nothing.usage, nothing.turns, nothing.costUsd], ["", true, "the session ended without a final answer", null, null, null]);
  // A last answer that says nothing is no answer either.
  const empty = parseAgentCliOutput("opencode-json", [event("step_start", "msg_1", { type: "step-start" }), finish("msg_1", "stop", { input: 10, output: 0, reasoning: 5, cache: { read: 0, write: 0 } })].join("\n"));
  assert.deepEqual([empty.text, empty.isError, empty.error], ["", true, "the session ended without a final answer"]);

  // A refused tool call does not end the session: the model is told, goes on and answers, with exit code 0. The
  // refusals are reported with the tool that was called and what it was aimed at; the host decides what the answer is
  // worth.
  const refusedRun = [
    event("step_start", "msg_1", { type: "step-start" }),
    tool("msg_1", "read", { status: "error", input: { path: "../outside/secret.txt" }, error: "Permission denied: external_directory" }),
    tool("msg_1", "grep", { status: "error", input: { pattern: "KEY", path: "D:\\elsewhere" }, error: "Permission denied: external_directory" }),
    tool("msg_1", "skill", { status: "error", input: { id: "release" }, error: "Permission denied: skill" }),
    finish("msg_1", "tool-calls", { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } }),
    event("step_start", "msg_2", { type: "step-start" }),
    event("text", "msg_2", { type: "text", text: artifact }),
    finish("msg_2", "stop", { input: 50, output: 10, reasoning: 0, cache: { read: 100, write: 0 } }),
  ].join("\n");
  const refused = parseAgentCliOutput("opencode-json", refusedRun);
  assert.deepEqual([refused.text, refused.isError, refused.turns], [artifact, false, 2]);
  assert.deepEqual(refused.refused, [{ action: "read", target: "../outside/secret.txt" }, { action: "grep", target: "D:\\elsewhere" }, { action: "skill", target: "release" }]);

  // A session the CLI could not run says so in an error event (with exit code 1): the CLI's own text, never an answer.
  const failed = parseAgentCliOutput("opencode-json", JSON.stringify({ type: "error", timestamp: 1, sessionID: "ses_x", error: { type: "provider.no-route", message: "Model unavailable: p/nope" } }));
  assert.deepEqual([failed.text, failed.isError, failed.error, failed.turns, failed.usage, failed.refused], ["", true, "provider.no-route: Model unavailable: p/nope", null, null, undefined]);
  const noAgent = parseAgentCliOutput("opencode-json", JSON.stringify({ type: "error", timestamp: 1, sessionID: "ses_x", error: { type: "unknown", message: 'Agent not found: "semantic-gate-investigation"' } }));
  assert.deepEqual([noAgent.isError, noAgent.error], [true, 'Agent not found: "semantic-gate-investigation"']);
  // An error after an answer is still an error.
  assert.equal(parseAgentCliOutput("opencode-json", `${answered}\n${JSON.stringify({ type: "error", error: { type: "provider.error", message: "rate limited" } })}`).isError, true);
});

test("a review never follows the person's or the project's own agent instructions: Claude Code runs in safe mode", () => {
  const args = agentCliInvocation("claude-code", { workdir: "." }).args;
  assert.ok(args.includes("--safe-mode"), args.join(" "));
  assert.equal(CLI_REQUIREMENTS["claude-code"].minimum, "2.1.169", "--safe-mode exists since 2.1.169");
});

test("a review never runs the person's own agent hooks: each CLI gets the switch it has", () => {
  const codex = agentCliInvocation("codex-cli", { workdir: "." }).args;
  const at = codex.indexOf("features.hooks=false");
  assert.ok(at > 0 && codex[at - 1] === "-c", codex.join(" "));
  assert.equal(codex[codex.length - 1], "-", "the prompt marker stays last");
  const claude = agentCliInvocation("claude-code", { workdir: "." }).args;
  assert.deepEqual(claude.slice(claude.indexOf("--settings"), claude.indexOf("--settings") + 2), ["--settings", '{"disableAllHooks":true}']);
});

test("version parsing reads the first semver and ignores prefixes and prerelease tags", () => {
  assert.equal(parseVersion("codex-cli 0.164.0"), "0.164.0");
  assert.equal(parseVersion("2.1.311 (Claude Code)"), "2.1.311");
  assert.equal(parseVersion("opencode v2.1.4"), "2.1.4");
  assert.equal(parseVersion("0.66.0-preview.1"), "0.66.0");
  assert.equal(parseVersion("\u001b[1m1.19.4\u001b[0m".replace(/\u001b\[[0-9;]*m/g, "")), "1.19.4");
  assert.equal(parseVersion("dev build"), undefined);
  assert.equal(compareVersions("0.122.0", "0.122.0"), 0);
  assert.equal(compareVersions("0.99.9", "0.122.0"), -1);
  assert.equal(compareVersions("2.0.0", "1.19.4"), 1);
});

// ---- HTTP providers -----------------------------------------------------------------------------------------------

async function withServer(handler, fn) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const entry = { method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : undefined };
      seen.push(entry);
      const reply = handler(entry);
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.json));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`, seen);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("anthropic uses API version 2026-10-21, sends no temperature and reads only text blocks", async () => {
  await withServer(
    () => ({
      json: {
        content: [
          { type: "thinking", thinking: "" },
          { type: "text", text: ANSWER },
        ],
        stop_reason: "end_turn",
      },
    }),
    async (baseUrl, seen) => {
      const response = await withPath("", () => callProviderTurn(turn("anthropic", { baseUrl, model: "claude-opus-5-5", reasoningEffort: "high" })), { ANTHROPIC_API_KEY: "test-anthropic-key" });
      assert.equal(response.text, ANSWER);
      const [call] = seen;
      assert.equal(call.url, "/v1/messages");
      assert.equal(call.headers["anthropic-version"], "2026-10-21");
      assert.equal(call.headers["x-api-key"], "test-anthropic-key");
      assert.equal(call.body.model, "claude-opus-5-5");
      assert.equal(call.body.max_tokens, 16000);
      assert.deepEqual(call.body.output_config, { effort: "high" });
      assert.ok(!("temperature" in call.body) && !("top_p" in call.body) && !("top_k" in call.body));
    },
  );
});

test("model options reach the agent CLI invocations in the provider's syntax", () => {
  assert.deepEqual(agentCliInvocation("claude-code", { workdir: ".", model: "opus", reasoningEffort: "max" }).args.slice(5, 7), ["--effort", "max"]);
  assert.ok(agentCliInvocation("codex-cli", { workdir: ".", reasoningEffort: "xhigh" }).args.includes('model_reasoning_effort="xhigh"'));
  const opencode = agentCliInvocation("opencode", { workdir: ".", model: "my-provider/my-model#old", variant: "custom-fast" }).args;
  assert.equal(opencode[opencode.indexOf("--model") + 1], "my-provider/my-model#custom-fast");
});

test("Anthropic model listing exposes only supported effort levels and a tool turn sends the chosen effort", async () => {
  await withServer(
    ({ method }) => method === "GET"
      ? { json: { data: [{ id: "claude-one", capabilities: { effort: { low: { supported: true }, high: { supported: true }, max: { supported: false } } } }] } }
      : { json: { content: [{ type: "text", text: ANSWER }], stop_reason: "end_turn" } },
    async (baseUrl, seen) => {
      const { config } = turn("anthropic", { baseUrl, model: "claude-one", reasoningEffort: "high" });
      await withPath("", async () => {
        const [model] = await listProviderModels(config);
        assert.deepEqual(model.reasoningEfforts, ["low", "high"]);
        await callProviderTurn({ config, messages: [{ role: "user", content: "fixture" }], tools: [], system: "fixture" });
      }, { ANTHROPIC_API_KEY: "test-anthropic-key" });
      assert.equal(seen[0].url, "/v1/models");
      assert.deepEqual(seen[1].body.output_config, { effort: "high" });
    },
  );
});

test("OpenRouter lists model-specific efforts and sends the selected level in the reasoning object", async () => {
  await withServer(
    ({ method }) => method === "GET"
      ? { json: { data: [
        { id: "google/flash", reasoning: { supported_efforts: ["high", "low"], mandatory: true } },
        { id: "all-levels", reasoning: { supported_efforts: null, mandatory: true } },
        { id: "token-budget-only", reasoning: { supports_max_tokens: true } },
        { id: "no-reasoning", supported_parameters: ["temperature"] },
        { id: "legacy", supported_parameters: ["reasoning"] },
      ] } }
      : { json: { choices: [{ message: { content: ANSWER } }] } },
    async (baseUrl, seen) => {
      const review = turn("openrouter", { baseUrl, model: "google/flash", reasoningEffort: "low" });
      await withPath("", async () => {
        const models = await listProviderModels(review.config);
        assert.deepEqual(models.map((model) => model.reasoningEfforts), [
          ["high", "low"], ["max", "xhigh", "high", "medium", "low", "minimal"], [], [], undefined,
        ]);
        await callProviderTurn(review);
      }, { OPENROUTER_API_KEY: "test-openrouter-key" });
      assert.equal(seen[0].url, "/models");
      assert.deepEqual(seen[1].body.reasoning, { effort: "low" });
    },
  );
});

test("Codex: its log says which commands ran and which were rejected for want of a person's approval", () => {
  // Lines as Codex 0.175.0 printed them on Windows: a command that ran, one that ran and failed, and one rejected.
  const ran = ["exec", `"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe" -NoProfile -Command 'Get-Content notes/a.txt' in D:\\work\\scope`, " succeeded in 165ms:", "first line"].join("\n");
  const failedInSandbox = ["exec", `"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe" -NoProfile -Command 'Set-Content -Path w.txt -Value hello' in D:\\work\\scope`, " exited 1 in 207ms:", "Access denied"].join("\n");
  const rejected = [
    "exec",
    `"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe" -Command 'Get-Content hello/infrastructure/config.py' in C:\\work\\scope`,
    "2026-12-11T13:53:55.344692Z ERROR codex_app_server::bespoke_event_handling: client approval request failed",
    " exited 1:",
    '2026-12-11T13:53:55.409658Z ERROR codex_core::tools::router: error=exec_command failed: CreateProcess { message: "Rejected(\\"approval request failed\\")" }',
  ].join("\n");
  assert.deepEqual(codexSessionCommands(`${ran}\n${failedInSandbox}\n`), { ran: 2, rejected: [] });
  const none = codexSessionCommands(`${rejected}\n${rejected}\n`);
  assert.equal(none.ran, 0);
  assert.deepEqual(none.rejected.map((r) => r.action), ["command", "command"]);
  assert.match(none.rejected[0].target, /Get-Content hello\/infrastructure\/config\.py/);
  // The plain-text answer of Codex carries them only when a command was rejected; no other output reads the log.
  assert.deepEqual(parseAgentCliOutput("text", "{}\n", `${ran}\n`), { text: "{}", usage: null, isError: false, costUsd: null, turns: null });
  const mixed = parseAgentCliOutput("text", "{}\n", `${ran}\n${rejected}\n`);
  assert.deepEqual([mixed.commandsRun, mixed.refused.length], [1, 1]);
  assert.equal(parseAgentCliOutput("claude-json", "not json", `${rejected}\n`).refused, undefined);
});
