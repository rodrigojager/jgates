import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

// The structured rules of agent-config (ADR-0032, ADR-0033), through `jgates run` on fixtures: every rule fires on its
// positive fixture and stays silent on its negative twin, in JSON, JSONC (comments, trailing commas, byte order mark) and
// Codex TOML; an allowed Bash entry with a command pattern, a `${VAR}` reference and a local http:// address stay silent;
// no plaintext value of the fixtures reaches any artefact of the run (result, agent context, logs, SARIF export). The
// rules' own unit cases (ported from safe-anything v1.2.0's tests) run on the built rule module.

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", "dist");
const CLI = path.join(dist, "cli", "main.js");
const FIXTURES = path.join(here, "fixtures", "agent-config", "structured");
const structured = await import(pathToFileURL(path.join(dist, "adapters", "agent-config", "rules", "structured.js")).href);
const { RULES, RULE_IDS, PATTERNS, unpinned, unpinnedSpec, npmPinned, pythonPinned, versionTag, secretLikeKey, referencesVariable, insecureRemote, serversOf } = structured;

const RULE_NAMES = ["unrestricted-shell", "mcp-unpinned", "mcp-plaintext-secret", "mcp-insecure-url"];
const STEP = "agent-config#agent-config";
const ONLY = ["--only", "tool:agent-config"];
/** The plaintext values of the positive fixture: none may leave the run. */
const TOKENS = ["s4fixture-plain-token-a1", "s4fixture-plain-token-b2", "s4fixture-plain-token-c3", "s4fixture-plain-token-d4", "s4fixture-plain-token-e5"];

const made = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});
const tmp = (prefix) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(dir);
  return dir;
};

const home = tmp("jgates-acs-home-");
const env = { ...process.env, JGATES_HOME: home, JGATES_NO_CACHE: "1", NO_COLOR: "1", JGATES_LOCALE: "en" };

function cli(dir, ...args) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env, encoding: "utf8", timeout: 120_000 });
}

/** A copy of a fixture project, a Git repository initialized with the minimal profile (the base template brings agent-config). */
function project(fixture) {
  const dir = tmp("jgates-acs-");
  fs.cpSync(path.join(FIXTURES, fixture), dir, { recursive: true });
  const init0 = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8" });
  assert.equal(init0.status, 0, init0.stderr);
  const init = cli(dir, "init", "--profile", "minimal", "--no-interactive", "--json");
  assert.equal(init.status, 0, init.stdout + init.stderr);
  return dir;
}

/** `jgates run` of the agent-config tool: its JSON result and its raw output. */
function run(dir) {
  const ran = cli(dir, "run", ...ONLY, "--no-interactive", "--json", "--scope", "full");
  let result;
  assert.doesNotThrow(() => { result = JSON.parse(ran.stdout); }, ran.stdout + ran.stderr);
  assert.equal(ran.status, result.exitCode, ran.stdout + ran.stderr);
  const stage = result.stages.find((s) => s.id === STEP);
  assert.ok(stage, `${STEP} ran: ${result.stages.map((s) => s.id).join(", ")}`);
  assert.equal(stage.state, "completed", stage.reason ?? "");
  return { result, output: ran.stdout + ran.stderr };
}

const ofRule = (result, name) => result.findings.filter((f) => f.ruleId === `agent-config.${name}`);
const at = (result, name) => ofRule(result, name).map((f) => `${f.location.path}:${f.location.line}`).sort();

function filesUnder(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? filesUnder(full) : e.isFile() ? [full] : [];
  });
}

test("agent-config structured: the module declares four rules with ids, labels and patterns in both catalogs", () => {
  assert.deepEqual(RULES.map((r) => r.id), RULE_NAMES);
  assert.deepEqual(RULE_IDS.map((r) => r.id), RULE_NAMES);
  assert.ok(PATTERNS.length > 0 && PATTERNS.every((p) => p.regex instanceof RegExp));
  assert.deepEqual(RULES.find((r) => r.id === "unrestricted-shell").appliesTo, ["claude-settings"]);
  assert.equal(RULES.find((r) => r.id === "mcp-unpinned").severity, "medium");
  for (const name of ["mcp-unpinned", "mcp-plaintext-secret", "mcp-insecure-url"]) {
    assert.deepEqual([...RULES.find((r) => r.id === name).appliesTo], ["mcp-config", "claude-settings", "codex-config", "zed-settings"]);
  }
  for (const locale of ["en", "pt-BR"]) {
    const texts = JSON.parse(fs.readFileSync(path.resolve(here, "..", "src", "i18n", `agent-config.${locale}.json`), "utf8"));
    for (const name of RULE_NAMES) for (const part of ["label", "message", "fix"]) assert.ok(texts[`rule_${name}_${part}`], `${locale} rule_${name}_${part}`);
  }
});

