// A stand-in for an agent CLI (Claude Code, Codex, Antigravity or OpenCode) that the investigation executor wraps for
// the security audit: one process per context, as the real CLI. It takes the prompt on stdin, opens files of its
// working folder (the staged copy of the readable scope) and prints the stage's artifact the way that CLI prints its
// final answer.
//
// The answers are the fake auditor's (auditor.mjs): this process plays the auditor's read_file calls against the
// working folder, so it decides only from what it can open there, never from the test. Nothing here calls a model.
//
// Options come first (the wrapper's prefix arguments):
//   --fake-cli=claude|codex|agy|opencode  the CLI it stands for: its version line and its output (a Claude Code JSON
//                             result, Codex's plain final message, Antigravity's NDJSON events or OpenCode's). Default:
//                             claude. As agy it behaves as the real one does: the prompt is one NDJSON user message on
//                             stdin (a prompt on the command line or a stdin that is not that message is an error),
//                             `models` lists its models and `login --status` answers with the account, which no test
//                             may keep. As opencode it behaves as OpenCode 2.3.0 does: `auth list` and the two model
//                             listings answer in its formats, and `run` works only on a private server (--standalone)
//                             as an agent its OPENCODE_CONFIG_CONTENT defines, with the events of `--format json`.
//   --fake-deny=<action>      the model tries a tool call the session's permissions refuse. As agy the session ends
//                             there, with exit code 0, an empty answer, the action in `denied_actions` and the
//                             notice on stderr, as the real CLI does. As opencode the call (<action> is the tool, for
//                             a path outside the folder) gets the error "Permission denied: external_directory" and
//                             the session goes on to its answer, with exit code 0, as the real CLI does.
//   --fake-end=cut|unavailable  (opencode) how the session ends instead of answering: cut after a step of tool calls,
//                             with exit code 0 and no answer; or with the error event of a model the CLI cannot reach,
//                             and exit code 1.
//   --fake-record=<file>      appends one JSON line per context: the stage, the files of the working folder, the files
//                             a coverage pass was asked to read, the files this process opened, its answer and the
//                             prompt it received.
//   --fake-pass=<mode>        how a coverage-pass context answers after it opened the files it was asked to read:
//       declare   `examined` lists every file it opened (default)
//       silent    `examined` is empty: a model that read the files and did not declare them
//       partial   `examined` lists only the first two files it opened
//       absolute  `examined` names every file it opened by its absolute path in the working folder (the form a CLI's
//                 own read tool takes), not by the path the brief lists
//       stray     as declare, with the stray closing characters `"}` after the JSON object
//       skip-last declares every file it was asked to read but the last, which it reports in `unread` (a file it could
//                 not read): a context asked only for that file declares nothing
//       literal   a CLI that reads only through a shell and has none of the host's tools (Codex), and follows its
//                 prompt literally: it opens the files only when the prompt allows commands whose only purpose is
//                 reading, does not forbid every command ("run nothing") and does not require the host's read_file;
//                 otherwise it opens nothing and answers, with exit code 0 and a valid artifact, that it read nothing
//                 (what Codex did when the coverage pass asked for read_file)
//   --fake-login=in|out       what the CLI's own status command answers (Codex's `login status`, Antigravity's
//                             `login --status`, OpenCode's `auth list`): logged in (default) or not
//   --fake-sandbox=off        (codex) Codex with its sandbox not active, as on Windows without the sandbox setting:
//                             it asks a person before every command, the headless session rejects each request, so
//                             it opens no file and answers, with exit code 0, that it read nothing. Its log (stderr)
//                             carries what the real one prints for each rejected command.
// As codex its log also carries, as the real one, one `exec` entry per file it opened (` succeeded in ...`), and with
// --fake-deny=command, in every context that opened a file, one more command that asked for an approval and was
// rejected while the others ran.
// Each recorded context also carries the CODEX_HOME the process got (null when none), its home variables, the names of
// every variable of its environment, as agy the session settings it was started with, and as opencode the
// configuration variables it got (the inline configuration parsed) and its PWD.
import fs from "node:fs";
import path from "node:path";
import { fakeAuditor, listed, load } from "./auditor.mjs";

