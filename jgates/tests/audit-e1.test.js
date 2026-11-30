import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as architecture from "../dist/core/architecture/index.js";
import { parseDepcruiseOutput } from "../dist/adapters/dependency-cruiser/graph.js";
import { runInScope } from "../dist/core/runner/scope.js";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const main = path.join(repo, "jgates", "dist", "cli", "main.js");
const venvBin = path.join(repo, ".venv", process.platform === "win32" ? "Scripts" : "bin");
const python = path.join(venvBin, process.platform === "win32" ? "python.exe" : "python");
const depcruise = path.join(repo, "node_modules", "dependency-cruiser", "bin", "dependency-cruiser.mjs");

const jsOwners = [
  { id: "workspace", root: ".", language: "javascript" },
  { id: "sub", root: "a", language: "javascript" },
];
const jsFiles = {
  "package.json": '{"name":"audit-e1-workspace","private":true}',
  "a/package.json": '{"name":"audit-e1-sub","private":true}',
  "main.js": 'require("./a/t");\n',
  "a/t.js": "module.exports = 1;\n",
};
const pyFiles = {
  "apps/service/pkg/__init__.py": "",
  "apps/service/pkg/api.py": "from shared.lib import VALUE\n",
  "apps/service/pkg/other.py": "OTHER = 1\n",
  "shared/__init__.py": "",
  "shared/lib.py": "VALUE = 1\n",
};
const service = { id: "service", root: "apps/service", language: "python" };
const importer = "apps/service/pkg/api.py";
const declarationFile = ".jgates/architecture.yml";

function boundary(component, allowedDependencies) {
  return { id: "guard", kind: "component-boundary", component, allowedDependencies, severity: "high", blocking: true };
}

test("78: the pinned v1 sidecar cannot approve an edge with missing ownership evidence", async () => {
  const rule = boundary("service", ["workspace"]);
  const edge = { from: "pkg.api", to: "shared.lib" };
  const reason = (code) => ({ code, rule: rule.id, ...edge });
  const unowned = reason("boundary-target-unowned");
  const ambiguous = { ...reason("boundary-source-ambiguous"), candidates: ["another", "service"] };
  const owner = { component: "service" };
  const allowed = { component: "workspace" };
  const evaluate = async (source, target, reported = [], enabled = true) => {
    const nodes = [
      { id: edge.from, kind: "module", path: importer, ...source },
      { id: edge.to, kind: "module", path: "shared/lib.py", ...target },
    ];
    return runInScope({
      launcher: {
        handles: () => true,
        async run() {
          return { stdout: JSON.stringify({
            ok: true, verified: reported.length === 0,
            coverage: {
              status: reported.length === 0 ? "complete" : "partial",
              extractor: "import-linter", nodes: 2, edges: 2, unresolved: 0, unresolvedSample: [], reasons: reported,
            },
            findings: [], rules: [{ id: rule.id, kind: rule.kind, evaluated: enabled, findings: 0 }],
          }) };
        },
      },
    }, () => architecture.evaluateArchitecture({
      graph: { nodes, edges: [edge, edge], unresolved: [], coverage: { extractor: "import-linter", complete: true } },
      declaration: { file: declarationFile, contract: { rules: [{ ...rule, enabled }] } },
      required: true, cwd: os.tmpdir(), env: {}, graphOnly: !enabled,
    }));
  };
  for (const [source, target, gap] of [[owner, {}, unowned], [{ ownerCandidates: ambiguous.candidates }, allowed, ambiguous]]) {
    const result = await evaluate(source, target);
    assert.equal(result.state, "incomplete");
    assert.equal(result.verified, false);
    assert.equal(result.coverage.status, "partial");
    assert.deepEqual(result.coverage.reasons.map(({ message, ...fields }) => fields), [gap]);
  }
  const current = await evaluate(owner, {}, [{ ...unowned, message: "missing target ownership" }]);
  assert.equal(current.state, "incomplete");
  assert.equal(current.coverage.reasons.length, 1);
  const control = await evaluate(owner, allowed);
  assert.equal(control.state, "passed");
  assert.deepEqual(control.coverage.reasons, []);
  const disabled = await evaluate(owner, {}, [], false);
  assert.equal(disabled.state, "passed");
  assert.deepEqual(disabled.coverage.reasons, []);
});

