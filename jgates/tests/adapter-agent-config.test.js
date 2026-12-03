import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

// agent-config adapter wiring (ADR-0032, ADR-0033): through the real init, plan and run services, the step is in the
// plan of the base template with its in-process command, the limits and its conditions in both languages; it completes
// with no finding on a clean tree; a broken .mcp.json leaves it not interpreted with the file named; a malformed
// instructionFiles refuses the plan; rule selectors of the instance are known selectors and a rule switched off is shown
// off with its origin; jgates ci on a governed fixture runs both native text checks.

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", "dist");
const FIXTURE = path.join(here, "fixtures", "agent-config", "wiring");
const load = (...parts) => import(pathToFileURL(path.join(dist, ...parts)).href);
const { planInit, writeInit } = await load("core", "init", "index.js");
const { buildPlan } = await load("core", "plan", "index.js");
const { executeRun } = await load("core", "run", "index.js");
const { planSteps, planDisabled } = await load("core", "run", "plan-run.js");
const { resolveConfig } = await load("core", "config", "resolve", "index.js");
const selection = await load("core", "selection", "index.js");
const { getLocale, setLocale } = await load("i18n", "index.js");
const adapter = await load("adapters", "agent-config", "index.js");
const common = await load("adapters", "text-check-common", "index.js");
const manifests = await load("adapters", "manifests.js");
const matrix = await load("core", "matrix", "index.js");
const { readPolicyBundle } = await load("core", "policy", "index.js");
const { findOnPath } = await load("core", "bridge", "index.js");

const made = [];
const tmp = (prefix) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(dir);
  return dir;
};
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const home = tmp("jgates-ac-home-");
const env = { ...process.env, JGATES_HOME: home, JGATES_NO_CACHE: "1", NO_COLOR: "1", JGATES_LOCALE: "en" };
const STEP = "agent-config#agent-config";

function write(dir, files) {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
}

/** The wiring fixture initialized with the minimal profile: the base template brings the agent-config instance. */
function workspace(files = {}, tools = null) {
  const dir = tmp("jgates-ac-");
  fs.cpSync(FIXTURE, dir, { recursive: true });
  write(dir, files);
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: dir }).status, 0);
  writeInit(dir, planInit(dir, "minimal"));
  if (tools) fs.writeFileSync(path.join(dir, ".jgates", "tools.yml"), tools);
  return dir;
}

function plan(dir, options = {}) {
  const built = buildPlan(dir, { only: ["tool:agent-config"], env, home, compare: false, version: "test", ...options });
  assert.equal(built.ok, true, JSON.stringify(built.errors ?? built.error));
  return built.plan;
}

function execute(dir, builtPlan) {
  return executeRun({
    workspacePath: dir,
    home,
    version: "test",
    adapter: "quality-bridge",
    options: { planHash: builtPlan.planHash, planSource: "built", profile: "minimal", scope: "full" },
    plan: builtPlan,
    steps: (context) => planSteps(context, builtPlan),
    disabled: planDisabled(builtPlan),
    env,
    cache: false,
  });
}

function inLocale(locale, fn) {
  const before = getLocale();
  setLocale(locale);
  try {
    return fn();
  } finally {
    setLocale(before);
  }
}

