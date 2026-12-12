import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { answer, filesRead, read, recorder } from "../../tests/v2/fixtures/complementary-a/analyst.mjs";
import { FIXTURES as AUDIT_FIXTURES, fakeAuditor, listed, runAudit } from "../../tests/v2/fixtures/cloudflare/auditor.mjs";
import { load, readJson, setupWorkspace } from "../../tests/v2/fixtures/semantic-executor/helpers.mjs";
import { cliFor, writeSeedRun } from "../../tests/v2/fixtures/reproduction/helpers.mjs";

const semantic = await load("core/semantic/index.js");
const modules = await load("core/semantic-modules/index.js");
const scopeCore = await load("core/semantic-scope/index.js");
const { setLocale } = await load("i18n/index.js");
setLocale("en");

const differential = "differential-review";
const defaults = "insecure-defaults";
const reproducer = "confirm-by-reproduction";
const subject = (value) => ({ kind: "path", value });
const selection = (paths) => ({ mode: "selected", subjects: paths.map(subject) });
const sorted = (paths) => [...paths].sort();

function workspace(t, files, settings) {
  const ws = setupWorkspace("audit-c4", files, settings);
  t.after(ws.cleanup);
  return ws;
}

function planFor(ws, method, scope, extra = {}) {
  const plan = semantic.buildSemanticPlan({
    workspacePath: ws.dir, home: ws.home, env: ws.env, methods: [method], scope, ...extra,
  });
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
  return plan;
}

async function execute(ws, plan, investigation) {
  const result = await semantic.executeSemanticRun({
    workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test", plan, investigation,
  });
  return { result, outcome: result.semanticRun.outcome, record: result.semanticRun.outcome.investigation };
}

function reports(ws, result, method) {
  const id = result.workspace.id;
  const queue = semantic.selectionView(ws.home, id, semantic.newSelection([method], result.runId), false).entries[0];
  const report = semantic.runFinalReport(ws.home, id, result.runId).reviews[0];
  const exported = readJson(path.join(result.runDir, "result.json"));
  return { queue, report, exported };
}

for (const { label, base, provider, unmet } of [
  { label: "missing base alone", base: false, provider: "mock", unmet: ["method-input"] },
]) {
  test(`90: ${label} agrees in preview, queue and export with zero calls`, async (t) => {
    const file = "src/total.js";
    const ws = workspace(t, { [file]: "exports.total = (a, b) => a + b;\n" }, { provider });
    const comparisonBase = ws.git("rev-parse", "HEAD");
    if (base) {
      fs.appendFileSync(path.join(ws.dir, file), "exports.identity = (x) => x;\n");
      ws.git("commit", "-qam", "change total module");
    }
    const scope = base ? { mode: "incremental", base: comparisonBase } : selection([file]);
    const plan = planFor(ws, differential, scope);
    const model = recorder(() => assert.fail("a refused method must make no call"));
    const { result, outcome, record } = await execute(ws, plan, { deps: { script: model.script } });
    const { queue, report, exported } = reports(ws, result, differential);
    const cli = cliFor(ws);
    const cliScope = base ? ["--scope", "incremental", "--base", comparisonBase] : ["--scope", "selected", "--path", file];
    const cliPreview = cli(["semantic", "plan", "--cwd", ws.dir, "--method", differential, ...cliScope]);
    const cliReport = cli(["semantic", "report", result.runId, "--cwd", ws.dir, "--format", "json"]);
    const needsBase = unmet[0] === "method-input";
    const code = needsBase ? "DIFFERENTIAL_NO_BASELINE" : "NO_TOOL_BACKEND";
    const reason = needsBase ? /comparison baseline/i : /tool.enabled backend/i;
    const preview = plan.methods[0].applicability;

    assert.deepEqual([outcome.calls, model.requests.length], [0, 0]);
    assert.equal(outcome.state, "unavailable");
    assert.equal(outcome.code, needsBase ? "METHOD_NOT_APPLICABLE" : code);
    assert.equal(result.decision, "incomplete");
    assert.equal(preview.state, needsBase ? "not-applicable" : "unavailable");
    assert.equal(preview.code, code);
    assert.match(preview.reason, reason);
    assert.deepEqual(preview.unmet.map((item) => item.kind), unmet);
    assert.deepEqual(preview.unmet.map((item) => item.code), unmet.map((kind) => kind === "backend" ? "NO_TOOL_BACKEND" : "DIFFERENTIAL_NO_BASELINE"));
    for (const item of preview.unmet) {
      assert.ok(item.missing);
      assert.match(item.reason, item.kind === "backend" ? /tool.enabled backend/i : /comparison baseline/i);
    }
    assert.deepEqual(record.applicability.unmet, preview.unmet);
    assert.equal(queue.state, needsBase ? "not-applicable" : "incomplete");
    if (needsBase) assert.equal(queue.reasonCode, code);
    assert.match(queue.reason, reason);
    assert.equal(report.state, queue.state);
    assert.match(report.reason, reason);
    assert.deepEqual(exported.semanticRun.outcome.investigation.applicability.unmet, preview.unmet);
    assert.match(exported.semanticRun.outcome.reason, reason);
    assert.equal(cliPreview.code, 0, cliPreview.out + cliPreview.err);
    const offsets = preview.unmet.map(({ reason: why }) => cliPreview.out.indexOf(why));
    assert.ok(offsets.every((offset, index) => offset >= 0 && (index === 0 || offset > offsets[index - 1])), cliPreview.out);
    assert.equal(cliReport.code, 0, cliReport.out + cliReport.err);
    assert.equal(cliReport.doc.report.reviews[0].state, queue.state);
    assert.match(cliReport.doc.report.reviews[0].reason, reason);
  });
}

