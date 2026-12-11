import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// A review whose provider is an agent CLI (claude-code, codex-cli, opencode, antigravity-cli) does not start when that
// CLI is not installed or not logged in as JGates runs it: the Semantic plan gets one blocker (SEMANTIC_AGENT_NOT_INSTALLED,
// SEMANTIC_AGENT_NOT_LOGGED_IN) naming the agent and its login command, so the preview, `jgates semantic plan`,
// `jgates semantic run` and the start of a queue refuse it as a whole, before any process of the review starts. An
// unknown state never blocks (the review's own check before its first stage stays the last guard), a fresh answer of
// the provider status is reused, and a plan of another provider starts no process. Every CLI here is a stub on a
// temporary PATH (the same stub as tests/providers-cli-status.test.js): no real CLI runs, no login happens.

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..");
const MAIN = path.join(here, "..", "dist", "cli", "main.js");
const WIN = process.platform === "win32";
const { load, setupWorkspace } = await import(pathToFileURL(path.join(ROOT, "tests", "v2", "fixtures", "semantic-executor", "helpers.mjs")).href);
const { buildSemanticPlan, semanticRunsDir } = await load("core/semantic/index.js");
const { cachedCliProvidersStatus, clearCliStatusCache, cliEnvOf, cliLoginForPlan, dropCliStatusEntry, PLAN_LOGIN_CHECK_ENV } = await load("core/providers/cli-status.js");
const { jgatesCodexHome, jgatesCodexLoginCommand } = await load("core/providers/codex-home.js");
const { workspaceId } = await load("core/ids/index.js");
const { getLocale, setLocale } = await load("i18n/index.js");

const cleanups = [];
test.after(() => {
  for (const fn of cleanups.reverse()) fn();
});

/** A stub CLI `name` in `dir` answering per argument line (`behaviour`), recording each start in `logFile`. */
function stubCli(dir, name, behaviour, logFile) {
  const script = path.join(dir, "node_modules", name, "cli.js");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(
    script,
    [
      `const table = ${JSON.stringify(behaviour)};`,
      `const key = process.argv.slice(2).join(" ");`,
      `require("node:fs").appendFileSync(${JSON.stringify(logFile)}, ${JSON.stringify(name)} + " " + key + "\\n");`,
      `const b = table[key];`,
      `if (b === "hang") { setInterval(() => {}, 1000); }`,
      `else if (!b) { process.stderr.write("unknown command " + key + "\\n"); process.exit(2); }`,
      `else { if (b.stdout) process.stdout.write(b.stdout); if (b.stderr) process.stderr.write(b.stderr); process.exitCode = b.code ?? 0; }`,
      "",
    ].join("\n"),
  );
  if (WIN) fs.writeFileSync(path.join(dir, `${name}.cmd`), `@ECHO off\r\nnode "%dp0%\\node_modules\\${name}\\cli.js" %*\r\n`);
  else {
    const bin = path.join(dir, name);
    fs.writeFileSync(bin, `#!${process.execPath}\nrequire(${JSON.stringify(script)});\n`);
    fs.chmodSync(bin, 0o755);
  }
}

/** The folder git runs from (the scope of a plan reads the repository), and nothing else of the machine's PATH. */
const GIT_DIR = (() => {
  const r = spawnSync(WIN ? "where" : "which", ["git"], { encoding: "utf8" });
  return path.dirname(r.stdout.split(/\r?\n/)[0].trim());
})();

const CODEX_OUT = { stderr: "Not logged in\n", code: 1 };
const CODEX_IN = { stdout: "Logged in using ChatGPT\n", code: 0 };

/**
 * A committed workspace whose provider is `provider`, with the stub CLIs of `stubs` ({ name: behaviour }) alone on PATH
 * (with git), the login check on, and a log of every stub start.
 */
function agentWorkspace(prefix, provider, stubs) {
  const ws = setupWorkspace(prefix, { "app.js": "exports.add = (a, b) => a + b;\n" }, { provider });
  cleanups.push(ws.cleanup);
  const bin = path.join(ws.root, "bin");
  fs.mkdirSync(bin);
  const log = path.join(ws.root, "cli-starts.log");
  for (const [name, behaviour] of Object.entries(stubs)) stubCli(bin, name, behaviour, log);
  const PATH = [bin, GIT_DIR, ...(WIN ? [path.join(process.env.SYSTEMROOT ?? "C:\\Windows", "System32")] : [])].join(path.delimiter);
  const env = { ...ws.env, PATH, Path: PATH };
  delete env[PLAN_LOGIN_CHECK_ENV];
  const starts = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
  return { ...ws, env, bin, starts };
}

