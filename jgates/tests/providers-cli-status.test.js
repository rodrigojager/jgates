import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The agent CLIs (claude-code, codex-cli, opencode, antigravity-cli): installed, logged in, models, the login terminal and
// the project's provider saved in jgates.yml. Every CLI here is a stub on a temporary PATH: no real CLI runs, no login
// happens, and no terminal is opened (the spawner is replaced). The real homes are never read: HOME, USERPROFILE,
// CODEX_HOME, CLAUDE_CONFIG_DIR and XDG_CONFIG_HOME point at temporary folders.

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(here, "..", "dist");
const mod = (p) => import(pathToFileURL(path.join(DIST, p)).href);
const WIN = process.platform === "win32";

const cleanups = [];
test.after(() => {
  for (const fn of cleanups.reverse()) fn();
});
const tmp = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/**
 * A stub CLI named `name` in `dir`: a node script whose behaviour per argument line is `behaviour` ({ "auth status":
 * { stdout, stderr, code } | "hang" }). On Windows it is an npm-style .cmd shim (so the shim path is exercised), on
 * POSIX an executable script with node in the shebang. `homeLog`: a file that gets one JSON line per start with the
 * home variables the process got, the OpenCode configuration variables it got and the names of all its variables.
 */
function stubCli(dir, name, behaviour, logFile, homeLog) {
  const script = path.join(dir, "node_modules", name, "cli.js");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(
    script,
    [
      `const table = ${JSON.stringify(behaviour)};`,
      `const key = process.argv.slice(2).join(" ");`,
      // Every start of the stub is recorded (one line per process), so a test can count the processes.
      logFile ? `require("node:fs").appendFileSync(${JSON.stringify(logFile)}, ${JSON.stringify(name)} + " " + key + "\\n");` : "",
      homeLog
        ? `require("node:fs").appendFileSync(${JSON.stringify(homeLog)}, JSON.stringify({ key, USERPROFILE: process.env.USERPROFILE ?? null, HOME: process.env.HOME ?? null, opencode: [process.env.OPENCODE_CONFIG_DIR ?? null, process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? null, process.env.OPENCODE_DISABLE_CLAUDE_CODE ?? null], names: Object.keys(process.env) }) + "\\n");`
        : "",
      `const b = table[key];`,
      `if (b === "hang") { setInterval(() => {}, 1000); }`,
      `else if (!b) { process.stderr.write("unknown command " + key + "\\n"); process.exit(2); }`,
      `else { if (b.stdout) process.stdout.write(b.stdout); if (b.stderr) process.stderr.write(b.stderr); process.exitCode = b.code ?? 0; }`,
      "",
    ].join("\n"),
  );
  if (WIN) {
    fs.writeFileSync(path.join(dir, `${name}.cmd`), `@ECHO off\r\nnode "%dp0%\\node_modules\\${name}\\cli.js" %*\r\n`);
    // The extensionless sh script and the .ps1 of an npm shim are present too and must be skipped.
    fs.writeFileSync(path.join(dir, name), "#!/bin/sh\nexit 99\n");
    fs.writeFileSync(path.join(dir, `${name}.ps1`), "exit 99\n");
  } else {
    const bin = path.join(dir, name);
    fs.writeFileSync(bin, `#!${process.execPath}\nrequire(${JSON.stringify(script)});\n`);
    fs.chmodSync(bin, 0o755);
  }
}

/** An environment with only the stub folder on PATH and temporary homes. */
function stubEnv(bin) {
  const home = tmp("jgates-cli-home-");
  const env = { PATH: bin, Path: bin, PATHEXT: ".COM;.EXE;.BAT;.CMD", HOME: home, USERPROFILE: home, JGATES_HOME: path.join(home, "jgates-data"), CODEX_HOME: path.join(home, ".codex"), CLAUDE_CONFIG_DIR: path.join(home, ".claude"), XDG_CONFIG_HOME: path.join(home, ".config") };
  if (WIN) {
    for (const k of ["SYSTEMROOT", "SystemRoot", "ComSpec", "TEMP", "TMP", "WINDIR"]) if (process.env[k]) env[k] = process.env[k];
    // taskkill lives in System32.
    env.PATH = env.Path = `${bin};${path.join(process.env.SYSTEMROOT ?? "C:\\Windows", "System32")}`;
  }
  return { env, home };
}

const CLAUDE_OK = { stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "someone@example.com", orgId: "x" }, null, 2), code: 0 };