function defaultsReviewer(paths = []) {
  const module = modules.insecureDefaults.insecureDefaultsModule();
  return recorder((stage, request, turn) => {
    if (stage === "recon") {
      if (turn === 0 && paths.length > 0) return read(paths);
      return answer({ summary: "Checked the configuration entry points.", manifests: paths });
    }
    // This reviewer never reads in the coverage pass: what the recon did not declare stays unread.
    if (stage === "coverage-pass") return answer({ summary: "Did not read the listed files.", examined: [], candidates: [], unread: [] });
    assert.equal(stage, "sweep");
    return answer({
      summary: "No insecure default was found.",
      categories: module.provenance.categories.map((id) => ({
        id, state: "searched", derived_patterns: ["APP_REQUIRE_APPROVAL"],
        ...(paths.length > 0 ? { files_scanned: paths.length } : {}),
      })),
      candidates: [],
    });
  });
}

const policy = '{"requireApproval":true}\n';
const init = 'exports.requireApproval = () => process.env.APP_REQUIRE_APPROVAL !== "false";\n';
const webConfig = '<configuration><system.web><compilation debug="false"/><customErrors mode="On"/><httpCookies httpOnlyCookies="true" requireSSL="true"/></system.web></configuration>\n';
const coveragePaths = (record, code) => sorted(record.coverage.gaps.filter((gap) => gap.code === code).map((gap) => gap.path));

for (const folder of ["config", "src"]) {
  test(`134: the ${folder}-only layout with zero credited subjects is incomplete`, async (t) => {
    const files = { [`${folder}/settings.json`]: policy, [`${folder}/init.js`]: init };
    const paths = sorted(Object.keys(files));
    const ws = workspace(t, files);
    const plan = planFor(ws, defaults, selection(paths));
    assert.equal(plan.methods[0].applicability.state, "applicable");
    assert.equal(plan.scope.resolution.completion.toExamine, 2);
    const { result, outcome, record } = await execute(ws, plan, { deps: { script: defaultsReviewer().script } });
    const { queue, report, exported } = reports(ws, result, defaults);

    assert.equal(outcome.state, "completed");
    assert.deepEqual([record.coverage.examined, record.coverage.subjects], [0, 2]);
    assert.deepEqual(coveragePaths(record, "NOT_EXAMINED"), paths);
    assert.deepEqual(coveragePaths(record, "OUT_OF_METHOD_FOCUS"), []);
    assert.equal(result.complete, false);
    assert.equal(result.decision, "incomplete");
    assert.equal(outcome.conclusion.status, "INCOMPLETE");
    assert.match(outcome.reason, /no artifact declared|nothing.*examined|no .*examined/i);
    assert.equal(queue.state, "incomplete");
    assert.equal(report.state, "incomplete");
    assert.equal(exported.semanticRun.outcome.investigation.coverage.examined, 0);
    assert.equal(exported.semanticRun.outcome.conclusion.status, "INCOMPLETE");
    assert.deepEqual(readJson(path.join(result.runDir, "scope.json")).units.examined, []);
  });
}

