import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseArgs } from "../dist/cli/args.js";
import { command as runCommand } from "../dist/cli/commands/run.js";
import { buildAgentContext, reproductionCommand } from "../dist/core/agent-context/index.js";
import { buildPlan } from "../dist/core/plan/index.js";
import { quoteArg } from "../dist/core/plan/request-args.js";
import { loadCatalog, withLocale } from "../dist/i18n/index.js";

const MAIN = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));
const RUN_ID = "run_20261112T100000Z_b6b6b6b6";
const MISSING_FIELDS = ["paths", "base", "head", "skip", "only", "templates"];
const LINT = "capability:lint";
const SECRETS = "capability:secrets";

function resultWith(request, analyzed) {
  return {
    runId: RUN_ID,
    decision: "failed",
    complete: true,
    reduced: false,
    selection: {
      adapter: "plan",
      options: {},
      overrides: [],
      profile: request?.profile ?? "minimal",
      scope: request?.scope ?? "workspace",
      ...(request && { request }),
    },
    analyzed,
    disabled: [],
    findings: [],
    stages: [],
  };
}

function withProject(body) {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-b6-"));
  try {
    const dir = path.join(fixture, "project");
    const home = path.join(fixture, "home");
    for (const folder of ["src/a b", "lib", "--generated", ".jgates/templates"]) {
      fs.mkdirSync(path.join(dir, folder), { recursive: true });
    }
    for (const folder of ["src/a b", "lib", "--generated"]) {
      fs.writeFileSync(path.join(dir, folder, "example.py"), "value = 1\n");
    }
    fs.writeFileSync(path.join(dir, "jgates.yml"), [
      "schemaVersion: 1",
      "selection: { profile: builtin:minimal }",
      "templates:",
      "  - id: base",
      "    source: builtin:base",
      "    activation: always",
      "  - id: extra",
      "    source: .jgates/templates/extra.yml",
      "    activation: manual",
      "",
    ].join("\n"));
    fs.writeFileSync(path.join(dir, ".jgates/templates/extra.yml"), "schemaVersion: 1\nid: extra\n");
    const env = { ...process.env, JGATES_HOME: home, JGATES_CONTAINER_RUNTIME: "jgates-test-no-engine" };
    body({ dir, home, env });
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}

function handoffLine(result) {
  const line = buildAgentContext(result).text.split("\n").find((text) => text.startsWith("jgates run "));
  assert.ok(line, "agent context must contain a run command");
  return line;
}

// These fixtures require whitespace quoting only. Keep spaces inside shell quotes in the same token.
function parseHandoff(line) {
  const words = line.match(/(?:[^\s'"]+|"[^"]*"|'[^']*')+/g) ?? [];
  const [program, ...args] = words.map((word) => word.replace(/"([^"]*)"|'([^']*)'/g, (_, double, single) => double ?? single));
  assert.equal(program, "jgates");
  const parsed = parseArgs(args, (name) => name === "run" ? runCommand.options : []);
  assert.equal(parsed.problem, null, JSON.stringify(parsed.problem));
  assert.equal(parsed.command, "run");
  assert.deepEqual(parsed.args, []);
  return parsed;
}

function requirePlan(result) {
  assert.equal(result.ok, true, JSON.stringify(result.error));
  return result.plan;
}

test("44: the agent handoff round-trips paths and selectors through the run parser and planner", () => {
  withProject(({ dir, home, env }) => {
    const runtime = { home, env, compare: false };
    const request = {
      profile: "builtin:minimal",
      scope: "paths",
      paths: ["src/a b", "lib", "--generated"],
      skip: [LINT],
      only: [SECRETS, "capability:file-size"],
      templates: ["extra"],
    };
    const stored = requirePlan(buildPlan(dir, { ...runtime, ...request }));
    const result = resultWith(stored.selection.request, { snapshot: { kind: "in-place" }, git: { base: null } });
    result.selection.planHash = stored.planHash;
    const line = handoffLine(result);
    const { options, lists } = parseHandoff(line);
    const replay = requirePlan(buildPlan(dir, {
      ...runtime,
      profile: options.profile,
      scope: options.scope,
      paths: lists.path,
      base: options.base,
      head: options.head,
      skip: lists.skip,
      only: lists.only,
      templates: lists.template,
    }));
    assert.deepEqual(replay.selection.request, stored.selection.request);
    assert.equal(replay.planHash, result.selection.planHash);
    assert.equal(options.gates, "quality");
    assert.equal(options.json, true);
    assert.match(line, /(?:^|\s)--path=--generated(?:\s|$)/);
  });
});

test("QA-49: a historical handoff pins the analyzed base and head after checkout moves", () => {
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const result = resultWith(
    { profile: "minimal", scope: "changed", base: "main", head: "feature" },
    { snapshot: { kind: "git-commit", commit: head }, git: { base, head: "c".repeat(40) } },
  );
  const { options } = parseHandoff(handoffLine(result));
  assert.equal(options.scope, "changed");
  assert.equal(options.base, base);
  assert.equal(options.head, head);
  assert.ok(reproductionCommand(result).notes.some((note) => note.code === "REFS_PINNED"));
});

test("QA-49: an in-place handoff says it validates current files", () => {
  const result = resultWith(
    { profile: "minimal", scope: "changed", base: "main" },
    { snapshot: { kind: "in-place", commit: null }, git: { base: "a".repeat(40) } },
  );
  for (const locale of ["en", "pt-BR"]) {
    const expected = loadCatalog("agent-context", locale).agent_context_note_current_files;
    const lines = withLocale(locale, () => buildAgentContext(result).text.split("\n"));
    assert.ok(expected?.trim() && lines.some((line) => line.includes(expected)), `missing current-files notice in ${locale}`);
  }
  assert.ok(reproductionCommand(result).notes.some((note) => note.code === "CURRENT_FILES"));
});

test("QA-49: a legacy handoff names missing fields and omits an unsupported scope", () => {
  const result = resultWith();
  const { options } = parseHandoff(handoffLine(result));
  assert.equal(options.profile, "minimal");
  assert.equal(options.scope, undefined);
  const note = reproductionCommand(result).notes.find(({ code }) => code === "FIELDS_MISSING");
  assert.deepEqual(note?.fields?.toSorted(), [...MISSING_FIELDS].sort());
  const lines = buildAgentContext(result).text.split("\n");
  assert.ok(lines.some((line) => MISSING_FIELDS.every((field) => line.includes(field))), "the handoff must list missing fields");
});

test("44: a plain full handoff keeps the profile and explicitly selects Quality and JSON", () => {
  assert.equal(
    handoffLine(resultWith({ profile: "x", scope: "full" })),
    "jgates run --gates quality --profile x --scope full --json",
  );
});

function cli({ dir, env }, ...args) {
  const run = spawnSync(process.execPath, [MAIN, ...args, "--cwd", dir, "--locale", "en", "--json"], {
    encoding: "utf8",
    env,
    timeout: 30_000,
  });
  assert.equal(run.status, 0, run.error?.message ?? run.stdout + run.stderr);
  const doc = JSON.parse(run.stdout);
  assert.equal(doc.status, "OK");
  return doc;
}

function skipFlags(doc, selectors) {
  return selectors.map((selector) => {
    const item = doc.selection.items.find((entry) => entry.selector === selector);
    assert.ok(item, selector);
    const field = doc.fields[`/checks/${selector}/enabled`];
    assert.equal(doc.config.checks[selector].enabled, item.enabled);
    assert.deepEqual(
      { value: field.value, layer: field.layer, source: field.source },
      { value: false, layer: "call", source: "--skip" },
    );
    return { source: item.decision.source, selector: item.selector, value: item.enabled };
  });
}

test("45: repeated and comma-separated skips resolve to the same settings, overrides and plan", () => {
  withProject((fixture) => {
    const repeated = ["--skip", LINT, "--skip", SECRETS];
    const comma = ["--skip", `${LINT},${SECRETS}`];
    const resolved = cli(fixture, "config", "resolve", "--explain", ...repeated);
    const joined = cli(fixture, "config", "resolve", "--explain", ...comma);
    assert.deepEqual(resolved.config, joined.config);
    assert.deepEqual(resolved.selection.items, joined.selection.items);
    const plan = cli(fixture, "plan", ...repeated).plan;
    const joinedPlan = cli(fixture, "plan", ...comma).plan;
    assert.equal(plan.planHash, joinedPlan.planHash);
    assert.deepEqual(plan.selection.request.skip, [LINT, SECRETS]);
    assert.deepEqual(plan.selection.overrides, joinedPlan.selection.overrides);
    assert.deepEqual(
      plan.selection.overrides.map(({ source, selector, value }) => ({ source, selector, value })),
      skipFlags(resolved, [LINT, SECRETS]),
    );
  });
});

for (const [label, value, quoted] of [
  ["U+201E low double quote", "a„; calc; „b", "'a„; calc; „b'"],
  ["U+201A low single quote", "a‚b$x", "'a‚‚b$x'"],
  ["U+201B reversed single quote", "a‛b$x", "'a‛‛b$x'"],
  ["U+201A beside U+201E", "„‚; calc", "'„‚‚; calc'"],
]) {
  test(`R1: the PowerShell form quotes a value with a ${label} as a literal`, () => {
    assert.equal(quoteArg(value, true), quoted);
  });
}

test("45: a single skip disables only the selected capability", () => {
  withProject((fixture) => {
    const doc = cli(fixture, "config", "resolve", "--explain", "--skip", LINT);
    assert.deepEqual(skipFlags(doc, [LINT]), [{ source: "--skip", selector: LINT, value: false }]);
    const secrets = doc.selection.items.find((item) => item.selector === SECRETS);
    assert.equal(secrets?.enabled, true);
    assert.notEqual(secrets?.decision?.source, "--skip");
  });
});
