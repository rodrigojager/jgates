import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { buildCheckAdapter } from "../dist/adapters/build-check/index.js";
import { DEFAULT_SELECTION, normalizeBridge, planSubchecks } from "../dist/adapters/quality-bridge/index.js";
import { computeDecision } from "../dist/core/contract/index.js";
import { planInit, writeInit } from "../dist/core/init/index.js";
import { buildPlan } from "../dist/core/plan/index.js";

const goFixtures = fileURLToPath(new URL("./fixtures/build-check/go/", import.meta.url));
let scratch;
after(() => {
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
});

async function runGo(t, kind) {
  const root = scratch ??= fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-d14-"));
  const workspacePath = path.join(root, kind);
  const runDir = path.join(root, `run-${kind}`);
  const logsDir = path.join(runDir, "logs");
  const home = path.join(root, "home");
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.cpSync(path.join(goFixtures, kind === "bad" ? "bad" : "clean"), workspacePath, { recursive: true });

  if (kind === "library") {
    fs.renameSync(path.join(workspacePath, "main.go"), path.join(workspacePath, "value.go"));
    fs.writeFileSync(path.join(workspacePath, "value.go"), "package value\n\nconst Number = 3\n");
  }
  if (kind === "mixed") {
    const libraryDir = path.join(workspacePath, "internal", "value");
    fs.mkdirSync(libraryDir, { recursive: true });
    fs.writeFileSync(path.join(libraryDir, "value.go"), "package value\n\nconst Number = 3\n");
    fs.writeFileSync(path.join(workspacePath, "main.go"),
      'package main\n\nimport "example.com/buildcheck/internal/value"\n\nfunc main() { _ = value.Number }\n');
  }

  fs.writeFileSync(path.join(workspacePath, "README.md"), "# Go build fixture\n");
  const git = spawnSync("git", ["init", "-q"], { cwd: workspacePath, encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr ?? git.error?.message);
  writeInit(workspacePath, planInit(workspacePath, "minimal"));

  const env = {
    ...process.env,
    JGATES_HOME: home,
    JGATES_NO_CACHE: "1",
    // Keep native Go's configuration and telemetry within the fixture.
    ...(process.platform === "win32" ? { APPDATA: home, LOCALAPPDATA: home, USERPROFILE: home } : { HOME: home, XDG_CONFIG_HOME: home }),
    GOCACHE: path.join(root, "go-cache"),
    GOMODCACHE: path.join(root, "go-mod-cache"),
    GOTOOLCHAIN: "local",
    NO_COLOR: "1",
  };
  const built = buildPlan(workspacePath, { only: ["tool:go-build"], env, home, compare: false, version: "test" });
  assert.equal(built.ok, true, JSON.stringify(built.errors ?? built.error));
  const item = built.plan.groups.willRun.find(({ id }) => id === "go-build#typecheck");
  assert.ok(item, "Go build and vet is in the plan");
  assert.equal(item.availability.status, "available", item.availability.reason ?? "");
  const before = fs.readdirSync(workspacePath, { recursive: true }).sort();
  const output = await buildCheckAdapter.run({
    workspacePath, runDir, logsDir, outputsDir: path.join(runDir, "outputs"), env,
  }, built.plan, "go-build");
  assert.deepEqual(fs.readdirSync(workspacePath, { recursive: true }).sort(), before, "workspace file inventory");
  const stage = output.stages.find(({ id }) => id === item.id);
  assert.ok(stage);
  const steps = output.logs.flatMap((log) => {
    const step = /\.(build|vet)\.stdout\.log$/.exec(log)?.[1];
    if (!step) return [];
    assert.equal(fs.statSync(path.join(runDir, log)).isFile(), true);
    return [step];
  });
  t.diagnostic(`Go ${item.versions.toolVersion ?? ""}`.trim());
  return { output, stage, steps, decision: computeDecision({ resolved: true, ...output }) };
}

for (const [kind, name] of [["library", "library-only"], ["clean", "command-only"], ["mixed", "mixed command and library"]]) {
  test(`71: ${name} Go module builds and reaches vet without creating workspace files`, async (t) => {
    const { output, stage, steps, decision } = await runGo(t, kind);
    assert.equal(stage.state, "completed", stage.reason);
    assert.equal(stage.nativeStatus, "clean");
    assert.equal(stage.blockingViolations, 0);
    assert.deepEqual(output.findings, []);
    assert.deepEqual(steps, ["build", "vet"]);
    assert.equal(decision.decision, "passed");
    assert.equal(decision.exitCode, 0);
  });
}

test("71: a real compiler error is located and prevents vet", async (t) => {
  const { output, stage, steps, decision } = await runGo(t, "bad");
  assert.equal(stage.state, "completed", stage.reason);
  assert.equal(stage.nativeStatus, "diagnostics");
  assert.equal(stage.blockingViolations, 1);
  assert.deepEqual(steps, ["build"]);
  assert.equal(decision.decision, "failed");
  assert.equal(decision.exitCode, 1);
  assert.equal(output.findings.length, 1);
  const [finding] = output.findings;
  assert.equal(finding.ruleId, "go-build");
  assert.equal(finding.blocking, true);
  assert.equal(finding.location.path, "main.go");
  assert.equal(finding.location.line, 4);
  assert.match(finding.message, /cannot use .*text.* as int/);
});

function normalizeTrivy(subcheck, status, exitCode) {
  const subchecks = ["trivy"];
  const output = normalizeBridge({
    kind: "response", interpreter: "python", exitCode, stdout: "", stderr: "", durationMs: 1,
    response: {
      schemaVersion: 1, ok: true, status, exitCode,
      outputDir: "/out", reportPath: "/out/quality-report.json",
      subchecks: [{ id: "trivy", exitCode: 0, ...subcheck }],
      report: { schemaVersion: "1.0.0", status, exitCode, mode: "full", tools: [], findings: [] },
    },
  }, planSubchecks({ ...DEFAULT_SELECTION, subchecks }, subchecks));
  const stage = output.stages.find(({ id }) => id === "quality-bridge.trivy");
  assert.ok(stage);
  return { stage, decision: computeDecision({ resolved: true, ...output }) };
}

test("117: an official empty filesystem scan completes with the sidecar's zero-input reason", () => {
  const reason = "Zero applicable language and configuration files. Nothing to scan.";
  const { stage, decision } = normalizeTrivy({ status: "ok", reason, findings: 0 }, "APPROVED", 0);
  assert.equal(stage.state, "completed");
  assert.equal(stage.nativeStatus, "ok");
  assert.equal(stage.reason, reason);
  assert.equal(stage.findings, 0);
  assert.equal(stage.blockingViolations, 0);
  assert.equal(decision.decision, "passed");
  assert.equal(decision.exitCode, 0);
});

test("117: malformed Trivy evidence keeps the sidecar validation error in the required bridge stage", () => {
  const error = "Invalid analyzer evidence: Trivy report needs a Results array.";
  const { stage, decision } = normalizeTrivy({ status: "error", error }, "NEEDS_CHANGES", 1);
  assert.equal(stage.state, "error");
  assert.equal(stage.nativeStatus, "error");
  assert.equal(stage.reason, error);
  assert.equal(decision.decision, "incomplete");
  assert.equal(decision.exitCode, 2);
});
