import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { load, readJson, setupWorkspace } from "../../tests/v2/fixtures/semantic-executor/helpers.mjs";

// Run options are defined once (core/semantic/run-options.ts). The registry ships with no product option, so this test
// injects one and follows it through every surface: the resolver (policy, request, project, default), the project's
// default in jgates.yml, a policy that forbids a value, the arguments the server gives its child and the child's own
// check of the plan it was shown, and the same effective value in the plan, request.json, the result, the report of
// the result and the settings hash of a combined run. No model is called: the run has a zero-call budget.

const { RUN_OPTIONS, resolveRunOptions, runOptionSchemas, runOptionFlags, effectiveOptionLines } = await load("core/semantic/run-options.js");
const { buildSemanticPlan, executeSemanticRun, readSemanticRun, SEMANTIC_REQUEST_FILE } = await load("core/semantic/index.js");
const { runFinalReport } = await load("core/semantic/final-report.js");
const { createReportText } = await load("core/semantic/report-text.js");
const { semanticChoiceArgs } = await load("core/semantic-scope/index.js");
const { buildGatePlan, semanticSettingsHash } = await load("core/sequence/index.js");
const { readSemanticPolicy, semanticPolicyFor } = await load("core/policy/semantic.js");
const { loadProjectConfig } = await load("core/config/load/index.js");
const { semanticReportOf, routes: viewRoutes } = await load("server/routes/semantic-views.js");
const { routes: scopeRoutes } = await load("server/routes/semantic-scope.js");
const { routes: runRoutes } = await load("server/routes/semantic-runs.js");
const { routes: configRoutes } = await load("server/routes/semantic.js");
const { parseArgs } = await load("cli/args.js");
const { command: semanticCommand } = await load("cli/commands/semantic.js");
const { command: runCommand } = await load("cli/commands/run.js");
const { setLocale, translator } = await load("i18n/index.js");

setLocale("en");

/** The injected option: an enumeration with a default per rigor that a project may keep a default of. */
const SPEC = {
  id: "check-depth",
  flag: "--check-depth",
  values: ["light", "full", "exhaustive"],
  defaults: { quick: "light", standard: "full", deep: "exhaustive" },
  saved: true,
  requires: null,
  strictness: { light: 0, full: 1, exhaustive: 2 },
};
RUN_OPTIONS.push(SPEC);
test.after(() => {
  const at = RUN_OPTIONS.indexOf(SPEC);
  if (at >= 0) RUN_OPTIONS.splice(at, 1);
});

const route = (routes, method, routePath) => routes.find((r) => r.method === method && r.path === routePath);
const optionOf = (effective) => effective.find((o) => o.id === SPEC.id);

/** A workspace with the mock provider; `defaults` writes the project's default of the option. */
function workspace(t, prefix, { projectDefault = null } = {}) {
  const extra = projectDefault ? ["    defaults:", `      ${SPEC.id}: ${projectDefault}`] : [];
  const ws = setupWorkspace(prefix, { "src/app.js": "exports.answer = () => 42;\n" }, { extra });
  t.after(ws.cleanup);
  delete ws.env.JGATES_POLICY_DIR;
  delete ws.env.JGATES_POLICY_SHA256;
  ws.server = { home: ws.home, projectDir: ws.dir, workspace: { id: null, path: ws.dir, name: "options" }, policyMode: false, version: "0.0.0-test", log: () => undefined };
  return ws;
}

/** Writes .jgates/policy.yml with the rule of the option. */
function writePolicy(ws, rule) {
  fs.mkdirSync(path.join(ws.dir, ".jgates"), { recursive: true });
  const lines = ["schemaVersion: 1", "semantic:", "  options:", `    ${SPEC.id}:`];
  if (rule.require) lines.push(`      require: ${rule.require}`);
  if (rule.forbid) lines.push(`      forbid: [${rule.forbid.join(", ")}]`);
  fs.writeFileSync(path.join(ws.dir, ".jgates", "policy.yml"), `${lines.join("\n")}\n`);
}

