import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import * as analysis from "../dist/adapters/file-size/analyze.js";
import { fileSizeAdapter } from "../dist/adapters/file-size/index.js";
import { computeDecision } from "../dist/core/contract/index.js";
import { failClosed } from "../dist/core/runner/executor.js";
import { setLocale } from "../dist/i18n/index.js";

setLocale("en");

const tool = "file-size";
const stageId = "file-size#file-size";
const source = "src/script.ps1";
const limit = 100;
const containerTmp = fileURLToPath(new URL("../../../_work/00-tmp/", import.meta.url));

function script(lines, separators = ["\r\n"], terminated = false) {
  return Array.from({ length: lines }, (_, index) => {
    const separator = terminated || index + 1 < lines ? separators[index % separators.length] : "";
    return `Write-Output ${index + 1}${separator}`;
  }).join("");
}

function write(workspace, file, content) {
  const absolute = path.join(workspace, file);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
  return absolute;
}

function workspace(t, files) {
  const temp = fs.existsSync(containerTmp) ? containerTmp : os.tmpdir();
  const runDir = fs.mkdtempSync(path.join(temp, "jgates-audit-d10-"));
  t.after(() => fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 3 }));
  const workspacePath = path.join(runDir, "source");
  fs.mkdirSync(workspacePath);
  for (const [file, content] of Object.entries(files)) write(workspacePath, file, content);
  return { workspacePath, runDir, outputsDir: path.join(runDir, "outputs") };
}

function invocation(settings = { maxLines: limit }) {
  return fileSizeAdapter.plan({ tool, config: { tools: { [tool]: settings } } });
}

async function run(context, settings) {
  const planned = invocation(settings);
  const output = await fileSizeAdapter.run(context, {
    invocations: [{ ...planned, id: tool, adapter: tool }],
    groups: {
      willRun: [{
        id: stageId,
        tool,
        adapter: tool,
        label: planned.label,
        requirement: "required",
        reason: { message: "Required line budget" },
        availability: planned.availability,
        versions: { toolVersion: planned.toolVersion },
      }],
    },
  }, tool);
  const stage = output.stages.find(({ id }) => id === stageId);
  assert.equal(stage.state, "completed", stage.reason);
  assert.deepEqual(output.requirements.map(({ id, required }) => ({ id, required })), [{ id: stageId, required: true }]);
  assert.equal(output.outputs.length, 1);
  const report = JSON.parse(fs.readFileSync(path.join(context.runDir, output.outputs[0], "file-size.json"), "utf8"));
  return { stage, output, findings: output.findings, report, outcome: computeDecision({ ...output, resolved: true }) };
}

function assertDecision({ stage, outcome }, decision, complete, exitCode) {
  assert.equal(stage.interpreted, complete, stage.reason);
  assert.equal(outcome.decision, decision);
  assert.equal(outcome.complete, complete);
  assert.equal(outcome.exitCode, exitCode);
}

function assertFindings(result, expected) {
  assert.deepEqual(result.findings.map(({ location }) => location.path), expected.map(([file]) => file));
  assert.equal(result.stage.blockingViolations, expected.length);
  for (const [index, [file, lines]] of expected.entries()) {
    const finding = result.findings[index];
    assert.equal(finding.ruleId, "file-size.max-lines");
    assert.equal(finding.blocking, true);
    assert.ok(finding.message.includes(file), finding.message);
    assert.match(finding.message, new RegExp(`\\b${lines} lines\\b.*\\b${result.report.limit} lines\\b`));
  }
}

function assertUnassessedReason(stage, affectedPath) {
  const completion = `${limit} lines`;
  assert.ok(stage.reason.includes(completion), stage.reason);
  const details = stage.reason.slice(stage.reason.indexOf(completion) + completion.length);
  assert.match(details, /\b1\b/);
  assert.ok(details.includes(affectedPath), stage.reason);
  return details;
}

for (const [ending, separators] of [
  ["LF", ["\n"]],
  ["CRLF", ["\r\n"]],
  ["lone CR", ["\r"]],
  ["mixed", ["\n", "\r\n", "\r"]],
]) {
  for (const terminated of [false, true]) {
    test(`109: ${ending} counts 101 lines ${terminated ? "with" : "without"} a final terminator`, async (t) => {
      const result = await run(workspace(t, { [source]: script(101, separators, terminated) }));
      assertDecision(result, "failed", true, 1);
      assert.equal(result.report.limit, limit);
      assert.equal(result.report.checked, 1);
      assert.deepEqual(result.report.oversized, [{ file: source, lines: 101 }]);
      assertFindings(result, [[source, 101]]);
    });
  }
}

test("109: an empty file is measured as zero lines", (t) => {
  const { workspacePath } = workspace(t, { [source]: "" });
  const result = analysis.analyzeFileSize(workspacePath, { maxLines: 0 });
  assert.equal(result.checked, 1);
  assert.deepEqual(result.oversized, []);
  assert.deepEqual(result.skipped, []);
});