for (const { label, files, readPaths, outside } of [
  { label: "a mixed selection", files: { "config/settings.json": policy, "src/calc.js": "exports.add = (a, b) => a + b;\n" }, readPaths: ["config/settings.json"], outside: ["src/calc.js"] },
  { label: "a genuinely examined initialization file", files: { "src/init.js": init }, readPaths: ["src/init.js"], outside: [] },
]) {
  test(`134: ${label} approves with positive examination evidence`, async (t) => {
    const ws = workspace(t, files);
    const plan = planFor(ws, defaults, selection(Object.keys(files)));
    assert.equal(plan.methods[0].applicability.state, "applicable");
    const { result, outcome, record } = await execute(ws, plan, { deps: { script: defaultsReviewer(readPaths).script } });
    const { queue, report, exported } = reports(ws, result, defaults);

    assert.equal(result.decision, "passed");
    assert.equal(result.complete, true);
    assert.equal(outcome.conclusion.status, "APPROVED");
    assert.deepEqual([record.coverage.examined, record.coverage.subjects], [1, Object.keys(files).length]);
    assert.deepEqual(coveragePaths(record, "OUT_OF_METHOD_FOCUS"), outside);
    assert.deepEqual(coveragePaths(record, "NOT_EXAMINED"), []);
    assert.deepEqual(readJson(path.join(result.runDir, "scope.json")).units.examined.map(({ id }) => id), readPaths);
    assert.equal(queue.state, "passed");
    assert.equal(report.state, "passed");
    assert.equal(exported.semanticRun.outcome.investigation.coverage.examined, 1);
  });
}

test("134: a single web.config is in both methods' focus and receives credit", async (t) => {
  const ws = workspace(t, { "web.config": webConfig });
  const scope = selection(["web.config"]);
  const plan = planFor(ws, defaults, scope);
  assert.equal(plan.methods[0].applicability.state, "applicable");
  const { result, outcome, record } = await execute(ws, plan, { deps: { script: defaultsReviewer(["web.config"]).script } });
  const { inAuditFocus } = await load("core/semantic-modules/cloudflare/focus.js");
  const config = { path: "web.config", readFile: () => webConfig };
  assert.equal(inAuditFocus(config), true);
  assert.equal(modules.insecureDefaults.insecureDefaultsModule().inFocus?.(config), true);
  assert.equal(result.decision, "passed");
  assert.equal(outcome.conclusion.status, "APPROVED");
  assert.deepEqual([record.coverage.examined, record.coverage.subjects], [1, 1]);
  assert.deepEqual(coveragePaths(record, "OUT_OF_METHOD_FOCUS"), []);
});

function configFilesReviewer({ readPaths, configFiles }) {
  const module = modules.insecureDefaults.insecureDefaultsModule();
  return recorder((stage, _request, turn) => {
    if (stage === "recon") {
      if (turn === 0 && readPaths.length > 0) return read(readPaths);
      return answer({ summary: "Read the configuration; nothing insecure.", config_files: configFiles });
    }
    if (stage === "coverage-pass") return answer({ summary: "Did not read the listed files.", examined: [], candidates: [], unread: [] });
    assert.equal(stage, "sweep");
    return answer({
      summary: "No insecure default was found.",
      categories: module.provenance.categories.map((id) => ({ id, state: "searched", derived_patterns: ["customErrors"], files_scanned: 1 })),
      candidates: [],
    });
  });
}