/** Runs `jgates semantic <args>` in this process (the injected option exists only here) and returns its JSON output. */
async function semanticCli(args) {
  const parsed = parseArgs(["semantic", ...args, "--json"], (name) => (name === "semantic" ? semanticCommand.options : []));
  assert.equal(parsed.problem, null, JSON.stringify(parsed.problem));
  const out = [];
  const code = await semanticCommand.run({ args: parsed.args, options: parsed.options, lists: parsed.lists, json: true, version: "0.0.0-test", commands: [], t: translator("cli"), stdout: (s) => out.push(s), stderr: () => undefined });
  return { code, doc: JSON.parse(out.join("")) };
}

/** Runs `work` with the process environment of the workspace (the CLI and the routes read process.env). */
async function withEnv(ws, work) {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (!(key in ws.env)) delete process.env[key];
  Object.assign(process.env, ws.env);
  try {
    return await work();
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

test("one option resolves through the four origins: policy, request, project, default", () => {
  const base = { overrides: {}, project: {}, policy: null, rigor: "standard", scope: null };
  assert.deepEqual(optionOf(resolveRunOptions(base).effective), { id: SPEC.id, value: "full", origin: "default", locked: null, allowed: SPEC.values, notApplied: null });
  assert.equal(optionOf(resolveRunOptions({ ...base, rigor: "deep" }).effective).value, "exhaustive");
  assert.deepEqual(optionOf(resolveRunOptions({ ...base, project: { [SPEC.id]: "light" } }).effective).origin, "project");
  const requested = resolveRunOptions({ ...base, project: { [SPEC.id]: "light" }, overrides: { [SPEC.id]: "exhaustive" } });
  assert.deepEqual([optionOf(requested.effective).value, optionOf(requested.effective).origin], ["exhaustive", "request"]);
  const policy = { options: { [SPEC.id]: { require: "exhaustive" } } };
  const governed = resolveRunOptions({ ...base, project: { [SPEC.id]: "exhaustive" }, policy });
  const fixed = optionOf(governed.effective);
  assert.deepEqual([fixed.value, fixed.origin, fixed.allowed], ["exhaustive", "policy", ["exhaustive"]]);
  assert.match(fixed.locked, /requires/);
  assert.deepEqual(governed.blockers, []);
  // A request that contradicts the policy is refused, never turned into the policy's value in silence.
  const contrary = resolveRunOptions({ ...base, policy, overrides: { [SPEC.id]: "light" } });
  assert.deepEqual(contrary.blockers.map((b) => b.code), ["SEMANTIC_POLICY_OPTION"]);
  // An unknown option or value is refused; a policy that forbids the default without a required value is invalid.
  assert.deepEqual(resolveRunOptions({ ...base, overrides: { nope: "x" } }).blockers.map((b) => b.code), ["SEMANTIC_OPTION_UNKNOWN"]);
  assert.deepEqual(resolveRunOptions({ ...base, overrides: { [SPEC.id]: "deepest" } }).blockers.map((b) => b.code), ["SEMANTIC_OPTION_UNKNOWN"]);
  assert.deepEqual(resolveRunOptions({ ...base, policy: { options: { [SPEC.id]: { forbid: ["full"] } } } }).blockers.map((b) => b.code), ["SEMANTIC_POLICY_INVALID"]);
});

test("a policy value that would lower an option is accepted, not applied and named; a stricter one applies (ADR-0028)", () => {
  const base = { overrides: {}, project: {}, policy: null, rigor: "deep", scope: null };
  const withPolicy = (rule, extra = {}) => resolveRunOptions({ ...base, ...extra, policy: { options: { [SPEC.id]: rule } } });
  const notApplied = /requires light for check-depth, which is less strict than exhaustive: accepted, not applied/;

  // A required value below the option's default at this rigor: the default stays, nothing is refused, the value is named.
  const lower = withPolicy({ require: "light" });
  const kept = optionOf(lower.effective);
  assert.deepEqual([kept.value, kept.origin, kept.locked, kept.allowed], ["exhaustive", "default", null, SPEC.values]);
  assert.match(kept.notApplied, notApplied);
  assert.deepEqual(lower.blockers, []);
  assert.match(effectiveOptionLines(lower.effective).find((l) => l.startsWith(`${SPEC.id}:`)), /exhaustive \(default\) - The policy requires light .*not applied/);
  // Below a project default or a request: they stay too, and a value below the requirement is no longer offered.
  const project = optionOf(withPolicy({ require: "full" }, { rigor: "quick", project: { [SPEC.id]: "exhaustive" } }).effective);
  assert.deepEqual([project.value, project.origin, project.allowed], ["exhaustive", "project", ["full", "exhaustive"]]);
  assert.match(project.notApplied, /requires full .*less strict than exhaustive/);
  const requested = withPolicy({ require: "full" }, { rigor: "quick", overrides: { [SPEC.id]: "exhaustive" } });
  assert.deepEqual([optionOf(requested.effective).value, optionOf(requested.effective).origin, requested.blockers], ["exhaustive", "request", []]);

  // A required value stricter than (or equal to) the value in effect applies and fixes it; a request below it is refused.
  const higher = optionOf(withPolicy({ require: "exhaustive" }, { rigor: "quick" }).effective);
  assert.deepEqual([higher.value, higher.origin, higher.allowed, higher.notApplied], ["exhaustive", "policy", ["exhaustive"], null]);
  assert.match(higher.locked, /requires exhaustive/);
  const equal = optionOf(withPolicy({ require: "exhaustive" }).effective);
  assert.deepEqual([equal.value, equal.origin, equal.notApplied], ["exhaustive", "policy", null]);
  const refused = withPolicy({ require: "full" }, { rigor: "quick", overrides: { [SPEC.id]: "light" } });
  assert.deepEqual([optionOf(refused.effective).value, optionOf(refused.effective).origin], ["full", "policy"]);
  assert.deepEqual(refused.blockers.map((b) => b.code), ["SEMANTIC_POLICY_OPTION"]);

  // Forbidding the strictest value would lower the option: accepted, not applied, named; the request keeps it.
  const forbidTop = withPolicy({ forbid: ["exhaustive"] }, { overrides: { [SPEC.id]: "exhaustive" } });
  const top = optionOf(forbidTop.effective);
  assert.deepEqual([top.value, top.origin, top.allowed, forbidTop.blockers], ["exhaustive", "request", SPEC.values, []]);
  assert.match(top.notApplied, /forbids exhaustive for check-depth, which would leave no value as strict: accepted, not applied/);
  // Forbidding a less strict value applies.
  const forbidLow = resolveRunOptions({ ...base, overrides: { validation: "off" }, policy: { options: { validation: { forbid: ["off"] } } } });
  assert.deepEqual([forbidLow.effective.find((o) => o.id === "validation").notApplied, forbidLow.blockers.map((b) => b.code)], [null, ["SEMANTIC_POLICY_OPTION"]]);

  // The real option: validation off on a deep review is not applied, compare on a quick one is.
  const validation = (rule, rigor) => resolveRunOptions({ ...base, rigor, policy: { options: { validation: rule } } }).effective.find((o) => o.id === "validation");
  const off = validation({ require: "off" }, "deep");
  assert.deepEqual([off.value, off.origin], ["validate", "default"]);
  assert.match(off.notApplied, /requires Off \(no optional test\) for Test validation, which is less strict than Generate and validate/);
  assert.deepEqual([validation({ require: "compare" }, "quick").value, validation({ require: "compare" }, "quick").origin], ["compare", "policy"]);
  // The assessment's values are equally strict: a policy value of it always applies.
  const assessment = resolveRunOptions({ ...base, overrides: { assessment: "contributor" }, scope: { mode: "incremental", base: "abc123" }, policy: { options: { assessment: { require: "ordinary" } } } });
  const assessed = assessment.effective.find((o) => o.id === "assessment");
  assert.deepEqual([assessed.value, assessed.origin, assessed.notApplied], ["ordinary", "policy", null]);
  assert.deepEqual(assessment.blockers.map((b) => b.code), ["SEMANTIC_POLICY_OPTION"]);
});

test("the policy of the reviewed workspace and the policy of a governed use cannot lower validation; a stricter value applies", (t) => {
  const ws = workspace(t, "jg-runopt-loosen");
  const write = (dir, rule) => {
    fs.mkdirSync(path.join(dir, ".jgates"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".jgates", "policy.yml"), ["schemaVersion: 1", "semantic:", "  options:", "    validation:", `      require: "${rule}"`, ""].join("\n"));
  };
  const validationOf = (env) => {
    const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env, rigor: "deep" });
    assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
    return plan.effectiveOptions.find((o) => o.id === "validation");
  };
  const lowered = /requires Off \(no optional test\) for Test validation, .*accepted, not applied/;

  // No governed use: the workspace's own policy is read.
  write(ws.dir, "off");
  const local = validationOf(ws.env);
  assert.deepEqual([local.value, local.origin, local.locked], ["validate", "default", null]);
  assert.match(local.notApplied, lowered);
  write(ws.dir, "compare");
  const raised = validationOf(ws.env);
  assert.deepEqual([raised.value, raised.origin, raised.notApplied], ["compare", "policy", null]);

  // A governed use: the policy folder decides, and it cannot lower the option either.
  const policyDir = path.join(ws.root, "policy");
  const governed = { ...ws.env, JGATES_POLICY_DIR: policyDir };
  write(policyDir, "off");
  assert.deepEqual(semanticPolicyFor(ws.dir, null, governed), { options: { validation: { require: "off" } } });
  const governedLow = validationOf(governed);
  assert.deepEqual([governedLow.value, governedLow.origin], ["validate", "default"]);
  assert.match(governedLow.notApplied, lowered);
  write(policyDir, "compare");
  write(ws.dir, "off");
  const governedHigh = validationOf(governed);
  assert.deepEqual([governedHigh.value, governedHigh.origin, governedHigh.notApplied], ["compare", "policy", null]);
});

