import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { load, setupWorkspace } from "../../tests/v2/fixtures/semantic-executor/helpers.mjs";

// The validation option (run option `validation`) and what it selects (core/regressions/validation-plan.ts). One fixture
// of proposals is planned under the four values and the three rigors; a quick review with an explicit `validate`
// validates the important and blocking ones; every proposal left out carries a code and a reason; the property method
// writes no optional test under `off`; and the option makes the round trip of every run option: set in the setup
// request, saved as the project's default, fixed by a policy, and read back the same on the plan, the preview and the
// CLI. Nothing runs a test and no model is called.

const { validationPlan, validationForecast, validationCandidatesOf, validationModeOf, VALIDATION_MODES } = await load("core/regressions/validation-plan.js");
const { proposalsFile, PROPOSALS_FILE, sha256 } = await load("core/regressions/proposals.js");
const { RUN_OPTIONS, resolveRunOptions, runOptionSchemas } = await load("core/semantic/run-options.js");
const { buildSemanticPlan } = await load("core/semantic/index.js");
const { propertyReasoningModule, PROPERTY_MAX_PROPOSALS } = await load("core/semantic-modules/property/index.js");
const { routes: scopeRoutes } = await load("server/routes/semantic-scope.js");
const { parseArgs } = await load("cli/args.js");
const { command: semanticCommand } = await load("cli/commands/semantic.js");
const { setLocale, translator } = await load("i18n/index.js");

setLocale("en");

const RIGORS = ["quick", "standard", "deep"];
const RUN = "sem_20261216T101500Z_ab12cd34";
const SEED = "sem_20261215T090000Z_00ff00ff";

const tmp = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
};