test("R1: a clean web.config listed only under config_files is credited and completes", async (t) => {
  const ws = workspace(t, { "web.config": webConfig });
  const plan = planFor(ws, defaults, selection(["web.config"]));
  const model = configFilesReviewer({ readPaths: ["web.config"], configFiles: ["web.config"] });
  const { result, outcome, record } = await execute(ws, plan, { deps: { script: model.script } });
  const recon = model.requests.find(({ contextLabel }) => contextLabel.startsWith("recon"));

  assert.match(recon.system, /List in config_files every configuration file you read/, "the recon instructions ask for config_files");
  assert.equal(result.decision, "passed");
  assert.equal(result.complete, true);
  assert.equal(outcome.conclusion.status, "APPROVED");
  assert.deepEqual([record.coverage.examined, record.coverage.subjects], [1, 1]);
  assert.deepEqual(coveragePaths(record, "NOT_EXAMINED"), []);
  assert.deepEqual(readJson(path.join(result.runDir, "scope.json")).units.examined.map(({ id }) => id), ["web.config"]);
  const doc = readJson(path.join(result.runDir, "evidence", defaults, "defaults.json"));
  assert.deepEqual([doc.recon.config_files, doc.recon.manifests, doc.candidates], [["web.config"], [], []]);
});

test("R1: config_files naming a file the context never read or outside the scope credits nothing", async (t) => {
  const ws = workspace(t, { "web.config": webConfig });
  const plan = planFor(ws, defaults, selection(["web.config"]));
  const model = configFilesReviewer({ readPaths: [], configFiles: ["web.config", "outside/app.config"] });
  const { result, outcome, record } = await execute(ws, plan, { deps: { script: model.script } });

  assert.equal(result.decision, "incomplete");
  assert.equal(result.complete, false);
  assert.equal(outcome.conclusion.status, "INCOMPLETE");
  assert.deepEqual([record.coverage.examined, record.coverage.subjects], [0, 1]);
  assert.deepEqual(coveragePaths(record, "NOT_EXAMINED"), ["web.config"]);
  assert.deepEqual(readJson(path.join(result.runDir, "scope.json")).units.examined, []);
  const doc = readJson(path.join(result.runDir, "evidence", defaults, "defaults.json"));
  assert.deepEqual(doc.recon.config_files, []);
});

const configModule = 'import os\n\ndef payment_key():\n    return os.environ.get("PAYMENT_KEY") or None\n';
const configTest = 'from app.config import payment_key\n\ndef test_payment_key_absent(monkeypatch):\n    monkeypatch.delenv("PAYMENT_KEY", raising=False)\n    assert payment_key() is None\n';

test("R2: a test named after the configuration (tests/test_config.py) is not a configuration subject of the method", async (t) => {
  const module = modules.insecureDefaults.insecureDefaultsModule();
  for (const p of ["tests/test_config.py", "tests/fixtures/settings.json", "spec/config.spec.ts"]) {
    assert.equal(module.inFocus({ path: p, readFile: () => configTest }), false, p);
  }
  assert.equal(module.inFocus({ path: "app/config.py", readFile: () => configModule }), true);
  const files = { "app/config.py": configModule, "tests/test_config.py": configTest };
  const ws = workspace(t, files);
  const plan = planFor(ws, defaults, selection(Object.keys(files)));
  const model = configFilesReviewer({ readPaths: ["app/config.py"], configFiles: ["app/config.py"] });
  const { result, outcome, record } = await execute(ws, plan, { deps: { script: model.script } });

  assert.equal(result.complete, true, JSON.stringify(outcome.reason));
  assert.equal(outcome.conclusion.status, "APPROVED");
  assert.deepEqual(coveragePaths(record, "OUT_OF_METHOD_FOCUS"), ["tests/test_config.py"]);
  assert.deepEqual(coveragePaths(record, "NOT_EXAMINED"), []);
  // Nothing was left unread: the coverage pass started no context.
  assert.equal(model.requests.filter(({ contextLabel }) => contextLabel.startsWith("coverage-pass")).length, 0);
  const doc = readJson(path.join(result.runDir, "evidence", defaults, "defaults.json"));
  assert.deepEqual(doc.discovery.configFiles, ["app/config.py"]);
});