test("a policy value that is not applied is recorded with the run and named by its result and every copy of its report", async (t) => {
  const ws = workspace(t, "jg-runopt-not-applied");
  writePolicy(ws, { require: "light" });
  const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, budget: { maxCalls: 0 } });
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
  const note = optionOf(plan.effectiveOptions).notApplied;
  assert.match(note, /requires light for check-depth, which is less strict than full: accepted, not applied/);
  const result = await executeSemanticRun({
    workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test", plan,
    request: { schemaVersion: 1, method: plan.methods[0].id, quality: null, budget: { maxCalls: 0 }, scope: null },
  });
  assert.equal(optionOf(readJson(path.join(result.runDir, "result.json")).semanticRun.effectiveOptions).notApplied, note);
  assert.equal(optionOf(readJson(path.join(result.runDir, SEMANTIC_REQUEST_FILE)).effectiveOptions).notApplied, note);
  assert.equal(optionOf(semanticReportOf(readSemanticRun(ws.home, plan.workspace.id, result.runId)).effectiveOptions).notApplied, note);
  const final = runFinalReport(ws.home, plan.workspace.id, result.runId);
  assert.deepEqual(optionOf(final.options), { id: SPEC.id, value: "full", origin: "default", notApplied: note });
  const words = createReportText({ t: (key) => key, tOr: (_key, fallback) => fallback, sections: [] });
  assert.deepEqual(words.policyNotes(final), [note]);
  assert.ok(words.plainText(final).includes(note), "the terminal copy names it");
  assert.ok(words.markdownText(final).includes(`- ${note}`), "the Markdown copy names it");
  assert.ok(words.agentText(final).includes(note), "the copy for an agent names it");
});