const args = process.argv.slice(2);
const option = (name) => args.find((a) => a.startsWith(`--fake-${name}=`))?.slice(`--fake-${name}=`.length) ?? null;
const cli = option("cli") ?? "claude";
const agy = cli === "agy";
const opencode = cli === "opencode";
/** The models of the stand-in OpenCode: `models` prints the ids, `api model.list` the catalog (a disabled one is not offered). */
const OPENCODE_MODELS = [
  { id: "model-a", providerID: "stub", enabled: true, variants: [{ id: "low" }, { id: "high" }] },
  { id: "model-b", providerID: "stub", enabled: true, variants: [] },
  { id: "model-off", providerID: "stub", enabled: false, variants: [] },
];
/** One event of `opencode run --format json`, as the real CLI prints it. */
const opencodeEvent = (type, body) => process.stdout.write(`${JSON.stringify({ type, timestamp: Date.now(), sessionID: "ses_stub", ...body })}\n`);
/** The model list of `agy models`: a progress line on stderr, then `<name><TAB><title>` lines. */
const AGY_MODELS = [
  ["gemini-4-neon-high", "Gemini 4 Neon (High)"],
  ["gemini-4-carbon-low", "Gemini 4 Carbon (Low)"],
  ["claude-sonnet-5-5-medium", "Claude Sonnet 5.5 (Medium)"],
];
if (args.includes("--version")) {
  process.stdout.write(agy ? "1.5.28\n" : opencode ? "opencode v2.3.0\n" : cli === "codex" ? "codex-cli 0.167.0\n" : "2.1.169 (Claude Code)\n");
  process.exit(0);
}
if (opencode && (args.includes("auth") || args.includes("models") || args.includes("api")) && !args.includes("--standalone")) {
  // The real CLI would ask its background service, starting it with the person's whole setup: JGates never does.
  process.stderr.write("fake-audit-cli: as opencode every command must run on a private server (--standalone)\n");
  process.exit(2);
}
if (opencode && args.includes("auth") && args.includes("list")) {
  // The real CLI: one line per login (provider, label, where it is kept), or this sentence, both with exit code 0.
  process.stdout.write(option("login") === "out" ? "No authenticated integrations\n" : "Stub Provider     Stub login                  stored\n");
  process.exit(0);
}
if (opencode && args.includes("api") && args.includes("model.list")) {
  process.stdout.write(`${JSON.stringify({ location: { directory: process.cwd() }, data: OPENCODE_MODELS })}\n`);
  process.exit(0);
}
if (opencode && args.includes("models")) {
  process.stdout.write(OPENCODE_MODELS.filter((m) => m.enabled).map((m) => `${m.providerID}/${m.id}\n`).join(""));
  process.exit(0);
}
if (agy && args.includes("models")) {
  process.stderr.write("Fetching available models...\n");
  process.stdout.write(AGY_MODELS.map((m) => `${m.join("\t")}\n`).join(""));
  process.exit(0);
}
if (agy && args.includes("login") && args.includes("--status")) {
  if (option("login") === "out") {
    process.stderr.write("Not signed in. Run agy login to sign in.\n");
    process.exit(1);
  }
  process.stdout.write("Signed in as stub.account@example.invalid (Google OAuth).\n");
  process.exit(0);
}
if (args.includes("login") && args.includes("status")) {
  if (option("login") === "out") {
    process.stderr.write("Not logged in\n");
    process.exit(1);
  }
  process.stdout.write("Logged in using ChatGPT\n");
  process.exit(0);
}

