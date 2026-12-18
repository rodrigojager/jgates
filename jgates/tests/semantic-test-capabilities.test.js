import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { load } from "../../tests/v2/fixtures/semantic-executor/helpers.mjs";

// Test capabilities per owning package and portable scenarios (core/regressions/capabilities.ts, scenario.ts). One
// monorepo holds adjacent packages tested with different frameworks (Vitest, Jest as an ES module and as CommonJS,
// node:test in an ES module package, pytest in a nested Python package with a src layout, Go), a package whose manifest
// declares two runners and no test shows which, and a package whose guide forbids new tests. Each target resolves to its
// own package, framework, recipe, location and import base; an unsupported recipe stays unavailable although Quality has
// an adapter for its framework; a scenario for a framework without a recipe is skipped by the validation planner and
// carried by the transfer; the native adaptation follows the package's own Jest and Vitest example, and a changed
// assertion is reported. Nothing runs a test, a script or a model.

const caps = await load("core/regressions/capabilities.js");
const { portableScenario, scenarioOf } = await load("core/regressions/scenario.js");
const { proposalsFile, readRunProposals, PROPOSALS_FILE } = await load("core/regressions/proposals.js");
const { validationPlan } = await load("core/regressions/validation-plan.js");
const { proposalTransfer } = await load("core/regressions/transfer.js");
const { previewAdoption, exportNativePatch, planAdoption } = await load("core/regressions/adopt.js");
const { semanticRunsDir } = await load("core/semantic/store.js");
const { propertyReasoningModule } = await load("core/semantic-modules/property/index.js");
const { proposalInventory, qualityBlocker, nativeBlocker } = await load("core/semantic-evidence/sections/proposals.js");
const { setLocale } = await load("i18n/index.js");

setLocale("en");

const RUN = "sem_20261216T101500Z_ab12cd34";
const WS = "ws_0123456789abcdef";

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

/** The monorepo every check reads. */
const FILES = {
  "package.json": json({ name: "mono", private: true, workspaces: ["packages/*"] }),
  "package-lock.json": "{}\n",
  // Vitest, ES module, with an example test.
  "packages/web/package.json": json({ name: "web", type: "module", devDependencies: { vitest: "5.1.0" }, scripts: { test: "vitest run" } }),
  "packages/web/src/sum.js": "export const sum = (a, b) => a + b;\n",
  "packages/web/test/sum.test.js": 'import { test, expect } from "vitest";\nimport { sum } from "../src/sum.js";\n\ntest("adds", () => {\n  expect(sum(1, 2)).toBe(3);\n});\n',
  // Jest as CommonJS (no ES module example to follow).
  "packages/api/package.json": json({ name: "api", devDependencies: { jest: "29.7.0" }, scripts: { test: "jest" } }),
  "packages/api/src/add.js": "exports.add = (a, b) => a + b;\n",
  "packages/api/__tests__/add.test.js": 'const { add } = require("../src/add.js");\n\ntest("adds", () => {\n  const spy = jest.fn();\n  expect(add(1, 2)).toBe(3);\n});\n',
  // Jest as an ES module importing its functions from @jest/globals.
  "packages/jest-esm/package.json": json({ name: "jest-esm", type: "module", devDependencies: { jest: "29.7.0", "@jest/globals": "29.7.0" } }),
  "packages/jest-esm/src/clamp.js": "export const clamp = (n, max) => (n > max ? max : n);\n",
  "packages/jest-esm/__tests__/clamp.test.js": 'import { test, expect } from "@jest/globals";\nimport { clamp } from "../src/clamp.js";\n\ntest("clamps", () => {\n  expect(clamp(5, 3)).toBe(3);\n});\n',
  // node:test in an ES module package.
  "packages/esm-lib/package.json": json({ name: "esm-lib", type: "module", engines: { node: ">=22" } }),
  "packages/esm-lib/src/page.js": "export const pages = (n, size) => Math.ceil(n / size);\n",
  "packages/esm-lib/test/page.test.mjs": 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { pages } from "../src/page.js";\n\ntest("pages", () => assert.equal(pages(10, 3), 4));\n',
  // Two runners declared, no test shows which.
  "packages/mixed/package.json": json({ name: "mixed", devDependencies: { vitest: "5.1.0", jest: "29.7.0" } }),
  "packages/mixed/src/m.js": "export const m = 1;\n",
  // A guide that forbids new tests.
  "packages/policy/package.json": json({ name: "policy", type: "module" }),
  "packages/policy/CONTRIBUTING.md": "# Contributing\n\n- Do not add new tests in pull requests; the maintainers write them.\n",
  "packages/policy/src/p.js": "export const p = 1;\n",
  "packages/policy/test/p.test.mjs": 'import test from "node:test";\ntest("p", () => {});\n',
  // A nested Python package with a src layout.
  "services/py/pyproject.toml": '[project]\nname = "svc"\nrequires-python = ">=3.11"\n\n[project.optional-dependencies]\ntest = ["pytest>=8", "hypothesis>=6"]\n\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
  "services/py/src/app/__init__.py": "",
  "services/py/src/app/models.py": "def total(items):\n    return sum(items)\n",
  "services/py/tests/test_models.py": "import pytest\nfrom hypothesis import given\nfrom app.models import total\n\ndef test_total():\n    assert total([1, 2]) == 3\n",
  // Go: recognized, no recipe.
  "go/svc/go.mod": "module example.com/svc\n\ngo 1.22\n",
  "go/svc/limit.go": "package svc\n\nfunc Limit(n int) int { return n }\n",
  "go/svc/limit_test.go": 'package svc\n\nimport "testing"\n\nfunc TestLimit(t *testing.T) {}\n',
};