test("the option is one schema property and one flag of every surface", () => {
  const schema = runOptionSchemas().options;
  assert.deepEqual(schema.properties[SPEC.id], { enum: SPEC.values });
  assert.ok(runOptionFlags().some((f) => f.name === SPEC.id && f.type === "string"));
  assert.ok(semanticCommand.options.some((o) => o.name === SPEC.id), "jgates semantic has the flag");
  assert.ok(semanticCommand.options.some((o) => o.name === "expect-plan"), "jgates semantic checks the plan it was shown");
  assert.ok(runCommand.options.some((o) => o.name === SPEC.id), "jgates run --gates has the flag");
  // The report's command to run a review again writes each option as --<id> (core/semantic/report-text.ts).
  for (const o of RUN_OPTIONS) assert.equal(o.flag, `--${o.id}`, o.id);
});

test("a project default survives a request that sends no override, on the plan, the options route and the card", async (t) => {
  const ws = workspace(t, "jg-runopt-project", { projectDefault: "light" });
  const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env });
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
  assert.deepEqual([optionOf(plan.effectiveOptions).value, optionOf(plan.effectiveOptions).origin], ["light", "project"]);
  await withEnv(ws, async () => {
    ws.server.workspace.id = plan.workspace.id;
    const options = route(viewRoutes, "GET", "/api/semantic/options").handler({ query: {}, server: ws.server }).json;
    const view = options.runOptions.find((o) => o.id === SPEC.id);
    assert.deepEqual([view.value, view.origin, view.locked, view.allowed, view.saved], ["light", "project", null, SPEC.values, true]);
    // The preview of a request without options says the same, with its origin.
    const preview = route(scopeRoutes, "POST", "/api/semantic/scope/preview").handler({ body: { scope: { mode: "full" } }, server: ws.server }).json;
    assert.deepEqual([optionOf(preview.effectiveOptions).value, optionOf(preview.effectiveOptions).origin], ["light", "project"]);
    // The card shows the saved default as its own field, and saves a new one through the forms engine.
    const card = route(configRoutes, "GET", "/api/semantic").handler({ server: ws.server }).json;
    const field = card.form.fields.find((f) => f.id === `defaults.${SPEC.id}`);
    assert.deepEqual([field.state, field.value, field.path], ["set", "light", ["defaults", SPEC.id]]);
    assert.ok(!card.form.advanced.includes("defaults"), "the defaults block is edited by the card");
    const saved = route(configRoutes, "PUT", "/api/config/semantic").handler({ body: { expectedRevision: card.form.revision, intents: [{ field: `defaults.${SPEC.id}`, op: "set", value: "exhaustive" }] }, server: ws.server }).json;
    assert.equal(saved.save.status, "saved");
    assert.match(fs.readFileSync(path.join(ws.dir, "jgates.yml"), "utf8"), /defaults:\s+check-depth: exhaustive/);
    const after = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env });
    assert.deepEqual([optionOf(after.effectiveOptions).value, optionOf(after.effectiveOptions).origin], ["exhaustive", "project"]);
  });
});