test("109: a CRLF split across read blocks counts as one terminator", async (t) => {
  const block = analysis.READ_BLOCK_BYTES ?? 64 * 1024;
  const text = `${" ".repeat(block - 1)}\r\n${script(100, ["\n"])}`;
  const result = await run(workspace(t, { [source]: text }));
  assertDecision(result, "failed", true, 1);
  assert.deepEqual(result.report.oversized, [{ file: source, lines: 101 }]);
  assertFindings(result, [[source, 101]]);
});

for (const [encoding, encode] of [
  ["UTF-8", (text) => Buffer.from(text, "utf8")],
  ["BOM UTF-8", (text) => Buffer.from(`\uFEFF${text}`, "utf8")],
  ["BOM UTF-16LE", (text) => Buffer.from(`\uFEFF${text}`, "utf16le")],
  ["BOM UTF-16BE", (text) => Buffer.from(`\uFEFF${text}`, "utf16le").swap16()],
]) {
  test(`110: ${encoding} counts CRLF and the unterminated last line above and below the limit`, async (t) => {
    const below = "src/below.ps1";
    const context = workspace(t, { [source]: encode(script(101)), [below]: encode(script(99)) });
    const result = await run(context);
    assertDecision(result, "failed", true, 1);
    assert.equal(result.report.checked, 2);
    assert.deepEqual(result.report.skipped, []);
    assert.deepEqual(result.report.oversized, [{ file: source, lines: 101 }]);
    assertFindings(result, [[source, 101]]);
    const stricter = await run(context, { maxLines: 98 });
    assert.deepEqual(stricter.report.oversized, [{ file: below, lines: 99 }, { file: source, lines: 101 }]);
    assertFindings(stricter, [[source, 101], [below, 99]]);
  });
}

for (const [encoding, bytes] of [
  ["UTF-32LE", [0xff, 0xfe, 0, 0, 0x61, 0, 0, 0]],
  ["UTF-32BE", [0, 0, 0xfe, 0xff, 0, 0, 0, 0x61]],
  ["odd-length UTF-16LE", [0xff, 0xfe, 0x61, 0, 0x62]],
]) {
  test(`110: ${encoding} withholds required evidence as unsupported encoding`, async (t) => {
    const result = await run(workspace(t, { [source]: Buffer.from(bytes) }));
    assertDecision(result, "incomplete", false, 2);
    assert.equal(result.report.checked, 0);
    assert.deepEqual(result.report.skipped, []);
    assert.deepEqual(result.report.unassessed.map(({ file, reason }) => ({ file, reason })), [
      { file: source, reason: "unsupported-encoding" },
    ]);
    assert.match(assertUnassessedReason(result.stage, source), /unsupported[- ]encoding/i);
    assertFindings(result, []);
  });
}

test("110: genuine binary and BOM-less UTF-16 are skipped while readable text satisfies the stage", async (t) => {
  const result = await run(workspace(t, {
    "blob.bin": Buffer.from([0, 1, 2, 255]),
    "no-bom.ps1": Buffer.from(script(101), "utf16le"),
    [source]: script(2),
    "node_modules/ignored.ps1": script(101),
  }));
  assertDecision(result, "passed", true, 0);
  assert.equal(result.report.checked, 1);
  assert.deepEqual(result.report.skipped, [
    { file: "blob.bin", reason: "binary" },
    { file: "no-bom.ps1", reason: "binary" },
  ]);
  assert.match(result.stage.reason, /\b2 files.*binary/i);
  assertFindings(result, []);
});

function deny(t, method, absolute, code) {
  const original = fs[method];
  return t.mock.method(fs, method, (candidate, ...args) => {
    if (candidate === absolute) throw Object.assign(new Error(code), { code });
    return original(candidate, ...args);
  });
}

async function withUnreadableFile(t, absolute, check) {
  if (process.platform === "win32") {
    const command = [
      "$ErrorActionPreference = 'Stop'",
      "$handle = [IO.File]::Open($env:JGA_D10_LOCK_TARGET, 'Open', 'Read', 'None')",
      "try { [Console]::WriteLine('locked'); [void][Console]::ReadLine() } finally { $handle.Dispose() }",
    ].join("; ");
    const child = spawn("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64"),
    ], { env: { ...process.env, JGA_D10_LOCK_TARGET: absolute }, timeout: 30_000, windowsHide: true });
    const stdout = createInterface({ input: child.stdout });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const closed = once(child, "close");
    try {
      const ready = Promise.race([
        once(stdout, "line").then(([line]) => line),
        closed.then(([code]) => `PowerShell exited ${code}: ${stderr}`),
      ]);
      assert.equal(await ready, "locked");
      await check();
    } finally {
      child.stdin.end();
      await closed;
    }
  } else if (process.getuid?.() !== 0) {
    const mode = fs.statSync(absolute).mode & 0o777;
    fs.chmodSync(absolute, 0);
    try {
      await check();
    } finally {
      fs.chmodSync(absolute, mode);
    }
  } else {
    const denied = deny(t, "openSync", absolute, "EACCES");
    try {
      await check();
    } finally {
      denied.mock.restore();
    }
  }
}

