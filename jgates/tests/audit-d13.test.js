import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { jscpdAdapter } from "../dist/adapters/jscpd/index.js";
import { BASE_TOKEN, oasdiffAdapter, parseOasdiffOutput } from "../dist/adapters/oasdiff/index.js";
import { computeDecision } from "../dist/core/contract/index.js";
import { contentHash } from "../dist/core/ids/index.js";
import { setLocale, translator } from "../dist/i18n/index.js";

setLocale("en");
const require = createRequire(import.meta.url);
const jscpdText = translator("jscpd", "en");
const oasdiffText = translator("oasdiff", "en");

function put(root, name, text) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

const putJson = (root, name, doc) => put(root, name, JSON.stringify(doc));
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-d13-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const workspacePath = path.join(root, "workspace");
  const runDir = path.join(root, "run");
  const logsDir = path.join(runDir, "logs");
  const outputsDir = path.join(runDir, "outputs");
  fs.mkdirSync(workspacePath);
  fs.mkdirSync(logsDir, { recursive: true });
  const env = {
    ...process.env,
    PATH: process.env.PATH ?? process.env.Path ?? "",
    JGATES_IMAGE_JSON: putJson(root, "image.json", { tools: { oasdiff: "1.36.0" } }),
    JGATES_OASDIFF: "",
  };
  return { root, workspacePath, runDir, logsDir, outputsDir, env };
}

async function runRequired(adapter, context, planned, componentRoot = null) {
  const tool = adapter.manifest.id;
  const capability = adapter.manifest.capabilities[0];
  const id = `${tool}#${capability}`;
  const item = {
    id, tool, adapter: tool, componentRoot, label: planned.label, capabilities: [capability],
    requirement: "required", reason: { message: "Required audit check" },
    availability: planned.availability, limits: { timeoutSeconds: 30 },
    versions: { toolVersion: planned.toolVersion }, configFiles: planned.configFiles,
  };
  const invocation = { id: tool, adapter: tool, componentRoot, ...planned };
  const output = await adapter.run(context, {
    invocations: [invocation],
    groups: { willRun: [item] },
  }, tool);
  assert.equal(output.stages.length, 1);
  return {
    stage: output.stages[0],
    findings: output.findings,
    outcome: computeDecision({ resolved: true, ...output }),
  };
}

const BLOCK = [
  "export function compute(values: number[]): number {",
  "  let total = 0;",
  "  for (const value of values) {",
  "    if (value > 10) {",
  "      total += value * 2;",
  "    } else {",
  "      total -= value;",
  "    }",
  "  }",
  "  const average = total / values.length;",
  '  console.log("average", average, total, values.length);',
  "  return average;",
  "}",
  "",
].join("\n");

function duplicationFixture(t, ignore, files) {
  const context = fixture(t);
  const { workspacePath } = context;
  const config = { threshold: 1, minLines: 3, minTokens: 20, ignore };
  const configFile = putJson(workspacePath, ".jscpd.json", config);
  // A different format gives the unique source its own token stream.
  put(workspacePath, "src/unique.py", [
    "def midpoint(left, right):",
    "    if left > right:",
    "        raise ValueError('endpoints out of order')",
    "    distance = right - left",
    "    half = distance / 2",
    "    return left + half",
    "",
  ].join("\n"));
  for (const name of files) put(workspacePath, name, BLOCK);
  const entry = path.join(path.dirname(require.resolve("jscpd/package.json")), "run-jscpd.js");
  context.env.JGATES_JSCPD = entry;
  const planned = jscpdAdapter.plan({
    dir: workspacePath, env: context.env, tool: "jscpd", capability: "duplication",
    componentRoot: null, timeoutSeconds: 30,
  });
  const outDir = path.join(context.outputsDir, "jscpd", "jscpd");
  return {
    config, configFile, planned, outDir,
    async run() {
      assert.equal(planned.availability.status, "available", planned.availability.reason);
      return runRequired(jscpdAdapter, context, planned);
    },
    native() {
      const output = path.join(context.root, "native-report");
      const result = spawnSync(process.execPath, [
        entry, "--config", configFile, "--no-gitignore", "--silent", "--reporters", "json", "--output", output, ".",
      ], { cwd: workspacePath, encoding: "utf8", timeout: 30_000 });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      return readJson(path.join(output, "jscpd-report.json"));
    },
    report() {
      return readJson(path.join(outDir, "jscpd-report.json"));
    },
  };
}