/** Writes a run folder's proposals document and an investigation record that lists its SHA-256 (as a finished run does). */
function writeProposals(runDir, doc, { listedAs = null } = {}) {
  const file = path.join(runDir, ...PROPOSALS_FILE.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const content = typeof doc === "string" ? doc : `${JSON.stringify(doc, null, 2)}\n`;
  fs.writeFileSync(file, content);
  const investigation = { artifacts: { module: [{ path: PROPOSALS_FILE, sha256: listedAs ?? sha256(content) }] } };
  fs.writeFileSync(path.join(runDir, "evidence", "investigation.json"), JSON.stringify(investigation));
  return content;
}

const expected = { failure: "expected 0", assertion: "bound holds", controls: ["empty input"] };
const nodeTest = (name) => ({ file: `${name}.test.mjs`, content: `import test from "node:test";\nimport assert from "node:assert";\ntest("bound holds", () => assert.equal(1, 1)); // ${name}\n` });

/**
 * The fixture: one run with seven proposals and the occurrence each is about.
 *   P1 node:test  C1 confirmed important      P5 node:test  no finding
 *   P2 node:test  C2 open blocking            P6 pytest     C5 confirmed blocking
 *   P3 node:test  C3 confirmed suggestion     P7 scenario   C1
 *   P4 node:test  C4 rejected important (discarded)
 */
function fixtureRun(root) {
  const runDir = path.join(root, RUN);
  const link = (candidate) => ({ stage: "invariants", candidate, candidateStatus: null, invariant: null, occurrence: candidate ? `${RUN}/${candidate}` : null });
  const tests = proposalsFile(runDir, "property-reasoning", [
    { ...nodeTest("p1"), title: "P1", rationale: "r", origin: link("C1"), execution: null, expected },
    { ...nodeTest("p2"), title: "P2", rationale: "r", origin: link("C2"), execution: null, expected },
    { ...nodeTest("p3"), title: "P3", rationale: "r", origin: link("C3"), execution: null, expected },
    { ...nodeTest("p4"), title: "P4", rationale: "r", origin: link("C4"), execution: null, expected },
    { ...nodeTest("p5"), title: "P5", rationale: "r", origin: link(null), execution: null, expected },
    { file: "test_p6.py", content: "def test_bound_holds():\n    assert 1 == 1\n", title: "P6", rationale: "r", origin: link("C5"), execution: null, expected },
  ]);
  const doc = JSON.parse(tests.content);
  doc.proposals.push({ id: "P7", kind: "scenario", title: "P7", rationale: "r", origin: { runId: RUN, method: "property-reasoning", ...link("C1") }, execution: null, status: "proposed" });
  writeProposals(runDir, doc);
  const occurrences = {
    [`${RUN}/C1`]: { status: "confirmed", severity: "important" },
    [`${RUN}/C2`]: { status: "open", severity: "blocking" },
    [`${RUN}/C3`]: { status: "confirmed", severity: "suggestion" },
    [`${RUN}/C4`]: { status: "rejected", severity: "important" },
    [`${RUN}/C5`]: { status: "confirmed", severity: "blocking" },
  };
  return { runDir, candidates: validationCandidatesOf(runDir, (ref) => occurrences[ref] ?? null) };
}

const ref = (id) => `${RUN}/${id}`;
const refs = (...ids) => ids.map(ref);
const codes = (plan) => Object.fromEntries(plan.skipped.map((s) => [s.ref.slice(RUN.length + 1), s.code]));

test("the option is one entry of the registry: four values, a default per rigor, a saved project default, no condition", () => {
  const spec = RUN_OPTIONS.find((o) => o.id === "validation");
  assert.deepEqual(spec, { id: "validation", flag: "--validation", values: ["off", "generate", "validate", "compare"], defaults: { quick: "generate", standard: "validate", deep: "validate" }, saved: true, requires: null, strictness: { off: 0, generate: 1, validate: 2, compare: 3 } });
  assert.deepEqual([...VALIDATION_MODES], spec.values);
  assert.deepEqual(runOptionSchemas().options.properties.validation, { enum: spec.values });
  const t = translator("run-options");
  for (const key of ["label", "help", ...spec.values]) assert.notEqual(t(`semopt_validation_${key}`), `semopt_validation_${key}`, `the word semopt_validation_${key} exists`);
});

test("the four values under the three rigors select from one fixture, confirmed and most severe first", (t) => {
  const { candidates } = fixtureRun(tmp(t, "jg-valplan"));
  assert.equal(candidates.length, 7);
  const unfit = { P7: "PROPOSAL_SCENARIO" };
  for (const rigor of RIGORS) {
    // Off and generate run nothing, whatever the rigor, and say so for every proposal.
    for (const [mode, code] of [["off", "VALIDATION_OFF"], ["generate", "VALIDATION_GENERATE_ONLY"]]) {
      const plan = validationPlan({ mode, rigor, candidates });
      assert.deepEqual([plan.mode, plan.eligible, plan.order], [mode, [], []], `${mode} ${rigor}`);
      assert.deepEqual(codes(plan), { P1: code, P2: code, P3: code, P4: code, P5: code, P6: code, ...unfit }, `${mode} ${rigor}`);
    }
    // Validate and compare select the same proposals: compare only adds what each one runs against.
    for (const mode of ["validate", "compare"]) {
      const plan = validationPlan({ mode, rigor, candidates });
      if (rigor === "deep") {
        assert.deepEqual(plan.order, refs("P6", "P1", "P3", "P2", "P5"), `${mode} deep`);
        assert.deepEqual(codes(plan), { P4: "PROPOSAL_DISCARDED", ...unfit });
      } else {
        assert.deepEqual(plan.order, refs("P6", "P1", "P2"), `${mode} ${rigor}`);
        assert.deepEqual(codes(plan), { P3: "PROPOSAL_BELOW_SEVERITY", P4: "PROPOSAL_DISCARDED", P5: "PROPOSAL_NOT_LINKED", ...unfit }, `${mode} ${rigor}`);
      }
      assert.deepEqual(new Set(plan.eligible.map((e) => e.ref)), new Set(plan.order));
      for (const e of plan.eligible) assert.ok(e.reason.length > 10 && !e.reason.startsWith("semopt_"), `a reason for ${e.ref}`);
    }
  }
});

test("each rigor's default and a quick review with an explicit validate", (t) => {
  const { candidates } = fixtureRun(tmp(t, "jg-valplan-quick"));
  const modeAt = (rigor, overrides = {}) => validationModeOf(resolveRunOptions({ overrides, project: {}, policy: null, rigor, scope: null }).effective, rigor);
  assert.deepEqual(RIGORS.map((r) => modeAt(r)), ["generate", "validate", "validate"]);
  assert.deepEqual(validationPlan({ mode: modeAt("quick"), rigor: "quick", candidates }).order, []);
  // An explicit option applies as chosen at every rigor: quick validates the important and blocking ones.
  const explicit = modeAt("quick", { validation: "validate" });
  assert.equal(explicit, "validate");
  assert.deepEqual(validationPlan({ mode: explicit, rigor: "quick", candidates }).order, refs("P6", "P1", "P2"));
  // A discarded proposal runs only when asked for by reference.
  const asked = validationPlan({ mode: "validate", rigor: "standard", candidates, requested: [ref("P4")] });
  assert.ok(asked.order.includes(ref("P4")));
  assert.match(asked.eligible.find((e) => e.ref === ref("P4")).reason, /reference/);
});

test("tampered, malformed, unsupported and scenario proposals are skipped with a code and a reason", (t) => {
  const root = tmp(t, "jg-valplan-skip");
  // A proposals file changed after the run recorded it: every proposal in it is tampered.
  const changedDir = path.join(root, SEED);
  const written = proposalsFile(changedDir, "property-reasoning", [{ ...nodeTest("x"), title: "X", rationale: "r", origin: { stage: "invariants", candidate: null, candidateStatus: null, invariant: null, occurrence: null }, execution: null, expected }]);
  writeProposals(changedDir, written.content, { listedAs: "0".repeat(64) });
  const changed = validationCandidatesOf(changedDir, () => null);
  assert.deepEqual(changed.map((c) => [c.ref, c.tampered]), [[`${SEED}/P1`, true]]);
  // A proposals file that is not a proposals document: one malformed entry for the whole file.
  const brokenDir = path.join(root, "sem_20261214T080000Z_11aa22bb");
  writeProposals(brokenDir, "{ not json");
  const broken = validationCandidatesOf(brokenDir, () => null);
  assert.deepEqual(broken.map((c) => [c.ref, c.proposal]), [["sem_20261214T080000Z_11aa22bb/*", null]]);
  // A run that wrote no proposal has no candidate.
  assert.deepEqual(validationCandidatesOf(path.join(root, "sem_20261213T070000Z_33cc44dd"), () => null), []);
  // A proposal whose runner no approved recipe takes, and one whose content no longer matches its digest.
  const own = JSON.parse(written.content).proposals[0];
  const unsupported = { ref: "sem_x/P9", proposal: { ...own, runner: "pytest" }, tampered: false, occurrence: { status: "confirmed", severity: "blocking" } };
  const edited = { ref: "sem_x/P8", proposal: { ...own, content: `${own.content}// edited\n` }, tampered: false, occurrence: { status: "confirmed", severity: "blocking" } };
  const scenario = { ref: "sem_x/P7", proposal: { ...own, kind: "scenario" }, tampered: false, occurrence: { status: "confirmed", severity: "blocking" } };
  for (const rigor of RIGORS) {
    const plan = validationPlan({ mode: "validate", rigor, candidates: [...changed, ...broken, unsupported, edited, scenario], requested: [unsupported.ref, edited.ref] });
    assert.deepEqual(plan.order, [], "a request never runs an unfit proposal");
    assert.deepEqual(
      plan.skipped.map((s) => [s.ref, s.code]),
      [[`${SEED}/P1`, "PROPOSAL_TAMPERED"], ["sem_20261214T080000Z_11aa22bb/*", "PROPOSAL_MALFORMED"], ["sem_x/P9", "PROPOSAL_RUNNER_UNSUPPORTED"], ["sem_x/P8", "PROPOSAL_TAMPERED"], ["sem_x/P7", "PROPOSAL_SCENARIO"]],
    );
    for (const s of plan.skipped) assert.ok(s.reason.length > 10 && !s.reason.startsWith("semopt_"), `a reason for ${s.code}`);
  }
});

test("the forecast states the mode and an upper bound before any proposal exists", () => {
  const plan = (rigor, value, methods, reproduction = null) => ({ rigor, effectiveOptions: value ? [{ id: "validation", value }] : [], methods: methods.map((id) => ({ id })), reproduction });
  assert.deepEqual(validationForecast(plan("standard", null, ["property-reasoning"])), { mode: "validate", upTo: PROPERTY_MAX_PROPOSALS, runners: ["node:test", "pytest"] });
  assert.deepEqual(validationForecast(plan("quick", null, ["property-reasoning"])), { mode: "generate", upTo: 0, runners: [] });
  assert.deepEqual(validationForecast(plan("deep", "off", ["property-reasoning"])), { mode: "off", upTo: 0, runners: [] });
  assert.deepEqual(validationForecast(plan("quick", "compare", ["property-reasoning", "confirm-by-reproduction"], { findingsToTry: 3 })), { mode: "compare", upTo: PROPERTY_MAX_PROPOSALS + 3, runners: ["node:test", "pytest"] });
  assert.deepEqual(validationForecast(plan("standard", "validate", ["general-review"])), { mode: "validate", upTo: 0, runners: [] });
});

test("the property method writes no optional test under off, and writes it otherwise", (t) => {
  const invariant = { id: "I1", kind: "boundary", target: { path: "src/app.js", line: 1 }, statement: "for every n, clamp(n) <= max", domain: "integers", status: "holds", counterexample: null, test: nodeTest("clamp"), expected };
  const finalize = (value) => {
    const runDir = tmp(t, "jg-valplan-property");
    if (value) fs.writeFileSync(path.join(runDir, "plan.json"), JSON.stringify({ effectiveOptions: [{ id: "validation", value, origin: "request", locked: null, allowed: [] }] }));
    return propertyReasoningModule().finalize({ stages: [], accepted: { invariants: { invariants: [invariant] } }, candidates: [], runDir, now: new Date(), inputs: undefined });
  };
  const off = finalize("off");
  assert.deepEqual(off.files.map((f) => f.path), ["evidence/property-reasoning/invariants.json"]);
  assert.equal(off.report.proposals, 0);
  assert.equal(JSON.parse(off.files[0].content).invariants[0].test, null);
  for (const value of ["generate", "validate", "compare", null]) {
    const out = finalize(value);
    assert.deepEqual(out.files.map((f) => f.path), ["evidence/property-reasoning/invariants.json", PROPOSALS_FILE], String(value));
    assert.equal(out.report.proposals, 1);
  }
});

/** A workspace with the mock provider; `projectDefault` writes the project's default of the option. */
function workspace(t, prefix, { projectDefault = null } = {}) {
  const extra = projectDefault ? ["    defaults:", `      validation: ${projectDefault}`] : [];
  const ws = setupWorkspace(prefix, { "src/app.js": "exports.clamp = (n, max) => (n > max ? max : n);\n" }, { extra });
  t.after(ws.cleanup);
  delete ws.env.JGATES_POLICY_DIR;
  delete ws.env.JGATES_POLICY_SHA256;
  ws.server = { home: ws.home, projectDir: ws.dir, workspace: { id: null, path: ws.dir, name: "validation" }, policyMode: false, version: "0.0.0-test", log: () => undefined };
  return ws;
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

async function planCli(ws, args) {
  const parsed = parseArgs(["semantic", "plan", "--cwd", ws.dir, ...args, "--json"], (name) => (name === "semantic" ? semanticCommand.options : []));
  assert.equal(parsed.problem, null, JSON.stringify(parsed.problem));
  const out = [];
  await semanticCommand.run({ args: parsed.args, options: parsed.options, lists: parsed.lists, json: true, version: "0.0.0-test", commands: [], t: translator("cli"), stdout: (s) => out.push(s), stderr: () => undefined });
  return JSON.parse(out.join("")).plan;
}

const preview = (ws, body) => scopeRoutes.find((r) => r.method === "POST" && r.path === "/api/semantic/scope/preview").handler({ body: { scope: { mode: "full" }, ...body }, server: ws.server }).json;
const validationOf = (effective) => effective.find((o) => o.id === "validation");

test("set in the setup request, saved as the project's default, fixed by a policy: read back the same everywhere", async (t) => {
  // Set in the request: the preview of the setup screen and the CLI flag resolve the same value and forecast.
  const ws = workspace(t, "jg-valplan-request");
  await withEnv(ws, async () => {
    const seen = preview(ws, { rigor: "quick", options: { validation: "compare" } });
    assert.deepEqual([validationOf(seen.effectiveOptions).value, validationOf(seen.effectiveOptions).origin, seen.validation.mode], ["compare", "request", "compare"]);
    const cli = await planCli(ws, ["--rigor", "quick", "--validation=compare"]);
    assert.deepEqual([validationOf(cli.effectiveOptions).value, validationOf(cli.effectiveOptions).origin, cli.validation.mode], ["compare", "request", "compare"]);
    // Left alone, the rigor's default applies and the preview says so.
    const inherited = preview(ws, { rigor: "quick" });
    assert.deepEqual([validationOf(inherited.effectiveOptions).value, validationOf(inherited.effectiveOptions).origin, inherited.validation.upTo], ["generate", "default", 0]);
  });

  // Saved as the project's default: a request without the option inherits it on every surface.
  const saved = workspace(t, "jg-valplan-project", { projectDefault: "off" });
  const plan = buildSemanticPlan({ workspacePath: saved.dir, home: saved.home, env: saved.env, rigor: "deep" });
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
  assert.deepEqual([validationOf(plan.effectiveOptions).value, validationOf(plan.effectiveOptions).origin, plan.validation.mode], ["off", "project", "off"]);
  await withEnv(saved, async () => {
    saved.server.workspace.id = plan.workspace.id;
    const seen = preview(saved, { rigor: "deep" });
    assert.deepEqual([validationOf(seen.effectiveOptions).origin, seen.validation.mode], ["project", "off"]);
    const cli = await planCli(saved, ["--rigor", "deep"]);
    assert.deepEqual([validationOf(cli.effectiveOptions).origin, cli.validation.mode], ["project", "off"]);
  });

  // Fixed by a policy: the value is locked, a request for a less strict one is refused, and a stricter one stays allowed.
  const governed = workspace(t, "jg-valplan-policy");
  fs.mkdirSync(path.join(governed.dir, ".jgates"), { recursive: true });
  fs.writeFileSync(path.join(governed.dir, ".jgates", "policy.yml"), ["schemaVersion: 1", "semantic:", "  options:", "    validation:", "      require: validate", ""].join("\n"));
  const locked = buildSemanticPlan({ workspacePath: governed.dir, home: governed.home, env: governed.env, rigor: "quick" });
  const option = validationOf(locked.effectiveOptions);
  assert.deepEqual([option.value, option.origin, option.allowed, locked.validation.mode], ["validate", "policy", ["validate", "compare"], "validate"]);
  assert.match(option.locked, /requires/);
  const refused = buildSemanticPlan({ workspacePath: governed.dir, home: governed.home, env: governed.env, options: { validation: "off" } });
  assert.equal(refused.ready, false);
  assert.ok(refused.blockers.some((b) => b.code === "SEMANTIC_POLICY_OPTION"), JSON.stringify(refused.blockers));
  await withEnv(governed, async () => {
    const seen = preview(governed, { rigor: "quick" });
    assert.deepEqual([validationOf(seen.effectiveOptions).origin, seen.validation.mode], ["policy", "validate"]);
  });
});
