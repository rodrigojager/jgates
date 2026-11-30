import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import "./setup/in-image.mjs";
import { layerModules } from "../dist/adapters/import-linter/index.js";
import { translator } from "../dist/i18n/index.js";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const cli = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));
const windows = process.platform === "win32";
const bin = path.join(repo, ".venv", windows ? "Scripts" : "bin");
const python = path.join(bin, windows ? "python.exe" : "python");
const lintImports = path.join(bin, windows ? "lint-imports.exe" : "lint-imports");
const architectureMessage = translator("architecture", "en");
const tool = "import-linter";
const stageId = "import-linter#architecture";
const ruleId = "api-boundary";
const serviceApi = "service/pkg/api.py";
const sharedApi = "library/shared/api.py";
const importRestricted = "import pkg.restricted\n";

const layers = {
  source: { id: "api", modules: ["pkg.api"] },
  current: { id: "current", modules: ["pkg.restricted"] },
  archive: { id: "archive", modules: ["pkg.archive"] },
  absent: { id: "absent", modules: ["pkg.absent"] },
};

function architecture(source, targets) {
  return {
    schemaVersion: 1,
    architecture: {
      layers: [source, ...targets],
      rules: [{
        id: ruleId,
        kind: "forbidden-dependency",
        from: source.id,
        to: targets.map((target) => target.id),
        enabled: true,
        severity: "high",
        blocking: true,
        owner: "generated",
      }],
    },
  };
}

function nativeConfig(forbiddenModule) {
  const root = "[importlinter]\nroot_packages =\n    pkg\n";
  if (forbiddenModule === undefined) return root;
  return root + `
[importlinter:contract:native-boundary]
name = native-boundary
type = forbidden
source_modules =
    pkg.api
forbidden_modules =
    ${forbiddenModule}
`;
}

function project(t, { declaration, native, graphOnly = false, files = {} }) {
  assert.ok(fs.existsSync(lintImports), "Install the repository's development tools before running the Import Linter tests");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-e2-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const dir = path.join(temp, "workspace");
  const emptyBin = path.join(temp, "bin");
  fs.mkdirSync(emptyBin);
  const env = {
    ...process.env,
    JGATES_HOME: path.join(temp, "home"),
    JGATES_PYTHON: python,
    JGATES_IMPORT_LINTER: lintImports,
    JGATES_SIDECAR_DIR: path.join(repo, "quality-gate", "sidecar"),
    JGATES_NO_CACHE: "1",
    JGATES_LOCALE: "en",
    PATH: emptyBin,
  };
  const write = (rel, content) => {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  for (const [rel, content] of Object.entries({
    "service/pyproject.toml": '[project]\nname = "service"\nversion = "0.1.0"\n',
    "service/pkg/__init__.py": "",
    [serviceApi]: "",
    "service/pkg/restricted.py": "",
    "service/pkg/archive.py": "",
    "library/pyproject.toml": '[project]\nname = "library"\nversion = "0.1.0"\n',
    "library/shared/__init__.py": "",
    [sharedApi]: "",
    "library/shared/restricted.py": "",
    ...files,
  })) write(rel, content);

  const invoke = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args, "--cwd", dir, "--json"], {
      encoding: "utf8", env, input: "", timeout: 240_000, windowsHide: true,
    });
    if (result.error) throw result.error;
    return result;
  };
  const init = invoke("init", "--profile", "minimal", "--no-interactive");
  assert.equal(init.status, 0, init.stdout + init.stderr);
  write(".jgates/tools.yml", JSON.stringify({
    schemaVersion: 1,
    tools: { [tool]: { adapter: tool, capabilities: ["architecture"], ...(graphOnly ? { graphOnly } : {}) } },
  }));
  if (declaration) write(".jgates/architecture.yml", JSON.stringify(declaration));
  if (native) write(".importlinter", native);

  return {
    write,
    run(decision, exitCode) {
      const result = invoke("run", "--only", `tool:${tool}`, "--no-interactive");
      assert.equal(result.status, exitCode, result.stdout + result.stderr);
      const doc = JSON.parse(result.stdout);
      assert.equal(doc.decision, decision);
      assert.equal(doc.exitCode, exitCode);
      assert.equal(doc.requirements.find((entry) => entry.id === stageId)?.required, true);
      const stage = doc.stages.find((entry) => entry.id === stageId);
      assert.equal(stage?.state, "completed");
      const coverageFile = path.join(doc.runDir, "outputs", tool, tool, "coverage.json");
      return {
        stage,
        findingList: doc.findings,
        record: doc.architecture.find((entry) => entry.tool === tool),
        coverage: JSON.parse(fs.readFileSync(coverageFile, "utf8")),
      };
    },
  };
}