test("111: a locked oversized file prevents approval and fails the budget after release", async (t) => {
  const known = "src/known.ps1";
  const context = workspace(t, { [source]: script(101), "src/small.ps1": script(2) });
  const absolute = path.join(context.workspacePath, source);
  await withUnreadableFile(t, absolute, async () => {
    const blocked = await run(context);
    assertDecision(blocked, "incomplete", false, 2);
    assert.equal(blocked.report.checked, 1);
    assert.deepEqual(blocked.report.skipped, []);
    assert.equal(blocked.report.unassessed.length, 1);
    const [unreadable] = blocked.report.unassessed;
    assert.equal(unreadable.file, source);
    assert.equal(unreadable.reason, "unreadable-file");
    assert.match(unreadable.code, /^(EBUSY|EACCES|EPERM)$/);
    assert.match(assertUnassessedReason(blocked.stage, source), /unreadable[- ]file|file.*(?:unreadable|could not be read)/i);
    assertFindings(blocked, []);

    write(context.workspacePath, known, script(102));
    const breach = await run(context);
    assertDecision(breach, "failed", false, 1);
    assert.equal(breach.report.checked, 2);
    assert.deepEqual(breach.report.unassessed, blocked.report.unassessed);
    assertFindings(breach, [[known, 102]]);
  });
  const released = await run(context);
  assertDecision(released, "failed", true, 1);
  assert.equal(released.report.checked, 3);
  assert.deepEqual(released.report.unassessed, []);
  assertFindings(released, [[known, 102], [source, 101]]);
});

test("111: an unlistable directory is reported by path and prevents approval", async (t) => {
  const directory = "src/hidden";
  const context = workspace(t, { [`${directory}/large.ps1`]: script(101), [source]: script(2) });
  const denied = deny(t, "readdirSync", path.join(context.workspacePath, directory), "EACCES");
  let result;
  try {
    result = await run(context);
  } finally {
    denied.mock.restore();
  }
  assertDecision(result, "incomplete", false, 2);
  assert.equal(result.report.checked, 1);
  assert.deepEqual(result.report.skipped, []);
  assert.deepEqual(result.report.unassessed.map(({ file, reason }) => ({ file, reason })), [
    { file: directory, reason: "unreadable-directory" },
  ]);
  assert.match(assertUnassessedReason(result.stage, directory), /unreadable[- ]directory|directory.*(?:unreadable|could not be (?:read|listed))/i);
  assertFindings(result, []);
});

test("109: control retains the default limit, honors a configured limit and passes at the limit", async (t) => {
  const context = workspace(t, { [source]: script(30) });
  const defaults = await run(context, {});
  assert.equal(defaults.report.limit, 5000);
  assertDecision(defaults, "passed", true, 0);
  assertFindings(defaults, []);
  const strict = await run(context, { maxLines: 29 });
  assertDecision(strict, "failed", true, 1);
  assertFindings(strict, [[source, 30]]);
  const exact = await run(context, { maxLines: 30 });
  assertDecision(exact, "passed", true, 0);
  assertFindings(exact, []);
});

test("R1: an oversized file next to an unassessed file fails after the executor's fail-closed pass", async (t) => {
  const known = "src/known.ps1";
  const result = await run(workspace(t, { [known]: script(101), [source]: Buffer.from([0xff, 0xfe, 0, 0, 0x61, 0, 0, 0]) }));
  assert.equal(result.stage.interpreted, false);
  assertFindings(result, [[known, 101]]);
  const closed = failClosed(result.output);
  const stage = closed.stages.find(({ id }) => id === stageId);
  assert.equal(stage.state, "completed", stage.reason);
  assert.equal(stage.blockingViolations, 1);
  const outcome = computeDecision({ ...closed, resolved: true });
  assert.equal(outcome.decision, "failed");
  assert.equal(outcome.exitCode, 1);
});

test("R1: an unassessed file without an oversized one stays incomplete after the executor's fail-closed pass", async (t) => {
  const result = await run(workspace(t, { [source]: Buffer.from([0xff, 0xfe, 0, 0, 0x61, 0, 0, 0]) }));
  assertFindings(result, []);
  const closed = failClosed(result.output);
  const stage = closed.stages.find(({ id }) => id === stageId);
  assert.equal(stage.state, "error");
  assert.equal(stage.blockingViolations, 0);
  const outcome = computeDecision({ ...closed, resolved: true });
  assert.equal(outcome.decision, "incomplete");
  assert.equal(outcome.exitCode, 2);
});

test("111: control refuses an invalid setting and reports a truncated walk", (t) => {
  const refused = invocation({ maxLines: 0 });
  assert.equal(refused.blocksPlan, true);
  assert.equal(refused.availability.status, "unavailable");
  assert.match(refused.availability.reason, /maxLines/);
  const { workspacePath } = workspace(t, { "a.ps1": script(1), "b.ps1": script(2) });
  const truncated = analysis.analyzeFileSize(workspacePath, { maxLines: limit, maxFiles: 1 });
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.checked, 1);
  const whole = analysis.analyzeFileSize(workspacePath, { maxLines: limit });
  assert.equal(whole.truncated, false);
  assert.equal(whole.checked, 2);
});
