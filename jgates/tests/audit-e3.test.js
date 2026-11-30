import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { importLinterAdapter } from "../dist/adapters/import-linter/index.js";
import * as discovery from "../dist/adapters/import-linter/graph.js";
import { evaluateArchitecture } from "../dist/core/architecture/index.js";
import { resolveReadable } from "../dist/core/config/resolve/index.js";
import { computeDecision } from "../dist/core/contract/index.js";
import { runInScope } from "../dist/core/runner/scope.js";
import { withLocale } from "../dist/i18n/index.js";
import { routes } from "../dist/server/routes/architecture.js";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const windows = process.platform === "win32";
const bin = path.join(repo, ".venv", windows ? "Scripts" : "bin");
const python = path.join(bin, windows ? "python.exe" : "python");
const lintImports = path.join(bin, windows ? "lint-imports.exe" : "lint-imports");
const getArchitecture = routes.find((route) => route.method === "GET" && route.path === "/api/config/architecture");
// Keep exercising the old entry point on the baseline, before the cap is exported.
const limit = discovery.MAX_PYTHON_DIRS ?? 20_000;
const tool = "import-linter";
const servicePath = "zzz_container/z/svc.py";
const forbidden = {
  layers: [{ id: "service", modules: ["*.svc"] }, { id: "database", modules: ["alpha.db"] }],
  rules: [{ id: "service-no-db", kind: "forbidden-dependency", from: "service", to: ["database"], blocking: true }],
};
const noCycles = { id: "no-cycles", kind: "no-cycles", blocking: true };
const boundary = { id: "isolated-service", kind: "component-boundary", component: "service", allowedDependencies: [], blocking: true };
const components = [
  { id: "database", root: "alpha", language: "python", approvable: true },
  { id: "service", root: "zzz_container", language: "python", approvable: true },
];