test("R2: a discovered file the recon read and found not to be configuration is credited through files_read", async (t) => {
  const files = { "app/settings_view.py": 'def render(settings):\n    return str(settings)\n', "app/config.py": configModule };
  const ws = workspace(t, files);
  const plan = planFor(ws, defaults, selection(Object.keys(files)));
  const module = modules.insecureDefaults.insecureDefaultsModule();
  const model = recorder((stage, _request, turn) => {
    if (stage === "recon") {
      if (turn === 0) return read(Object.keys(files));
      return answer({ summary: "One configuration reader; settings_view.py only renders a value.", config_files: ["app/config.py"], files_read: Object.keys(files) });
    }
    if (stage === "coverage-pass") assert.fail("every subject was declared: no coverage context may start");
    return answer({ summary: "Nothing insecure.", categories: module.provenance.categories.map((id) => ({ id, state: "searched", derived_patterns: ["os.environ.get"], files_scanned: 2 })), candidates: [] });
  });
  const { result, outcome, record } = await execute(ws, plan, { deps: { script: model.script } });

  assert.equal(result.complete, true, JSON.stringify(outcome.reason));
  assert.deepEqual(coveragePaths(record, "NOT_EXAMINED"), []);
  assert.match(model.requests.find(({ contextLabel }) => contextLabel.startsWith("recon")).system, /List in files_read every file you read/);
});

test("R2: a subject in focus the recon never declared is read by the coverage pass, which says what it holds, and the review completes", async (t) => {
  const files = { "app/config.py": configModule, "deploy/settings.json": policy };
  const ws = workspace(t, files);
  const plan = planFor(ws, defaults, selection(Object.keys(files)));
  const module = modules.insecureDefaults.insecureDefaultsModule();
  const model = recorder((stage, request, turn, brief) => {
    if (stage === "recon") {
      if (turn === 0) return read(["app/config.py"]);
      return answer({ summary: "One configuration reader.", config_files: ["app/config.py"] });
    }
    if (stage === "coverage-pass") {
      assert.match(brief, /deploy\/settings\.json/);
      if (turn === 0) return read(["deploy/settings.json"]);
      assert.ok(filesRead(request)["deploy/settings.json"]);
      return answer({ summary: "A policy file; approval is required.", examined: [{ path: "deploy/settings.json", note: "requireApproval is true; nothing open by default" }], candidates: [], unread: [] });
    }
    return answer({ summary: "Nothing insecure.", categories: module.provenance.categories.map((id) => ({ id, state: "searched", derived_patterns: ["os.environ.get"], files_scanned: 2 })), candidates: [] });
  });
  const { result, outcome, record } = await execute(ws, plan, { deps: { script: model.script } });

  assert.equal(result.complete, true, JSON.stringify(outcome.reason));
  assert.equal(outcome.conclusion.status, "APPROVED");
  assert.deepEqual(coveragePaths(record, "NOT_EXAMINED"), []);
  const doc = readJson(path.join(result.runDir, "evidence", defaults, "defaults.json"));
  assert.deepEqual(doc.coveragePass.examined, [{ path: "deploy/settings.json", note: "requireApproval is true; nothing open by default" }]);
});

test("134: supporting configuration does not make an outside-focus subject applicable", async (t) => {
  const file = "src/calc.js";
  const config = "config/settings.json";
  const ws = workspace(t, { [file]: "exports.add = (a, b) => a + b;\n", [config]: policy });
  const scope = { ...selection([file]), context: { policy: "strict", allow: [config] } };
  const plan = planFor(ws, defaults, scope);
  assert.deepEqual(plan.scope.resolution.context.map(({ path }) => path), [config]);
  const model = recorder(() => assert.fail("a method with zero subjects in focus must make no call"));
  const { result, outcome, record } = await execute(ws, plan, { deps: { script: model.script } });
  const preview = plan.methods[0].applicability;

  assert.equal(preview.state, "not-applicable");
  assert.equal(preview.code, "METHOD_NO_SUBJECT_IN_FOCUS");
  assert.deepEqual(preview.unmet.map(({ kind, code }) => [kind, code]), [["focus", "METHOD_NO_SUBJECT_IN_FOCUS"]]);
  assert.match(preview.reason, /subject.*(focus|examines)/i);
  assert.deepEqual(record.applicability.unmet, preview.unmet);
  assert.equal(outcome.code, "METHOD_NOT_APPLICABLE");
  assert.deepEqual([outcome.calls, model.requests.length], [0, 0]);
  assert.equal(result.decision, "incomplete");
  assert.equal(reports(ws, result, defaults).queue.state, "not-applicable");
});