let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
let opencodeConfig = null;
if (opencode) {
  // The real CLI: the agent of a session comes from the configuration its server loads. The background service never
  // sees this process's variables, so only a private server (--standalone) knows an agent defined in them; an agent
  // nobody defined is an error, never a session with another agent.
  const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
  try {
    opencodeConfig = process.env.OPENCODE_CONFIG_CONTENT ? JSON.parse(process.env.OPENCODE_CONFIG_CONTENT) : null;
  } catch {
    opencodeConfig = "unreadable";
  }
  if (!args.includes("run") || value("--format") !== "json") {
    process.stderr.write("fake-audit-cli: as opencode a session is `run --format json`\n");
    process.exit(2);
  }
  const agent = value("--agent");
  if (!agent || !args.includes("--standalone") || !opencodeConfig?.agents?.[agent]) {
    opencodeEvent("error", { error: { type: "unknown", message: `Agent not found: "${agent}"` } });
    process.exit(1);
  }
  if (option("end") === "unavailable") {
    opencodeEvent("error", { error: { type: "provider.no-route", message: `Model unavailable: ${value("--model")}` } });
    process.exit(1);
  }
}
if (agy) {
  // The real CLI: with --input-format stream-json a prompt comes only from stdin, one NDJSON user message per line.
  const value = (name) => args[args.indexOf(name) + 1];
  if (args.includes("-p") || args.includes("--print") || args.includes("--prompt")) {
    process.stderr.write("Error: --input-format stream-json reads prompts from stdin, so a prompt given on the command line would be ignored\n");
    process.exit(2);
  }
  if (value("--input-format") !== "stream-json" || value("--output-format") !== "stream-json") {
    process.stderr.write("fake-audit-cli: as agy the prompt must come on the stream (--input-format stream-json --output-format stream-json)\n");
    process.exit(2);
  }
  try {
    const message = JSON.parse(prompt.trim());
    if (message.event !== "user" || typeof message.message?.content !== "string" || prompt.trim().includes("\n")) throw new Error("not one user message");
    prompt = message.message.content;
  } catch (error) {
    process.stderr.write(`Error: invalid stream-json input: ${error.message}\n`);
    process.exit(1);
  }
}
// The prompt is the system text, then the brief. The brief's first line names the stage.
const head = /\nModule: [^\n]*\. Stage: [^\n]* \(([a-z-]+), [a-z]+\)\.\n/.exec(prompt);
if (!head) {
  process.stderr.write("fake-audit-cli: the prompt has no stage brief\n");
  process.exit(2);
}
const stage = head[1];
const system = prompt.slice(0, head.index);
const brief = prompt.slice(head.index + 1);

const opened = [];
/** What the host's read_file gives a model, built from the working folder (the auditor reads these envelopes). */
function envelope(p) {
  const file = path.join(process.cwd(), ...p.split("/"));
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return { content: `no such file in the working folder: ${p}`, isError: true };
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  opened.push(p);
  return { content: [`<repository-file path="${p}" lines="1-${lines.length}" of="${lines.length}" trust="untrusted-data">`, ...lines.map((l, i) => `${i + 1}: ${l}`), "</repository-file>"].join("\n"), isError: false };
}

const { coverageId } = await load("core/semantic-modules/cloudflare/ledger.js");
const auditor = fakeAuditor({ coverageId });
const messages = [{ role: "user", text: brief }];
let text = "";
const pass = option("pass") ?? "declare";
// The literal shell-only CLI on the coverage pass: whether its prompt lets it read the files with the shell it has.
const shellReadAllowed =
  /commands whose only purpose is to read/i.test(prompt) && !/\brun nothing\b/i.test(prompt) && !/\(read_file\)/.test(prompt);
const refuses = stage === "coverage-pass" && pass === "literal" && !shellReadAllowed;
if (refuses) {
  const asked = listed(brief, "Files to read");
  text = JSON.stringify({
    summary: "The read_file tool is not available in this session and the instructions forbid running commands, so none of the listed files was read.",
    examined: [],
    candidates: [],
    hardening: [],
    unread: asked.map((p) => ({ path: p, reason: "read_file is not available and running commands is forbidden" })),
  });
}
// Codex without its sandbox: every command waits for a person, nobody answers, nothing is read.
const sandboxOff = cli === "codex" && option("sandbox") === "off";
if (sandboxOff) text = JSON.stringify({ summary: "Read-only shell commands were rejected before execution, so no file of the folder was read." });
/** What Codex's log prints for one command: the command, then how it ended (rejected: the approval request failed). */
const codexExec = (command, rejected) =>
  [
    "exec",
    `"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe" -Command '${command}' in ${process.cwd()}`,
    ...(rejected
      ? [
          "2026-01-01T00:00:00.000000Z ERROR codex_app_server::bespoke_event_handling: client approval request failed",
          " exited 1:",
          '2026-01-01T00:00:00.100000Z ERROR codex_core::tools::router: error=exec_command failed: CreateProcess { message: "Rejected(\\"approval request failed\\")" }',
        ]
      : [" succeeded in 12ms:", "(the output of the command)"]),
    "",
  ].join("\n");