function assertViolation(result, { rule = ruleId, origin = ".jgates/architecture.yml" } = {}) {
  assert.equal(result.stage.nativeStatus, "exit 1");
  assert.equal(result.stage.blockingViolations, 1);
  assert.equal(result.findingList.length, 1);
  const [finding] = result.findingList;
  assert.equal(finding.tool, tool);
  assert.equal(finding.ruleId, rule);
  assert.equal(finding.origin, origin);
  assert.deepEqual(finding.location, { path: serviceApi, line: 1 });
  assert.equal(finding.blocking, true);
  assert.equal(finding.severity, "high");
  assert.ok(finding.message.includes("pkg.api -> pkg.restricted"), finding.message);
}

const scopedSource = { ...layers.source, modules: ["*.api"], component: "service" };

test("79: an import from the unselected component's shared.api passes", (t) => {
  const p = project(t, {
    declaration: architecture(scopedSource, [layers.current]),
    files: { [sharedApi]: importRestricted },
  });
  const result = p.run("passed", 0);
  assert.equal(result.stage.nativeStatus, "exit 0");
  assert.equal(result.record.verified, true);
  assert.deepEqual(result.findingList, []);
});

test("79: the same import moved into pkg.api of the selected component fails at that file", (t) => {
  const p = project(t, {
    declaration: architecture(scopedSource, [layers.current]),
    files: { [serviceApi]: importRestricted },
  });
  assertViolation(p.run("failed", 1));
});

test("79: a target layer forbids only the matching module in the selected component", (t) => {
  const p = project(t, {
    declaration: architecture(layers.source, [{ ...layers.current, modules: ["*.restricted"], component: "service" }]),
    files: { [serviceApi]: "import shared.restricted\n" },
  });
  const excluded = p.run("passed", 0);
  assert.equal(excluded.stage.nativeStatus, "exit 0");
  assert.equal(excluded.record.verified, true);
  assert.deepEqual(excluded.findingList, []);

  p.write(serviceApi, importRestricted);
  assertViolation(p.run("failed", 1));
});

test("79: layerModules agrees with every case of layer-membership.json", () => {
  const fixture = new URL("./fixtures/architecture/layer-membership.json", import.meta.url);
  const { nodes, cases } = JSON.parse(fs.readFileSync(fixture, "utf8"));
  for (const { layer, expected } of cases) {
    assert.deepEqual(layerModules(layer, { nodes }), expected, layer.id);
  }
});

function assertTranslation(result, targetCounts) {
  const expected = [
    { ruleId, layer: layers.source.id, role: "from", modules: 1 },
    ...targetCounts.map(([layer, modules]) => ({ ruleId, layer, role: "to", modules })),
  ];
  assert.equal(result.coverage.translation?.length, expected.length);
  for (const translation of expected) assert.deepEqual(
    result.coverage.translation.find((entry) => entry.layer === translation.layer && entry.role === translation.role),
    translation,
  );
}

function assertLayerGaps(result, missing) {
  const reasons = result.coverage.coverage.reasons.filter((reason) => reason.code === "layer-empty");
  assert.deepEqual(reasons.map(({ rule, layer }) => ({ rule, layer })).sort((a, b) => a.layer.localeCompare(b.layer)),
    [...missing].sort().map((layer) => ({ rule: ruleId, layer })));
  for (const reason of reasons) assert.ok(reason.message.includes(reason.layer), reason.message);
}

test("80: all targets present leaves complete coverage", (t) => {
  const p = project(t, { declaration: architecture(layers.source, [layers.current, layers.archive]) });
  const result = p.run("passed", 0);
  assert.equal(result.stage.nativeStatus, "exit 0");
  assert.equal(result.record.status, "complete");
  assert.equal(result.record.verified, true);
  assert.deepEqual(result.findingList, []);
  assertLayerGaps(result, []);
  assertTranslation(result, [["current", 1], ["archive", 1]]);
});