const auditSample = {
  ".gitignore": "*.log\n",
  "README.md": "# Sample\n",
  "cspell.json": '{"version":"0.2","words":["jgates"]}\n',
  "hello/domain/__init__.py": '"""Domain layer."""\n',
  "hello/services/__init__.py": '"""Service layer."""\n',
  "hello/__init__.py": '"""Package version."""\n__version__ = "0.1.0"\n',
  "pyproject.toml": '[project]\nname = "sample"\nversion = "0.1.0"\n',
  "requirements.txt": "flask==3.0.3\n",
  "requirements-dev.txt": "pytest==8.3.4\n",
};
const auditOutside = sorted([".gitignore", "README.md", "cspell.json", "hello/domain/__init__.py", "hello/services/__init__.py"]);
const auditDue = sorted(["hello/__init__.py", "pyproject.toml", "requirements.txt", "requirements-dev.txt"]);
const earlyAuditReads = sorted([...Object.keys(AUDIT_FIXTURES.clean), "jgates.yml"]);

function auditInputs(t) {
  const ws = workspace(t, { ...AUDIT_FIXTURES.clean, ...auditSample });
  const requests = [];
  const script = fakeAuditor({ coverageId: modules.securityAudit.coverageId, reconReads: earlyAuditReads, requests });
  return { ws, script, requests };
}

test("B-27: the audit completes after the coverage pass reads code and dependency manifests", async (t) => {
  const { ws, script, requests } = auditInputs(t);
  const { result, outcome, investigation, json } = await runAudit(ws, { script });
  const pass = requests.find((request) => request.contextLabel === "coverage-pass:1");
  assert.ok(pass, "the earlier stages left four in-focus files for the pass");
  assert.deepEqual(sorted(listed(pass.messages[0].text, "Files to read")), auditDue);
  assert.deepEqual(sorted(investigation.coverage.pass.read), auditDue);
  assert.equal(investigation.coverage.pass.stopped, null);
  assert.deepEqual(coveragePaths(investigation, "OUT_OF_METHOD_FOCUS"), auditOutside);
  assert.deepEqual(coveragePaths(investigation, "NOT_EXAMINED"), []);
  assert.deepEqual([investigation.coverage.examined, investigation.coverage.subjects],
    [earlyAuditReads.length + 4, earlyAuditReads.length + 9]);
  assert.equal(investigation.complete, true);
  assert.equal(result.decision, "passed");
  assert.equal(outcome.conclusion.status, "APPROVED");
  assert.deepEqual(sorted(json("run-metadata.json").coverage_pass.files_read), auditDue);
});

test("B-27: a small call budget stops the pass and names the unread manifests", async (t) => {
  const { ws, script, requests } = auditInputs(t);
  const { result, outcome, investigation, json } = await runAudit(ws, { budget: { maxCalls: 9 }, script });
  assert.equal(requests.some((request) => request.contextLabel.startsWith("coverage-pass:")), false);
  assert.deepEqual([investigation.budget.exhausted.stage, investigation.budget.exhausted.dimension], ["coverage-pass", "calls"]);
  assert.equal(investigation.coverage.pass.stopped, "budget");
  assert.deepEqual(investigation.coverage.pass.read, []);
  assert.deepEqual(coveragePaths(investigation, "OUT_OF_METHOD_FOCUS"), auditOutside);
  assert.deepEqual(coveragePaths(investigation, "NOT_EXAMINED"), auditDue);
  assert.equal(result.decision, "incomplete");
  assert.equal(outcome.conclusion.status, "INCOMPLETE");
  assert.match(outcome.reason, /exploration share .* spent .* during coverage-pass/i);
  for (const file of auditDue) assert.ok(outcome.reason.includes(file), file);
  assert.equal(json("run-metadata.json").incomplete_reason, "budget_exhausted_during_coverage-pass");
});

const reservation = "reservations/index.js";
const stock = "stock/index.js";
const inventory = {
  [reservation]: 'const { available } = require("../stock/index.js");\n// Return zero when the request exceeds available stock.\nexports.reserve = (count) => available() - count;\n',
  [stock]: "exports.available = () => 3;\n",
};

async function inventoryPlan(ws) {
  const seed = await writeSeedRun(ws, [{
    id: "C1", path: reservation, line: 3, title: "Over-reservation returns a negative balance",
    severity: "important", category: "correctness", status: "needs-validation", confirmation: "needs-validation",
    rationale: "When 3 units are available, reserve(5) should return zero.",
  }]);
  return planFor(ws, reproducer, { ...selection([reservation, stock]), context: { policy: "strict" } }, {
    reproduction: { from: seed.runId, findings: ["C1"] },
  });
}