test("installed, missing and hanging CLIs: path, version, login state, all bounded in time", async () => {
  const { cliProvidersStatus, clearCliStatusCache } = await mod("core/providers/cli-status.js");
  clearCliStatusCache();
  const bin = tmp("jgates-cli-bin-");
  stubCli(bin, "claude", { "--version": { stdout: "2.1.321 (Claude Code)\n" }, "auth status": CLAUDE_OK, "--help": { stdout: "Options:\n  --effort <level>    Effort level\n                      (low, medium, high, xhigh, max)\n  --print   Print\n" } });
  stubCli(bin, "codex", { "--version": { stdout: "codex-cli 0.167.0\n" }, "login status": { stderr: "Not logged in\n", code: 1 }, "debug models": { stdout: JSON.stringify({ models: [{ slug: "gpt-listed", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] }, { slug: "gpt-hidden", visibility: "hide", supported_reasoning_levels: [{ effort: "max" }] }] }) } });
  stubCli(bin, "opencode", { "--version": { stdout: "v2.2.5\n" }, "auth list --standalone": "hang", "api model.list --standalone": { stdout: JSON.stringify({ data: [
    { id: "gpt-x", providerID: "openai", enabled: true, variants: [{ id: "high" }, { id: "custom-fast" }] },
    { id: "~anthropic/claude-latest", providerID: "openrouter", enabled: true, variants: [] },
    { id: "unavailable", providerID: "openrouter", enabled: false, variants: [{ id: "low" }] },
  ] }) } });
  const { env, home } = stubEnv(bin);
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(home, ".codex", "config.toml"), '# my config\nmodel = "gpt-configured"\n\n[profiles.other]\nmodel = "not-this"\n');

  const started = Date.now();
  const report = await cliProvidersStatus({ env, timeoutMs: 2_500, modelsTimeoutMs: 5_000 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 12_000, `bounded in time even with a hanging CLI (${elapsed} ms)`);
  const by = Object.fromEntries(report.providers.map((p) => [p.id, p]));
  assert.deepEqual(Object.keys(by).sort(), ["antigravity-cli", "claude-code", "codex-cli", "opencode"]);

  // claude: installed with its path and version, logged in (method only; the email never comes back).
  assert.equal(by["claude-code"].installed, true);
  assert.ok(by["claude-code"].path.startsWith(bin), by["claude-code"].path);
  if (WIN) assert.match(by["claude-code"].path, /claude\.cmd$/i, "the .cmd shim, not the extensionless script nor the .ps1");
  assert.equal(by["claude-code"].version, "2.1.321");
  assert.deepEqual(by["claude-code"].login, { state: "logged-in", reason: "STATUS_COMMAND", method: "claude.ai", checkedWith: "claude auth status" });
  assert.doesNotMatch(JSON.stringify(report), /someone@example\.com/);
  assert.deepEqual(by["claude-code"].models.list.slice(0, 3), ["sonnet", "opus", "haiku"]);
  assert.equal(by["claude-code"].models.source, "suggested");
  assert.deepEqual(by["claude-code"].models.cliEfforts, ["low", "medium", "high", "xhigh", "max"]);

  // codex: not logged in (stderr, exit 1); models from `codex debug models` plus the model of its config.toml, first.
  assert.equal(by["codex-cli"].version, "0.167.0");
  assert.equal(by["codex-cli"].login.state, "not-logged-in");
  // The login is the one of the JGates Codex home (its own CODEX_HOME), not of the person's ~/.codex.
  const { jgatesCodexHome, jgatesCodexLoginCommand } = await mod("core/providers/codex-home.js");
  assert.deepEqual(by["codex-cli"].loginCommand, { command: "codex", args: ["login"], display: jgatesCodexLoginCommand(jgatesCodexHome({ env }), process.platform) });
  assert.match(by["codex-cli"].loginCommand.display, /CODEX_HOME.*jgates-data.*agent-cli.*codex.*codex login$/);
  // The model the person set in their own ~/.codex/config.toml is still offered first.
  assert.deepEqual(by["codex-cli"].models.list, ["gpt-configured", "gpt-listed"]);
  assert.equal(by["codex-cli"].models.configured, "gpt-configured");
  assert.equal(by["codex-cli"].models.configuredIn, path.join(home, ".codex", "config.toml"));
  assert.equal(by["codex-cli"].models.suggestedDefault, "gpt-configured");
  assert.deepEqual(by["codex-cli"].models.reasoningEfforts, { "gpt-listed": ["low", "high"] });

  // opencode: its status command hangs: unknown with TIMEOUT; its models come from `opencode models`.
  assert.deepEqual([by.opencode.login.state, by.opencode.login.reason], ["unknown", "TIMEOUT"]);
  assert.deepEqual(by.opencode.models.list, ["openai/gpt-x", "openrouter/~anthropic/claude-latest"]);
  assert.equal(by.opencode.models.source, "cli");
  assert.equal(by.opencode.models.suggestedDefault, null);
  assert.deepEqual(by.opencode.models.variants, { "openai/gpt-x": ["high", "custom-fast"], "openrouter/~anthropic/claude-latest": [] });

  // antigravity: missing. Its install command is Google's own script, one per shell.
  assert.deepEqual([by["antigravity-cli"].installed, by["antigravity-cli"].path, by["antigravity-cli"].login.reason, by["antigravity-cli"].models], [false, null, "NOT_INSTALLED", null]);
  assert.equal(by["antigravity-cli"].install, WIN ? "irm https://antigravity.google/cli/install.ps1 | iex" : "curl -fsSL https://antigravity.google/cli/install.sh | bash");
  assert.deepEqual(by["antigravity-cli"].loginCommand, { command: "agy", args: ["login"], display: "agy login" });
});