test("agent-config: the step is planned with its command, limits and conditions and completes with no finding on a clean tree [proves: agent-config#agent-config, agent-config#agent-config@any]", async () => {
  const dir = workspace();
  const built = inLocale("en", () => plan(dir));
  const item = built.groups.willRun.find((i) => i.id === STEP);
  assert.ok(item, `${STEP} is in the plan: ${built.groups.willRun.map((i) => i.id).join(", ")}`);
  assert.equal(item.adapter, "agent-config");
  assert.equal(item.availability.status, "available", item.availability.reason ?? "");
  const invocation = built.invocations.find((i) => i.adapter === "agent-config");
  assert.equal(invocation.command.executable, process.execPath);
  assert.equal(invocation.command.args[0], "agent-config");
  assert.equal(invocation.command.args[1], "--rules");
  assert.deepEqual(invocation.command.args.slice(2).filter((a, i, all) => all[i - 1] === "--exclude"), [".git/**"], "the base template's exclusion is in the command");
  const conditions = item.conditions.join("\n");
  assert.match(conditions, /Limits: files up to 2 MiB, lines up to 64 KiB, nesting up to 64 levels, 10 s/);
  assert.match(conditions, /Rules on: \d+ of \d+\./);
  assert.match(item.limitations.join("\n"), /never the person's own agent configuration/);

  const pt = inLocale("pt-BR", () => plan(dir)).groups.willRun.find((i) => i.id === STEP);
  assert.match(pt.conditions.join("\n"), /Limites: arquivos de até 2 MiB, linhas de até 64 KiB, aninhamento de até 64 níveis, 10 s/);
  assert.match(pt.conditions.join("\n"), /Regras ligadas: \d+ de \d+\./);
  assert.match(pt.limitations.join("\n"), /nunca a configuração de agentes da própria pessoa/);

  const result = await execute(dir, built);
  const stage = result.stages.find((s) => s.id === STEP);
  assert.equal(stage.state, "completed", stage.reason);
  assert.notEqual(stage.interpreted, false, stage.reason);
  assert.equal(result.findings.filter((f) => f.origin === "agent-config").length, 0);
  assert.equal(result.decision, "passed", JSON.stringify(result.stages));
  // The run writes the result of the core (no file text) to its outputs folder.
  const out = path.join(result.runDir, "outputs", "agent-config", "agent-config", "agent-config.json");
  assert.ok(fs.existsSync(out), out);
  const written = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.deepEqual(Object.keys(written).sort(), ["checked", "files", "hits", "rulesRun", "unassessed"]);
  assert.ok(written.files >= 4, "the agent files of the fixture are classified");
  assert.equal(fs.readFileSync(out, "utf8").includes("docs-server"), false, "no file text is written");
});

test("agent-config: a broken .mcp.json leaves the stage not interpreted with the file named", async () => {
  const dir = workspace({ ".mcp.json": '{ "mcpServers": { "docs": { "command": "node", \n' });
  const result = await execute(dir, inLocale("en", () => plan(dir)));
  const stage = result.stages.find((s) => s.id === STEP);
  // Not interpreted: the executor reports the stage as proving nothing, with the adapter's reason naming the file.
  assert.equal(stage.interpreted, false, stage.reason);
  assert.notEqual(stage.state, "passed", stage.reason);
  assert.match(stage.reason, /\.mcp\.json \([^)]*\[line 2\]/);
  assert.notEqual(result.decision, "passed", "a check that did not read a file never counts as having passed it");
});

test("agent-config: a malformed instructionFiles refuses the plan", () => {
  const tools = (value) => `schemaVersion: 1\ntools:\n  agent-config:\n    adapter: agent-config\n    capabilities: [agent-config]\n    instructionFiles: ${value}\n`;
  const long = workspace({}, tools(JSON.stringify(["x".repeat(201)])));
  const refused = buildPlan(long, { only: ["tool:agent-config"], env, home, compare: false, version: "test" });
  assert.match(JSON.stringify(refused), /instructionFiles/, JSON.stringify(refused).slice(0, 1500));
  assert.ok(refused.ok === false || refused.plan.blockers.length > 0 || refused.plan.approvable === false, "the plan cannot be approved");

  const good = workspace({ "docs/agents/RULES.txt": "Ask before deleting files.\n" }, tools(JSON.stringify(["docs/agents/**"])));
  const item = plan(good).invocations.find((i) => i.adapter === "agent-config");
  const args = item.command.args;
  assert.equal(args[args.indexOf("--instruction-file") + 1], "docs/agents/**");
  assert.equal(adapter.agentFileKind("docs/agents/RULES.txt", ["docs/agents/**"]), "instructions");
});

test("agent-config: the classifier knows the agents' files and nothing else", () => {
  const kinds = {
    ".mcp.json": "mcp-config",
    "api/.cursor/mcp.json": "mcp-config",
    ".vscode/mcp.json": "mcp-config",
    "opencode.jsonc": "mcp-config",
    ".gemini/settings.json": "mcp-config",
    ".claude/settings.local.json": "claude-settings",
    ".codex/config.toml": "codex-config",
    ".zed/settings.json": "zed-settings",
    "CLAUDE.md": "instructions",
    "web/AGENTS.md": "instructions",
    ".github/copilot-instructions.md": "instructions",
    ".github/instructions/api.instructions.md": "instructions",
    ".github/prompts/release.prompt.md": "instructions",
    ".claude/hooks/pre.sh": "instructions",
    ".cursor/rules/style.mdc": "instructions",
    ".clinerules": "instructions",
    ".clinerules/one.md": "instructions",
    ".kiro/steering/product.md": "instructions",
    "tools/SKILL.md": "skill",
    ".agents/skills/x/run.py": "skill",
    ".claude/skills/x/logo.png": null,
    "README.md": null,
    "src/settings.json": null,
    ".github/workflows/ci.yml": null,
  };
  for (const [rel, kind] of Object.entries(kinds)) assert.equal(adapter.agentFileKind(rel), kind, rel);
});

test("agent-config: names compare in lower case, as the source's agent setups, and skill binaries are not read", () => {
  const kinds = {
    "claude.md": "instructions",
    "web/Agents.md": "instructions",
    "Gemini.md": "instructions",
    "tools/skill.md": "skill",
    "docs/copilot-instructions.md": "instructions",
    "mcp.json": "mcp-config",
    "tools/mcp.json": "mcp-config",
    ".gemini/settings.local.json": "mcp-config",
    ".codex/agents.toml": "codex-config",
    "svc/.codex/profiles/dev.toml": "codex-config",
    ".codex/notes.md": null,
    ".claude/Settings.json": "claude-settings",
  };
  for (const [rel, kind] of Object.entries(kinds)) assert.equal(adapter.agentFileKind(rel), kind, rel);
  for (const ext of [".docx", ".xlsx", ".pptx", ".avif", ".sqlite", ".db", ".psd", ".webm", ".pyc", ".onnx"]) {
    assert.equal(adapter.agentFileKind(`.claude/skills/x/asset${ext}`), null, ext);
  }
  assert.equal(adapter.agentConfigClassifier([]).gitKinds, undefined, "agent-config asks Git nothing");
});

test("agent-config: instructionFiles patterns are globs, never a regular expression: a pathological one stays fast", () => {
  const pattern = "*a".repeat(12) + "*c";
  const classifier = adapter.agentConfigClassifier([pattern, "docs/agents/**"]);
  const started = performance.now();
  assert.equal(classifier.classify(`${"a".repeat(60)}/${"a".repeat(60)}.md`), null);
  assert.equal(classifier.classify(`${"a".repeat(60)}c`), "instructions");
  assert.equal(classifier.classify("docs/agents/x/RULES.txt"), "instructions");
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 500, `took ${elapsed} ms`);
});