test("a value the policy forbids is refused with SEMANTIC_POLICY_OPTION, by the plan and by the start route", async (t) => {
  const ws = workspace(t, "jg-runopt-forbid");
  writePolicy(ws, { forbid: ["light"] });
  assert.deepEqual(readSemanticPolicy(loadProjectConfig(ws.dir)), { options: { [SPEC.id]: { forbid: ["light"] } } });
  const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, options: { [SPEC.id]: "light" } });
  assert.equal(plan.ready, false);
  assert.ok(plan.blockers.some((b) => b.code === "SEMANTIC_POLICY_OPTION"), JSON.stringify(plan.blockers));
  assert.deepEqual(optionOf(plan.effectiveOptions).allowed, ["full", "exhaustive"]);
  await withEnv(ws, async () => {
    ws.server.workspace.id = plan.workspace.id;
    assert.throws(
      () => route(runRoutes, "POST", "/api/semantic/runs").handler({ body: { options: { [SPEC.id]: "light" } }, server: ws.server }),
      (error) => error.code === "SEMANTIC_NOT_READY" && JSON.stringify(error.details).includes("SEMANTIC_POLICY_OPTION"),
    );
  });
});

test("a policy file that cannot be parsed refuses the review; an empty one sets no rule", (t) => {
  const ws = workspace(t, "jg-runopt-unreadable");
  fs.mkdirSync(path.join(ws.dir, ".jgates"), { recursive: true });
  fs.writeFileSync(path.join(ws.dir, ".jgates", "policy.yml"), "semantic: [options\n");
  const policy = readSemanticPolicy(loadProjectConfig(ws.dir));
  assert.ok(policy?.unreadable, JSON.stringify(policy));
  const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env });
  assert.equal(plan.ready, false);
  assert.ok(plan.blockers.some((b) => b.code === "SEMANTIC_POLICY_INVALID" && b.message.includes("policy.yml")), JSON.stringify(plan.blockers));
  fs.writeFileSync(path.join(ws.dir, ".jgates", "policy.yml"), "schemaVersion: 1\n");
  assert.equal(readSemanticPolicy(loadProjectConfig(ws.dir)), null);
  assert.equal(buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env }).ready, true);
});