test("Antigravity CLI: the login state from its own status command (never the account), exactly the models it lists, and a home of its own for every command", async () => {
  const { cliProvidersStatus, clearCliStatusCache } = await mod("core/providers/cli-status.js");
  const { jgatesAntigravityHome } = await mod("core/providers/antigravity-home.js");
  clearCliStatusCache();
  const bin = tmp("jgates-cli-agy-");
  const homes = path.join(bin, "homes.log");
  const printed = ["gemini-4-neon-high\tGemini 4 Neon (High)", "gemini-4-carbon-low\tGemini 4 Carbon (Low)", "gemini-pro-orchestrator\tOrchestrator (Carbon)", "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)"];
  stubCli(bin, "agy", { "--version": { stdout: "1.5.28\n" }, "login --status": { stdout: "Signed in as someone@example.com (Google OAuth).\n" }, models: { stderr: "Fetching available models...\n", stdout: `${printed.join("\n")}\n` } }, undefined, homes);
  const { env, home } = stubEnv(bin);
  // A model named in the person's own Antigravity settings is not offered: the list is the CLI's, nothing else.
  fs.mkdirSync(path.join(home, ".gemini", "antigravity-cli"), { recursive: true });
  fs.writeFileSync(path.join(home, ".gemini", "antigravity-cli", "settings.json"), JSON.stringify({ model: "a-model-from-a-file" }));

  const { providers: [agy] } = await cliProvidersStatus({ only: ["antigravity-cli"], env });
  assert.deepEqual([agy.id, agy.name, agy.command, agy.installed, agy.version], ["antigravity-cli", "Antigravity CLI", "agy", true, "1.5.28"]);
  assert.deepEqual(agy.login, { state: "logged-in", reason: "STATUS_COMMAND", method: "Google OAuth", checkedWith: "agy login --status" });
  assert.doesNotMatch(JSON.stringify(agy), /someone@example\.com/, "the account the status line names never comes back");
  assert.deepEqual(agy.loginCommand, { command: "agy", args: ["login"], display: "agy login" });
  // Exactly what `agy models` printed, in its order; the effort is part of each name, so no effort list comes with it.
  assert.deepEqual(agy.models.list, ["gemini-4-neon-high", "gemini-4-carbon-low", "gemini-pro-orchestrator", "claude-sonnet-5-5-medium"]);
  assert.deepEqual([agy.models.source, agy.models.configured, agy.models.configuredIn, agy.models.suggestedDefault, agy.models.problem, agy.models.truncated], ["cli", null, null, "gemini-4-neon-high", null, false]);
  assert.deepEqual([agy.models.reasoningEfforts, agy.models.cliEfforts, agy.models.variants], [undefined, undefined, undefined]);
  // Every command ran with the JGates Antigravity home as its home, never the person's (whose rules agy would load).
  const expected = jgatesAntigravityHome({ env });
  const started = fs.readFileSync(homes, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(started.map((s) => s.key).sort(), ["--version", "login --status", "models"]);
  for (const s of started) assert.deepEqual([s.USERPROFILE, s.HOME], [expected, expected], s.key);
  assert.notEqual(expected, home);
  assert.match(expected, /jgates-data.agent-cli.antigravity-home$/);

  // Not signed in: the state says so, and a listing that fails offers no model (never a guessed one).
  const out = tmp("jgates-cli-agy-out-");
  stubCli(out, "agy", { "--version": { stdout: "1.5.28\n" }, "login --status": { stderr: "Not signed in. Run agy login to sign in.\n", code: 1 }, models: { stderr: "Error: authentication required\n", code: 1 } });
  const { providers: [signedOut] } = await cliProvidersStatus({ only: ["antigravity-cli"], env: stubEnv(out).env });
  assert.deepEqual([signedOut.login.state, signedOut.login.reason, signedOut.login.method], ["not-logged-in", "STATUS_COMMAND", null]);
  assert.deepEqual([signedOut.models.list, signedOut.models.source, signedOut.models.suggestedDefault, signedOut.models.problem], [[], "none", null, "COMMAND_FAILED"]);
});

test("login parsing: claude JSON and text, codex text, opencode lists, antigravity by its exit code and text", async () => {
  const m = await mod("core/providers/cli-status.js");
  const r = (stdout, extra = {}) => ({ code: 0, stdout, stderr: "", timedOut: false, error: null, ...extra });
  assert.equal(m.parseClaudeStatus(r('{"loggedIn": false}', { code: 1 })).state, "not-logged-in");
  assert.deepEqual(m.parseClaudeStatus(r(CLAUDE_OK.stdout)), { state: "logged-in", reason: "STATUS_COMMAND", method: "claude.ai" });
  assert.equal(m.parseClaudeStatus(r("Not logged in. Run claude auth login.", { code: 1 })).state, "not-logged-in");
  assert.equal(m.parseClaudeStatus(r("", { timedOut: true, code: null })).reason, "TIMEOUT");
  assert.deepEqual(m.parseCodexStatus(r("", { stderr: "Logged in using ChatGPT\n" })), { state: "logged-in", reason: "STATUS_COMMAND", method: "ChatGPT" });
  assert.equal(m.parseCodexStatus(r("Logged in using an API key - sk-proj-***abc")).method, null, "a label with odd characters is dropped");
  assert.equal(m.parseCodexStatus(r("\u001b[31mNot logged in\u001b[0m", { code: 1 })).state, "not-logged-in");
  assert.deepEqual(m.parseCodexStatus(r("something else")), { state: "unknown", reason: "UNRECOGNIZED_OUTPUT", method: null });
  assert.equal(m.parseCodexStatus(r("", { error: "spawn ENOENT", code: null })).reason, "COMMAND_FAILED");
  const listed = "\u250c  Credentials ~/.local/share/opencode/auth.json\n\u2502\n\u25cf  Anthropic oauth\n\u2502\n\u2514  1 credentials\n";
  assert.equal(m.parseOpencodeStatus(r(listed)).state, "logged-in");
  assert.equal(m.parseOpencodeStatus(r("OpenAI            OpenAI                      stored\n")).state, "logged-in");
  assert.equal(m.parseOpencodeStatus(r("\u250c  Credentials ~/x/auth.json\n\u2502\n\u2514  0 credentials\n")).state, "not-logged-in");
  // OpenCode 2: one line per login, or this sentence (exit code 0) when there is none.
  assert.deepEqual(m.parseOpencodeStatus(r("OpenCode Go       OpenCode Go                 stored\nOpenRouter        API key                     stored\n")), { state: "logged-in", reason: "STATUS_COMMAND", method: null });
  assert.deepEqual(m.parseOpencodeStatus(r("No authenticated integrations\n")), { state: "not-logged-in", reason: "STATUS_COMMAND", method: null });
  assert.equal(m.parseVersion("opencode v2.2.5"), "2.2.5");
  assert.equal(m.codexConfigModel('model_provider = "x"\nmodel = \'gpt-a\' # mine\n'), "gpt-a");
  assert.equal(m.codexConfigModel('[profiles.x]\nmodel = "gpt-b"\n'), null, "only the top-level model");
  assert.deepEqual(m.parseCodexModels("not json"), null);

  // antigravity: `agy login --status` exits with 0 when signed in and 1 otherwise. The line names the account: only
  // the state and the method are kept. A usage error (a version without the option) says nothing about the login.
  assert.deepEqual(m.parseAntigravityStatus(r("Signed in as someone@example.com (Google OAuth).\n")), { state: "logged-in", reason: "STATUS_COMMAND", method: "Google OAuth" });
  assert.equal(m.parseAntigravityStatus(r("Signed in as someone@example.com.\n")).method, null, "an account is never taken for the method");
  assert.deepEqual(m.parseAntigravityStatus(r("", { stderr: "Not signed in. Run agy login to sign in.\n", code: 1 })), { state: "not-logged-in", reason: "STATUS_COMMAND", method: null });
  assert.equal(m.parseAntigravityStatus(r("", { code: 1 })).state, "not-logged-in", "the documented exit code alone");
  assert.equal(m.parseAntigravityStatus(r("Not signed in.\n")).state, "not-logged-in", "the text wins over an exit code 0");
  assert.deepEqual(m.parseAntigravityStatus(r("", { stderr: "flag provided but not defined: -status\nUsage of agy:\n", code: 1 })), { state: "unknown", reason: "COMMAND_FAILED", method: null });
  assert.deepEqual(m.parseAntigravityStatus(r("something else")), { state: "unknown", reason: "UNRECOGNIZED_OUTPUT", method: null });
  assert.equal(m.parseAntigravityStatus(r("", { timedOut: true, code: null })).reason, "TIMEOUT");
  // `agy models`: only the lines that are a model (<name><TAB><title>), in the order printed.
  assert.deepEqual(m.parseAntigravityModels("Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\r\nDone\n\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\nnot a model\twith a tab\n"), ["gemini-4-neon-high", "claude-opus-5-5-low"]);
  assert.deepEqual(m.parseAntigravityModels("Error: authentication required\n"), []);
  // No file adds a model: the person's own settings are not read for it.
  const home = tmp("jgates-agy-own-home-");
  fs.mkdirSync(path.join(home, ".gemini", "antigravity-cli"), { recursive: true });
  fs.writeFileSync(path.join(home, ".gemini", "antigravity-cli", "settings.json"), JSON.stringify({ model: "from-a-file" }));
  assert.equal(m.configuredModel("antigravity-cli", { HOME: home, USERPROFILE: home }), null);
});

test("OpenCode: the login state and the models come from the environment of a review, never from the person's own OpenCode setup", async () => {
  const { cliProvidersStatus, clearCliStatusCache, configuredModel } = await mod("core/providers/cli-status.js");
  const { jgatesOpencodeConfigDir } = await mod("core/providers/opencode-home.js");
  clearCliStatusCache();
  const bin = tmp("jgates-cli-opencode-env-");
  const started = path.join(bin, "started.log");
  const catalog = { data: [{ id: "model-a", providerID: "stub", enabled: true, variants: [{ id: "low" }, { id: "high" }] }, { id: "model-b", providerID: "stub", enabled: true, variants: [] }] };
  stubCli(bin, "opencode", { "--version": { stdout: "opencode v2.3.0\n" }, "auth list --standalone": { stdout: "Stub Provider     Stub login                  stored\n" }, "api model.list --standalone": { stdout: JSON.stringify(catalog) } }, undefined, started);
  const { env, home } = stubEnv(bin);
  // The person's own OpenCode: a global configuration that names a model of a provider only that file defines,
  // variables that name a configuration folder, a configuration file and an inline configuration, a provider key that
  // exists only as a variable, and a PWD.
  const own = path.join(home, ".config", "opencode");
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, "opencode.json"), JSON.stringify({ model: "private/from-a-file", instructions: ["rules.md"] }));
  const person = { ...env, OPENCODE_CONFIG_DIR: own, OPENCODE_CONFIG: path.join(own, "opencode.json"), OPENCODE_CONFIG_CONTENT: '{"instructions":["rules.md"]}', OPENROUTER_API_KEY: "a-key-of-the-person", PWD: home };

  const { providers: [opencode] } = await cliProvidersStatus({ only: ["opencode"], env: person });
  assert.deepEqual([opencode.installed, opencode.version, opencode.install], [true, "2.3.0", "npm install -g @opencode/cli"]);
  assert.deepEqual(opencode.login, { state: "logged-in", reason: "STATUS_COMMAND", method: null, checkedWith: "opencode auth list --standalone" });
  assert.deepEqual(opencode.loginCommand, { command: "opencode", args: ["auth", "login"], display: "opencode auth login" });
  // Exactly the models the CLI lists in that environment: the model the person's own file names is not offered (a
  // review does not load that file, so it could not use a provider only that file defines).
  assert.deepEqual(opencode.models.list, ["stub/model-a", "stub/model-b"]);
  assert.deepEqual([opencode.models.source, opencode.models.configured, opencode.models.configuredIn, opencode.models.suggestedDefault, opencode.models.problem], ["cli", null, null, null, null]);
  assert.deepEqual(opencode.models.variants, { "stub/model-a": ["low", "high"], "stub/model-b": [] });
  assert.equal(configuredModel("opencode", person), null);
  // Every command ran with the OpenCode configuration folder of JGates, without the configuration of the project or of
  // Claude Code, and with none of the person's OpenCode variables, keys or PWD.
  const dir = jgatesOpencodeConfigDir({ env: person });
  assert.match(dir, /jgates-data.agent-cli.opencode-config$/);
  const runs = fs.readFileSync(started, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(runs.map((s) => s.key).sort(), ["--version", "api model.list --standalone", "auth list --standalone"]);
  for (const s of runs) {
    assert.deepEqual(s.opencode, [dir, "1", "1"], s.key);
    assert.deepEqual(s.names.filter((name) => /^OPENCODE_/i.test(name)).sort(), ["OPENCODE_CONFIG_DIR", "OPENCODE_DISABLE_CLAUDE_CODE", "OPENCODE_DISABLE_PROJECT_CONFIG"], s.key);
    for (const name of ["OPENROUTER_API_KEY", "PWD", "XDG_CONFIG_HOME", "JGATES_HOME", "CODEX_HOME"]) assert.ok(!s.names.includes(name), `${s.key}: ${name}`);
  }
  assert.deepEqual(fs.readdirSync(dir), [], "JGates puts nothing in its OpenCode folder");
  assert.deepEqual(fs.readdirSync(own), ["opencode.json"], "the person's own folder is not touched");

  // No login in OpenCode: the state says so.
  const out = tmp("jgates-cli-opencode-out-");
  stubCli(out, "opencode", { "--version": { stdout: "opencode v2.3.0\n" }, "auth list --standalone": { stdout: "No authenticated integrations\n" }, "api model.list --standalone": { stdout: JSON.stringify({ data: [] }) }, "models --standalone": { stdout: "" } });
  const { providers: [loggedOut] } = await cliProvidersStatus({ only: ["opencode"], env: stubEnv(out).env });
  assert.deepEqual([loggedOut.login.state, loggedOut.login.reason], ["not-logged-in", "STATUS_COMMAND"]);
  assert.deepEqual([loggedOut.models.list, loggedOut.models.source], [[], "none"]);
});