const plan = (ws, more = {}) => buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, ...more });
const agentBlockers = (p) => p.blockers.filter((b) => b.code.startsWith("SEMANTIC_AGENT_"));

function inLocale(locale, fn) {
  const before = getLocale();
  setLocale(locale);
  try {
    return fn();
  } finally {
    setLocale(before);
  }
}

test("codex-cli not logged in for JGates: the plan is blocked once for the whole queue, naming the agent and the login command, in English and pt-BR", () => {
  clearCliStatusCache();
  const ws = agentWorkspace("jg-agent-login-out", "codex-cli", { codex: { "login status": CODEX_OUT } });
  const command = jgatesCodexLoginCommand(jgatesCodexHome({ env: ws.env }));
  const en = inLocale("en", () => plan(ws, { methods: ["general-review", "security-audit"] }));
  assert.equal(en.ready, false);
  assert.deepEqual(agentBlockers(en).map((b) => b.code), ["SEMANTIC_AGENT_NOT_LOGGED_IN"], "one blocker, not one per method");
  const message = agentBlockers(en)[0].message;
  assert.match(message, /^Codex CLI is not logged in as JGates runs it/);
  assert.ok(message.includes(command), message);
  const provider = en.prerequisites.find((p) => p.id === "provider");
  assert.equal(provider.ok, false);
  assert.equal(provider.message, message);
  assert.deepEqual(ws.starts(), ["codex login status"], "only the CLI's own status command ran");

  // pt-BR, from the answer kept a moment ago: no second process.
  const pt = inLocale("pt-BR", () => plan(ws));
  const ptMessage = agentBlockers(pt)[0].message;
  assert.match(ptMessage, /^O Codex CLI está sem login do jeito que o JGates o executa/);
  assert.ok(ptMessage.includes(command), ptMessage);
  assert.deepEqual(ws.starts(), ["codex login status"]);

  // The login terminal drops the answer: the next plan asks the CLI again, and a login done since unblocks it.
  stubCli(ws.bin, "codex", { "login status": CODEX_IN }, path.join(ws.root, "cli-starts.log"));
  dropCliStatusEntry("codex-cli");
  const after = plan(ws);
  assert.deepEqual(agentBlockers(after), []);
  assert.equal(after.ready, true, JSON.stringify(after.blockers));
  assert.equal(ws.starts().length, 2);
});

test("an agent CLI that is not installed blocks the plan with its install command, and starts nothing", () => {
  clearCliStatusCache();
  const ws = agentWorkspace("jg-agent-missing", "claude-code", {});
  const p = inLocale("en", () => plan(ws));
  assert.deepEqual(agentBlockers(p).map((b) => b.code), ["SEMANTIC_AGENT_NOT_INSTALLED"]);
  assert.match(agentBlockers(p)[0].message, /Claude Code, which is not installed/);
  assert.ok(agentBlockers(p)[0].message.includes("npm install -g @anthropic-ai/claude-code"));
  const pt = inLocale("pt-BR", () => plan(ws));
  assert.match(agentBlockers(pt)[0].message, /usa o Claude Code, que não está instalado/);
  assert.deepEqual(ws.starts(), []);
});

test("logged in, or a state that stays unknown, never blocks; a hanging status command is bounded", () => {
  clearCliStatusCache();
  const ok = agentWorkspace("jg-agent-login-in", "opencode", { opencode: { "auth list --standalone": { stdout: "stub  API key  stored\n", code: 0 } } });
  const p = plan(ok);
  assert.deepEqual(agentBlockers(p), []);
  assert.equal(p.ready, true, JSON.stringify(p.blockers));

  const odd = agentWorkspace("jg-agent-login-odd", "codex-cli", { codex: { "login status": { stdout: "something new\n", code: 0 } } });
  const unknown = plan(odd);
  assert.deepEqual(agentBlockers(unknown), [], "an answer that is not understood does not block");
  assert.equal(unknown.ready, true, JSON.stringify(unknown.blockers));

  const hung = agentWorkspace("jg-agent-login-hang", "codex-cli", { codex: { "login status": "hang" } });
  const started = Date.now();
  const answer = cliLoginForPlan("codex-cli", { env: hung.env, timeoutMs: 500 });
  assert.equal(answer.state, "unknown");
  assert.equal(answer.reason, "TIMEOUT");
  assert.ok(Date.now() - started < 8_000, `bounded (${Date.now() - started} ms)`);
});