test("agent-config: rule selectors of the instance are known and a rule switched off is shown off with its origin", () => {
  // The selectable rules come from the manifest; this test gives the universe one so it does not wait for the rules.
  const selectableRules = new Map([["agent-config", [{ id: "bypass-permissions" }]]]);
  const dir = tmp("jgates-ac-sel-");
  write(dir, {
    "jgates.yml": "schemaVersion: 1\nselection:\n  profile: own\n",
    ".jgates/profiles.yml": "schemaVersion: 1\nprofiles:\n  own:\n    extends: builtin:minimal\n    checks:\n      rule:agent-config/bypass-permissions: { enabled: false }\n",
  });
  const resolved = resolveConfig(dir, { inventory: { languages: [], classifications: [] } });
  assert.equal(resolved.ok, true, JSON.stringify(resolved.errors));
  const sel = selection.resolveSelection(resolved, { selectableRules });
  assert.equal(sel.ok, true, JSON.stringify(sel.errors));
  const item = sel.items.find((i) => i.selector === "rule:agent-config/bypass-permissions");
  assert.equal(item.enabled, false);
  assert.equal(item.decision.file, ".jgates/profiles.yml");
  // --skip of a rule of the instance is accepted (no RULE_UNSUPPORTED); a rule the adapter does not have is not.
  const skipped = resolveConfig(dir, { inventory: { languages: [], classifications: [] }, overrides: selection.skipOverrides(["rule:agent-config/bypass-permissions", "rule:agent-config/no-such-rule"]) });
  const withSkip = selection.resolveSelection(skipped, { selectableRules });
  assert.deepEqual(withSkip.errors.map((e) => [e.selector, e.code]), [["rule:agent-config/no-such-rule", "RULE_UNSUPPORTED"]]);

  // The plan side passes the switched-off rule to no evaluation and names it off with its origin.
  const rule = { id: "bypass-permissions", label: "Permission bypass", severity: "high", appliesTo: ["instructions"], evaluate: () => [] };
  const fake = common.makeTextCheckAdapter({
    manifest: adapter.agentConfigManifest,
    category: "agent-config",
    rules: [rule],
    option: { key: "instructionFiles", flag: "--instruction-file" },
    textPrefix: "agent_config",
    settings: adapter.agentConfigSettings,
    classifier: adapter.agentConfigClassifier,
  });
  const planned = inLocale("en", () => fake.plan({ dir, env, tool: "agent-config", capability: "agent-config", componentRoot: null, timeoutSeconds: 60, config: resolved.config, selection: sel }));
  assert.equal(planned.command.args[planned.command.args.indexOf("--rules") + 1], "");
  assert.match(planned.conditions.join("\n"), /Rules on: 0 of 1\./);
  assert.match(planned.conditions.join("\n"), /Rule off: .*\(bypass-permissions\), decided by rule:agent-config\/bypass-permissions, \w+ \.jgates\/profiles\.yml\./);

  // --only and --skip with the capability select as the selection rules say.
  const real = workspace();
  const only = buildPlan(real, { only: ["capability:agent-config"], env, home, compare: false, version: "test" });
  assert.equal(only.ok, true, JSON.stringify(only.errors ?? only.error));
  assert.ok(only.plan.groups.willRun.some((i) => i.id === STEP));
  const skip = buildPlan(real, { only: ["tool:env-files"], skip: ["capability:agent-config"], env, home, compare: false, version: "test" });
  assert.equal(skip.ok, true, JSON.stringify(skip.errors ?? skip.error));
  assert.equal(skip.plan.groups.willRun.some((i) => i.id === STEP), false);
  assert.ok(skip.plan.groups.willRun.some((i) => i.id === "env-files#secrets"));

  // Every rule the manifest declares is a known selector of the base template's instance, end to end.
  const ids = (adapter.agentConfigManifest.selectableRules ?? []).map((r) => r.id);
  for (const id of ids) {
    const built = buildPlan(real, { only: ["tool:agent-config"], skip: [`rule:agent-config/${id}`], env, home, compare: false, version: "test" });
    assert.equal(built.ok, true, JSON.stringify(built.errors ?? built.error));
    const args = built.plan.invocations.find((i) => i.adapter === "agent-config").command.args;
    assert.equal(args[args.indexOf("--rules") + 1].split(",").includes(id), false, `${id} is off in the command`);
  }
});