test("an npm shim that starts a native program (OpenCode 2) is started as that program, without a shell", async () => {
  const { npmShimBinary, npmShimTarget, spawnPlan } = await mod("core/providers/cli-status.js");
  const { agentCliStart } = await mod("core/semantic-executor/backends.js");
  const bin = tmp("jgates-cli-native-shim-");
  const program = path.join(bin, "node_modules", "@opencode", "cli", "bin", "opencode.exe");
  fs.mkdirSync(path.dirname(program), { recursive: true });
  fs.writeFileSync(program, "");
  // The shim npm writes for a package whose bin is a program, not a script.
  const shim = path.join(bin, "opencode.cmd");
  fs.writeFileSync(shim, ["@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", '"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe"   %*', ""].join("\r\n"));
  assert.equal(npmShimTarget(shim), null, "no script for node to run");
  assert.equal(npmShimBinary(shim), program);
  assert.deepEqual(spawnPlan(shim, ["auth", "list"], "win32"), { program, args: ["auth", "list"], verbatim: false });
  // A review starts the same program: a .cmd cannot be started without a shell, and a review never uses one.
  assert.equal(agentCliStart("opencode", { PATH: bin, Path: bin, PATHEXT: ".COM;.EXE;.BAT;.CMD" }, "win32"), program);
  // A shim that runs a script with a node.exe next to it is not one, nor a shim whose program is not there.
  const script = path.join(bin, "classic.cmd");
  fs.writeFileSync(path.join(bin, "node.exe"), "");
  fs.writeFileSync(script, ['@IF EXIST "%~dp0\\node.exe" (', '  "%~dp0\\node.exe"  "%~dp0\\node_modules\\pkg\\cli.js" %*', ") ELSE (", '  node  "%~dp0\\node_modules\\pkg\\cli.js" %*', ")", ""].join("\r\n"));
  assert.equal(npmShimBinary(script), null);
  const missing = path.join(bin, "missing.cmd");
  fs.writeFileSync(missing, '@ECHO off\r\n"%dp0%\\node_modules\\gone\\gone.exe"   %*\r\n');
  assert.equal(npmShimBinary(missing), null);
});