test("a fresh answer of the provider status is reused; switched off, or another provider, starts no process", async () => {
  clearCliStatusCache();
  const ws = agentWorkspace("jg-agent-login-cache", "codex-cli", {
    codex: { "--version": { stdout: "codex-cli 0.167.0\n" }, "login status": CODEX_OUT, "debug models": { stdout: JSON.stringify({ models: [{ slug: "m1" }] }) } },
  });
  const report = await cachedCliProvidersStatus({ env: ws.env, cwd: ws.dir, only: ["codex-cli"] });
  assert.equal(report.providers[0].login.state, "not-logged-in");
  const before = ws.starts().length;
  const p = plan(ws);
  assert.deepEqual(agentBlockers(p).map((b) => b.code), ["SEMANTIC_AGENT_NOT_LOGGED_IN"]);
  assert.equal(ws.starts().length, before, "the detection the provider step made is the answer");
  assert.equal(cliEnvOf("codex-cli", ws.env).CODEX_HOME, jgatesCodexHome({ env: ws.env }));

  clearCliStatusCache();
  const off = plan({ ...ws, env: { ...ws.env, [PLAN_LOGIN_CHECK_ENV]: "off" } });
  assert.deepEqual(agentBlockers(off), []);
  assert.equal(ws.starts().length, before);

  const mock = agentWorkspace("jg-agent-login-mock", "mock", { codex: { "login status": CODEX_OUT } });
  assert.equal(plan(mock).ready, true);
  assert.deepEqual(mock.starts(), []);
});

test("jgates semantic run refuses a queue with codex-cli not logged in before any review process starts", () => {
  clearCliStatusCache();
  const ws = agentWorkspace("jg-agent-login-cli", "codex-cli", { codex: { "login status": CODEX_OUT } });
  const r = spawnSync(process.execPath, [MAIN, "semantic", "run", "--cwd", ws.dir, "--method", "general-review,security-audit", "--json"], { env: { ...ws.env, JGATES_LOCALE: "en" }, encoding: "utf8", timeout: 120_000 });
  assert.equal(r.status, 3, r.stdout + r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.code, "SEMANTIC_AGENT_NOT_LOGGED_IN");
  assert.ok(doc.message.includes(jgatesCodexLoginCommand(jgatesCodexHome({ env: ws.env }))), doc.message);
  assert.ok(ws.starts().every((line) => line === "codex login status"), ws.starts().join("; "));
  assert.equal(fs.existsSync(semanticRunsDir(ws.home, workspaceId(ws.dir))), false, "no run folder");

  const planned = spawnSync(process.execPath, [MAIN, "semantic", "plan", "--cwd", ws.dir, "--json"], { env: { ...ws.env, JGATES_LOCALE: "en" }, encoding: "utf8", timeout: 120_000 });
  assert.match(planned.stdout, /SEMANTIC_AGENT_NOT_LOGGED_IN/);
});

test("the server refuses to start a queue with codex-cli not logged in, with the one blocker, and writes no queue", async () => {
  clearCliStatusCache();
  const ws = agentWorkspace("jg-agent-login-api", "codex-cli", { codex: { "login status": CODEX_OUT } });
  const { semanticRunRoutes } = await load("server/routes/semantic-runs.js");
  const start = semanticRunRoutes().find((r) => r.method === "POST" && r.path === "/api/semantic/runs");
  const server = { home: ws.home, workspace: { id: workspaceId(ws.dir), path: ws.dir, name: "api" }, log: () => undefined };
  // The routes build the plan with the server's own environment.
  const names = ["PATH", "Path", "JGATES_HOME", PLAN_LOGIN_CHECK_ENV];
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  for (const n of names) {
    if (ws.env[n] === undefined) delete process.env[n];
    else process.env[n] = ws.env[n];
  }
  try {
    await assert.rejects(async () => start.handler({ body: { methods: ["general-review", "security-audit"] }, server }), (e) => {
      assert.equal(e.code, "SEMANTIC_NOT_READY");
      assert.deepEqual(e.details.blockers.filter((b) => b.code.startsWith("SEMANTIC_AGENT_")).map((b) => b.code), ["SEMANTIC_AGENT_NOT_LOGGED_IN"]);
      return true;
    });
  } finally {
    for (const n of names) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
  }
  assert.deepEqual(ws.starts(), ["codex login status"]);
  assert.equal(fs.existsSync(semanticRunsDir(ws.home, workspaceId(ws.dir))), false, "no queue, no run folder");
});