const view = (files = FILES) => caps.packageViewOf(Object.keys(files).sort(), (p) => files[p] ?? null);
const targetOf = (file, summary = null) => caps.proposalTarget(file, view(), summary);

const tmp = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
};

/** Writes the files of the monorepo under a folder (a workspace on disk). */
function writeTree(root, files = FILES) {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
}

/** Writes a run's proposals document and an investigation record that lists its SHA-256, as a finished run does. */
function writeRun(runDir, content) {
  const file = path.join(runDir, ...PROPOSALS_FILE.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  const sha = crypto.createHash("sha256").update(content).digest("hex");
  fs.writeFileSync(path.join(runDir, "evidence", "investigation.json"), JSON.stringify({ artifacts: { module: [{ path: PROPOSALS_FILE, sha256: sha }] } }));
}

const nodeProposal = (file, content) => ({ file, content, runner: "node-test" });

test("FRAMEWORK_RECIPES lists every framework with its capabilities; only node:test and pytest validate in isolation", () => {
  const ids = caps.FRAMEWORK_RECIPES.map((f) => f.id).sort();
  assert.deepEqual(ids, ["cargo", "fast-check", "fscheck", "go", "hypothesis", "jest", "jqwik", "junit", "node:test", "nunit", "proptest", "pytest", "vitest", "xunit"]);
  for (const f of caps.FRAMEWORK_RECIPES) {
    assert.equal(f.capabilities.scenario, true, f.id);
    assert.equal(f.capabilities.isolatedValidation, f.id === "node:test" || f.id === "pytest", f.id);
    assert.equal(f.capabilities.qualityExecution, f.id === "node:test" || f.id === "pytest", f.id);
    assert.equal(f.recipe !== null, f.id === "node:test" || f.id === "pytest", f.id);
  }
  assert.deepEqual(caps.CAPABILITY_KEYS, ["scenario", "nativeSource", "isolatedValidation", "qualityExecution"]);
});

test("adjacent packages of a monorepo resolve to their own package, framework, recipe, location and import base", () => {
  const web = caps.owningPackage("packages/web/src/sum.js", view());
  assert.equal(web.root, "packages/web");
  assert.equal(web.manifest, "packages/web/package.json");
  assert.ok(web.evidence.some((e) => e.kind === "lockfile" && e.path === "package-lock.json"), "the monorepo's lockfile is found above the package");
  assert.ok(web.evidence.some((e) => e.kind === "script" && e.detail === "vitest run"), "the test script is described, never run");
  assert.ok(web.evidence.some((e) => e.kind === "test-import" && e.path === "packages/web/test/sum.test.js" && e.detail === "vitest"));
  assert.ok(!web.evidence.some((e) => e.path.startsWith("packages/api/")), "a sibling package's tests are not evidence");

  const w = targetOf("packages/web/src/sum.js");
  assert.equal(w.framework, "vitest");
  assert.equal(w.recipe, null);
  assert.deepEqual(w.capabilities, { scenario: true, nativeSource: true, isolatedValidation: false, qualityExecution: false });
  assert.equal(w.location, "packages/web/test");
  assert.equal(w.importBase, "../../packages/web/");
  assert.deepEqual(w.example, { path: "packages/web/test/sum.test.js", suffix: ".test.js", imports: "vitest", esm: true });
  assert.equal(w.command, "npx vitest run {file}");

  // An ES module package tested with node:test: the recipe, and every capability.
  const esm = targetOf("packages/esm-lib/src/page.js");
  assert.equal(esm.packageRoot, "packages/esm-lib");
  assert.equal(esm.framework, "node:test");
  assert.equal(esm.recipe, "node:test");
  assert.deepEqual(esm.capabilities, { scenario: true, nativeSource: true, isolatedValidation: true, qualityExecution: true });
  assert.equal(esm.location, "packages/esm-lib/test");
  assert.equal(esm.importBase, "../../packages/esm-lib/");
  assert.equal(esm.basis, null, "a test of the package established it, not a default");

  // A nested Python package with a src layout: pytest, its tests folder, and the folder its modules import from.
  const py = targetOf("services/py/src/app/models.py");
  assert.equal(py.packageRoot, "services/py");
  assert.equal(py.manifest, "services/py/pyproject.toml");
  assert.equal(py.framework, "pytest");
  assert.equal(py.recipe, "pytest");
  assert.equal(py.location, "services/py/tests");
  assert.equal(py.importBase, "services/py/src");
  assert.deepEqual(py.helpers, ["Hypothesis"], "Hypothesis is used where the package already uses it");
  assert.equal(py.capabilities.isolatedValidation, true);

  // Go is recognized and gets a scenario: no recipe, no native source.
  const go = targetOf("go/svc/limit.go");
  assert.equal(go.framework, "go");
  assert.deepEqual(go.capabilities, { scenario: true, nativeSource: false, isolatedValidation: false, qualityExecution: false });
  for (const k of ["nativeSource", "isolatedValidation", "qualityExecution"]) assert.ok(go.reasons[k], `${k} has its reason`);
});

test("a conflict, no evidence and a rule against new tests each keep their reason", () => {
  const mixed = targetOf("packages/mixed/src/m.js");
  assert.equal(mixed.framework, null);
  assert.equal(mixed.recipe, null);
  assert.deepEqual(mixed.capabilities, { scenario: true, nativeSource: false, isolatedValidation: false, qualityExecution: false });
  assert.match(mixed.unsupported, /Jest and Vitest/);
  assert.equal(mixed.conflicts.length, 1);

  const unknown = caps.proposalTarget("notes/readme.txt", view({ "notes/readme.txt": "x" }));
  assert.equal(unknown.framework, null);
  assert.match(unknown.unsupported, /no evidence/);

  const ts = caps.proposalTarget("src/a.ts", view({ "src/a.ts": "export const a = 1;\n" }));
  assert.equal(ts.framework, null, "TypeScript without a framework is not given node:test");

  // The package's guide forbids new tests: the native destination is off and says why; validation stays.
  const policy = targetOf("packages/policy/src/p.js");
  assert.equal(policy.framework, "node:test");
  assert.equal(policy.capabilities.nativeSource, false);
  assert.match(policy.reasons.nativeSource, /repository rule/);
  assert.match(policy.reasons.nativeSource, /packages\/policy\/CONTRIBUTING\.md/);
  assert.equal(policy.capabilities.isolatedValidation, true);

  // A rule of a Contributor repository summary governs the same way.
  const summary = { expectations: [{ id: "E1", kind: "maintainer-guidance", text: "Never commit tests to this repository.", source: { path: "AGENTS.md", line: 3, key: null }, appliesTo: [], enforcedBy: null }] };
  const governed = targetOf("packages/esm-lib/src/page.js", summary);
  assert.equal(governed.capabilities.nativeSource, false);
  assert.match(governed.reasons.nativeSource, /AGENTS\.md/);

  // Jest as CommonJS: an ES module proposal is not adapted, and the reason says so.
  const api = targetOf("packages/api/src/add.js");
  assert.equal(api.framework, "jest");
  assert.equal(api.capabilities.nativeSource, false);
  assert.match(api.reasons.nativeSource, /CommonJS/);
});

test("an unsupported recipe stays unavailable although Quality has an adapter for it", (t) => {
  assert.equal(caps.frameworkRecipe("vitest").qualityAdapter, "vitest");
  const target = targetOf("packages/web/src/sum.js");
  assert.equal(target.capabilities.isolatedValidation, false);
  assert.match(target.reasons.isolatedValidation, /Quality/);
  const runDir = path.join(tmp(t, "jg-caps-plan"), RUN);
  const content = 'import test from "node:test";\nimport assert from "node:assert";\ntest("sum", () => assert.equal(1, 1));\n';
  const doc = proposalsFile(runDir, "property-reasoning", [{ file: "sum.test.mjs", content, title: "sum", rationale: "r", origin: { stage: "invariants", candidate: null, candidateStatus: null, invariant: "I1", occurrence: null }, execution: null, expected: { failure: null, assertion: null, controls: [] }, target }]);
  const plan = validationPlan({ mode: "validate", rigor: "deep", candidates: [{ ref: `${RUN}/P1`, proposal: doc.proposals[0], tampered: false, occurrence: null }] });
  assert.deepEqual(plan.eligible, []);
  assert.equal(plan.skipped[0].code, "PROPOSAL_RUNNER_UNSUPPORTED");
  // The interface offers no Quality adoption, and says why.
  assert.equal(qualityBlocker({ kind: "test", labels: ["generated", "executable"], target }), "not-supported");
  assert.equal(nativeBlocker({ kind: "test", target }), null, "the package has a Vitest example: native source is offered");
});

test("a scenario for a framework without a recipe: the planner skips it, the inventory and the transfer carry it", (t) => {
  const runDir = path.join(tmp(t, "jg-caps-scenario"), RUN);
  const target = targetOf("go/svc/limit.go");
  const scenario = portableScenario({
    initialState: "a limiter with capacity 2",
    inputs: "n = 3",
    steps: ["call Limit(3)", "read the result"],
    observe: ["the returned value"],
    expected: "2",
    forbidden: "3",
    controls: ["Limit(1) returns 1"],
    teardown: null,
    paths: ["go/svc/limit.go"],
    prerequisites: ["Go 1.22"],
    unsupported: target.reasons.nativeSource,
  });
  const doc = proposalsFile(runDir, "property-reasoning", [], [{ title: "Limit caps at capacity", rationale: "boundary", origin: { stage: "invariants", candidate: null, candidateStatus: null, invariant: "I2", occurrence: null }, execution: null, target, scenario }]);
  assert.equal(doc.proposals.length, 0);
  assert.equal(doc.scenarios[0].id, "P1");
  assert.equal(doc.scenarios[0].kind, "scenario");
  writeRun(runDir, doc.content);

  // The file reads back with the scenario and the target as the review recorded them.
  const read = readRunProposals(runDir);
  assert.equal(read.state, "ok");
  assert.deepEqual(read.proposals[0].scenario, scenario);
  assert.deepEqual(read.proposals[0].target, target);
  assert.equal(scenarioOf({ ...scenario, steps: "not a list" }), null);

  // Never validated.
  const plan = validationPlan({ mode: "compare", rigor: "deep", candidates: [{ ref: `${RUN}/P1`, proposal: read.proposals[0], tampered: false, occurrence: null }] });
  assert.equal(plan.skipped[0].code, "PROPOSAL_SCENARIO");

  // Listed as a scenario with its structure, never counted as executed.
  const ctx = { runs: [{ runId: RUN }], proposalsOf: () => readRunProposals(runDir), occurrenceOf: () => null, scrub: (s) => s };
  const inventory = proposalInventory(ctx);
  assert.equal(inventory.items[0].kind, "scenario");
  assert.equal(inventory.items[0].scenario.forbidden, "3");
  assert.equal(inventory.items[0].target.framework, "go");
  assert.equal(inventory.executed, 0);
  assert.ok(!inventory.items[0].labels.includes("executable"));

  // The copy for an agent carries the package, the capabilities with their reasons and every scenario field.
  const copy = proposalTransfer(ctx, [`${RUN}/P1`], "compact");
  assert.deepEqual(copy.omitted, []);
  for (const text of ["Package: go/svc", "Test framework: Go testing", "native source: unavailable", "Portable scenario", "Initial state: a limiter with capacity 2", "1. call Limit(3)", "Forbidden outcome: 3", "- Limit(1) returns 1", "- Go 1.22", "Why it is not a test:"]) {
    assert.ok(copy.text.includes(text), `the copy carries ${JSON.stringify(text)}`);
  }
});

test("the native adaptation follows the package's own Jest and Vitest example", () => {
  const content = [
    'import test, { describe, before } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { clamp } from "../../packages/jest-esm/src/clamp.js";',
    "",
    "let max;",
    "before(() => { max = 3; });",
    'describe("clamp", () => {',
    '  test("caps at the maximum", () => assert.equal(clamp(5, max), 3));',
    '  test("keeps a smaller value", () => assert.equal(clamp(2, max), 2));',
    "});",
    "",
  ].join("\n");
  const jest = caps.adaptForNative(nodeProposal("clamp-cap.test.mjs", content), targetOf("packages/jest-esm/src/clamp.js"));
  assert.equal(jest.file, "packages/jest-esm/__tests__/clamp-cap.test.js", "the example's folder and suffix");
  assert.match(jest.content, /^import \{ test, describe, beforeAll as before \} from "@jest\/globals";$/m, "the functions come from where the example takes them");
  assert.doesNotMatch(jest.content, /node:test/);
  assert.match(jest.content, /from "\.\.\/src\/clamp\.js"/, "the import is rebased to the new place");
  assert.match(jest.content, /import assert from "node:assert\/strict";/, "the assertions are kept");
  assert.equal(jest.changedAssertion, false);

  const vitest = caps.adaptForNative(nodeProposal("sum-pair.test.mjs", 'import test from "node:test";\nimport assert from "node:assert";\nimport { sum } from "../../packages/web/src/sum.js";\ntest("sums", () => assert.equal(sum(2, 2), 4));\n'), targetOf("packages/web/src/sum.js"));
  assert.equal(vitest.file, "packages/web/test/sum-pair.test.js");
  assert.match(vitest.content, /^import \{ test \} from "vitest";$/m);
  assert.match(vitest.content, /from "\.\.\/src\/sum\.js"/);

  // A relative import inside an assertion line changes that line: its earlier evidence no longer applies.
  const changed = caps.adaptForNative(nodeProposal("dyn.test.mjs", 'import test from "node:test";\nimport assert from "node:assert";\ntest("loads", async () => assert.equal(typeof (await import("../../packages/web/src/sum.js")).sum, "function"));\n'), targetOf("packages/web/src/sum.js"));
  assert.equal(changed.changedAssertion, true);

  // What has no counterpart is not adapted, with the reason; neither is a package that allows no native source.
  assert.match(caps.adaptForNative(nodeProposal("m.test.mjs", 'import test from "node:test";\ntest("m", (t) => { t.mock.fn(); });\n'), targetOf("packages/web/src/sum.js")).unsupported, /node:test features/);
  assert.match(caps.adaptForNative(nodeProposal("a.test.mjs", content), targetOf("packages/api/src/add.js")).unsupported, /CommonJS/);
  assert.match(caps.adaptForNative(nodeProposal("p.test.mjs", content), targetOf("packages/policy/src/p.js")).unsupported, /repository rule/);
  assert.match(caps.adaptForNative({ file: "test_x.py", content: "def test_x(): pass\n", runner: "pytest" }, targetOf("packages/web/src/sum.js")).unsupported, /never changes its runner/);

  // node:test and pytest keep their body in the package's own test folder.
  const own = caps.adaptForNative(nodeProposal("pages.test.mjs", 'import test from "node:test";\nimport { pages } from "../../packages/esm-lib/src/page.js";\ntest("p", () => {});\n'), targetOf("packages/esm-lib/src/page.js"));
  assert.equal(own.file, "packages/esm-lib/test/pages.test.mjs");
  assert.match(own.content, /from "\.\.\/src\/page\.js"/);
  const pyOwn = caps.adaptForNative({ file: "test_total.py", content: "from app.models import total\n\ndef test_total():\n    assert total([]) == 0\n", runner: "pytest" }, targetOf("services/py/src/app/models.py"));
  assert.equal(pyOwn.file, "services/py/tests/test_total.py");
});

test("the property method proposes a test where the package can carry it and a scenario elsewhere", (t) => {
  const runDir = path.join(tmp(t, "jg-caps-property"), RUN);
  fs.mkdirSync(runDir, { recursive: true });
  const expected = { failure: "expected 3", assertion: "caps", controls: ["keeps"] };
  const testOf = (name, imports) => ({ file: `${name}.test.mjs`, content: `import test from "node:test";\nimport assert from "node:assert";\n${imports}\ntest("caps", () => assert.ok(true));\ntest("keeps", () => assert.ok(true));\n` });
  const invariants = [
    { id: "I1", kind: "boundary", target: { path: "packages/web/src/sum.js", line: 1 }, statement: "sum is commutative", domain: "integers", status: "holds", counterexample: null, test: testOf("sum-comm", 'import { sum } from "../../packages/web/src/sum.js";'), expected, sequence: null, unknown_reason: null },
    { id: "I2", kind: "boundary", target: { path: "go/svc/limit.go", line: 3 }, statement: "Limit never exceeds capacity", domain: "n >= 0", status: "violated", counterexample: { input: "3", expected: "2", observed_by_reading: "3" }, test: testOf("limit", ""), expected, sequence: null, unknown_reason: null },
    { id: "I3", kind: "boundary", target: { path: "packages/esm-lib/src/page.js", line: 1 }, statement: "pages covers every item", domain: "n, size > 0", status: "holds", counterexample: null, test: testOf("pages-fc", 'import fc from "fast-check";'), expected, sequence: null, unknown_reason: null },
  ];
  const files = Object.keys(FILES).sort();
  const out = propertyReasoningModule().finalize({ stages: [], accepted: { invariants: { invariants } }, candidates: [], runDir, now: new Date(), inputs: undefined, scope: { guard: { readable: () => files } }, readFile: (p) => FILES[p] ?? null });
  const doc = JSON.parse(out.files.find((f) => f.path === PROPOSALS_FILE).content);
  const byInvariant = Object.fromEntries(doc.proposals.map((p) => [p.origin.invariant, p]));
  assert.equal(byInvariant.I1.kind, "test", "a Vitest package with an example keeps the test (adapted when exported)");
  assert.equal(byInvariant.I1.target.framework, "vitest");
  assert.equal(byInvariant.I1.target.importBase, "../../packages/web/");
  assert.equal(byInvariant.I2.kind, "scenario", "Go has no recipe: a scenario");
  assert.equal(byInvariant.I2.scenario.inputs, "3");
  assert.equal(byInvariant.I2.scenario.forbidden, "3");
  assert.match(byInvariant.I2.scenario.unsupported, /Go testing/);
  assert.equal(byInvariant.I3.kind, "scenario", "fast-check where the package does not use it: an equivalent concrete case is needed");
  assert.match(byInvariant.I3.scenario.unsupported, /fast-check/);
  assert.equal(out.report.proposals, 1);
  assert.equal(out.report.scenarios, 2);
});

test("the native and Quality destinations follow the recorded capabilities", (t) => {
  const home = tmp(t, "jg-caps-home");
  const workspacePath = tmp(t, "jg-caps-ws");
  writeTree(workspacePath);
  const runDir = path.join(semanticRunsDir(home, WS), RUN);
  const content = 'import test from "node:test";\nimport assert from "node:assert";\nimport { sum } from "../../packages/web/src/sum.js";\ntest("sums", () => assert.equal(sum(2, 2), 4));\n';
  const origin = { stage: "invariants", candidate: null, candidateStatus: null, invariant: "I1", occurrence: null };
  const base = { content, title: "sum", rationale: "r", origin, execution: null, expected: { failure: "x", assertion: "sums", controls: [] } };
  const doc = proposalsFile(runDir, "property-reasoning", [
    { ...base, file: "sum-web.test.mjs", target: targetOf("packages/web/src/sum.js") },
    { ...base, file: "sum-policy.test.mjs", target: targetOf("packages/policy/src/p.js") },
  ]);
  writeRun(runDir, doc.content);

  const native = exportNativePatch({ home, workspaceId: WS, workspacePath, ref: `${RUN}/P1` });
  assert.equal(native.ok, true);
  assert.deepEqual(native.files, ["packages/web/test/sum-web.test.js"]);
  assert.equal(native.command, "cd packages/web && npx vitest run test/sum-web.test.js");
  assert.match(native.patch, /\+import \{ test \} from "vitest";/);
  const preview = previewAdoption({ home, workspaceId: WS, workspacePath, ref: `${RUN}/P1`, destination: "native" });
  assert.ok(preview.preview.warnings.some((w) => w.code === "NATIVE_NOT_EXECUTED"), "the adapted source is shown as not executed");

  const quality = planAdoption({ home, workspaceId: WS, workspacePath, ref: `${RUN}/P1`, destination: "quality" });
  assert.equal(quality.ok, false);
  assert.equal(quality.code, "QUALITY_UNAVAILABLE");

  const ruled = planAdoption({ home, workspaceId: WS, workspacePath, ref: `${RUN}/P2`, destination: "native" });
  assert.equal(ruled.ok, false);
  assert.equal(ruled.code, "NATIVE_UNAVAILABLE");
  assert.match(ruled.detail, /repository rule/);
});