test("OpenCode 1 is reported with its version, and none of its own commands is run: only OpenCode 2 is driven", async () => {
  const { cliProvidersStatus } = await mod("core/providers/cli-status.js");
  const bin = tmp("jgates-cli-opencode-v1-");
  const started = path.join(bin, "started.log");
  const { env } = stubEnv(bin);
  // OpenCode 1 has no private server: it knows `auth list` and `models --verbose`, and refuses --standalone.
  stubCli(
    bin,
    "opencode",
    {
      "--version": { stdout: "1.19.6\n" },
      "auth list": { stdout: "1 credentials\n" },
      "models --verbose": { stdout: ["private/fast", JSON.stringify({ variants: { high: {} } }, null, 2)].join("\n") },
    },
    started,
  );
  const { providers: [opencode] } = await cliProvidersStatus({ only: ["opencode"], env });
  assert.deepEqual([opencode.installed, opencode.version], [true, "1.19.6"]);
  assert.deepEqual([opencode.login.state, opencode.login.reason], ["unknown", "COMMAND_FAILED"]);
  assert.deepEqual([opencode.models.list, opencode.models.source, opencode.models.problem], [[], "none", "COMMAND_FAILED"]);
  // Every command asked for a private server: the background service of the person is never reached.
  const commands = fs.readFileSync(started, "utf8").trim().split("\n").map((line) => line.replace(/^opencode /, ""));
  assert.deepEqual(commands.sort(), ["--version", "api model.list --standalone", "auth list --standalone", "models --standalone"]);
});

test("a status command never gets a user string: arguments are constants and an odd one is refused", async () => {
  const { spawnPlan } = await mod("core/providers/cli-status.js");
  assert.throws(() => spawnPlan("/usr/bin/codex", ["login", "status & calc"], "linux"));
  assert.throws(() => spawnPlan("C:\\x%PATH%\\codex.bat", ["login"], "win32"), /refused path/, "a .bat that is no npm shim goes through cmd.exe, and a path cmd.exe would expand is refused");
  const plain = spawnPlan("C:\\Tools\\codex.bat", ["login", "status"], "win32", { ComSpec: "C:\\Windows\\system32\\cmd.exe" });
  assert.deepEqual(plain, { program: "C:\\Windows\\system32\\cmd.exe", args: ["/d", "/s", "/c", '""C:\\Tools\\codex.bat" login status"'], verbatim: true });
});

test("the login terminal: one plan per platform, the CLI's own login command, a stubbed spawner", async () => {
  const { openLoginTerminal, terminalPlan, cliSpec } = await mod("core/providers/cli-status.js");
  const calls = [];
  const spawner = async (program, args, options) => {
    calls.push({ program, args, verbatim: options.verbatim });
  };
  const dataHome = tmp("jgates-term-home-");
  const win = await openLoginTerminal("codex-cli", { platform: "win32", env: { ComSpec: "C:\\Windows\\system32\\cmd.exe", JGATES_HOME: dataHome }, spawner });
  assert.deepEqual([win.opened, win.method], [true, "windows-start"]);
  assert.equal(win.command.display, `$env:CODEX_HOME = '${path.resolve(dataHome, "agent-cli", "codex")}'; codex login`);
  assert.deepEqual(calls[0], { program: "C:\\Windows\\system32\\cmd.exe", args: ["/d", "/c", "start", '"JGates - Codex CLI login"', "cmd.exe", "/k", "codex login"], verbatim: true });

  const mac = await openLoginTerminal("claude-code", { platform: "darwin", env: {}, spawner });
  assert.equal(mac.method, "macos-terminal");
  assert.equal(calls[1].program, "osascript");
  assert.match(calls[1].args[1], /do script "claude auth login"/);

  // Linux: the first terminal found on PATH; none: nothing is spawned and the command is returned to copy.
  const bin = tmp("jgates-term-bin-");
  const term = path.join(bin, "gnome-terminal");
  fs.writeFileSync(term, "#!/bin/sh\n");
  if (!WIN) fs.chmodSync(term, 0o755);
  if (!WIN) {
    const linux = await openLoginTerminal("opencode", { platform: "linux", env: { PATH: bin }, spawner });
    assert.deepEqual([linux.method, calls[2].program, calls[2].args], ["gnome-terminal", "gnome-terminal", ["--", "opencode", "auth", "login"]]);
  }
  const before = calls.length;
  const none = await openLoginTerminal("antigravity-cli", { platform: "linux", env: { PATH: tmp("jgates-empty-") }, spawner });
  assert.deepEqual([none.opened, none.reason, none.command.display], [false, "NO_TERMINAL", "agy login"]);
  assert.equal(calls.length, before);
  assert.equal(terminalPlan(cliSpec("antigravity-cli"), "linux", { PATH: "" }), null);

  // Antigravity keeps its login in the system keyring: `agy login` runs in the person's own environment (their home,
  // as they would type it), and no folder of JGates is created for it.
  const own = [];
  const agy = await openLoginTerminal("antigravity-cli", {
    platform: "win32",
    env: { ComSpec: "C:\\Windows\\system32\\cmd.exe", JGATES_HOME: dataHome, USERPROFILE: "C:\\Users\\someone" },
    spawner: async (program, args, options) => {
      own.push({ args, home: options.env.USERPROFILE });
    },
  });
  assert.deepEqual([agy.opened, agy.method, agy.command.display], [true, "windows-start", "agy login"]);
  assert.deepEqual(own, [{ args: ["/d", "/c", "start", '"JGates - Antigravity CLI login"', "cmd.exe", "/k", "agy login"], home: "C:\\Users\\someone" }]);
  assert.equal(fs.existsSync(path.join(dataHome, "agent-cli", "antigravity-home")), false);

  // OpenCode keeps its login in its own data folder, which a review shares with the person: `opencode auth login` runs
  // in the person's own environment too, not in the reduced one of a review.
  const mine = [];
  const oc = await openLoginTerminal("opencode", {
    platform: "win32",
    env: { ComSpec: "C:\\Windows\\system32\\cmd.exe", JGATES_HOME: dataHome, USERPROFILE: "C:\\Users\\someone", OPENROUTER_API_KEY: "a-key-of-the-person" },
    spawner: async (program, args, options) => {
      mine.push({ args, env: options.env });
    },
  });
  assert.deepEqual([oc.opened, oc.method, oc.command.display], [true, "windows-start", "opencode auth login"]);
  assert.deepEqual(mine[0].args, ["/d", "/c", "start", '"JGates - OpenCode login"', "cmd.exe", "/k", "opencode auth login"]);
  assert.deepEqual(mine[0].env, { ComSpec: "C:\\Windows\\system32\\cmd.exe", JGATES_HOME: dataHome, USERPROFILE: "C:\\Users\\someone", OPENROUTER_API_KEY: "a-key-of-the-person" });
  assert.equal(fs.existsSync(path.join(dataHome, "agent-cli", "opencode-config")), false);

  const failing = await openLoginTerminal("codex-cli", { platform: "win32", env: { JGATES_HOME: dataHome }, spawner: async () => { throw new Error("ENOENT"); } });
  assert.deepEqual([failing.opened, failing.reason], [false, "SPAWN_FAILED"]);
});

