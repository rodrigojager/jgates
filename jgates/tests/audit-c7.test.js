import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { asvs, mapOf, PLANNED, QUALITY_RUN, R, setupAsvsReview, storeQualityRun } from "../../tests/v2/fixtures/asvs-review/fixture.mjs";
import { load, readJson } from "../../tests/v2/fixtures/semantic-executor/helpers.mjs";

const { defaultMaskRules } = await load("adapters/semantic-gate/mask.js");
const { readAsvsReviewLedger } = await load("core/coverage/asvs/review-ledger.js");
const { commitSourceIdentity, computeSourceIdentity } = await load("core/gates/source.js");
const { readResultAsGateRun, writeGateRecord } = await load("core/gates/read.js");
const { buildSemanticPlan } = await load("core/semantic/index.js");
const { HostTools } = await load("core/semantic-executor/host-tools.js");
const { semanticRunDir } = await load("core/semantic/store.js");

const VERSION = "5.0.0";
const SOURCE = "cart.js";
const CONFIG = "jgates.yml";
const SEMANTIC_FIXTURE = new URL("./fixtures/asvs/semantic-defaults/result.json", import.meta.url);
const SEMANTIC_RUN = "sem_20261114T120000Z_4e5f6a7b";

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function answer(requirement, startLine, endLine) {
  return {
    id: requirement.id,
    answer: "examined",
    references: [{ path: SOURCE, startLine, endLine }],
    outcome: "no-violation-found",
  };
}

function storeSemanticRun(dir, requirements, source) {
  const result = readJson(SEMANTIC_FIXTURE);
  result.semanticRun.methods = ["asvs-review"];
  result.selection.options.methods = "asvs-review";
  result.artifacts.outputs = [asvs.ASVS_REVIEW_LEDGER_FILE];
  writeJson(path.join(dir, "result.json"), result);
  writeJson(path.join(dir, asvs.ASVS_REVIEW_LEDGER_FILE), {
    schemaVersion: 1,
    kind: "asvs-review-ledger",
    method: "asvs-review",
    asvsVersion: VERSION,
    level: 1,
    requirements,
  });
  if (source) {
    writeGateRecord("run-identity", path.join(dir, "run.json"), readResultAsGateRun(result, { source }));
  }
}

function readCitation(t, contents, startLine, endLine) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-c7-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaceDir = path.join(root, "workspace");
  fs.mkdirSync(workspaceDir);
  if (contents !== null) fs.writeFileSync(path.join(workspaceDir, SOURCE), contents);

  const dir = path.join(root, SEMANTIC_RUN);
  storeSemanticRun(dir, [answer(R.ai, startLine, endLine)]);
  const record = asvs.readSemanticRunRecord(dir);
  assert.ok(record, "read the stored Semantic run");
  const options = { workspaceDir, asvsVersion: VERSION };
  const ledger = readAsvsReviewLedger(record.asvsReview, options);
  assert.equal(ledger.ok, true, ledger.reason);
  const verdict = ledger.verdicts.get(R.ai.id);
  assert.ok(verdict, "the ledger contains the cited requirement");
  const { units } = asvs.collectCheckUnits({ semantic: [record], ...options });
  const requirementUnits = units.filter((unit) => unit.unit === "semantic-requirement");
  assert.equal(requirementUnits.length, 1);
  const [unit] = requirementUnits;
  assert.equal(unit.requirement, R.ai.id);
  assert.equal(verdict.references, 1);
  assert.equal(unit.references, 1);
  return { verdict, unit };
}

function assertCredited({ verdict, unit }) {
  assert.deepEqual([verdict.state, verdict.code, verdict.reason], ["examined", null, null]);
  assert.deepEqual([unit.state, unit.code, unit.reason], ["completed", null, null]);
}

function assertUnresolved({ verdict, unit }, reason) {
  assert.deepEqual([verdict.state, verdict.code], ["invalid", "REFERENCE_MISSING"]);
  assert.match(verdict.reason, reason);
  assert.deepEqual([unit.state, unit.code, unit.reason], ["error", "REFERENCE_MISSING", verdict.reason]);
}

test("133: line 1 is credited when it is both the first and last line of a one-line file", (t) => {
  assertCredited(readCitation(t, "export const items = [];", 1, 1));
});

test("133: a citation of lines 1–2 in an empty file earns no credit", (t) => {
  assertUnresolved(readCitation(t, "", 1, 2), /cart\.js: the file is empty/);
});