function assertCleanDuplication(result, report) {
  assert.equal(result.outcome.decision, "passed", result.stage.reason);
  assert.equal(result.outcome.exitCode, 0);
  assert.equal(result.stage.nativeStatus, "exit 0");
  assert.equal(result.stage.reason, jscpdText("jscpd_reason_completed", { version: "5.3.3", count: 0, percent: "0" }));
  assert.deepEqual(result.findings, []);
  assert.equal(report.statistics.total.sources, 1);
  assert.equal(report.statistics.total.percentage, 0);
  assert.deepEqual(report.duplicates, []);
}

test("147: the adapter and native config scan the same sources and pass at 0% duplication", async (t) => {
  const f = duplicationFixture(t, ["**/generated/**"], ["generated/a.ts", "generated/b.ts"]);
  const native = f.native();
  assert.equal(native.statistics.total.sources, 1);
  assert.equal(native.statistics.total.percentage, 0);
  const result = await f.run();
  const report = f.report();
  assertCleanDuplication(result, report);
  assert.deepEqual(report.statistics.total, native.statistics.total);
  assert.equal(f.planned.command.args[f.planned.command.args.indexOf("--config") + 1],
    "{runDir}/outputs/jscpd/jscpd/effective-config.json");
  assert.ok(!f.planned.command.args.includes("--ignore"));
  const effective = readJson(path.join(f.outDir, "effective-config.json"));
  assert.deepEqual(effective, {
    ...f.config,
    ignore: ["**/node_modules/**", "**/.git/**", "**/.quality/**", "**/.jgates/**", "**/generated/**"],
  });
  assert.deepEqual(readJson(f.configFile), f.config);
  assert.equal(f.planned.configFiles[0].file, ".jscpd.json");
  assert.match(f.planned.configFiles[0].sha256, /^sha256:/);
  assert.ok(f.planned.conditions.some((condition) => condition.includes(".jscpd.json")));
  assert.ok(f.planned.conditions.some((condition) => /exclusions/i.test(condition)));
});

test("147: moving the cloned pair into included files fails the required threshold", async (t) => {
  const f = duplicationFixture(t, ["**/generated/**"], ["src/a.ts", "src/b.ts"]);
  const result = await f.run();
  const report = f.report();
  assert.equal(result.outcome.decision, "failed", result.stage.reason);
  assert.equal(result.outcome.exitCode, 1);
  assert.equal(result.stage.nativeStatus, "exit 1");
  assert.equal(report.statistics.total.sources, 3);
  const percentage = report.statistics.total.percentage;
  assert.ok(percentage > 1);
  const threshold = result.findings.find((finding) => finding.ruleId === "jscpd.threshold-exceeded");
  assert.equal(threshold?.blocking, true);
  assert.equal(threshold.message, jscpdText("jscpd_finding_threshold", { percent: String(Math.round(percentage * 100) / 100) }));
  assert.equal(result.findings.filter((finding) => finding.ruleId === "jscpd.duplicate").length, 1);
});

test("147: node_modules remains excluded when the project supplies an ignore list", async (t) => {
  const f = duplicationFixture(t, ["**/generated/**"], ["node_modules/fixture/a.ts", "node_modules/fixture/b.ts"]);
  assertCleanDuplication(await f.run(), f.report());
});