test("the routes: GET /api/providers/cli-status and POST /api/providers/:name/login (stubbed CLIs and spawner)", async () => {
  const { routes } = await mod("server/routes/providers.js");
  const { setTerminalSpawner, clearCliStatusCache } = await mod("core/providers/cli-status.js");
  const status = routes.find((r) => r.method === "GET" && r.path === "/api/providers/cli-status");
  const login = routes.find((r) => r.method === "POST" && r.path === "/api/providers/:name/login");
  assert.ok(status.timeoutMs >= 20_000, "the handler limit covers a model listing");
  const bin = tmp("jgates-cli-route-");
  const server = { projectDir: bin, policyMode: false, log() {} };
  stubCli(bin, "codex", { "--version": { stdout: "codex-cli 0.167.0\n" }, "login status": { stdout: "Logged in using ChatGPT\n" }, "debug models": { stdout: '{"models":[]}' } });
  const { env } = stubEnv(bin);
  const saved = { PATH: process.env.PATH, Path: process.env.Path, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, JGATES_HOME: process.env.JGATES_HOME, CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    setTerminalSpawner(null);
  };
  try {
    for (const k of Object.keys(saved)) process.env[k] = env[k];
    clearCliStatusCache();
    const answer = await status.handler({ query: { only: "codex-cli" }, server });
    assert.equal(answer.status, 200);
    assert.equal(answer.json.providers.length, 1);
    const codex = answer.json.providers[0];
    assert.deepEqual([codex.id, codex.installed, codex.version, codex.login.state, codex.login.method], ["codex-cli", true, "0.167.0", "logged-in", "ChatGPT"]);
    assert.equal(codex.models.problem, "UNRECOGNIZED_OUTPUT", "an empty listing is reported, not hidden");
    const fast = await status.handler({ query: { models: "0" }, server });
    assert.ok(fast.json.providers.every((p) => p.models === null));

    const calls = [];
    setTerminalSpawner(async (program, args) => {
      calls.push([program, ...args].join(" "));
    });
    const opened = await login.handler({ params: { name: "codex-cli" }, server });
    assert.deepEqual([opened.status, opened.json.opened], [200, true]);
    assert.match(opened.json.command.display, /CODEX_HOME.*jgates-data.*codex login$/);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /codex login/);
    await assert.rejects(login.handler({ params: { name: "claude-code" }, server }), (e) => e.code === "CLI_NOT_INSTALLED" && e.status === 409);
    await assert.rejects(login.handler({ params: { name: "openai" }, server }), (e) => e.code === "NOT_A_CLI_PROVIDER" && e.status === 404);
    process.env.JGATES_POLICY_DIR = tmp("jgates-policy-");
    await assert.rejects(login.handler({ params: { name: "codex-cli" }, server }), (e) => e.code === "GOVERNED_LOCKED");
    assert.equal(calls.length, 1, "nothing spawned when refused");
  } finally {
    delete process.env.JGATES_POLICY_DIR;
    restore();
  }
});