test("136: the reproducer brief and staged files agree with the two selected subjects", async (t) => {
  const ws = workspace(t, inventory, { provider: "claude-code" });
  const plan = await inventoryPlan(ws);
  assert.equal(plan.methods[0].applicability.state, "applicable");
  assert.deepEqual(sorted(plan.scope.resolution.subjects.map(({ path }) => path)), [reservation, stock]);
  const trace = path.join(ws.root, "reproducer.json");
  const fixture = fileURLToPath(new URL("./audit-c4-reproducer.mjs", import.meta.url));
  const imageMetadata = path.join(ws.root, "image.json");
  fs.writeFileSync(imageMetadata, "{}\n");
  ws.env.JGATES_IMAGE_JSON = imageMetadata;
  const { result, record } = await execute(ws, plan, {
    agentCli: { command: process.execPath, prefixArgs: [fixture, trace] },
  });
  const { prompt, files } = readJson(trace);
  const [stage] = record.stages.filter(({ id }) => id === "reproducer");
  assert.equal(stage.contexts[0].artifact.valid, true);
  assert.deepEqual(files, [reservation, stock]);
  assert.deepEqual(sorted(listed(prompt, "Subjects to examine")), [reservation, stock]);
  assert.match(prompt, /Allowed context \(0\):/);
  assert.deepEqual(listed(prompt, "Allowed context"), []);
  const doc = readJson(path.join(result.runDir, "evidence", reproducer, "reproduction.json"));
  assert.deepEqual([doc.counts.attempted, doc.counts.executed], [1, 0]);
  const [attempt] = doc.findings;
  assert.equal(attempt.finding.severity, "important");
  assert.equal(attempt.confirmation, "needs-validation");
  assert.equal(attempt.reason, "NOT_REPRODUCIBLE");
  assert.match(attempt.detail, /scripted refusal after inspecting both staged inventory files/);
});

test("136: the preview explains when semantic settings withhold a selected supporting file", async (t) => {
  const ws = workspace(t, inventory, { extra: ['    excludes: ["stock/**"]'] });
  const plan = await inventoryPlan(ws);
  const preview = plan.methods[0].applicability;
  assert.equal(preview.state, "applicable");
  assert.deepEqual(sorted(plan.scope.resolution.subjects.map(({ path }) => path)), [reservation, stock]);
  assert.deepEqual(preview.withheld.map(({ path, code }) => [path, code]), [[stock, "EXCLUDED_BY_SETTINGS"]]);
  assert.match(preview.withheld[0].reason ?? preview.withheld[0].message, /stock\/index\.js.*excluded/i);
});

const ledgerFile = "src/total.js";

async function priorEvidence(ws, findings = []) {
  const prior = await writeSeedRun(ws, [], { method: differential });
  const resolved = planFor(ws, differential, selection([ledgerFile])).scope.resolution;
  const prep = scopeCore.prepareScopeRun({
    workspacePath: ws.dir, resolution: resolved, methods: [differential], env: ws.env,
  });
  scopeCore.finishScopeRun(prior.dir, prep, {
    runId: prior.runId, now: new Date("2026-11-14T10:00:00Z"), completed: true, findings,
    sentRepositoryPaths: [ledgerFile],
  });
  const ledger = readJson(path.join(prior.dir, "evidence", "scope-ledger.json"));
  assert.deepEqual(ledger.units.map(({ id, state }) => [id, state]), [[ledgerFile, findings.length > 0 ? "findings" : "clean"]]);
  return prior.runId;
}