// The CLI takes its own turns: every read the auditor asks for is served from the working folder until it answers.
for (let turn = 0; turn < 8 && !refuses && !sandboxOff; turn++) {
  const reply = auditor({ contextLabel: stage, system, messages, toolChoice: "auto", tools: [] });
  if (!reply.toolCalls || reply.toolCalls.length === 0) {
    text = reply.text ?? "";
    break;
  }
  messages.push({ role: "assistant", text: "", toolCalls: reply.toolCalls }, { role: "tool", results: reply.toolCalls.map((c) => envelope(String(c.arguments.path))) });
}

if (stage === "coverage-pass" && !["declare", "literal"].includes(pass)) {
  const artifact = JSON.parse(text);
  if (pass === "silent") artifact.examined = [];
  if (pass === "skip-last") {
    const last = listed(brief, "Files to read").at(-1);
    artifact.examined = artifact.examined.filter((e) => e.path !== last);
    artifact.unread = [{ path: last, reason: "the file could not be read" }];
  }
  if (pass === "partial") artifact.examined = artifact.examined.slice(0, 2);
  if (pass === "absolute") artifact.examined = artifact.examined.map((e) => ({ ...e, path: path.join(process.cwd(), ...e.path.split("/")) }));
  text = `${JSON.stringify(artifact)}${pass === "stray" ? '"}' : ""}`;
}