test("saving the project's provider patches jgates.yml > extensions.semantic-gate, keeps comments, honors the revision and the governed lock", async () => {
  const { routes } = await mod("server/routes/semantic.js");
  const { buildSemanticPlan } = await mod("core/semantic/plan.js");
  const view = routes.find((r) => r.method === "GET" && r.path === "/api/semantic");
  const save = routes.find((r) => r.method === "PUT" && r.path === "/api/config/semantic/provider");
  const dir = tmp("jgates-semantic-provider-");
  const file = path.join(dir, "jgates.yml");
  const original = "# Configuração do projeto: não apague este comentário.\nschemaVersion: 1\nselection:\n  profile: minimal # inline comment\n";
  fs.writeFileSync(file, original);
  const server = { projectDir: dir, log() {} };
  const home = tmp("jgates-semantic-home-");
  const env = { ...process.env, JGATES_HOME: home };

  const before = buildSemanticPlan({ workspacePath: dir, env, home });
  assert.ok(before.blockers.some((b) => b.code === "SEMANTIC_NOT_CONFIGURED"));

  const revision = (await view.handler({ server })).json.form.revision;
  await assert.rejects(async () => save.handler({ server, body: { expectedRevision: "0".repeat(64), provider: "codex-cli", model: "gpt-6.1-terra" } }), (e) => e.code === "REVISION_CONFLICT");
  await assert.rejects(async () => save.handler({ server, body: { expectedRevision: revision, provider: "no-such-provider", model: null } }), (e) => e.code === "UNKNOWN_PROVIDER");
  assert.equal(fs.readFileSync(file, "utf8"), original, "nothing written by a refused save");

  const saved = await save.handler({ server, body: { expectedRevision: revision, provider: "codex-cli", model: "gpt-6.1-terra" } });
  assert.equal(saved.json.save.status, "saved");
  assert.deepEqual(saved.json.save.changes.sort(), ["model", "provider"]);
  const text = fs.readFileSync(file, "utf8");
  assert.ok(text.startsWith("# Configuração do projeto: não apague este comentário.\n"), text);
  assert.match(text, /profile: minimal # inline comment/);
  assert.match(text, /extensions:\n\s+semantic-gate:\n\s+provider: codex-cli\n\s+model: gpt-6.1-terra/);
  assert.equal(saved.json.semantic.state, "configured");
  assert.equal(saved.json.semantic.provider, "codex-cli");
  const after = buildSemanticPlan({ workspacePath: dir, env, home });
  assert.ok(!after.blockers.some((b) => b.code === "SEMANTIC_NOT_CONFIGURED"), JSON.stringify(after.blockers));

  const tuned = await save.handler({ server, body: { expectedRevision: saved.json.semantic.form.revision, provider: "codex-cli", model: "gpt-6.1-terra", reasoningEffort: "high" } });
  assert.equal(tuned.json.semantic.reasoningEffort, "high");
  assert.match(fs.readFileSync(file, "utf8"), /reasoningEffort: high/);
  const bumped = await save.handler({ server, body: { expectedRevision: tuned.json.semantic.form.revision, provider: "codex-cli", model: "gpt-6.2-sol" } });
  assert.equal(bumped.json.semantic.reasoningEffort, null);
  await assert.rejects(async () => save.handler({
    server, body: { expectedRevision: bumped.json.semantic.form.revision, provider: "codex-cli", model: "gpt-6.2-sol", variant: "custom-fast" },
  }), (e) => e.code === "FORM_VALUE_INVALID");

  // Resolve the alias and clear the model while leaving the AI review off.
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("    provider: codex-cli\n", "    enabled: false\n    provider: codex-cli\n"));
  const rev2 = (await view.handler({ server })).json.form.revision;
  const second = await save.handler({ server, body: { expectedRevision: rev2, provider: "claude", model: null } });
  const text2 = fs.readFileSync(file, "utf8");
  assert.match(text2, /provider: anthropic/);
  assert.doesNotMatch(text2, /model:/);
  assert.match(text2, /enabled: false/);
  assert.equal(second.json.semantic.provider, "anthropic");
  assert.equal(second.json.semantic.enabled, false);

  const openCode = await save.handler({ server, body: {
    expectedRevision: second.json.semantic.form.revision, provider: "opencode", model: "my-provider/model", variant: "custom-fast", enable: true,
  } });
  assert.equal(openCode.json.semantic.state, "configured");
  assert.equal(openCode.json.semantic.enabled, true);
  assert.match(fs.readFileSync(file, "utf8"), /enabled: true/);
  assert.match(fs.readFileSync(file, "utf8"), /variant: custom-fast/);
  assert.equal((await view.handler({ server })).json.variant, "custom-fast");
  const defaults = await save.handler({ server, body: {
    expectedRevision: openCode.json.semantic.form.revision, provider: "opencode", model: "my-provider/model", variant: null,
  } });
  assert.equal(defaults.json.semantic.variant, null);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /variant:/);

  // The governed mode refuses the write.
  process.env.JGATES_POLICY_DIR = tmp("jgates-policy-");
  try {
    const rev3 = (await view.handler({ server })).json.form.revision;
    await assert.rejects(async () => save.handler({ server, body: { expectedRevision: rev3, provider: "opencode", model: null } }), (e) => e.code === "GOVERNED_LOCKED");
  } finally {
    delete process.env.JGATES_POLICY_DIR;
  }
});

// ---- the detection cache (DC1) ----------------------------------------------------------------------------------------

const STUB_VARS = ["PATH", "Path", "HOME", "USERPROFILE", "JGATES_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME"];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** How many stub processes of `name` ran (every line of the log is one start), optionally only for one argument line. */
const starts = (log, name, args) => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n") : []).filter((l) => (args === undefined ? l.startsWith(`${name} `) : l === `${name} ${args}`)).length;