function runFixture(t, { tool, files, owners, contract }) {
  const scratch = path.join(repo, "..", "_work", "00-tmp");
  const fixture = fs.mkdtempSync(path.join(fs.existsSync(scratch) ? scratch : os.tmpdir(), "jgates-audit-e1-"));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const workspace = path.join(fixture, "workspace");
  const emptyBin = path.join(fixture, "bin");
  fs.mkdirSync(emptyBin);
  const write = (relative, content) => {
    const file = path.join(workspace, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  for (const [file, content] of Object.entries(files)) write(file, content);

  const env = {
    ...process.env,
    JGATES_HOME: path.join(fixture, "home"),
    JGATES_PYTHON: python,
    JGATES_SIDECAR_DIR: path.join(repo, "quality-gate", "sidecar"),
    JGATES_DEPCRUISE: depcruise,
    JGATES_IMAGE_JSON: path.join(repo, "jgates", "release", "image-tools.json"),
    JGATES_CONTAINER_RUNTIME: "jgates-test-no-engine",
    JGATES_NO_CACHE: "1",
    PATH: emptyBin,
  };
  const cli = (command, ...args) => spawnSync(
    process.execPath, [main, command, "--cwd", workspace, "--no-interactive", "--json", ...args],
    { cwd: fixture, env, encoding: "utf8", input: "", timeout: 240_000 },
  );
  const init = cli("init", "--profile", "minimal");
  assert.ifError(init.error);
  assert.equal(init.status, 0, init.stdout + init.stderr);
  write(".jgates/workspace.yml", JSON.stringify({
    schemaVersion: 1,
    discovery: { mode: "explicit" },
    components: owners.map(({ id, root, language }) => ({ id, path: root, language })),
  }));
  write(".jgates/tools.yml", JSON.stringify({
    schemaVersion: 1, tools: { [tool]: { adapter: tool, capabilities: ["architecture"] } },
  }));
  write(declarationFile, JSON.stringify({ schemaVersion: 1, architecture: contract }));

  const run = cli("run", "--only", `tool:${tool}`);
  assert.ifError(run.error);
  let report;
  assert.doesNotThrow(() => { report = JSON.parse(run.stdout); }, run.stdout + run.stderr);
  assert.ok(report.runDir, run.stdout + run.stderr);
  const requirement = report.requirements.find(({ id }) => id === `${tool}#architecture`);
  assert.equal(requirement?.required, true, run.stdout + run.stderr);
  const output = path.join(report.runDir, "outputs", tool, tool);
  return {
    report,
    exit: run.status,
    diagnostic: run.stdout + run.stderr,
    env,
    output,
    graph: JSON.parse(fs.readFileSync(path.join(output, "normalized-graph.json"), "utf8")),
    evidence: JSON.parse(fs.readFileSync(path.join(output, "coverage.json"), "utf8")),
  };
}

function jsRun(t, allowed = []) {
  return runFixture(t, {
    tool: "dependency-cruiser", files: jsFiles, owners: jsOwners,
    contract: { rules: [boundary("workspace", allowed)] },
  });
}

function pyRun(t, targetRoot, allowed = [], language = "python") {
  // A satisfied native contract activates generated mode and leaves the boundary to the sidecar.
  const contract = {
    layers: [{ id: "shared", modules: ["shared.lib"] }, { id: "api", modules: ["pkg.api"] }],
    rules: [
      boundary("service", allowed),
      { id: "shared-independent", kind: "forbidden-dependency", from: "shared", to: ["api"], blocking: true, severity: "high" },
    ],
  };
  const owners = targetRoot === null ? [service] : [{ id: "workspace", root: targetRoot, language }, service];
  return runFixture(t, { tool: "import-linter", files: pyFiles, owners, contract });
}

function assertGraph({ graph, evidence }, nodes, from, to) {
  assert.equal(graph.nodes.length, nodes);
  assert.deepEqual(graph.edges.map((edge) => [edge.from, edge.to]), [[from, to]]);
  assert.equal(evidence.coverage.nodes, nodes);
  assert.equal(evidence.coverage.edges, 1);
  assert.equal(evidence.coverage.unresolved, 0);
}

function assertDecision(run, exit, decision, coverage = "complete") {
  assert.equal(run.exit, exit, run.diagnostic);
  assert.equal(run.report.decision, decision);
  assert.equal(run.evidence.state, decision);
  assert.equal(run.evidence.coverage.status, coverage);
  assert.equal(run.evidence.verified, coverage === "complete");
}

function assertCliFinding(run, file, message) {
  assert.deepEqual(
    run.report.findings.map((finding) => [finding.ruleId, finding.location.path, finding.blocking, finding.origin, finding.message]),
    [["guard", file, true, declarationFile, message]],
  );
}

test("77: a/t.js belongs to sub with . declared before a and the required CLI check fails", (t) => {
  const run = jsRun(t);
  assertGraph(run, 2, "main.js", "a/t.js");
  assert.equal(run.graph.nodes.find((node) => node.id === "a/t.js")?.component, "sub");
  assertDecision(run, 1, "failed");
  assertCliFinding(run, "main.js", "Component workspace must not depend on sub: main.js -> a/t.js.");
});

test("77: reversed extractor component order fails with the same rule and location", async (t) => {
  const run = jsRun(t);
  // Discovery sorts the roots. Reverse the inputs where the audit reversed them, using the actual CLI graph.
  const parsed = parseDepcruiseOutput(fs.readFileSync(path.join(run.output, "graph.json"), "utf8"), {
    version: null,
    components: [...jsOwners].reverse(),
  });
  assert.equal(parsed.ok, true, parsed.problem);
  assert.equal(parsed.graph.nodes.find((node) => node.id === "a/t.js")?.component, "sub");
  assert.deepEqual(parsed.graph.edges.map(({ from, to }) => [from, to]), [["main.js", "a/t.js"]]);
  const result = await architecture.evaluateArchitecture({
    graph: parsed.graph,
    declaration: { file: declarationFile, contract: { rules: [boundary("workspace", [])] } },
    required: true, cwd: run.output, env: run.env,
  });
  assert.equal(result.state, "failed");
  assert.equal(result.verified, true);
  assert.equal(result.coverage.nodes, 2);
  assert.equal(result.coverage.edges, 1);
  assert.deepEqual(result.findings.map(({ ruleId, path, blocking }) => [ruleId, path, blocking]), [["guard", "main.js", true]]);
});

test("77: allowing sub explicitly passes the required CLI check with the edge present", (t) => {
  const run = jsRun(t, ["sub"]);
  assertGraph(run, 2, "main.js", "a/t.js");
  assertDecision(run, 0, "passed");
  assert.deepEqual(run.report.findings, []);
});

test("77: ownerOf ranks path segments and resolves equal roots by language or reports ambiguity", () => {
  const { ownerOf, rootDepth, normalizeComponentRoot } = architecture;
  const nested = { id: "nested", root: ".\\a\\b\\", language: "python" };
  const alternate = { id: "alternate", root: "a/b", language: "typescript" };
  assert.deepEqual([rootDepth("."), rootDepth("a"), rootDepth("a/b")], [0, 1, 2]);
  assert.equal(normalizeComponentRoot(nested.root), "a/b");
  assert.equal(normalizeComponentRoot(""), ".");
  const owners = [...jsOwners, nested, alternate];
  for (const order of [owners, [...owners].reverse()]) {
    assert.equal(ownerOf("ab/t.js", order).owner, "workspace");
    assert.equal(ownerOf("A/t.js", order).owner, "workspace");
    assert.equal(ownerOf("a", order).owner, "sub");
    assert.equal(ownerOf("a/t.js", order).owner, "sub");
    assert.equal(ownerOf("a/bc/t.js", order).owner, "sub");
    assert.equal(ownerOf("a/b/t.py", order, ["python"]).owner, "nested");
    assert.equal(ownerOf("a/b/t.ts", order, ["typescript"]).owner, "alternate");
    const ambiguous = { owner: null, candidates: ["alternate", "nested"] };
    assert.deepEqual(ownerOf("a/b/t.py", order), ambiguous);
    assert.deepEqual(ownerOf("a/b/t.py", order, ["python", "typescript"]), ambiguous);
  }
  assert.deepEqual(ownerOf("ab/t.js", [jsOwners[1]]), { owner: null, candidates: [] });
});

async function assertPythonBoundary(run) {
  assertGraph(run, 5, "pkg.api", "shared.lib");
  assert.equal(run.graph.nodes.find((node) => node.id === "shared.lib")?.component, "workspace");
  assertDecision(run, 1, "failed");
  const message = `Component service must not depend on workspace: ${importer} -> shared/lib.py.`;
  assertCliFinding(run, importer, message);
  // The normalized CLI finding omits metadata. The evaluator exposes the same finding with its target owner.
  const result = await architecture.evaluateArchitecture({
    graph: run.graph,
    declaration: { file: declarationFile, contract: { rules: [boundary("service", [])] } },
    required: true, cwd: run.output, env: run.env,
  });
  assert.deepEqual(
    result.findings.map(({ ruleId, path, metadata }) => [ruleId, path, metadata]),
    [["guard", importer, { from: "pkg.api", to: "shared.lib", toComponent: "workspace" }]],
  );
}

test("78: pkg.api importing root shared.lib fails with the declared . component as target owner", async (t) => {
  await assertPythonBoundary(pyRun(t, "."));
});

test("78: the declared root owns shared.lib even when the root has another language", async (t) => {
  await assertPythonBoundary(pyRun(t, ".", [], "javascript"));
});

test("78: declaring shared as an explicit folder gives the identical boundary finding", async (t) => {
  const explicit = pyRun(t, "shared");
  await assertPythonBoundary(explicit);
  const root = pyRun(t, ".");
  assert.deepEqual(root.report.findings, explicit.report.findings);
});

test("78: a permitted edge to the declared root passes with complete coverage", (t) => {
  const run = pyRun(t, ".", ["workspace"]);
  assertGraph(run, 5, "pkg.api", "shared.lib");
  assertDecision(run, 0, "passed");
  assert.deepEqual(run.report.findings, []);
});

test("78: a resolved target outside every component makes the required check incomplete with its reason", (t) => {
  const run = pyRun(t, null);
  assertGraph(run, 5, "pkg.api", "shared.lib");
  assert.equal(run.graph.nodes.find((node) => node.id === "shared.lib")?.component ?? null, null);
  assertDecision(run, 2, "incomplete", "partial");
  assert.deepEqual(run.report.findings, []);
  assert.equal(run.evidence.coverage.reasons.length, 1);
  const [{ code, rule, from, to, message }] = run.evidence.coverage.reasons;
  assert.deepEqual({ code, rule, from, to }, {
    code: "boundary-target-unowned", rule: "guard", from: "pkg.api", to: "shared.lib",
  });
  assert.ok(message?.trim());
  assert.ok(run.evidence.reason?.includes(message), run.evidence.reason);
  const stage = run.report.stages.find(({ id }) => id === "import-linter#architecture");
  assert.ok(stage?.reason?.includes(message), stage?.reason);
});
