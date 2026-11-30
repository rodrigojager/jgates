import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { migrationDriftAdapter, readDrift } from "../dist/adapters/migration-drift/index.js";
import { computeDecision } from "../dist/core/contract/index.js";
import { runInScope } from "../dist/core/runner/index.js";
import { setLocale, withLocale } from "../dist/i18n/index.js";

setLocale("en");

const adapter = migrationDriftAdapter.manifest.id;
const scratch = fileURLToPath(new URL("../../../_work/00-tmp/", import.meta.url));

function workspace(t) {
  const root = fs.mkdtempSync(path.join(fs.existsSync(scratch) ? scratch : os.tmpdir(), "audit-d12-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const workspacePath = path.join(root, "workspace");
  const runDir = path.join(root, "run");
  const logsDir = path.join(runDir, "logs");
  const outputsDir = path.join(runDir, "outputs");
  const imageJson = path.join(root, "image.json");
  fs.mkdirSync(workspacePath);
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(imageJson, JSON.stringify({ tools: { squawk: "1.0.0" } }));
  return { workspacePath, runDir, logsDir, outputsDir, env: { JGATES_IMAGE_JSON: imageJson } };
}

async function runMigration(context, tool, planned, replies) {
  const id = tool + "#migration";
  const plan = {
    invocations: [{ ...planned, id: tool, adapter }],
    groups: { willRun: [{
      id, tool, adapter, label: tool,
      capabilities: ["migration"], requirement: "required",
      reason: { message: "Migration evidence is required" },
      limits: { timeoutSeconds: 10 },
      versions: { toolVersion: planned.toolVersion },
      availability: planned.availability,
    }] },
  };
  const calls = [];
  const timestamp = new Date().toISOString();
  const launcher = {
    handles: () => true,
    async run(spec) {
      const reply = replies[calls.length];
      assert.ok(reply, "unexpected migration command");
      calls.push({ executable: spec.executable, args: [...spec.args] });
      const { exitCode, stdout = "", stderr = "" } = reply;
      return {
        exitCode, stdout, stderr, signal: null, cancelled: false, timedOut: false,
        truncated: false, spawnError: null, pid: null, durationMs: 1,
        startedAt: timestamp, finishedAt: timestamp, logTruncated: false,
        stdoutBytes: Buffer.byteLength(stdout), stderrBytes: Buffer.byteLength(stderr),
      };
    },
  };
  const output = await withLocale("en", () =>
    runInScope({ launcher }, () => migrationDriftAdapter.run(context, plan, tool)));
  assert.equal(calls.length, replies.length);
  assert.deepEqual(output.requirements.map(({ id, required }) => ({ id, required })), [{ id, required: true }]);
  assert.equal(output.stages.length, 1);
  const [stage] = output.stages;
  assert.equal(stage.id, id);
  assert.equal(stage.nativeStatus, "exit " + replies.at(-1).exitCode, stage.reason);
  return { stage, findings: output.findings, decision: computeDecision({ ...output, resolved: true }), calls };
}

function runDrift(t, framework, reply) {
  const alembic = framework === "alembic";
  return runMigration(workspace(t), framework, {
    command: {
      executable: framework,
      args: alembic ? ["upgrade", "head"] : [],
      cwd: "{workspace}", env: {},
    },
    contract: {
      framework, anchor: null,
      ...(alembic ? { more: [{ executable: "alembic", args: ["check"], cwd: "{workspace}", env: {} }] } : {}),
    },
    availability: { status: "available", reason: null },
    toolVersion: "1.0.0",
  }, alembic ? [{ exitCode: 0 }, reply] : [reply]);
}

function assertOutcome(result, decision, exitCode, findings) {
  const { stage } = result;
  const complete = decision !== "incomplete";
  assert.equal(stage.state, complete ? "completed" : "error", stage.reason);
  assert.equal(result.findings.length, findings);
  if (complete) {
    assert.notEqual(stage.interpreted, false);
    assert.equal(stage.findings, findings);
    assert.equal(stage.blockingViolations, findings);
  } else {
    assert.equal(stage.interpreted, false);
  }
  assert.equal(result.decision.decision, decision, stage.reason);
  assert.equal(result.decision.complete, complete);
  assert.equal(result.decision.exitCode, exitCode);
}

const frameworks = [
  {
    name: "alembic", clean: "No new upgrade operations detected.",
    drift: "FAILED: New upgrade operations detected: [('add_column', 'orders', 'email')]",
    driftExit: 255, failure: "sqlalchemy.exc.OperationalError: database unavailable",
  },
  {
    name: "efcore", clean: "No changes have been made to the model since the last migration.",
    drift: "Changes have been made to the model since the last migration.",
    driftExit: 1, failure: "Build failed.",
  },
  {
    name: "django", clean: "No changes detected",
    drift: "Migrations for 'shop':\n  shop/migrations/0002_order.py",
    driftExit: 1, failure: "django.db.utils.OperationalError: database unavailable",
  },
  {
    name: "prisma", clean: "No difference detected.",
    drift: "[+] Added column email",
    driftExit: 2, failure: "P1001 Can't reach database server",
  },
];

function assertErrorEvidence(result, pieces, reason) {
  assertOutcome(result, "incomplete", 2, 0);
  assert.match(result.stage.reason, reason);
  for (const piece of pieces) assert.ok(result.stage.reason.includes(piece), result.stage.reason);
}

for (const { name, clean, drift, driftExit, failure } of frameworks) {
  test("150: " + name + " clean exit completes the required comparison", async (t) => {
    const result = await runDrift(t, name, { exitCode: 0, stdout: clean });
    assertOutcome(result, "passed", 0, 0);
    assert.match(result.stage.reason, /the models and the migrations agree/);
  });

  test("150: " + name + " confirmed drift blocks the required decision", async (t) => {
    const result = await runDrift(t, name, { exitCode: driftExit, stdout: drift });
    assertOutcome(result, "failed", 1, 1);
    assert.match(result.stage.reason, /the models changed without a migration/);
    const [finding] = result.findings;
    assert.equal(finding.ruleId, "migration-drift." + name);
    assert.equal(finding.blocking, true);
    for (const line of drift.split("\n")) assert.ok(finding.message.includes(line), finding.message);
  });

  test("150: " + name + " ordinary tool failure preserves the diagnostic", async (t) => {
    const result = await runDrift(t, name, { exitCode: 1, stderr: failure });
    assertErrorEvidence(result, [failure], /says neither drift nor no drift/);
  });

  test("150: " + name + " clean diagnostic followed by cleanup failure is incomplete", async (t) => {
    const cleanup = "cleanup failed";
    const stdout = clean + "\n" + cleanup;
    const result = await runDrift(t, name, { exitCode: 1, stdout });
    const reason = name === "prisma" ? /says neither drift nor no drift/ : /contradict|conflict/i;
    assertErrorEvidence(result, [clean, cleanup], reason);
    if (name !== "prisma") assert.equal(readDrift(name, 1, stdout, "").why, "contradictory");
  });

  if (name === "prisma") continue;
  for (const { exitCode, lines } of [
    { exitCode: 0, lines: [drift, clean] },
    { exitCode: driftExit, lines: [clean, drift] },
  ]) {
    test("150: " + name + " conflicting diagnostics at exit " + exitCode + " are uninterpreted", async (t) => {
      const stdout = lines.join("\n");
      const result = await runDrift(t, name, { exitCode, stdout });
      assertErrorEvidence(result, [clean, drift.split("\n")[0]], /contradict|conflict/i);
      const reading = readDrift(name, exitCode, stdout, "");
      assert.equal(reading.state, "unknown");
      assert.equal(reading.why, "contradictory");
    });
  }
}

function planSquawk(context, sql) {
  return withLocale("en", () => migrationDriftAdapter.plan({
    dir: context.workspacePath, env: context.env,
    tool: "squawk", capability: "migration", componentRoot: null, timeoutSeconds: 10,
    config: { tools: { squawk: { framework: "squawk", ...(sql === undefined ? {} : { sql }) } } },
  }));
}

const spaced = "migrations/order items.sql";
const underscored = "migrations/order_items.sql";
const glob = "migrations/**/*.sql";

for (const { name, sql, expected } of [
  { name: "spaced path alongside another path", sql: [spaced, underscored], expected: [spaced, underscored] },
  { name: "underscored path", sql: [underscored], expected: [underscored] },
  { name: "explicit glob", sql: [glob], expected: [glob] },
  { name: "default glob", sql: undefined, expected: [glob] },
]) {
  test("151: Squawk plans and forwards the " + name + " as intact arguments", async (t) => {
    const context = workspace(t);
    fs.mkdirSync(path.join(context.workspacePath, "migrations"));
    for (const file of [spaced, underscored]) fs.writeFileSync(path.join(context.workspacePath, file), "SELECT 1;\n");
    const planned = planSquawk(context, sql);
    assert.deepEqual(planned.availability, { status: "available", reason: null });
    assert.equal(planned.blocksPlan, false);
    const args = ["--reporter", "json", ...expected];
    assert.deepEqual(planned.command.args, args);
    const result = await runMigration(context, "squawk", planned, [{ exitCode: 0, stdout: "[]" }]);
    assert.deepEqual(result.calls, [{ executable: "squawk", args }]);
    assertOutcome(result, "passed", 0, 0);
    assert.match(result.stage.reason, /0 findings in the SQL migrations, 0 blocking/);
  });
}

for (const { name, sql, restriction } of [
  { name: "absolute path", sql: "/migrations/order.sql", restriction: /absolute|relative/i },
  { name: "drive-qualified path", sql: "C:/migrations/order.sql", restriction: /absolute|relative/i },
  { name: "comma", sql: "migrations/order,items.sql", restriction: /comma/i },
  { name: "leading segment space", sql: "migrations/ order.sql", restriction: /space|whitespace|blank/i },
  { name: "trailing segment space", sql: "migrations /order.sql", restriction: /space|whitespace|blank/i },
  { name: "parent traversal", sql: "../x.sql", restriction: /parent|traversal|['"`]\.\.['"`]/i },
]) {
  test("151: Squawk rejects the " + name + " and identifies the offending path and restriction", (t) => {
    const planned = planSquawk(workspace(t), [sql]);
    assert.equal(planned.availability.status, "unavailable");
    assert.equal(planned.blocksPlan, true);
    const { reason } = planned.availability;
    assert.ok(reason.includes(sql), reason);
    assert.match(reason.replace(sql, ""), restriction);
  });
}