test("agent-config: the support matrix shows the any row validated with its proof and the docs list the check", () => {
  const built = matrix.buildMatrix(manifests.builtinManifests());
  const rows = built.rows.filter((r) => r.adapter === "agent-config");
  assert.deepEqual(rows.map((r) => [r.capability, r.stack, r.state]), [["agent-config", "any", "validated"]]);
  assert.ok(rows[0].evidence.tests.length > 0);
  assert.deepEqual(matrix.verifyMatrix(built).filter((p) => /agent-config|env-files/.test(p)), []);
  for (const doc of ["compatibility.en.md", "compatibility.pt-BR.md", "tools.en.md", "tools.pt-BR.md"]) {
    const text = fs.readFileSync(path.resolve(here, "..", "..", "docs", "jgates", doc), "utf8");
    assert.match(text, /agent-config/, doc);
    assert.match(text, /env-files/, doc);
  }
});

const PYTHON = findOnPath("python") ?? findOnPath("python3");
const GIT = findOnPath("git");

test("agent-config and env-files: jgates ci on a governed fixture runs both steps", { skip: PYTHON && GIT ? false : "python or git is not on PATH" }, () => {
  const require = createRequire(import.meta.url);
  const mainFixture = require("../../tests/fixtures/jgates/main-fixture.js");
  const { dir } = mainFixture.createMainFixture();
  const ciHome = tmp("jgates-ac-ci-home-");
  const policyDir = tmp("jgates-ac-ci-policy-");
  const emptyBin = tmp("jgates-ac-ci-bin-");
  try {
    const off = ["lint", "secrets", "sast", "dependencies", "duplication", "iac", "unit", "coverage", "pii"].map((c) => `      capability:${c}:\n        enabled: false\n`).join("");
    write(policyDir, {
      "jgates.yml": "schemaVersion: 1\nextends:\n  - .jgates/profiles.yml\nselection:\n  profile: gate\n",
      ".jgates/profiles.yml": `schemaVersion: 1\nprofiles:\n  gate:\n    label: gate\n    extends: builtin:minimal\n    checks:\n      capability:file-size:\n        enabled: true\n      capability:agent-config:\n        enabled: true\n      tool:env-files:\n        enabled: true\n${off}`,
      ".jgates/quality-policy.json": `${JSON.stringify({ schemaVersion: 1, budgets: { maxFileLines: 5000 } }, null, 2)}\n`,
    });
    const base = { ...process.env, DOCKER_CONTEXT: "", DOCKER_HOST: "tcp://127.0.0.1:1", GITHUB_BASE_REF: "", GITHUB_HEAD_REF: "", GITHUB_SHA: "", GITLAB_CI: "", JGATES_HOME: ciHome, JGATES_PYTHON: PYTHON, JGATES_GIT: GIT, PATH: emptyBin, JGATES_LOCALE: "en" };
    delete base.JGATES_POLICY_DIR;
    delete base.JGATES_NO_CACHE;
    base.JGATES_POLICY_SHA256 = readPolicyBundle(policyDir).bundle.sha256;
    const r = spawnSync(process.execPath, [path.join(dist, "cli", "main.js"), "ci", "--cwd", dir, "--policy", policyDir, "--json"], { encoding: "utf8", env: base, timeout: 600_000 });
    const result = JSON.parse(r.stdout);
    for (const id of [STEP, "env-files#secrets"]) {
      const stage = result.stages.find((s) => s.id === id);
      assert.ok(stage, `${id} ran under the policy: ${result.stages.map((s) => `${s.id}=${s.state}`).join(", ")}`);
      assert.equal(stage.state, "completed", stage.reason);
    }
    assert.equal(result.selection.options.governed, true);
  } finally {
    mainFixture.removeFixture(dir);
  }
});