test("147: the comma inside a brace glob stays part of the native exclusion", async (t) => {
  const f = duplicationFixture(t, ["**/{generated,vendored}/**"], ["generated/a.ts", "vendored/b.ts"]);
  assertCleanDuplication(await f.run(), f.report());
});

test("147: an ignore value containing a non-string makes the plan unavailable", (t) => {
  const f = duplicationFixture(t, ["**/generated/**", 42], []);
  assert.equal(f.planned.availability.status, "unavailable");
  assert.match(f.planned.availability.reason, /\.jscpd\.json/);
  assert.match(f.planned.availability.reason, /ignore/i);
});

const component = "services/catalog";
const spec = "openapi.json";
const api = {
  openapi: "3.0.3",
  info: { title: "Catalog", version: "1" },
  paths: {},
  components: { schemas: { Widget: { $ref: "./schemas.json#/Widget" } } },
};

function git(cwd, ...args) {
  const result = spawnSync("git", [
    "-c", "user.name=Audit Fixture", "-c", "user.email=audit@example.com",
    "-c", "commit.gpgsign=false", ...args,
  ], { cwd, encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

// Resolve the small fixture's local references with the same file-relative lookup as an OpenAPI reader.
function compareReferences(expected, expectedBase, origin) {
  const fs = require("node:fs");
  const path = require("node:path");
  const assert = require("node:assert/strict");
  const [command, base, target, formatFlag, format] = process.argv.slice(2);
  function widgetType(file) {
    let doc = JSON.parse(fs.readFileSync(file, "utf8")).components.schemas.Widget;
    while (doc.$ref) {
      const [relative, pointer] = doc.$ref.split("#");
      file = path.resolve(path.dirname(file), relative);
      const external = JSON.parse(fs.readFileSync(file, "utf8"));
      doc = pointer.slice(1).split("/").reduce((object, key) => object[key], external);
    }
    return doc.type;
  }
  try {
    assert.deepEqual([command, target, formatFlag, format], ["breaking", "openapi.json", "--format", "json"]);
    assert.deepEqual([widgetType(base), widgetType(target)], expected);
    assert.equal(path.resolve(base), path.resolve(expectedBase));
    if (!origin) {
      process.stdout.write("[]");
      return;
    }
    const sibling = path.join(path.dirname(base), "schemas.json");
    const file = origin === "relative" ? path.relative(process.cwd(), sibling) : sibling;
    process.stdout.write(JSON.stringify([{
      id: "fixture-schema-change",
      text: "Widget schema changed",
      level: 3,
      baseSource: { file, line: 2, column: 3, endLine: 4, endColumn: 5 },
    }]));
  } catch (error) {
    process.stderr.write(error.message);
    process.exitCode = 2;
  }
}

async function splitComparison(t, { nested = false, dirty = false, missing = false, baseSpec = false, origin = null } = {}) {
  const context = fixture(t);
  const { root, workspacePath, outputsDir } = context;
  const scanDir = path.join(workspacePath, component);
  putJson(scanDir, spec, api);
  const sibling = path.join(scanDir, "schemas.json");
  const shared = path.join(workspacePath, "services", "shared");
  if (nested) {
    putJson(scanDir, "schemas.json", { Widget: { $ref: "../shared/types.json#/Widget" } });
    putJson(shared, "types.json", { Widget: { type: "string" } });
  } else if (!missing) {
    putJson(scanDir, "schemas.json", { Widget: { type: "string" } });
  }
  if (baseSpec) {
    putJson(scanDir, "baseline/openapi.json", api);
    putJson(scanDir, "baseline/schemas.json", { Widget: { type: "string" } });
  } else {
    git(workspacePath, "init", "-q");
    git(workspacePath, "add", "--force", ".");
    git(workspacePath, "commit", "-qm", "Baseline OpenAPI documents");
  }
  if (dirty) {
    putJson(nested ? shared : scanDir, nested ? "types.json" : "schemas.json", { Widget: { type: "integer" } });
  }
  const outDir = path.join(outputsDir, "oasdiff", "oasdiff");
  const expectedBase = baseSpec
    ? path.join(scanDir, "baseline", spec)
    : path.join(outDir, "base-tree", component, spec);
  const args = [["string", dirty ? "integer" : "string"], expectedBase, origin];
  const standIn = put(root, "oasdiff.cjs",
    `(${compareReferences.toString()})(...${JSON.stringify(args)});\n`);
  const settings = baseSpec ? { baseSpec: "baseline/openapi.json" } : { baseRef: "HEAD" };
  const planned = oasdiffAdapter.plan({
    dir: workspacePath, env: context.env, tool: "oasdiff", capability: "api-compatibility",
    componentRoot: component, timeoutSeconds: 30,
    config: { tools: { oasdiff: { spec, ...settings } } },
  });
  assert.equal(planned.availability.status, "available", planned.availability.reason);
  assert.deepEqual(planned.command.args, ["breaking", BASE_TOKEN, spec, "--format", "json"]);
  const command = { ...planned.command, executable: process.execPath, args: [standIn, ...planned.command.args] };
  const result = await runRequired(oasdiffAdapter, context, { ...planned, command }, component);
  return { ...result, outDir, sibling };
}

function assertCompatible(result) {
  assert.equal(result.outcome.decision, "passed", result.stage.reason);
  assert.equal(result.outcome.exitCode, 0);
  assert.equal(result.stage.state, "completed");
  assert.equal(result.stage.nativeStatus, "exit 0");
  assert.equal(result.stage.findings, 0);
  assert.equal(result.stage.reason, oasdiffText("oasdiff_reason_completed", {
    version: "1.36.0", count: 0, spec: `${component}/${spec}`,
  }));
  assert.deepEqual(result.findings, []);
  assert.deepEqual(fs.readdirSync(result.outDir), ["oasdiff.json"]);
  assert.deepEqual(readJson(path.join(result.outDir, "oasdiff.json")), []);
}

test("145: baseRef supplies a split specification and its sibling in their original layout", async (t) => {
  assertCompatible(await splitComparison(t));
});

test("145: baseRef supplies a nested reference outside the component", async (t) => {
  assertCompatible(await splitComparison(t, { nested: true }));
});

test("145: the selected commit supplies the baseline sibling when the working tree changes it", async (t) => {
  const result = await splitComparison(t, { dirty: true });
  assertCompatible(result);
  assert.equal(readJson(result.sibling).Widget.type, "integer");
});

test("145: an absent baseline sibling makes the run incomplete and is named in the error", async (t) => {
  const result = await splitComparison(t, { missing: true });
  assert.equal(result.outcome.decision, "incomplete");
  assert.equal(result.outcome.exitCode, 2);
  assert.equal(result.stage.state, "error");
  assert.equal(result.stage.interpreted, false);
  assert.match(result.stage.reason, /(?:code|exit) 2/i);
  assert.match(result.stage.reason, /schemas\.json/);
  assert.match(result.stage.reason, /(?:revision|commit)/i);
  assert.deepEqual(result.findings, []);
  assert.deepEqual(fs.readdirSync(result.outDir), []);
});

test("145: baseSpec still resolves a split specification beside the configured file", async (t) => {
  assertCompatible(await splitComparison(t, { baseSpec: true }));
});

const removed = fs.readFileSync(new URL("fixtures/oasdiff/recorded/removed.json", import.meta.url), "utf8");
const locate = (file, side) => `${side === "base" ? "reference" : "workspace"}/${path.posix.normalize(file)}`;
const options = {
  stageId: "oasdiff#api-compatibility", version: "1.36.0", specPath: "target/openapi.yaml",
  failOn: "ERR", baseLabel: "audit-base", locate,
};

function onlyFinding(json, opts = options) {
  const parsed = parseOasdiffOutput(json, opts);
  assert.equal(parsed.ok, true, parsed.problem);
  assert.equal(parsed.findings.length, 1);
  return parsed.findings[0];
}

test("146: the recorded removal locates the baseline and exposes its revision and full range", () => {
  const finding = onlyFinding(removed);
  assert.equal(finding.ruleId, "response-required-property-removed");
  assert.deepEqual(finding.location, { path: "reference/base/openapi.yaml", line: 28, column: 19 });
  const range = /baseline audit-base reference\/base\/openapi\.yaml:28:19-29:33/;
  assert.match(finding.message, /removed the required property `email`.*GET \/users\/\{id\}/);
  assert.match(finding.message, range);
  assert.match(finding.evidence, range);
  assert.equal(finding.severity, "err");
  assert.equal(finding.normalizedSeverity, "high");
  assert.equal(finding.blocking, true);
  assert.equal(finding.blockingReason, "blocking-tool");
  const [entry] = JSON.parse(removed);
  assert.equal(finding.fingerprint, contentHash({
    tool: "oasdiff", rule: entry.id, spec: options.specPath,
    operation: entry.operation, path: entry.path, text: entry.text,
  }));
});

const change = { id: "response-change", text: "Response schema changed", level: 2 };

test("146: a target-only change retains its document path and start coordinates", () => {
  const source = { file: "schemas/response.yaml", line: 7, column: 5 };
  const finding = onlyFinding(JSON.stringify([{ ...change, source }]));
  assert.deepEqual(finding.location, { path: "workspace/schemas/response.yaml", line: 7, column: 5 });
  assert.equal(finding.message, change.text);
  assert.equal(finding.severity, "warn");
  assert.equal(finding.normalizedSeverity, "medium");
  assert.equal(finding.blocking, false);
});

test("146: a two-sided change keeps the target location and includes the baseline range in evidence", () => {
  const source = { file: "schemas/current.yaml", line: 11, column: 7 };
  const baseSource = { file: "schemas/previous.yaml", line: 17, column: 4, endLine: 19, endColumn: 6 };
  const finding = onlyFinding(JSON.stringify([{ ...change, source, baseSource }]), { ...options, failOn: "WARN" });
  assert.deepEqual(finding.location, { path: "workspace/schemas/current.yaml", line: 11, column: 7 });
  assert.match(finding.evidence, /baseline audit-base reference\/schemas\/previous\.yaml:17:4-19:6/);
  assert.equal(finding.blocking, true);
});

test("146: a relative origin file without coordinates retains its mapped path", () => {
  const source = { file: "../shared/types.yaml" };
  const finding = onlyFinding(JSON.stringify([{ ...change, source }]), {
    ...options,
    locate(file, side) {
      assert.equal(file, "../shared/types.yaml");
      assert.equal(side, "target");
      return path.posix.normalize(`${component}/${file}`);
    },
  });
  assert.deepEqual(finding.location, { path: "services/shared/types.yaml" });
});

test("146: a change with no native origin keeps the configured path without invented coordinates", () => {
  const finding = onlyFinding(JSON.stringify([change]));
  assert.deepEqual(finding.location, { path: options.specPath });
  assert.equal(finding.message, change.text);
  assert.equal(finding.blocking, false);
});

for (const origin of ["absolute", "relative"]) {
  test(`146: the adapter maps an ${origin} staged baseline path to the workspace path`, async (t) => {
    const result = await splitComparison(t, { origin });
    assert.equal(result.outcome.decision, "failed", result.stage.reason);
    assert.equal(result.outcome.exitCode, 1);
    assert.equal(result.stage.blockingViolations, 1);
    assert.equal(result.findings.length, 1);
    const [finding] = result.findings;
    assert.deepEqual(finding.location, { path: "services/catalog/schemas.json", line: 2, column: 3 });
    assert.match(finding.evidence, /baseline (?:HEAD|[0-9a-f]{7,64}) services\/catalog\/schemas\.json:2:3-4:5/);
    assert.deepEqual(fs.readdirSync(result.outDir), ["oasdiff.json"]);
  });
}
