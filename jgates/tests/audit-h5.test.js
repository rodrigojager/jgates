import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { buildPlan } from "../dist/core/plan/index.js";

// The wizard's pure TypeScript helpers are compiled by the UI build, which has no importable module in dist.
async function wizardPhases() {
  const source = fs.readFileSync(new URL("../ui/src/screens/wizard/phases.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
}

function toolsInfo(image, database, mode = "container") {
  return {
    mode,
    image: { state: image },
    data: { state: database, databases: [{ id: "trivy", state: database }] },
  };
}

const job = (state) => ({ state, events: [] });

for (const [label, info, pull, data, expected] of [
  ["the image is missing", toolsInfo("missing", "missing"), null, null, "needed"],
  ["a database is missing even though the image is ready", toolsInfo("ready", "missing"), null, null, "needed"],
  ["the image pull is running", toolsInfo("missing", "missing"), job("running"), null, "downloading"],
  ["only the databases are downloading", toolsInfo("ready", "missing"), job("done"), job("running"), "downloading"],
  ["the image and the databases are ready", toolsInfo("ready", "fresh"), null, null, "ready"],
  ["the built-in image supplies the tools", toolsInfo("missing", "fresh", "in-image"), null, null, "ready"],
  ["the image pull failed", toolsInfo("missing", "missing"), job("failed"), null, "failed"],
  ["only the database download failed", toolsInfo("ready", "missing"), job("done"), job("failed"), "failed"],
]) {
  test(`69: tools readiness is ${expected} when ${label}`, async () => {
    const { toolsReadiness } = await wizardPhases();
    assert.equal(toolsReadiness(info, pull, data), expected);
  });
}

const skipped = { dependencies: "skipped" };
const pendingDependencies = [{ id: "dependencies" }];

for (const [label, preparations, planLoaded, activeJob, expected] of [
  ["a loaded plan has no pending dependencies", [{ id: "data" }], true, null, "ready"],
  ["dependencies are still pending", pendingDependencies, true, null, "skipped"],
  ["the plan has not loaded", [], false, null, "skipped"],
  ["the job is still running", [], true, job("running"), "running"],
  ["the job failed", [], true, job("failed"), "failed"],
]) {
  test(`104: the dependency phase is ${expected} when ${label}`, async () => {
    const { dependencyPhase } = await wizardPhases();
    assert.equal(dependencyPhase({ setup: skipped, job: activeJob, preparations, planLoaded }), expected);
  });
}

test("105: a disabled pytest requirement names every capability the enable action affects", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-h5-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "project");
  fs.mkdirSync(path.join(project, ".jgates"), { recursive: true });
  fs.mkdirSync(path.join(project, "tests"));
  fs.writeFileSync(path.join(project, "pyproject.toml"),
    '[project]\nname = "demo"\nversion = "0.1.0"\n\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n');
  fs.writeFileSync(path.join(project, "tests", "test_demo.py"), "def test_one():\n    assert True\n");
  fs.writeFileSync(path.join(project, "jgates.yml"),
    [
      "schemaVersion: 1",
      "extends: [.jgates/profiles.yml]",
      "selection:",
      "  profile: standard",
      "templates:",
      "  - id: python-pytest",
      "    source: builtin:python-pytest",
      "    activation: always",
      "",
    ].join("\n"));
  fs.writeFileSync(path.join(project, ".jgates", "profiles.yml"), [
    "schemaVersion: 1",
    "profiles:",
    "  standard:",
    "    extends: builtin:standard",
    "    checks:",
    "      capability:unit: { enabled: true, when: available }",
    "      capability:coverage: { enabled: true, when: available }",
    "      capability:properties: { enabled: true, when: available }",
    "      tool:pytest: { enabled: false }",
    "",
  ].join("\n"));

  const result = buildPlan(project, {
    home: path.join(root, "home"),
    compare: false,
    env: {
      ...process.env,
      JGATES_IMAGE_JSON: fileURLToPath(new URL("../release/image-tools.json", import.meta.url)),
      JGATES_CONTAINER_RUNTIME: "jgates-test-no-engine",
    },
  });
  assert.equal(result.ok, true, result.error?.message);
  const { plan } = result;
  for (const capability of ["unit", "coverage", "properties"]) {
    const row = plan.groups.notApplicableRequirements.find((item) => item.selector === `capability:${capability}`);
    assert.equal(row?.reasonCode, "CHECKS_DISABLED", capability);
    assert.equal(row.action.kind, "enable-check");
    assert.deepEqual(row.action.tools, ["pytest"]);
    assert.deepEqual(row.action.affects, ["coverage", "properties", "unit"]);
  }
});
