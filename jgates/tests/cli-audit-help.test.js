import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "../dist/cli/args.js";
import { workspaceId } from "../dist/core/ids/index.js";

const MAIN = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-cli-audit-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return {
    home,
    preferences(contents) {
      fs.writeFileSync(path.join(home, "preferences.json"), contents);
    },
    cli(args, env = {}) {
      const result = spawnSync(process.execPath, [MAIN, ...args], {
        encoding: "utf8",
        env: { ...process.env, JGATES_HOME: home, JGATES_LOCALE: "", JGATES_EXTRA_COMMANDS_DIR: "", ...env },
        timeout: 60_000,
      });
      assert.ifError(result.error);
      return result;
    },
  };
}

function json(result, status = 0) {
  assert.equal(result.status, status, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

test("the pure parser consumes global values before the command and retains repeated command options", () => {
  const specsFor = (name) => name === "profiles"
    ? [
        { name: "skip", type: "string" },
        { name: "replace", type: "boolean" },
      ]
    : [];
  const argv = Object.freeze(["--locale", "en", "--skip=one", "profiles", "create", "demo", "--skip", "two", "--locale=pt-BR", "--replace", "-h"]);
  const parsed = parseArgs(argv, specsFor);
  assert.equal(parsed.command, "profiles");
  assert.deepEqual(parsed.args, ["create", "demo"]);
  assert.deepEqual(parsed.options, { locale: "pt-BR", skip: "two", replace: true, help: true });
  assert.deepEqual(parsed.lists, { locale: ["en", "pt-BR"], skip: ["one", "two"] });
  assert.equal(parsed.problem, null);
  const invalid = parseArgs(["--locale", "--json", "history"], specsFor);
  assert.equal(invalid.command, "history");
  assert.equal(invalid.options.json, true);
  assert.deepEqual(invalid.problem, { kind: "missing_value", name: "--locale" });
  const shortOption = parseArgs(["--locale", "-h", "history"], specsFor);
  assert.equal(shortOption.command, "history");
  assert.deepEqual(shortOption.options, { help: true });
  assert.deepEqual(shortOption.problem, { kind: "missing_value", name: "--locale" });
  assert.equal(parseArgs(["profiles", "--skip", "-1"], specsFor).options.skip, "-1");
});

test("both command help forms use the same content and JSON selects the requested command", (t) => {
  const { cli } = fixture(t);
  const suffix = cli(["--locale", "en", "run", "--help"]);
  const explicit = cli(["help", "run", "--locale=en"]);
  assert.equal(suffix.status, 0, suffix.stderr);
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(suffix.stdout, explicit.stdout);
  assert.match(suffix.stdout, /Usage: jgates run \[options\]/);
  for (const flag of ["enable-pii", "enable-secrets", "disable-iac", "run-project-tests", "enable-coverage", "sequence-id"]) {
    assert.ok(suffix.stdout.includes(`--${flag}`), flag);
  }
  assert.match(suffix.stdout, /--locale <en\|pt-BR>/);
  const scoped = json(cli(["run", "-h", "--json"]));
  assert.deepEqual(scoped.commands.map((command) => command.name), ["run"]);
  assert.ok(scoped.commands[0].options.some((option) => option.name === "--sequence-id"));
  assert.equal(json(cli(["help", "no-such-command", "--json"]), 3).error.code, "UNKNOWN_COMMAND");
});

test("CLI help advertises the implemented subcommands, flags and native provider login", (t) => {
  const { cli } = fixture(t);
  const catalog = json(cli(["help", "--locale", "en", "--json"]));
  const byName = new Map(catalog.commands.map((command) => [command.name, command]));
  for (const [name, expected] of Object.entries({
    api: ["routes", "GET", "POST", "PUT", "DELETE"],
    baseline: ["clear", "compare"],
    coverage: ["level", "not-applicable", "undo"],
    history: ["unpreserve"],
    profiles: ["save", "delete", "rename"],
    waivers: ["list", "remove"],
    workspaces: ["add"],
  })) {
    for (const subcommand of expected) assert.ok(byName.get(name).subcommands.includes(subcommand), `${name} ${subcommand}`);
  }
  for (const [name, expected] of Object.entries({
    ui: ["host", "port"],
    uninstall: ["only-workspace"],
    profiles: ["label", "description", "replace"],
  })) {
    for (const flag of expected) assert.ok(byName.get(name).options.some((option) => option.name === `--${flag}`), `${name} --${flag}`);
  }
  const tools = byName.get("tools");
  assert.equal(tools.subcommands.length, 13);
  assert.match(tools.description, /custom adapters/);
  const toolsHelp = cli(["tools", "--help"]);
  assert.equal(toolsHelp.status, 0, toolsHelp.stderr);
  const toolsError = json(cli(["tools", "no-such-action", "--json"]), 3);
  for (const subcommand of tools.subcommands) {
    assert.ok(toolsHelp.stdout.includes(`  ${subcommand}`), subcommand);
    assert.ok(toolsError.error.fix.includes(subcommand), subcommand);
  }
  for (const flag of ["database", "entry", "packs"]) assert.ok(toolsHelp.stdout.includes(`--${flag}`), flag);
  const providers = cli(["providers", "--help"]);
  assert.equal(providers.status, 0, providers.stderr);
  for (const login of ["claude auth login", "codex login", "opencode auth login", "agy login"]) {
    assert.ok(providers.stdout.includes(login), login);
  }
});

test("CLI locale precedence is flag, environment, saved preference, then the product default (pt-BR)", (t) => {
  const { cli, preferences } = fixture(t);
  assert.match(cli(["help"]).stdout, /Uso: jgates/);
  preferences('{ "schemaVersion": 1, "theme": "system", "language": "en" }');
  assert.match(cli(["help"]).stdout, /Usage: jgates/);
  assert.match(cli(["help"], { JGATES_LOCALE: "pt-BR" }).stdout, /Uso: jgates/);
  assert.match(cli(["help"], { JGATES_LOCALE: "en" }).stdout, /Usage: jgates/);
  const localized = cli(["help", "tools", "--locale", "pt-BR"], { JGATES_LOCALE: "en" });
  assert.match(localized.stdout, /Subcomandos:/);
  assert.match(localized.stdout, /Lista, inspeciona e configura ferramentas/);
  assert.doesNotMatch(localized.stdout, /Lists, inspects and configures tools/);
  // An unsupported JGATES_LOCALE is not a choice: the saved preference decides.
  assert.match(cli(["help"], { JGATES_LOCALE: "fr" }).stdout, /Usage: jgates/);
  preferences('{ "schemaVersion": 1, "theme": "system", "language": "pt-BR" }');
  const bad = json(cli(["--locale=fr", "--json", "help"]), 3);
  assert.equal(bad.error.code, "BAD_LOCALE");
  assert.match(bad.error.message, /Idioma não suportado/);
  const unknown = json(cli(["--not-a-flag", "--locale", "pt-BR", "help", "--json"]), 3);
  assert.equal(unknown.error.code, "UNKNOWN_FLAG");
  assert.match(unknown.error.message, /Opção desconhecida/);
  preferences('{"language": "fr"}');
  assert.match(cli(["help"]).stdout, /Uso: jgates/);
  preferences("{");
  assert.match(cli(["help"]).stdout, /Uso: jgates/);
});

test("profiles rename uses the guarded profile writer and updates dependent profiles and the default", (t) => {
  const { cli, home } = fixture(t);
  const project = path.join(home, "project");
  fs.mkdirSync(path.join(project, ".jgates"), { recursive: true });
  const root = path.join(project, "jgates.yml");
  const profiles = path.join(project, ".jgates", "profiles.yml");
  const rootBefore = "schemaVersion: 1\nselection:\n  profile: daily\n";
  const profilesBefore = "schemaVersion: 1\nprofiles:\n  daily:\n    extends: builtin:standard\n  stricter:\n    extends: daily\n";
  fs.writeFileSync(root, rootBefore);
  fs.writeFileSync(profiles, profilesBefore);
  const rename = (...args) => cli(["profiles", "rename", ...args, "--cwd", project, "--json"]);

  assert.equal(json(rename("daily"), 3).error.code, "PROFILE_NEW_ID_REQUIRED");
  assert.equal(json(rename("daily", "renamed", "--if-match", "0".repeat(64)), 3).error.code, "REVISION_CONFLICT");
  assert.equal(fs.readFileSync(root, "utf8"), rootBefore);
  assert.equal(fs.readFileSync(profiles, "utf8"), profilesBefore);
  const changed = json(rename("daily", "renamed"));
  assert.equal(changed.id, "daily");
  assert.equal(changed.to, "renamed");
  const listed = json(cli(["profiles", "list", "--cwd", project, "--json"]));
  assert.equal(listed.default, "renamed");
  assert.ok(listed.profiles.some((profile) => profile.id === "stricter" && profile.extends === "renamed"));
  assert.ok(!listed.profiles.some((profile) => profile.id === "daily"));
  assert.match(cli(["profiles", "--help"]).stdout, /rename <id> <new-id>/);
});

test("doctor still accepts --fix and reports readiness without deprecation", (t) => {
  const { cli, home } = fixture(t);
  const result = json(cli(["doctor", "--fix", "--no-interactive", "--cwd", home, "--json"], {
    JGATES_CONTAINER_RUNTIME: path.join(home, "missing-runtime"),
    JGATES_IMAGE_JSON: "",
  }));
  assert.ok(result.readiness);
  assert.ok(result.session);
  assert.deepEqual(result.session.outcomes, []);
  assert.ok(!Object.hasOwn(result, "deprecated"));
});

test("an argument a command does not take is refused, never ignored", (t) => {
  const { cli, home } = fixture(t);
  for (const args of [["baseline", "clear", "extra"], ["baseline", "show", "extra"], ["history", "preserve", "run_1", "extra"], ["report", "run_1", "extra"], ["workspaces", "list", "extra"], ["hooks", "install", "pre-commit", "extra"]]) {
    const refused = json(cli([...args, "--cwd", home, "--json"]), 3);
    assert.equal(refused.error.code, "UNEXPECTED_ARGUMENT", args.join(" "));
    assert.match(refused.error.message, /extra/);
    assert.ok(refused.error.fix.startsWith("Use"), `${args.join(" ")}: ${refused.error.fix}`);
  }
});

test("a command without its subcommand says that it is missing, not that an empty one is unknown", (t) => {
  const { cli, home } = fixture(t);
  const env = { APPDATA: home, XDG_CONFIG_HOME: home };
  for (const command of ["pii", "secrets", "providers", "hooks", "deps"]) {
    const missing = json(cli([command, "--json"], env), 3);
    assert.equal(missing.error.code, "MISSING_SUBCOMMAND", command);
    const unknown = json(cli([command, "no-such-action", "--json"], env), 3);
    assert.match(unknown.error.code, /^UNKNOWN_(ACTION|SUBCOMMAND)$/, command);
    assert.match(unknown.error.message, /no-such-action/);
    assert.equal(missing.error.fix, unknown.error.fix, command);
  }
});

test("report --format text --json is one JSON document that holds the text", (t) => {
  const { cli, home } = fixture(t);
  const project = path.join(home, "project");
  fs.mkdirSync(project);
  const runId = "run_20260101T000000Z_0000aaaa";
  const dir = path.join(home, "workspaces", workspaceId(project), "runs", runId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify({ schemaVersion: 1, runId, startedAt: "2026-01-01T00:00:00.000Z", decision: "passed", complete: true, reduced: false, exitCode: 0, requirements: [], stages: [], findings: [], disabled: [], metrics: [], architecture: [], unsatisfied: [], warnings: [], blockingViolations: 0, selection: { adapter: "plan", options: {}, overrides: [], profile: "standard", scope: "workspace" }, workspace: { id: "w", path: project } }));
  const text = cli(["report", runId, "--format", "text", "--cwd", project]);
  assert.equal(text.status, 0, text.stderr);
  const doc = json(cli(["report", runId, "--format", "text", "--cwd", project, "--json"]));
  assert.deepEqual([doc.status, doc.runId, doc.format, doc.text], ["OK", runId, "text", text.stdout]);
});

test("errors name what to do in words: a damaged tools file, a project without jgates.yml, a comparison format", (t) => {
  const { cli, home } = fixture(t);
  const project = path.join(home, "project");
  fs.mkdirSync(path.join(project, ".jgates"), { recursive: true });
  const missing = cli(["profiles", "list", "--cwd", project, "--locale", "en"]);
  if (missing.status !== 0) assert.match(missing.stderr, /jgates init/);
  fs.writeFileSync(path.join(project, "jgates.yml"), "schemaVersion: 1\nextends:\n  - .jgates/tools.yml\n");
  fs.writeFileSync(path.join(project, ".jgates", "tools.yml"), "tools: [\n");
  for (const locale of ["en", "pt-BR"]) {
    const damaged = cli(["tools", "add-custom", "mine", "--command", "mine", "--capability", "lint", "--cwd", project, "--locale", locale]);
    assert.equal(damaged.status, 3, damaged.stdout + damaged.stderr);
    assert.match(damaged.stderr, /TOOLS_FILE_INVALID/);
    assert.match(damaged.stderr, /\.jgates\/tools\.yml/);
    assert.doesNotMatch(damaged.stderr, /extension_add_/);
  }
  const compare = json(cli(["semantic", "compare", "sem_20260101T000000Z_aaaaaaaa", "sem_20260101T000001Z_bbbbbbbb", "--format", "xml", "--cwd", project, "--json"]), 3);
  assert.equal(compare.error.code, "BAD_FORMAT");
});

test("a reader that leaves early does not make the CLI print a stack trace", async (t) => {
  const { home } = fixture(t);
  const child = spawn(process.execPath, [MAIN, "help", "--json"], { env: { ...process.env, JGATES_HOME: home }, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  child.stdout.destroy();
  await once(child, "close");
  assert.equal(stderr, "");
});