test("133: a citation starting beyond EOF earns no credit", (t) => {
  assertUnresolved(readCitation(t, "export const items = [];", 401, 405), /cart\.js: the range ends after the last line \(1\)/);
});

test("133: a citation with a valid start and an end beyond EOF earns no credit", (t) => {
  assertUnresolved(readCitation(t, "export const items = [];", 1, 2), /cart\.js: the range ends after the last line \(1\)/);
});

test("133: reversed citation bounds still earn no credit", (t) => {
  assertUnresolved(readCitation(t, "// first\n// last", 2, 1), /cart\.js: the line range ends before it starts/);
});

test("133: a citation of a missing file still earns no credit", (t) => {
  assertUnresolved(readCitation(t, null, 1, 1), /cart\.js: no such file/);
});

test("133: the last real CRLF line is credited even with a trailing terminator", (t) => {
  assertCredited(readCitation(t, "// first\r\n// last\r\n", 2, 2));
});

test("133: a trailing CRLF terminator does not create a third line", (t) => {
  assertUnresolved(readCitation(t, "// first\r\n// last\r\n", 2, 3), /cart\.js: the range ends after the last line \(2\)/);
});

test("133: LF and lone CR terminate lines without creating a phantom last line", (t) => {
  const contents = "// first\n// second\r// last\r";
  assertCredited(readCitation(t, contents, 3, 3));
  assertUnresolved(readCitation(t, contents, 3, 4), /cart\.js: the range ends after the last line \(3\)/);
});

test("133: the host reports the same line bounds to the citation writer after reading a file", () => {
  const files = new Map([
    ["empty.js", ""],
    ["crlf.js", "// first\r\n// last\r\n"],
    ["mixed.js", "// first\n// second\r// last\r"],
  ]);
  const host = new HostTools({
    guard: { read: (file) => files.get(file) },
    masking: defaultMaskRules(),
    counts: {},
    excludes: [],
    include: [],
    recommended: [],
    policy: { context: "none", maxFiles: 0, maxBytes: 0 },
  });
  const context = { stage: "requirement-review", label: "V1", seen: new Set(), refused: [] };
  for (const file of files.keys()) {
    const read = host.execute({ id: file, name: "read_file", arguments: { path: file } }, context);
    assert.equal(read.isError, false, read.content);
  }
  assert.deepEqual([...files.keys()].map((file) => host.lines(file)), [0, 2, 3]);
});

function setupReview(t) {
  const ws = setupAsvsReview("jgates-audit-c7", { quality: false });
  t.after(ws.cleanup);
  return ws;
}

function reviewedCommit(ws) {
  const lines = Array.from({ length: 10 }, (_, index) => `// cart line ${index + 1}`);
  fs.writeFileSync(path.join(ws.dir, SOURCE), `${lines.join("\n")}\n`);
  ws.git("add", "--", SOURCE);
  ws.git("commit", "-qm", "Store reviewed source");
  return commitSourceIdentity(ws.dir, "HEAD", ws.env);
}

function reviewRow(map, requirement) {
  const row = map.requirements.find(({ id }) => id === requirement.id);
  assert.ok(row, `map includes ${requirement.id}`);
  const check = row.checks.find(({ unit }) => unit === "semantic-requirement");
  assert.ok(check, `map includes the review check for ${requirement.id}`);
  return { row, check };
}

test("133: a later checkout cannot change which citation ranges the reviewed commit supports", (t) => {
  const ws = setupReview(t);
  const source = reviewedCommit(ws);
  const dir = semanticRunDir(ws.home, ws.wsId, SEMANTIC_RUN);
  storeSemanticRun(dir, [answer(R.ai, 7, 9), answer(R.find, 10, 11)], source);

  fs.writeFileSync(path.join(ws.dir, SOURCE), "// new first line\n// new last line\n");
  ws.git("add", "--", SOURCE);
  ws.git("commit", "-qm", "Shorten source after review");
  assert.notEqual(ws.git("rev-parse", "HEAD"), source.commit);

  const map = mapOf(ws, { semanticRunIds: [SEMANTIC_RUN] });
  assert.equal(map.kind, "asvs-coverage-map", map.message ?? "Could not load the ASVS map");
  const valid = reviewRow(map, R.ai);
  assert.deepEqual([valid.row.state, valid.row.basis, valid.check.ran, valid.check.code], ["examined", "ai-source-review", true, "RAN"]);
  const beyond = reviewRow(map, R.find);
  assert.deepEqual([beyond.row.state, beyond.check.ran, beyond.check.code], ["unexamined", false, "REFERENCE_MISSING"]);
  assert.match(beyond.check.detail, /cart\.js: the range ends after the last line \(10\)/);
  assert.equal(map.totals.examinedAiOnly, 1);
});

