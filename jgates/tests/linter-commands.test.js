import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The command the plan gives three tools whose defaults misled a real project:
//   - bandit finds no project configuration by itself, so the plan passes the file the project has;
//   - grype refuses a database older than its own limit, while JGates decides the age of the data (core/data);
//   - git diff --check reports the carriage return of a Windows checkout as trailing whitespace.

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", "dist");
const load = (rel) => import(pathToFileURL(path.join(dist, ...rel.split("/"))).href);
const { buildPlan } = await load("core/plan/index.js");
const { loadLinters } = await load("adapters/linter/index.js");

/** A small Python project on the Strict profile; `files` adds or replaces files. */
function withProject(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-linter-commands-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-linter-commands-home-"));
  try {
    fs.writeFileSync(path.join(dir, "app.py"), "def add(a, b):\n    return a + b\n");
    fs.writeFileSync(path.join(dir, "jgates.yml"), "schemaVersion: 1\nselection:\n  profile: builtin:strict\n");
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
    const result = buildPlan(dir, { compare: false, home, env: { ...process.env, JGATES_HOME: home } });
    assert.equal(result.ok, true, JSON.stringify(result.error ?? null));
    return fn(result.plan);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const commandOf = (plan, tool) => {
  const invocation = plan.invocations.find((i) => i.id === tool);
  assert.ok(invocation, `${tool} is planned: ${plan.invocations.map((i) => i.id).join(", ")}`);
  return invocation.command;
};
const BANDIT_TABLE = '[tool.bandit.assert_used]\nskips = ["*/test_*.py"]\n';

test("bandit is given the project's configuration file, because it reads none by itself", () => {
  withProject({}, (plan) => {
    const { args } = commandOf(plan, "bandit");
    assert.ok(!args.includes("-c") && !args.includes("--ini"), `no configuration, no option: ${args.join(" ")}`);
  });
  withProject({ "pyproject.toml": BANDIT_TABLE }, (plan) => {
    const { args } = commandOf(plan, "bandit");
    assert.deepEqual(args.slice(args.indexOf("-c"), args.indexOf("-c") + 2), ["-c", "pyproject.toml"]);
    assert.ok(args.indexOf("-c") < args.indexOf("--"), "the option comes before the files");
  });
  // The YAML file wins over pyproject.toml, and the .bandit options file is passed apart.
  withProject({ "pyproject.toml": BANDIT_TABLE, ".bandit.yml": "skips: []\n", ".bandit": "[bandit]\nskips = B101\n" }, (plan) => {
    const { args } = commandOf(plan, "bandit");
    assert.deepEqual(args.slice(args.indexOf("-c"), args.indexOf("-c") + 2), ["-c", ".bandit.yml"]);
    assert.deepEqual(args.slice(args.indexOf("--ini"), args.indexOf("--ini") + 2), ["--ini", ".bandit"]);
    const item = plan.groups.willRun.find((i) => i.tool === "bandit");
    const hashed = item.configFiles.map((f) => f.file);
    for (const file of [".bandit", ".bandit.yml", "pyproject.toml"]) assert.ok(hashed.includes(file), `${file} is hashed into the plan: ${hashed.join(", ")}`);
  });
});

test("a descriptor's project configuration entry names hashed files and carries the {config} token", () => {
  const { descriptor } = loadLinters({}).find(({ descriptor }) => descriptor.id === "bandit");
  // An invented tool with bandit's shape and one project entry, loaded through the extra folder.
  const loadWith = (entry) => {
    const extra = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-linter-extra-"));
    try {
      fs.mkdirSync(path.join(extra, "probe-config"));
      const invented = { ...descriptor, id: "probe-config", megalinter: [], configuration: { ...descriptor.configuration, project: [entry] } };
      fs.writeFileSync(path.join(extra, "probe-config", "linter.json"), JSON.stringify(invented));
      return loadLinters({ JGATES_LINTERS_EXTRA_DIR: extra }).some((l) => l.descriptor.id === "probe-config");
    } finally {
      fs.rmSync(extra, { recursive: true, force: true });
    }
  };
  assert.equal(loadWith({ files: ["pyproject.toml"], args: ["-c", "{config}"] }), true);
  assert.throws(() => loadWith({ files: ["other.toml"], args: ["-c", "{config}"] }), /other\.toml, which is not in configuration\.files/);
  assert.throws(() => loadWith({ files: ["pyproject.toml"], args: ["-c"] }), /needs the \{config\} token/);
});

test("grype leaves the age of its database to JGates and does not hide its own errors", () => {
  withProject({}, (plan) => {
    const { args, env } = commandOf(plan, "grype");
    assert.equal(env.GRYPE_DB_VALIDATE_AGE, "false", "JGates decides whether the data is too old (DATA_STALE), with one limit for every scanner");
    assert.equal(env.GRYPE_DB_AUTO_UPDATE, "false");
    assert.ok(!args.includes("--quiet") && !args.includes("-q"), `a failure has to say why on stderr: ${args.join(" ")}`);
  });
});

test("git diff check does not report the carriage return of a Windows checkout", () => {
  withProject({}, (plan) => {
    const { args } = commandOf(plan, "git-diff-check");
    assert.deepEqual(args.slice(0, 2), ["-c", "core.whitespace=cr-at-eol"]);
    assert.ok(args.includes("--check"));
  });
});