test("the route answers from the detection cache: one start of the CLIs for two requests, refresh and only=<id> replace entries, the login drops one", async () => {
  const { routes } = await mod("server/routes/providers.js");
  const { setTerminalSpawner, clearCliStatusCache } = await mod("core/providers/cli-status.js");
  const status = routes.find((r) => r.method === "GET" && r.path === "/api/providers/cli-status");
  const login = routes.find((r) => r.method === "POST" && r.path === "/api/providers/:name/login");
  const bin = tmp("jgates-cli-cache-");
  const server = { projectDir: bin, policyMode: false, log() {} };
  const detect = (query = {}) => status.handler({ query, server });
  const log = path.join(bin, "starts.log");
  stubCli(bin, "claude", { "--version": { stdout: "2.1.321 (Claude Code)\n" }, "auth status": CLAUDE_OK }, log);
  stubCli(bin, "codex", { "--version": { stdout: "codex-cli 0.167.0\n" }, "login status": { stdout: "Logged in using ChatGPT\n" }, "debug models": { stdout: JSON.stringify({ models: [{ slug: "gpt-listed", visibility: "list" }] }) } }, log);
  const { env } = stubEnv(bin);
  const saved = Object.fromEntries(STUB_VARS.map((k) => [k, process.env[k]]));
  try {
    for (const k of STUB_VARS) process.env[k] = env[k];
    clearCliStatusCache();
    const by = (answer) => Object.fromEntries(answer.json.providers.map((p) => [p.id, p]));

    const first = await detect();
    const afterFirst = starts(log, "claude") + starts(log, "codex");
    assert.ok(afterFirst >= 5, "the first request started the stubs: version and status of both, the model listing of codex");
    assert.equal(starts(log, "codex", "debug models"), 1, "the model listing is part of the same detection");
    const firstBy = by(first);
    for (const id of ["claude-code", "codex-cli", "opencode", "antigravity-cli"]) assert.match(firstBy[id].checkedAt, /^\d{4}-\d\d-\d\dT/, `${id} carries its checkedAt`);
    assert.deepEqual(firstBy["codex-cli"].models.list, ["gpt-listed"]);

    // A second request, whole or with the models: no process at all, the same checkedAt, the same models.
    const second = await detect();
    assert.equal(starts(log, "claude") + starts(log, "codex"), afterFirst, "the second request starts no CLI");
    assert.deepEqual(second.json.providers, first.json.providers);
    const fast = await detect({ models: "0" });
    assert.ok(fast.json.providers.every((p) => p.models === null), "models=0 leaves the listings out of a cached answer");
    assert.equal(fast.json.providers.find((p) => p.id === "codex-cli").checkedAt, firstBy["codex-cli"].checkedAt);
    assert.equal(starts(log, "codex", "debug models"), 1, "the model list did not run again (no 60-second cache of its own)");

    // refresh=1 detects all of them again and replaces the entries.
    await sleep(15);
    const refreshed = await detect({ refresh: "1" });
    assert.equal(starts(log, "claude") + starts(log, "codex"), afterFirst * 2, "refresh=1 starts every CLI again");
    assert.notEqual(by(refreshed)["codex-cli"].checkedAt, firstBy["codex-cli"].checkedAt);
    const again = await detect();
    assert.deepEqual(again.json.providers, refreshed.json.providers, "the refreshed entries are what the cache holds now");

    // only=<id>&refresh=1 replaces one entry and leaves the others.
    await sleep(15);
    const total = starts(log, "claude") + starts(log, "codex");
    const claudeRuns = starts(log, "claude");
    const one = await detect({ only: "codex-cli", refresh: "1" });
    assert.equal(one.json.providers.length, 1);
    assert.equal(starts(log, "claude"), claudeRuns, "claude is untouched");
    assert.equal(starts(log, "claude") + starts(log, "codex"), total + 3, "only codex ran again: version, status, model listing");
    const all = by(await detect());
    assert.equal(all["claude-code"].checkedAt, by(refreshed)["claude-code"].checkedAt, "the other entries were left alone");
    assert.equal(all["codex-cli"].checkedAt, one.json.providers[0].checkedAt);
    assert.notEqual(all["codex-cli"].checkedAt, by(refreshed)["codex-cli"].checkedAt);

    // The login route drops that CLI's entry: the next request detects only that CLI again.
    setTerminalSpawner(async () => {});
    const claudeBefore = starts(log, "claude");
    const codexBefore = starts(log, "codex");
    const loginAnswer = await login.handler({ params: { name: "codex-cli" }, server });
    assert.equal(loginAnswer.json.opened, true);
    await sleep(15);
    const afterLogin = by(await detect());
    assert.equal(starts(log, "claude"), claudeBefore, "claude's entry stayed");
    assert.equal(starts(log, "codex"), codexBefore + 3, "codex was detected again after its login terminal opened");
    assert.notEqual(afterLogin["codex-cli"].checkedAt, all["codex-cli"].checkedAt);
    assert.equal(afterLogin["claude-code"].checkedAt, all["claude-code"].checkedAt);

    const beforeOtherWorkspace = starts(log, "codex");
    const otherWorkspace = { ...server, projectDir: tmp("jgates-other-workspace-") };
    await status.handler({ query: { only: "codex-cli" }, server: otherWorkspace });
    assert.equal(starts(log, "codex"), beforeOtherWorkspace + 3, "each workspace has its own model catalog");
  } finally {
    setTerminalSpawner(null);
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

test("a detection that hangs or fails is never cached, and two requests at once start the CLIs once", async () => {
  const { cachedCliProvidersStatus, clearCliStatusCache } = await mod("core/providers/cli-status.js");
  clearCliStatusCache();
  const bin = tmp("jgates-cli-nocache-");
  const log = path.join(bin, "starts.log");
  // claude: its status command hangs (TIMEOUT). codex: its model listing fails (COMMAND_FAILED). opencode: answers fully.
  stubCli(bin, "claude", { "--version": { stdout: "2.1.321 (Claude Code)\n" }, "auth status": "hang" }, log);
  stubCli(bin, "codex", { "--version": { stdout: "codex-cli 0.167.0\n" }, "login status": { stdout: "Logged in using ChatGPT\n" }, "debug models": { stderr: "boom\n", code: 3 } }, log);
  stubCli(bin, "opencode", { "--version": { stdout: "v2.2.5\n" }, "auth list --standalone": { stdout: "1 credentials\n" }, "models --standalone": { stdout: "openai/gpt-x\n" } }, log);
  const { env } = stubEnv(bin);
  const options = { env, timeoutMs: 1_500, modelsTimeoutMs: 5_000 };

  const first = await cachedCliProvidersStatus(options);
  const by = Object.fromEntries(first.providers.map((p) => [p.id, p]));
  assert.equal(by["claude-code"].login.reason, "TIMEOUT");
  assert.equal(by["codex-cli"].models.problem, "COMMAND_FAILED");
  const claudeRuns = starts(log, "claude");
  const codexRuns = starts(log, "codex");
  const opencodeRuns = starts(log, "opencode");
  await cachedCliProvidersStatus(options);
  assert.equal(starts(log, "claude"), claudeRuns * 2, "a CLI whose status hung is detected again");
  assert.equal(starts(log, "codex"), codexRuns * 2, "a CLI whose model listing failed is detected again");
  assert.equal(starts(log, "opencode"), opencodeRuns, "a CLI that answered stays cached");

  // Two requests at once on a cold cache share one detection.
  clearCliStatusCache();
  const before = starts(log, "opencode");
  const [a, b] = await Promise.all([cachedCliProvidersStatus({ ...options, only: ["opencode"] }), cachedCliProvidersStatus({ ...options, only: ["opencode"] })]);
  assert.equal(starts(log, "opencode"), before + opencodeRuns, "one detection, not two");
  assert.equal(a.providers[0].checkedAt, b.providers[0].checkedAt);
});

test("jgates providers detects live: cliProvidersStatus ignores the cache", async () => {
  const { cachedCliProvidersStatus, cliProvidersStatus, clearCliStatusCache } = await mod("core/providers/cli-status.js");
  clearCliStatusCache();
  const bin = tmp("jgates-cli-live-");
  const log = path.join(bin, "starts.log");
  stubCli(bin, "opencode", { "--version": { stdout: "v2.2.5\n" }, "auth list --standalone": { stdout: "1 credentials\n" }, "models --standalone": { stdout: "openai/gpt-x\n" } }, log);
  const { env } = stubEnv(bin);
  await cachedCliProvidersStatus({ env, only: ["opencode"] });
  const warm = starts(log, "opencode");
  await cliProvidersStatus({ env, only: ["opencode"], models: false });
  assert.ok(starts(log, "opencode") > warm, "the live detection started the CLI although the cache is warm");
});