function fixture(t, architecture, { cycle = false, crossing = true, unresolved = false, native = false } = {}) {
  assert.ok(fs.existsSync(lintImports), "Run npm --prefix jgates run setup:dev-tools to provision Import Linter in .venv");
  const scratch = path.resolve(repo, "..", "_work", "00-tmp");
  const root = fs.mkdtempSync(path.join(fs.existsSync(scratch) ? scratch : os.tmpdir(), "jgates-audit-e3-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "project");
  const runDir = path.join(root, "run");
  const logsDir = path.join(runDir, "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  function write(file, content) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  write(".jgates/architecture.yml", JSON.stringify({ schemaVersion: 1, architecture }));
  write(".jgates/tools.yml", "schemaVersion: 1\ntools:\n  import-linter:\n    adapter: import-linter\n    capabilities: [architecture]\n");
  write("jgates.yml", "schemaVersion: 1\nselection:\n  profile: audit-e3\n");
  write(".jgates/profiles.yml", JSON.stringify({
    schemaVersion: 1,
    profiles: { "audit-e3": { checks: { "tool:import-linter": { enabled: true } } } },
  }));
  write(".jgates/workspace.yml", JSON.stringify({
    schemaVersion: 1,
    discovery: { enabled: false },
    components: components.map(({ id, root, language }) => ({ id, path: root, language })),
  }));
  write("alpha/__init__.py", "");
  write("alpha/svc.py", unresolved ? "import alpha.missing\n" : "");
  write("alpha/db.py", "");
  write("zzz_container/z/__init__.py", "");
  write(servicePath, cycle ? "import z.peer\n" : crossing ? "import alpha.db\n" : "");
  if (cycle) write("zzz_container/z/peer.py", "import z.svc\n");
  if (native) write(".importlinter", [
    "[importlinter]", "root_packages =", "    alpha", "    z", "",
    "[importlinter:contract:native-boundary]", "name = native-boundary", "type = forbidden",
    "source_modules = z.svc", "forbidden_modules = alpha.db", "",
  ].join("\n"));

  const image = path.join(root, "image.json");
  fs.writeFileSync(image, "{}");
  const overrides = {
    JGATES_IMAGE_JSON: image,
    JGATES_IMPORT_LINTER: lintImports,
    JGATES_PYTHON: python,
    JGATES_SIDECAR_DIR: path.join(repo, "quality-gate", "sidecar"),
    JGATES_HOME: path.join(root, "home"),
    JGATES_NO_CACHE: "1",
  };
  const env = { ...process.env, ...overrides };
  delete env.PYTHONPATH;
  const outputsDir = path.join(runDir, "outputs");
  const config = resolveReadable(dir).config;
  return {
    dir,
    plan() {
      return importLinterAdapter.plan({ dir, env, tool, capability: "architecture", componentRoot: null, timeoutSeconds: 60, config });
    },
    async describe() {
      const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
      Object.assign(process.env, overrides);
      try {
        const result = await getArchitecture.handler({ server: { projectDir: dir, home: overrides.JGATES_HOME, workspace: { id: "audit-e3" } } });
        assert.equal(result.status, 200);
        assert.equal(result.json.valid, true, JSON.stringify(result.json.problems));
        return result.json;
      } finally {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    },
    async run(planned) {
      const item = {
        id: `${tool}#architecture`, tool, adapter: tool, label: planned.label, components,
        availability: planned.availability, requirement: "required", versions: { toolVersion: planned.toolVersion },
        limits: { timeoutSeconds: 60 }, reason: { message: "Required architecture check" },
      };
      const output = await importLinterAdapter.run(
        { workspacePath: dir, runDir, logsDir, outputsDir, env },
        { components, invocations: [{ ...planned, adapter: tool, id: tool }], groups: { willRun: [item] } },
        tool,
      );
      const outcome = computeDecision({ ...output, resolved: true });
      function archive(file) {
        return JSON.parse(fs.readFileSync(path.join(outputsDir, tool, tool, file), "utf8"));
      }
      return { output, outcome, archive };
    },
  };
}

function planWithFiller(t, project, count) {
  const readdir = fs.readdirSync;
  const filler = Array.from({ length: count }, (_, i) => ({
    name: `middle-${String(i).padStart(5, "0")}`,
    isDirectory: () => true,
    isSymbolicLink: () => false,
  }));
  const fillerPaths = new Set(filler.map(({ name }) => path.join(project.dir, name)));
  // Only discovery sees these empty directories. Python, configuration and subprocesses are real.
  const mock = t.mock.method(fs, "readdirSync", (dir, options) => {
    if (options?.withFileTypes && fillerPaths.has(dir)) return [];
    const entries = readdir(dir, options);
    if (options?.withFileTypes && dir === project.dir) return [...entries, ...filler];
    return entries;
  });
  try {
    return project.plan();
  } finally {
    mock.mock.restore();
  }
}

function assertDiscovery(run, planned, complete) {
  const record = planned.contract.discovery;
  assert.equal(discovery.MAX_PYTHON_DIRS, 20_000);
  assert.equal(record.limit, limit);
  assert.equal(record.complete, complete);
  assert.ok(Number.isInteger(record.visited));
  assert.deepEqual(run.archive("normalized-graph.json").coverage.discovery, record);
  assert.deepEqual(run.archive("coverage.json").coverage.discovery, record);
  return record;
}

test("81: the offending package behind MAX_PYTHON_DIRS - 10 folders still fails", async (t) => {
  const project = fixture(t, forbidden);
  const planned = planWithFiller(t, project, limit - 10);
  const run = await project.run(planned);
  assert.deepEqual([run.outcome.decision, run.outcome.exitCode, run.outcome.blockingViolations], ["failed", 1, 1]);
  assert.deepEqual(run.output.findings.map((f) => [f.ruleId, f.location.path, f.blocking]), [["service-no-db", servicePath, true]]);
  assert.match(run.output.findings[0].message, /z\.svc -> alpha\.db/);
  const { coverage } = run.archive("coverage.json");
  assert.deepEqual([coverage.status, coverage.nodes, coverage.edges, coverage.unresolved], ["complete", 5, 1, 0]);
  assert.deepEqual(coverage.reasons, []);
});

test("81: a complete discovery records every visited directory through the archive", async (t) => {
  const project = fixture(t, forbidden);
  const planned = planWithFiller(t, project, limit - 10);
  const run = await project.run(planned);
  assert.equal(assertDiscovery(run, planned, true).visited, limit - 8);
});

test("81: a truncated inventory above MAX_PYTHON_DIRS + 10 folders is incomplete", async (t) => {
  const project = fixture(t, forbidden);
  const planned = planWithFiller(t, project, limit + 10);
  assert.deepEqual(planned.contract.roots.map((root) => root.name), ["alpha"]);
  const run = await project.run(planned);
  assert.deepEqual([run.outcome.decision, run.outcome.exitCode, run.outcome.blockingViolations], ["incomplete", 2, 0]);
  assert.deepEqual(run.output.findings, []);
  const archived = run.archive("coverage.json");
  assert.equal(archived.verified, false);
  assert.deepEqual([archived.coverage.status, archived.coverage.nodes, archived.coverage.edges, archived.coverage.unresolved], ["partial", 3, 0, 0]);
  const { visited } = assertDiscovery(run, planned, false);
  assert.ok(visited >= limit);
  assert.deepEqual(archived.coverage.reasons.map((r) => r.code), ["discovery-incomplete"]);
  const [reason] = archived.coverage.reasons;
  assert.deepEqual([reason.limit, reason.visited], [limit, visited]);
  assert.match(reason.message, /20[,. ]?000/);
  assert.ok(run.output.stages[0].reason.includes(reason.message));
});

test("81: discovery-incomplete and unresolved-dependencies coexist in coverage.json", async (t) => {
  const project = fixture(t, forbidden, { unresolved: true });
  const planned = planWithFiller(t, project, limit + 10);
  const run = await project.run(planned);
  const archived = run.archive("coverage.json");
  assert.equal(run.outcome.decision, "incomplete");
  assert.equal(archived.coverage.unresolved, 1);
  assert.ok(archived.coverage.unresolvedSample.some((entry) => entry.specifier === "alpha.missing"));
  assert.deepEqual(archived.coverage.reasons.map((r) => r.code).sort(), ["discovery-incomplete", "unresolved-dependencies"]);
  assert.equal(archived.coverage.reasons.find((r) => r.code === "unresolved-dependencies").count, 1);
  assertDiscovery(run, planned, false);
});

test("81: a clean generated contract remains a verified pass", async (t) => {
  const project = fixture(t, forbidden, { crossing: false });
  const run = await project.run(project.plan());
  assert.deepEqual([run.outcome.decision, run.outcome.exitCode], ["passed", 0]);
  assert.deepEqual(run.output.findings, []);
  assert.equal(run.archive("coverage.json").verified, true);
});

test("81: a legacy evaluator cannot approve a known truncated graph", async () => {
  const truncated = { complete: false, limit, visited: limit };
  const graph = { nodes: [], edges: [], unresolved: [], coverage: { discovery: truncated } };
  const launcher = {
    handles: () => true,
    async run(spec) {
      assert.equal(spec.env.QUALITY_GATE_LOCALE, "pt-BR");
      assert.deepEqual(Object.keys(JSON.parse(spec.stdin)).sort(), ["architecture", "graph", "operation", "required", "schemaVersion"]);
      return { stdout: JSON.stringify({
        ok: true,
        verified: true,
        coverage: { status: "complete", extractor: "python", nodes: 0, edges: 0, unresolved: 0, unresolvedSample: [], reasons: [] },
        findings: [],
        rules: [{ id: noCycles.id, evaluated: true }],
      }) };
    },
  };
  const result = await withLocale("pt-BR", () => runInScope({ launcher }, () => evaluateArchitecture({
    graph,
    declaration: { file: ".jgates/architecture.yml", contract: { rules: [noCycles] } },
    required: true,
    cwd: repo,
    env: {},
  })));
  assert.deepEqual([result.state, result.verified], ["incomplete", false]);
  assert.deepEqual(result.coverage.discovery, truncated);
  assert.deepEqual(result.coverage.reasons.map((reason) => reason.code), ["discovery-incomplete"]);
  assert.match(result.coverage.reasons[0].message, /A descoberta de pacotes Python/);
});

function assertGraphFinding(run, rule, message) {
  assert.deepEqual([run.outcome.decision, run.outcome.exitCode, run.outcome.blockingViolations], ["failed", 1, 1]);
  assert.deepEqual(run.output.findings.map((f) => [f.ruleId, f.blocking]), [[rule.id, true]]);
  assert.match(run.output.findings[0].message, message);
  assert.deepEqual(run.archive("coverage.json").rules, [{ id: rule.id, kind: rule.kind, evaluated: true, findings: 1 }]);
  assert.equal(run.archive("coverage.json").verified, true);
  assert.deepEqual(run.output.logs, [], "graph-only evaluation must leave no lint-imports process logs");
}

async function assertRuleCoverage(project, planned, rule, code = null) {
  const config = await project.describe();
  assert.deepEqual(config.rules.map((entry) => entry.id), [rule.id]);
  assert.equal(planned.availability.status, "available", planned.availability.reason);
  const [entry] = planned.contract.rulePlan;
  assert.deepEqual(planned.contract.rulePlan.map((row) => row.ruleId), [rule.id]);
  assert.equal(entry.evaluator, code === null ? "graph" : null);
  assert.equal(entry.code, code);
  assert.equal(config.rules[0].coverage.covered, code === null);
  assert.deepEqual(config.rules[0].coverage.by, code === null ? [tool] : []);
  assert.deepEqual(config.rules[0].coverage.available, [tool]);
  assert.deepEqual(config.rules[0].coverage.unable, code === null ? [] : [{ tool, code, detail: entry.detail }]);
}

test("82: a two-module cycle fails with no-cycles as the only rule", async (t) => {
  const project = fixture(t, { rules: [noCycles] }, { cycle: true });
  const planned = project.plan();
  const run = await project.run(planned);
  assertGraphFinding(run, noCycles, /(?:Dependency cycle detected|Ciclo de dependências detectado): .*\/peer\.py -> .*\/svc\.py -> .*\/peer\.py/);
  assert.equal(planned.contract.mode, "graph");
});

test("82: GET /api/config/architecture and the plan both credit the cycle evaluator", async (t) => {
  const project = fixture(t, { rules: [noCycles] }, { cycle: true });
  const planned = project.plan();
  await assertRuleCoverage(project, planned, noCycles);
  assert.equal(planned.contract.mode, "graph");
});

test("82: a boundary-only declaration is covered by the plan and route and blocks a crossing", async (t) => {
  const project = fixture(t, { rules: [boundary] });
  const planned = project.plan();
  const run = await project.run(planned);
  assertGraphFinding(run, boundary, /Component service must not depend on database: zzz_container\/z\/svc\.py -> alpha\/db\.py/);
  await assertRuleCoverage(project, planned, boundary);
  assert.equal(planned.contract.mode, "graph");
});

test("82: a referenced TypeScript layer reports layer-language for Import Linter", async (t) => {
  const rule = { ...noCycles, within: "web" };
  const project = fixture(t, { layers: [{ id: "web", language: "typescript", paths: ["web/**"] }], rules: [rule] });
  await assertRuleCoverage(project, project.plan(), rule, "layer-language");
});

test("82: a native configuration reports native-config and only its own contract blocks", async (t) => {
  const project = fixture(t, { rules: [noCycles] }, { native: true });
  const planned = project.plan();
  assert.equal(planned.contract.mode, "native");
  const run = await project.run(planned);
  assert.deepEqual([run.outcome.decision, run.outcome.exitCode], ["failed", 1]);
  assert.deepEqual(run.output.findings.map((f) => [f.ruleId, f.origin]), [["native-boundary", ".importlinter"]]);
  assert.deepEqual(run.archive("coverage.json").rules, []);
  await assertRuleCoverage(project, planned, noCycles, "native-config");
});