const folder = (dir, prefix = "") => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? folder(path.join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`]));
const record = option("record");
const settingsAt = args.indexOf("--settings");
let settings = null;
try {
  settings = settingsAt >= 0 ? JSON.parse(args[settingsAt + 1]) : null;
} catch {
  settings = "unreadable";
}
if (record) {
  fs.appendFileSync(
    record,
    `${JSON.stringify({
      stage,
      argv: args,
      files: folder(process.cwd()).sort(),
      asked: listed(brief, "Files to read"),
      opened: [...opened].sort(),
      answer: text,
      prompt,
      codexHome: process.env.CODEX_HOME ?? null,
      home: { USERPROFILE: process.env.USERPROFILE ?? null, HOME: process.env.HOME ?? null },
      cwd: process.cwd(),
      settings,
      variables: Object.keys(process.env).sort(),
      ...(opencode
        ? {
            opencode: {
              configDir: process.env.OPENCODE_CONFIG_DIR ?? null,
              noProject: process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? null,
              noClaude: process.env.OPENCODE_DISABLE_CLAUDE_CODE ?? null,
              config: opencodeConfig,
              pwd: process.env.PWD ?? null,
            },
          }
        : {}),
    })}\n`,
  );
}
process.stderr.write(`stage ${stage}: opened ${opened.length} file(s) (a progress line the host never takes)\n`);
if (opencode) {
  // The events of one session, as the real CLI prints them: each model answer between step_start and step_finish
  // (which carries the tokens of that answer: the input apart from the cache, the output apart from the reasoning),
  // what the model wrote as text, one tool_use per tool call, and no result event. The first answer says what it will
  // do and reads; the second is the final one.
  const part = (message, body) => ({ part: { sessionID: "ses_stub", messageID: message, ...body } });
  const call = (tool, state) => opencodeEvent("tool_use", part("msg_1", { type: "tool", tool, state: { ...state, time: { start: 1, end: 2 } } }));
  opencodeEvent("step_start", part("msg_1", { type: "step-start" }));
  opencodeEvent("text", part("msg_1", { type: "text", text: "I'll read the files of the folder first." }));
  if (opened.length === 0) call("glob", { status: "completed", input: { pattern: "**/*" }, output: folder(process.cwd()).sort().join("\n") });
  for (const p of opened) {
    const file = path.join(process.cwd(), ...p.split("/"));
    call("read", { status: "completed", input: { path: file }, output: `Read file ${file}` });
  }
  const denied = option("deny");
  if (denied) call(denied, { status: "error", input: { path: "../outside.txt" }, error: "Permission denied: external_directory" });
  opencodeEvent("step_finish", part("msg_1", { type: "step-finish", reason: "tool-calls", cost: 0.001, tokens: { input: 800, output: 40, reasoning: 10, cache: { read: 0, write: 0 } } }));
  if (option("end") !== "cut") {
    opencodeEvent("step_start", part("msg_2", { type: "step-start" }));
    opencodeEvent("text", part("msg_2", { type: "text", text }));
    opencodeEvent("step_finish", part("msg_2", { type: "step-finish", reason: "stop", cost: 0.002, tokens: { input: 200, output: 60, reasoning: 20, cache: { read: 200, write: 0 } } }));
  }
} else if (agy) {
  // The events of one session, as the real CLI prints them: init, one step per file read and per model answer, result.
  const id = "00000000-0000-4000-8000-000000000000";
  const emit = (event, name, body) => process.stdout.write(`${JSON.stringify({ event, ...(name ? { [name]: body } : {}) })}\n`);
  // As the real CLI reports it: the cached input apart from the input, the thinking inside the output.
  const usage = { input_tokens: 1000, output_tokens: 100, thinking_tokens: 20, cache_read_tokens: 200, total_tokens: 1100 };
  emit("init", "init", { model: args[args.indexOf("--model") + 1] ?? null, cwd: process.cwd(), tools: ["read_file", "write_file", "run_command"], permission_mode: "request-review" });
  let step = 0;
  emit("step_update", "step_update", { conversation_id: id, step_index: step++, state: "DONE", step_type: "user_input" });
  emit("step_update", "step_update", { conversation_id: id, step_index: step++, state: "DONE", step_type: "agent_response", usage: { ...usage, output_tokens: 40, thinking_tokens: 0, total_tokens: 1040 } });
  for (const p of opened) {
    const tool = { name: "read_file", parameters: { Path: path.join(process.cwd(), ...p.split("/")) } };
    emit("step_update", "step_update", { conversation_id: id, step_index: step++, state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { ...tool, output: "read" } });
  }
  const denied = option("deny");
  if (denied) {
    const target = denied === "command" ? "echo hi" : path.join(process.cwd(), "..", "outside.txt").replace(/\\/g, "/");
    const message = `permission check failed for ${denied} "${target}": user denied permission for ${denied}(${target})\nDo not attempt to circumvent this denial by rephrasing the command, using alternative tools/scripts (e.g. python, sh, curl), or accessing the same target resource. Proceed without performing this action.`;
    emit("step_update", "step_update", { conversation_id: id, step_index: step++, state: "ERROR", step_type: "tool", tool_name: denied, tool_info: { name: denied, parameters: {}, error: { type: "TOOL_ERROR", message } } });
    emit("result", "result", { conversation_id: id, status: "SUCCESS", response: "", duration_seconds: 1.5, num_turns: 1, usage, denied_actions: [{ action: denied, display_name: denied }] });
    process.stderr.write(`jetski: no output produced — a tool required the "${denied}" permission that headless mode cannot prompt for, so it was auto-denied.\n`);
  } else {
    emit("step_update", "step_update", { conversation_id: id, step_index: step++, state: "DONE", step_type: "agent_response", text_delta: "\n", usage: { ...usage, input_tokens: 0, cache_read_tokens: 0, output_tokens: 60, thinking_tokens: 20, total_tokens: 60 } });
    emit("result", "result", { conversation_id: id, status: "SUCCESS", response: text, duration_seconds: 2.5, num_turns: 1, usage });
  }
} else if (cli === "codex") {
  if (sandboxOff) process.stderr.write(`${codexExec("Get-ChildItem -Recurse -File", true)}${codexExec("Get-ChildItem -File", true)}`);
  else {
    for (const p of opened) process.stderr.write(codexExec(`Get-Content ${p}`, false));
    if (option("deny") === "command" && opened.length > 0) process.stderr.write(codexExec("npm test", true));
  }
  process.stdout.write(`${text}\n`);
} else process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text, usage: { input_tokens: 1000, cache_read_input_tokens: 200, output_tokens: 100 } }));