test("80: no target present is incomplete", (t) => {
  const p = project(t, {
    declaration: architecture(layers.source, [
      { ...layers.current, modules: ["pkg.missing_current"] }, layers.absent,
    ]),
  });
  const result = p.run("incomplete", 2);
  assert.equal(result.stage.nativeStatus, "not run");
  assert.equal(result.record.status, "partial");
  assert.deepEqual(result.findingList, []);
  assertLayerGaps(result, ["current", "absent"]);
  assertTranslation(result, [["current", 0], ["absent", 0]]);
});

test("80: one of two targets present and no violation is incomplete with the missing layer and rule id", (t) => {
  const p = project(t, { declaration: architecture(layers.source, [layers.current, layers.absent]) });
  const result = p.run("incomplete", 2);
  assert.equal(result.stage.nativeStatus, "exit 0");
  assert.equal(result.record.status, "partial");
  assert.equal(result.record.verified, false);
  assert.deepEqual(result.findingList, []);
  assertLayerGaps(result, ["absent"]);
  assertTranslation(result, [["current", 1], ["absent", 0]]);
});

test("80: a violation on the covered target still fails with the other target missing", (t) => {
  const p = project(t, {
    declaration: architecture(layers.source, [layers.current, layers.absent]),
    files: { [serviceApi]: importRestricted },
  });
  const result = p.run("failed", 1);
  assertViolation(result);
  assert.equal(result.record.status, "partial");
  assertLayerGaps(result, ["absent"]);
  assertTranslation(result, [["current", 1], ["absent", 0]]);
});

function nativeProject(t, { forbiddenModule, graphOnly } = {}) {
  return project(t, { native: nativeConfig(forbiddenModule), graphOnly, files: { [serviceApi]: importRestricted } });
}

function assertNativePolicies(result, native, graphOnly = false) {
  const expected = { evaluated: native, native, declared: 0, graphOnly };
  assert.equal(result.record.status, "complete");
  assert.equal(result.record.verified, true);
  assert.ok(result.record.nodes > 0);
  assert.equal(result.record.edges, 1);
  assert.deepEqual(result.record.policies, expected);
  assert.deepEqual(result.coverage.policies, expected);
}

test("83: a valid empty native file is incomplete with zero policies in the result and stage reason", (t) => {
  const result = nativeProject(t).run("incomplete", 2);
  assert.equal(result.stage.nativeStatus, "exit 0");
  assert.deepEqual(result.findingList, []);
  assertNativePolicies(result, 0);
  const reason = architectureMessage("architecture_incomplete_no_policy");
  assert.equal(result.coverage.reason, reason);
  assert.ok(result.stage.reason.includes(reason), result.stage.reason);
  assert.match(result.stage.reason, /\b(?:0|zero|no)\b[^.]*\b(?:policy|policies|contracts?)\b/i);
});

test("83: one kept native contract passes", (t) => {
  const result = nativeProject(t, { forbiddenModule: "pkg.archive" }).run("passed", 0);
  assert.equal(result.stage.nativeStatus, "exit 0");
  assert.match(result.stage.reason, /\b1 contract\b/);
  assert.deepEqual(result.findingList, []);
  assertNativePolicies(result, 1);
});

test("83: one broken native contract fails", (t) => {
  const result = nativeProject(t, { forbiddenModule: "pkg.restricted" }).run("failed", 1);
  assertViolation(result, { rule: "native-boundary", origin: ".importlinter" });
  assertNativePolicies(result, 1);
});

test("83: the empty native file with graphOnly true passes graph-only with zero policy credit", (t) => {
  const result = nativeProject(t, { graphOnly: true }).run("passed", 0);
  assert.equal(result.stage.nativeStatus, "exit 0");
  assert.deepEqual(result.findingList, []);
  assertNativePolicies(result, 0, true);
  const reason = architectureMessage("architecture_passed_graph_only");
  assert.equal(result.coverage.reason, reason);
  assert.ok(result.stage.reason.includes(reason), result.stage.reason);
});