test("QA-36: matching ledger evidence for a subject changed against the base is reexamined, with a reason", async (t) => {
  const ws = workspace(t, { [ledgerFile]: "exports.total = (a, b) => a + b;\n" });
  const base = ws.git("rev-parse", "HEAD");
  fs.appendFileSync(path.join(ws.dir, ledgerFile), "exports.identity = (n) => n;\n");
  ws.git("commit", "-qam", "extend total module");
  const baseline = await priorEvidence(ws);
  const { resolution } = planFor(ws, differential, { mode: "incremental", base, baseline }).scope;

  assert.deepEqual(resolution.subjects.map(({ path, change, disposition }) => [path, change, disposition]),
    [[ledgerFile, "modified", "examine"]]);
  assert.deepEqual(resolution.reuse.invalidated, []);
  assert.deepEqual(resolution.reuse.reused, []);
  assert.deepEqual(resolution.reuse.reexamined.map(({ id }) => id), [ledgerFile]);
  const why = resolution.reuse.reexamined[0].reasons.find(({ code }) => code === "REUSE_SUBJECT_CHANGED");
  assert.ok(why, "the preview explains why matching prior evidence cannot carry this subject");
  assert.match(why.message, /chang/i);
  assert.deepEqual(resolution.spec.units.reused, []);
  assert.deepEqual([resolution.completion.toExamine, resolution.completion.reused], [1, 0]);
  assert.deepEqual([resolution.inheritedCoverage.state, resolution.inheritedCoverage.units], ["none", 0]);
  const prep = scopeCore.prepareScopeRun({ workspacePath: ws.dir, resolution, methods: [differential], env: ws.env });
  assert.deepEqual(prep.toExamine, [ledgerFile]);
});

test("QA-36: a genuinely unchanged subject is carried and credited to its prior run", async (t) => {
  const ws = workspace(t, { [ledgerFile]: "exports.total = (a, b) => a + b;\n" });
  const baseline = await priorEvidence(ws);
  const { resolution } = planFor(ws, differential, { ...selection([ledgerFile]), baseline }).scope;

  assert.deepEqual(resolution.subjects.map(({ path, change, disposition }) => [path, change, disposition]),
    [[ledgerFile, "unchanged", "reused"]]);
  assert.deepEqual(resolution.reuse.reused.map(({ id, evidence }) => [id, evidence.runId]), [[ledgerFile, baseline]]);
  assert.deepEqual(resolution.spec.units.reused.map(({ id }) => id), [ledgerFile]);
  assert.deepEqual([resolution.completion.toExamine, resolution.completion.reused], [0, 1]);
  assert.deepEqual([resolution.inheritedCoverage.state, resolution.inheritedCoverage.units], ["partial", 1]);
  assert.equal(resolution.inheritedCoverage.baselineRunId, baseline);
  assert.match(resolution.inheritedCoverage.message, /\b1 unit\b.*carried/i);
  const prep = scopeCore.prepareScopeRun({ workspacePath: ws.dir, resolution, methods: [differential], env: ws.env });
  assert.deepEqual(prep.toExamine, []);
});

test("QA-36: changed bytes still invalidate the prior fingerprint", async (t) => {
  const ws = workspace(t, { [ledgerFile]: "exports.total = (a, b) => a + b;\n" });
  const baseline = await priorEvidence(ws);
  fs.appendFileSync(path.join(ws.dir, ledgerFile), "exports.identity = (n) => n;\n");
  const { resolution } = planFor(ws, differential, { ...selection([ledgerFile]), baseline }).scope;

  assert.deepEqual(resolution.reuse.invalidated.map(({ id }) => id), [ledgerFile]);
  const why = resolution.reuse.invalidated[0].reasons.find(({ code }) => code === "CONTENT_CHANGED");
  assert.ok(why);
  assert.match(why.message, /chang/i);
  assert.deepEqual(resolution.reuse.reused, []);
  assert.equal(resolution.subjects[0].disposition, "examine");
  assert.deepEqual([resolution.completion.reused, resolution.inheritedCoverage.units], [0, 0]);
});

test("QA-36: matching evidence with a prior finding is still examined", async (t) => {
  const ws = workspace(t, { [ledgerFile]: "exports.total = (a, b) => a + b;\n" });
  const baseline = await priorEvidence(ws, [{ path: ledgerFile, confirmation: "confirmed" }]);
  const { resolution } = planFor(ws, differential, { ...selection([ledgerFile]), baseline }).scope;

  assert.deepEqual(resolution.reuse.notCarried.map(({ id, reasons }) => [id, reasons[0].code]), [[ledgerFile, "PRIOR_FINDINGS"]]);
  assert.match(resolution.reuse.notCarried[0].reasons[0].message, /finding/i);
  assert.deepEqual(resolution.reuse.reused, []);
  assert.equal(resolution.subjects[0].disposition, "examine");
  assert.deepEqual([resolution.completion.reused, resolution.inheritedCoverage.units], [0, 0]);
});