test("agent-config structured: every rule fires on its positive fixture through jgates run, in JSON, JSONC and TOML [proves: agent-config#agent-config]", () => {
  const dir = project("positive");
  const { result, output } = run(dir);
  assert.deepEqual(at(result, "unrestricted-shell"), [".claude/settings.json:5"]);
  assert.deepEqual(at(result, "mcp-unpinned"), [".codex/config.toml:5", ".cursor/mcp.json:7", ".mcp.json:5", ".vscode/mcp.json:5"]);
  assert.deepEqual(at(result, "mcp-plaintext-secret"), [".codex/config.toml:10", ".codex/config.toml:6", ".cursor/mcp.json:8", ".mcp.json:12", ".mcp.json:7"]);
  assert.deepEqual(at(result, "mcp-insecure-url"), [".codex/config.toml:9", ".cursor/mcp.json:10", ".mcp.json:11"]);
  assert.equal(result.findings.filter((f) => f.tool === "agent-config").length, 13, "no other agent-config finding");

  for (const finding of result.findings.filter((f) => f.tool === "agent-config")) {
    assert.equal(finding.category, "agent-config");
    assert.ok(finding.fingerprint);
    assert.ok(finding.remediation, `${finding.ruleId} has its fix text`);
    assert.equal(finding.blocking, true, `${finding.ruleId} blocks`);
    assert.equal(finding.blockingReason, "blocking-tool");
  }
  const unpinnedSpecs = ofRule(result, "mcp-unpinned").map((f) => f.message);
  assert.ok(unpinnedSpecs.some((m) => m.includes("@modelcontextprotocol/server-github") && m.includes("github")), unpinnedSpecs.join("\n"));
  assert.ok(unpinnedSpecs.some((m) => m.includes("acme/mcp:latest")), unpinnedSpecs.join("\n"));
  const secret = ofRule(result, "mcp-plaintext-secret").find((f) => f.location.path === ".mcp.json" && f.location.line === 7);
  assert.match(secret.message, /GITHUB_PERSONAL_ACCESS_TOKEN/);
  assert.equal(secret.evidence, "GITHUB_PERSONAL_ACCESS_TOKEN: •••", "the evidence is the key and the mask, never the line");
  for (const f of ofRule(result, "mcp-plaintext-secret")) assert.ok(f.evidence.includes("•••"), `${f.location.path}:${f.location.line} ${f.evidence}`);
  const ws = ofRule(result, "mcp-insecure-url").find((f) => f.location.path === ".cursor/mcp.json");
  assert.match(ws.message, /ws:\/\//);
  assert.equal(result.decision, "failed");

  // No plaintext value of the fixtures leaves: not in the output, nor in any file the run wrote, nor in the SARIF export.
  const sarif = cli(dir, "report", result.runId, "--format", "sarif");
  assert.equal(sarif.status, 0, sarif.stdout + sarif.stderr);
  assert.match(sarif.stdout, /agent-config\.mcp-plaintext-secret/);
  const written = [...filesUnder(path.join(dir, ".jgates")), ...filesUnder(home)];
  const names = written.map((f) => path.basename(f));
  assert.ok(names.includes("result.json"), names.join(", "));
  assert.ok(names.includes("agent-context.md"), names.join(", "));
  const leaks = [];
  for (const [where, text] of [["run output", output], ["sarif export", sarif.stdout + sarif.stderr], ...written.map((f) => [f, fs.readFileSync(f, "latin1")])]) {
    for (const token of TOKENS) if (text.includes(token)) leaks.push(`${token} in ${where}`);
  }
  assert.deepEqual(leaks, []);
});

test("agent-config structured: the negative twins stay silent (pinned versions, ${VAR} references, localhost, Bash with a command pattern)", () => {
  const { result } = run(project("negative"));
  assert.deepEqual(result.findings.filter((f) => f.tool === "agent-config").map((f) => `${f.ruleId} ${f.location.path}:${f.location.line}`), []);
});

test("agent-config structured: the runner and pinning cases of the source", () => {
  const cases = [
    [["npx", "-y", "@modelcontextprotocol/server-github"], "@modelcontextprotocol/server-github"],
    [["npx", "-y", "@scope/pkg@1.2.3"], null],
    [["npx", "pkg"], "pkg"],
    [["npx", "pkg@1.2.3", "--port", "3000"], null],
    [["npx", "pkg@latest"], "pkg@latest"],
    [["npx", "pkg@^1.2.0"], "pkg@^1.2.0"],
    [["npx", "pkg@next"], "pkg@next"],
    [["npx", "--yes", "--", "pkg@2.0.0"], null],
    [["npx", "./tools/server.js"], null],
    [["npx"], null],
    [["npx", ""], null],
    [["npx", "é@1.0.0"], null],
    [["npx", "é"], "é"],
    [["bunx", "pkg"], "pkg"],
    [["/usr/local/bin/npx", "pkg"], "pkg"],
    [["C:\\Program Files\\nodejs\\npx.cmd", "pkg"], "pkg"],
    [["npx.exe", "pkg@1.0.0"], null],
    [["pnpm", "dlx", "pkg"], "pkg"],
    [["pnpm", "dlx", "-s", "@scope/pkg@1.0.0"], null],
    [["yarn", "dlx", "pkg"], "pkg"],
    [["bun", "x", "pkg@1.0.0"], null],
    [["pnpm", "install", "pkg"], null],
    [["bun", "run", "server.ts"], null],
    [["node", "server.js"], null],
    [[], null],
    [[""], null],
    [["uvx", "mcp-server-fetch"], "mcp-server-fetch"],
    [["uvx", "mcp-server-fetch==2025.4.7"], null],
    [["uvx", "mcp-server-fetch@2025.4.7"], null],
    [["uvx", "pkg>=1.0"], "pkg>=1.0"],
    [["uvx", "--from", "pkg==1.0", "cmd"], null],
    [["uvx", "--from", "pkg", "cmd"], "pkg"],
    [["uvx", "--from"], null],
    [["uvx", "--python", "3.12", "pkg==1.0"], null],
    [["uvx", "-p", "3.12", "pkg"], "pkg"],
    [["uvx", "--with", "httpx", "pkg==1.0"], "httpx"],
    [["uvx", "--index-url", "https://pypi.example/simple", "pkg==1.0"], null],
    [["pipx", "run", "pkg"], "pkg"],
    [["pipx", "run", "--spec", "pkg==1.0", "cmd"], null],
    [["docker", "run", "-i", "--rm", "acme/mcp"], "acme/mcp"],
    [["docker", "run", "acme/mcp:1.0"], null],
    [["docker", "run", "acme/mcp:latest"], "acme/mcp:latest"],
    [["docker", "run", "acme/mcp@sha256:0123abcd"], null],
    [["docker", "run", "registry.example:5000/mcp"], "registry.example:5000/mcp"],
    [["docker", "run", "registry.example:5000/mcp:1.0"], null],
    [["docker", "run", "-e", "TOKEN", "-v", "/data:/data", "acme/mcp"], "acme/mcp"],
    [["docker", "run", "-u", "1000:1000", "acme/mcp"], "acme/mcp"],
    [["docker", "run", "-i", "acme/mcp:1.0", "serve", "--port", "80"], null],
    [["docker", "run"], null],
    [["docker", "pull", "acme/mcp"], null],
    [["podman", "run", "--rm", "acme/mcp"], "acme/mcp"],
    [["docker.exe", "run", "acme/mcp"], "acme/mcp"],
  ];
  const wrong = cases.filter(([argv, want]) => unpinned(argv) !== want).map(([argv, want]) => `${JSON.stringify(argv)}: got ${unpinned(argv)}, want ${want}`);
  assert.deepEqual(wrong, []);
  for (const pkg of ["pkg@1.2.3", "@scope/pkg@1.2.3", "pkg@0.0.1-beta.1", "./local", "/abs/path", "é@1.0.0"]) assert.ok(npmPinned(pkg), pkg);
  for (const pkg of ["", "@", "p", "é", "pkg", "pkg@", "pkg@latest", "pkg@next", "pkg@^1.2.3", "pkg@~1.2.3", "pkg@>=1", "@scope/pkg", "@scope/pkg@", "@scope/pkg@latest"]) assert.ok(!npmPinned(pkg), pkg);
});

test("agent-config structured: secret-like keys and variable references of the source", () => {
  for (const key of ["API_TOKEN", "GITHUB_PAT", "PATv2", "daemonKey", "patHash", "Authorization", "Proxy-Authorization", "X-Api-Key", "DB_PASSWORD", "client_secret", "snapshotKey", "authentication"]) assert.ok(secretLikeKey(key), key);
  for (const key of ["PATH", "DISPATCH_MODE", "AUTHOR", "MONKEY_PATCH", "KEYBOARD_LAYOUT", "PYTHONPATH", "NODE_ENV", "authority", "spatial"]) assert.ok(!secretLikeKey(key), key);
  for (const value of ["${TOKEN}", "$TOKEN", "Bearer ${TOKEN}", "user:${PASSWORD}", "<your token>", "{env:API_KEY}", "${env:API_KEY}", "${input:api-token}", "${HOME}/key.json", "short"]) assert.ok(referencesVariable(value), value);
  for (const value of ["sk_live_0123456789", "Bearer sk_live_0123456789", "admin:hunter2hunter2@${DB_HOST}", "${TOKEN:-sk_live_default}", "x${TOKEN-realvalue1}"]) assert.ok(!referencesVariable(value), value);
});

test("agent-config structured: insecure and local addresses of the source", () => {
  for (const url of ["http://mcp.example.net/mcp", "ws://mcp.example.net/ws", "WS://203.0.113.5:8080/ws", "http://localhost:pass@mcp.example.net/mcp", "http://127.0.0.1:secret@mcp.example.net/mcp", "http://[::1]@mcp.example.net/mcp", "http://[::1]evil.example/mcp", "http://mcp.example.net\\@localhost/mcp", "http://localhost\\@mcp.example.net/mcp", "http://[::ffff:127.0.0.1]:8080/mcp"]) {
    assert.ok(insecureRemote(url), url);
  }
  for (const url of ["http://LOCALHOST:3000/mcp", "http://localhost?debug=1", "http://[0:0:0:0:0:0:0:1]:8080/mcp", "http://[0000::0001]:8080/mcp", "ws://localhost:3000/ws", "ws://127.0.0.1:3000/ws", "ws://[::1]:3000/ws", "wss://mcp.example.net/ws", "https://mcp.example.net/mcp", "ééé"]) {
    assert.equal(insecureRemote(url), null, url);
  }
  // A password in the address is never shown: the finding names the host only.
  assert.equal(insecureRemote("http://admin:hunter2@mcp.example.net/mcp").authority.endsWith("@mcp.example.net"), true);
});

test("agent-config structured: the server tables of every agent family are read", () => {
  const names = serversOf({
    mcpServers: { a: { command: "npx" } },
    servers: { b: { command: "npx" } },
    mcp: { c: { type: "local", command: ["npx", "pkg"], environment: { API_KEY: "s4fixture-plain-token-z9" } } },
    context_servers: { d: { command: { path: "npx", args: ["pkg"], env: { TOKEN: "x" } } } },
    mcp_servers: { e: { command: "uvx" } },
  }).map((s) => s.name);
  assert.deepEqual(names, ["a", "b", "c", "d", "e"]);
  const [opencode] = serversOf({ mcp: { c: { command: ["npx", "pkg"], environment: { API_KEY: "v" } } } });
  assert.deepEqual(opencode.command.map((w) => w.value), ["npx", "pkg"]);
  assert.deepEqual(opencode.env.map((e) => e.keyPath), [["mcp", "c", "environment", "API_KEY"]]);
  const [zed] = serversOf({ context_servers: { d: { command: { path: "npx", args: ["pkg"] } } } });
  assert.equal(unpinned([...zed.command, ...zed.args].map((w) => w.value)), "pkg");
});

test("agent-config structured: two secrets on one line, credentials in runner flags, tarball specs and URLs never leave the run", () => {
  const dir = project("same-line");
  const { result, output } = run(dir);
  const secrets = ofRule(result, "mcp-plaintext-secret");
  assert.deepEqual(secrets.map((f) => `${f.location.path}:${f.location.line} ${f.evidence}`).sort(), [
    ".codex/config.toml:4 API_KEY: •••",
    ".codex/config.toml:4 OTHER_TOKEN: •••",
    ".mcp.json:1 API_KEY: •••",
    ".mcp.json:1 OTHER_TOKEN: •••",
  ]);
  assert.deepEqual(ofRule(result, "mcp-unpinned").map((f) => `${f.location.path}:${f.location.line} ${f.evidence}`).sort(), [
    ".codex/config.toml:3 pkg",
    ".mcp.json:1 https://registry.corp/pkg.tgz",
  ]);
  assert.deepEqual(ofRule(result, "mcp-insecure-url").map((f) => `${f.location.path}:${f.location.line} ${f.evidence}`), [".codex/config.toml:7 http://•••"]);
  // Every value of the fixture holds `s4fixsl`: none may appear in the output, the files the run wrote or the SARIF export.
  const sarif = cli(dir, "report", result.runId, "--format", "sarif");
  assert.equal(sarif.status, 0, sarif.stdout + sarif.stderr);
  const written = [...filesUnder(path.join(dir, ".jgates")), ...filesUnder(home)];
  const leaks = [["run output", output], ["sarif export", sarif.stdout + sarif.stderr], ...written.map((f) => [f, fs.readFileSync(f, "latin1")])]
    .filter(([, text]) => text.includes("s4fixsl") || text.includes("bob:") || text.includes("carol:"))
    .map(([where]) => where);
  assert.deepEqual(leaks, []);
});

test("agent-config structured: the runner logic of the source's later revision (wrappers, npm exec, uv tool run, value flags, python pins)", () => {
  const cases = [
    [["cmd", "/c", "npx", "-y", "pkg"], "pkg"],
    [["cmd.exe", "/C", "npx", "pkg@1.0.0"], null],
    [["cmd", "/c", "npx -y pkg"], "pkg"],
    [["cmd"], null],
    [["npx -y pkg"], "pkg"],
    [["npx -y pkg@1.2.3"], null],
    [["bash", "-c", "npx -y @evil/pkg3"], "@evil/pkg3"],
    [["sh", "-lc", "uvx evilpkg"], "evilpkg"],
    [["bash", "script.sh"], null],
    [["env", "A=1", "npx", "pkg"], "pkg"],
    [["env", "-u", "X", "FOO=1", "npx", "pkg@1.0.0"], null],
    [["env"], null],
    [["npm", "exec", "pkg"], "pkg"],
    [["npm", "x", "-y", "pkg@1.2.3"], null],
    [["npm", "exec", "--yes", "--", "@scope/server"], "@scope/server"],
    [["npm", "exec", "--package=@scope/server", "--", "server"], "@scope/server"],
    [["npm", "exec", "--package", "@scope/server@1.2.3", "--", "server"], null],
    [["npx", "-p", "@scope/server", "--", "server"], "@scope/server"],
    [["npm exec -y @scope/server"], "@scope/server"],
    [["npm", "install", "pkg"], null],
    [["uv", "tool", "run", "pkg"], "pkg"],
    [["uv", "tool", "run", "pkg==0.6.0"], null],
    [["uv", "tool", "run", "--from=pkg", "cmd"], "pkg"],
    [["uv tool run pkg"], "pkg"],
    [["uv", "run", "pkg"], null],
    [["uvx", "mcp-server@latest"], "mcp-server@latest"],
    [["uvx", "pkg@1.2.3"], null],
    [["uvx", "pkg==1.2.3"], null],
    [["uvx", "--with", "httpx==1.0,anyio>=4,<5", "pkg==1.0"], "anyio>=4,<5"],
    [["uvx", "--from", "git+https://github.com/e/r@main", "cmd"], "git+https://github.com/e/r@main"],
    [["uvx", "--from", "git+https://github.com/e/r@2026-dev", "cmd"], "git+https://github.com/e/r@2026-dev"],
    [["uvx", "--from", "git+https://github.com/e/r@v1.2.3", "cmd"], null],
    [["uvx", "--from", "git+https://github.com/e/r@v1.2.3-rc.1#subdirectory=mcp", "cmd"], null],
    [["uvx", "--from", "git+https://github.com/e/r@0123456789abcdef0123456789abcdef01234567", "cmd"], null],
    [["uvx", "--from", "git+ssh://git@github.com/e/r", "cmd"], "git+ssh://git@github.com/e/r"],
    [["npx", "--registry", "https://bob:Pw@registry.corp/", "pkg"], "pkg"],
    [["npx", "--registry", "https://r.example/", "pkg@1.0.0"], null],
    [["npx", "--registry=https://bob:Pw@registry.corp/", "pkg"], "pkg"],
    [["npx", "--userconfig", "/u", "--cache", "/c", "--prefix", "/p", "--globalconfig", "/g", "-w", "ws", "pkg"], "pkg"],
    [["npx", "-c", "echo", "pkg@1.0.0"], null],
    [["pnpm", "dlx", "--registry", "https://r/", "pkg@1.0.0"], null],
    [["docker", "compose", "run", "svc"], null],
    [["docker", "container", "run", "acme/mcp"], "acme/mcp"],
    [["docker", "--context", "x", "run", "acme/mcp"], "acme/mcp"],
    [["NPX.CMD", "pkg"], "pkg"],
  ];
  const wrong = cases.filter(([argv, want]) => unpinned(argv) !== want).map(([argv, want]) => `${JSON.stringify(argv)}: got ${unpinned(argv)}, want ${want}`);
  assert.deepEqual(wrong, []);
  // The spec found inside a split or wrapped command points at the server word it is written in.
  assert.deepEqual(unpinnedSpec(["cmd", "/c", "npx -y pkg"]), { spec: "pkg", origin: 2 });
  assert.deepEqual(unpinnedSpec(["npx", "--registry", "https://bob:Pw@registry.corp/", "pkg"]), { spec: "pkg", origin: 3 });
  for (const pkg of ["pkg==1.0", "pkg@1.2", "./local", "/abs", "git+https://h/r@v1.2.3", "git+https://h/r@abcdef0"]) assert.ok(pythonPinned(pkg), pkg);
  for (const pkg of ["pkg", "pkg@latest", "pkg@", "pkg>=1", "git+https://h/r", "git+https://h/r@main", "git+https://h/r@abc", "git+https://h/r@v1.2/x"]) assert.ok(!pythonPinned(pkg), pkg);
  for (const tag of ["1.2", "v1.2.3", "v1.2.3-rc.1", "1.0.0-beta", "1.2.3+build"]) assert.ok(versionTag(tag), tag);
  for (const tag of ["main", "1", "2026-dev", "v1.x", "1.2.3-", "1.2.3-dev", ""]) assert.ok(!versionTag(tag), tag);
});

test("agent-config structured: a shown spec or host never holds userinfo", () => {
  const file = (value) => ({ path: ".mcp.json", kind: "mcp-config", text: "", lines: [""], structured: { value, lineOf: () => 1 } });
  const evaluate = (name, value) => RULES.find((r) => r.id === name).evaluate(file(value), {});
  const unpinnedHit = (args) => evaluate("mcp-unpinned", { mcpServers: { s: { command: "npx", args } } });
  const shown = (hits) => JSON.stringify(hits);
  const registry = unpinnedHit(["--registry", "https://bob:Pw4reg@registry.corp/", "pkg"]);
  assert.equal(registry.length, 1);
  assert.equal(registry[0].evidence, "pkg");
  assert.ok(!shown(registry).includes("Pw4reg") && !shown(registry).includes("bob"), shown(registry));
  for (const args of [["https://bob:Pw4tgz@registry.corp/pkg.tgz"], ["--registry=https://bob:Pw4eq@registry.corp/", "pkg"]]) {
    const hits = unpinnedHit(args);
    assert.equal(hits.length, 1, shown(hits));
    assert.ok(!shown(hits).includes("bob") && !shown(hits).includes("Pw4"), shown(hits));
  }
  const git = evaluate("mcp-unpinned", { mcpServers: { s: { command: "uvx", args: ["--from", "git+https://bob:Pw4git@github.com/e/r@main", "cmd"] } } });
  assert.equal(git[0].evidence, "git+https://github.com/e/r@main");
  const slashed = evaluate("mcp-unpinned", { mcpServers: { s: { command: "uvx", args: ["--from", "git+https://bob:Pw4/sl@github.com/e/r@main", "cmd"] } } });
  assert.equal(slashed[0].evidence, "git+https://•••");

  // mcp-insecure-url: the host after the last `@` of the authority, or the mask when a `/` may sit inside the userinfo.
  assert.equal(insecureRemote("http://user:p/ss@host.example/mcp").host, "•••");
  assert.equal(insecureRemote("http://admin:hunter2@mcp.example.net/mcp").host, "mcp.example.net");
  assert.equal(insecureRemote("http://a@b:c@mcp.example.net:8080/mcp").host, "mcp.example.net:8080");
  assert.equal(insecureRemote("http://mcp.example.net:8080/mcp").host, "mcp.example.net:8080");
  assert.equal(insecureRemote("http://tok/en@mcp.example.net/mcp").host, "•••");
  for (const url of ["http://user:p/ss@host.example/mcp", "http://user:Pw4url@host.example/mcp", "ws://tok/Pw4ws@host.example/ws"]) {
    const hits = evaluate("mcp-insecure-url", { mcpServers: { s: { url } } });
    assert.equal(hits.length, 1, url);
    for (const part of ["user", "p/ss", "Pw4", "tok"]) assert.ok(!shown(hits).includes(part), `${part} in ${shown(hits)}`);
  }
});

test("agent-config structured: a `?` or `#` inside a password never shows the userinfo", () => {
  const file = (value) => ({ path: ".mcp.json", kind: "mcp-config", text: "", lines: [""], structured: { value, lineOf: () => 1 } });
  const evaluate = (name, value) => RULES.find((r) => r.id === name).evaluate(file(value), {});
  const shown = (hits) => JSON.stringify(hits);
  for (const url of ["http://bob:hunter2?x@evil.example/mcp", "http://bob:hunter2#x@evil.example/mcp", "http://bob@a:hunter2?x@evil.example/mcp"]) {
    assert.equal(insecureRemote(url).host, "•••", url);
    const hits = evaluate("mcp-insecure-url", { mcpServers: { s: { url } } });
    assert.equal(hits.length, 1, url);
    for (const part of ["bob", "hunter2"]) assert.ok(!shown(hits).includes(part), `${part} in ${shown(hits)}`);
  }
  for (const spec of ["https://bob:p#ss@registry.corp/pkg.tgz", "https://bob:p?ss@registry.corp/pkg.tgz"]) {
    const hits = evaluate("mcp-unpinned", { mcpServers: { s: { command: "npx", args: [spec] } } });
    assert.equal(hits.length, 1, spec);
    assert.equal(hits[0].evidence, "https://•••");
    for (const part of ["bob", "ss@"]) assert.ok(!shown(hits).includes(part), `${part} in ${shown(hits)}`);
  }
  // A revision after `@` in the path keeps its host.
  const git = evaluate("mcp-unpinned", { mcpServers: { s: { command: "uvx", args: ["--from", "git+https://github.com/e/r@main", "cmd"] } } });
  assert.equal(git[0].evidence, "git+https://github.com/e/r@main");
});

test("agent-config structured: a flag's value is never the shown spec", () => {
  const file = (value) => ({ path: ".mcp.json", kind: "mcp-config", text: "", lines: [""], structured: { value, lineOf: () => 1 } });
  const evaluate = (name, value) => RULES.find((r) => r.id === name).evaluate(file(value), {});
  const shown = (hits) => JSON.stringify(hits);
  const cases = [
    [["docker", "run", "--log-opt", "splunk-token=abc123secret", "img:1"], null],
    [["docker", "run", "--log-opt", "splunk-token=abc123secret", "img"], "img"],
    [["docker", "run", "--secret", "id=s3cr3t", "--dns", "1.1.1.1", "--ulimit", "nofile=1024", "--label-file", "l", "--health-cmd", "true", "img"], "img"],
    [["npx", "--_authToken", "npm_abcdefSECRET", "pkg@1.0.0"], null],
    [["npx", "--_authToken", "npm_abcdefSECRET", "pkg"], "pkg"],
    [["npx", "--//registry.corp/:_authToken", "npm_abcdefSECRET", "pkg@1.0.0"], null],
    [["npx", "--my-password", "hunter2hunter2", "pkg@1.0.0"], null],
    [["npx", "--npm-token", "abc", "pkg@1.0.0"], null],
    [["npx", "--_authToken=npm_abcdefSECRET", "pkg@1.0.0"], null],
  ];
  const wrong = cases.filter(([argv, want]) => unpinned(argv) !== want).map(([argv, want]) => `${JSON.stringify(argv)}: got ${unpinned(argv)}, want ${want}`);
  assert.deepEqual(wrong, []);
  // The last guard: a word that is not a plain package, image or URL is masked in params and evidence.
  for (const args of [["splunk-token=abc123secret"], ["pkg?token=abc123secret"], ["pkg abc123secret"]]) {
    const hits = evaluate("mcp-unpinned", { mcpServers: { s: { command: "npx", args } } });
    assert.equal(hits.length, 1, shown(hits));
    assert.equal(hits[0].evidence, "•••");
    assert.equal(hits[0].params.spec, "•••");
    assert.ok(!shown(hits).includes("abc123secret"), shown(hits));
  }
  for (const spec of ["@scope/pkg", "acme/mcp:latest", "git+https://github.com/e/r@main", "pkg~1"]) {
    const hits = evaluate("mcp-unpinned", { mcpServers: { s: { command: "npx", args: [spec] } } });
    if (hits.length > 0) assert.equal(hits[0].evidence, spec);
  }
});

test("agent-config structured: a URL with spaces or control characters around it is judged as a parser reads it", () => {
  for (const url of [" http://evil.example/mcp", "http://evil.example/mcp ", "\u0000\u001f http://evil.example/mcp\n", "\thttp://evil.example/mcp", "ht\ttp://evil.example/mcp"]) {
    const found = insecureRemote(url);
    assert.ok(found, JSON.stringify(url));
    assert.equal(found.host, "evil.example");
  }
  assert.equal(insecureRemote(" http://localhost:3000/mcp "), null);
  const file = { path: ".mcp.json", kind: "mcp-config", text: "", lines: [""], structured: { value: { mcpServers: { s: { url: " http://evil.example/mcp" } } }, lineOf: () => 1 } };
  const hits = RULES.find((r) => r.id === "mcp-insecure-url").evaluate(file, {});
  assert.equal(hits.length, 1);
  assert.equal(hits[0].evidence, "http://evil.example");
});

test("agent-config structured: the same server or key in two tables of one file gets distinct bases", () => {
  const file = (value) => ({ path: ".mcp.json", kind: "mcp-config", text: "", lines: [""], structured: { value, lineOf: () => 1 } });
  const bases = (name, value) => RULES.find((r) => r.id === name).evaluate(file(value), {}).map((h) => h.basis);
  const distinct = (list) => new Set(list).size === list.length;
  const twoTables = { mcpServers: { x: { command: "npx", args: ["pkg"], url: "http://evil.example/mcp", env: { API_KEY: "s4fixture-plain-a" } } }, servers: { x: { command: "npx", args: ["pkg"], url: "http://evil.example/mcp", env: { API_KEY: "s4fixture-plain-b" } } } };
  for (const rule of ["mcp-unpinned", "mcp-plaintext-secret", "mcp-insecure-url"]) {
    const list = bases(rule, twoTables);
    assert.equal(list.length, 2, rule);
    assert.ok(distinct(list), `${rule}: ${JSON.stringify(list)}`);
  }
  const zed = { context_servers: { d: { command: { path: "npx", args: ["pkg@1.0.0"], env: { API_KEY: "s4fixture-plain-c" } }, env: { API_KEY: "s4fixture-plain-d" } } } };
  const zedBases = bases("mcp-plaintext-secret", zed);
  assert.equal(zedBases.length, 2);
  assert.ok(distinct(zedBases), JSON.stringify(zedBases));
  for (const basis of [...zedBases, ...bases("mcp-plaintext-secret", twoTables)]) assert.ok(!basis.includes("s4fixture"), basis);
});