test("133: an unreadable recorded revision withholds credit even when the working tree has the citation", (t) => {
  const ws = setupReview(t);
  const source = { ...reviewedCommit(ws), commit: "f".repeat(40) };
  const dir = semanticRunDir(ws.home, ws.wsId, SEMANTIC_RUN);
  storeSemanticRun(dir, [answer(R.ai, 7, 9)], source);

  const map = mapOf(ws, { semanticRunIds: [SEMANTIC_RUN] });
  assert.equal(map.kind, "asvs-coverage-map", map.message ?? "Could not load the ASVS map");
  const { row, check } = reviewRow(map, R.ai);
  assert.deepEqual([row.state, check.ran, check.code], ["unexamined", false, "REFERENCES_UNVERIFIED"]);
  assert.ok(check.reason.trim(), "the map explains why references could not be verified");
  assert.equal(map.totals.examinedAiOnly, 0);
});

function captureQualityInput(t) {
  const ws = setupReview(t);
  const configFile = path.join(ws.dir, CONFIG);
  fs.appendFileSync(configFile, "profiles:\n  standard:\n    checks:\n      capability:sast:\n        enabled: true\n");
  ws.git("add", "--", CONFIG);
  ws.git("commit", "-qm", "Set up Quality profile");

  const dir = storeQualityRun(ws.home, ws.wsId);
  const source = computeSourceIdentity(ws.dir, { env: ws.env });
  const result = readJson(path.join(dir, "result.json"));
  writeGateRecord("run-identity", path.join(dir, "run.json"), readResultAsGateRun(result, { source }));
  const planFile = path.join(dir, "plan.json");
  const plan = readJson(planFile);
  const sha256 = `sha256:${createHash("sha256").update(fs.readFileSync(configFile)).digest("hex")}`;
  plan.inputs = { configFiles: [{ file: CONFIG, sha256 }], configHash: sha256, inventoryHash: source.inputsHash };
  writeJson(planFile, plan);
  return { ws, configFile };
}

function editSource(ws) {
  fs.appendFileSync(path.join(ws.dir, "src", "auth.js"), "// Edited after the Quality run.\n");
}

function editQualityProfile(configFile) {
  const config = fs.readFileSync(configFile, "utf8");
  fs.writeFileSync(configFile, config.replace("enabled: true", "enabled: false"));
}

function plannedQualityInput(ws, extra = {}) {
  const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, methods: ["asvs-review"], ...extra });
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
  assert.equal(plan.quality.attached, extra.quality ?? null);
  assert.equal(plan.asvsReview.qualityRun, QUALITY_RUN);
  assert.equal(plan.asvsReview.count, PLANNED.length);
  assert.deepEqual(plan.asvsReview.requirements, PLANNED);
  return plan.asvsReview.qualityInput;
}

test("QA-47: a source edit at the same HEAD marks the stored Quality source stale", (t) => {
  const { ws } = captureQualityInput(t);
  const head = ws.git("rev-parse", "HEAD");
  editSource(ws);
  assert.equal(ws.git("rev-parse", "HEAD"), head);
  assert.deepEqual(plannedQualityInput(ws), { source: "stale", settings: "current", changed: [] });
});

test("QA-47: a settings-only edit names jgates.yml even with the Quality run explicitly attached", (t) => {
  const { ws, configFile } = captureQualityInput(t);
  editQualityProfile(configFile);
  const freshness = plannedQualityInput(ws, { quality: QUALITY_RUN });
  assert.equal(freshness?.settings, "changed");
  assert.deepEqual(freshness.changed, [CONFIG]);
});

test("QA-47: combined source and profile edits disclose both changes while the ASVS review remains ready", (t) => {
  const { ws, configFile } = captureQualityInput(t);
  editSource(ws);
  editQualityProfile(configFile);
  assert.deepEqual(plannedQualityInput(ws), { source: "stale", settings: "changed", changed: [CONFIG] });
});

test("QA-47: unchanged source and settings are both current with no changed files", (t) => {
  const { ws } = captureQualityInput(t);
  assert.deepEqual(plannedQualityInput(ws), { source: "current", settings: "current", changed: [] });
});