test("the child gets the override and the plan hash, and refuses with SEMANTIC_PLAN_CHANGED when the policy changed after the preview", async (t) => {
  const ws = workspace(t, "jg-runopt-child");
  await withEnv(ws, async () => {
    const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, options: { [SPEC.id]: "full" } });
    assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
    const args = semanticChoiceArgs({ options: { [SPEC.id]: "full" }, expectPlan: plan.planHash });
    assert.deepEqual(args, [`--${SPEC.id}=full`, `--expect-plan=${plan.planHash}`]);
    // The child resolves the same choices to the same plan.
    const planned = await semanticCli(["plan", "--cwd", ws.dir, ...args]);
    assert.equal(planned.doc.plan.planHash, plan.planHash);
    assert.deepEqual(optionOf(planned.doc.plan.effectiveOptions), { id: SPEC.id, value: "full", origin: "request", locked: null, allowed: SPEC.values, notApplied: null });
    // The policy now requires a stricter value: the plan the child resolves is not the one shown, so nothing starts.
    writePolicy(ws, { require: "exhaustive" });
    const started = await semanticCli(["run", "--cwd", ws.dir, "--no-interactive", ...args]);
    assert.equal(started.doc.code, "SEMANTIC_PLAN_CHANGED");
    assert.equal(started.code, 3);
    // --resume takes no run option either.
    const resumed = await semanticCli(["run", "--cwd", ws.dir, "--resume", "sem_20261216T101500Z_ab12cd34", `--${SPEC.id}=full`]);
    assert.equal(resumed.doc.code, "RESUME_WITH_CHOICES");
  });
});

test("the same effective value is in the plan, request.json, the result, its report and the settings hash of a combined run", async (t) => {
  const ws = workspace(t, "jg-runopt-same", { projectDefault: "light" });
  const options = { [SPEC.id]: "exhaustive" };
  const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, budget: { maxCalls: 0 }, options });
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
  const expected = { id: SPEC.id, value: "exhaustive", origin: "request", locked: null, allowed: SPEC.values, notApplied: null };
  assert.deepEqual(optionOf(plan.effectiveOptions), expected);
  const result = await executeSemanticRun({
    workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test", plan,
    request: { schemaVersion: 1, method: plan.methods[0].id, quality: null, budget: { maxCalls: 0 }, scope: null, options },
  });
  assert.deepEqual(optionOf(result.semanticRun.effectiveOptions), expected);
  const request = readJson(path.join(result.runDir, SEMANTIC_REQUEST_FILE));
  assert.deepEqual(request.options, options);
  assert.deepEqual(optionOf(request.effectiveOptions), expected);
  const stored = readJson(path.join(result.runDir, "result.json"));
  assert.deepEqual(optionOf(stored.semanticRun.effectiveOptions), expected);
  const report = semanticReportOf(readSemanticRun(ws.home, plan.workspace.id, result.runId));
  assert.deepEqual(optionOf(report.effectiveOptions), { id: SPEC.id, value: "exhaustive", origin: "request", locked: null, notApplied: null });
  // The final report, its copy for an agent and its Markdown name the option, and the command to run it again keeps it.
  const final = runFinalReport(ws.home, plan.workspace.id, result.runId);
  assert.deepEqual(optionOf(final.options), { id: SPEC.id, value: "exhaustive", origin: "request" });
  const words = createReportText({ t: (key) => key, tOr: (_key, fallback) => fallback, sections: [] });
  assert.match(words.reviewedBy(final), /check-depth: exhaustive/);
  assert.match(words.markdownText(final), /check-depth: exhaustive/);
  const agent = words.agentText(final);
  assert.match(agent, /check-depth: exhaustive/);
  assert.equal(final.reviews[0].state, "incomplete", "a review with no call is run again");
  assert.match(agent, /jgates semantic run --method \S+ --check-depth=exhaustive/);

  // A combined run binds the same effective value: the Semantic plan carries it, the request keeps the override, and
  // another value is another settings hash.
  const gate = (opts) => buildGatePlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test", gates: ["quality", "semantic"], semantic: { options: opts } });
  const combined = gate(options);
  assert.ok(combined.semantic, JSON.stringify(combined.blockers));
  assert.deepEqual(optionOf(combined.semantic.effectiveOptions), expected);
  assert.deepEqual(combined.semanticRequest.options, options);
  assert.equal(combined.semanticSettingsHash, semanticSettingsHash(combined.semantic));
  assert.notEqual(gate({ [SPEC.id]: "full" }).semanticSettingsHash, combined.semanticSettingsHash);
  assert.equal(gate(options).semanticSettingsHash, combined.semanticSettingsHash);
  // Without an override the project's default applies, and is bound as well.
  assert.deepEqual(optionOf(gate({}).semantic.effectiveOptions).origin, "project");
});
