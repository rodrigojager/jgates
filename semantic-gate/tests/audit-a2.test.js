import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { defaultConfig } from "../dist/config.js";
import { runSemanticGate } from "../dist/run.js";

const ceiling = 37_611;
const workspaceScratch = fileURLToPath(new URL("../../../_work/00-tmp/", import.meta.url));
const objective = { source: "stdin", text: "Review the fixture files for functional regressions." };
const hardBlocker = "A saved selection disappears when the user reopens the form.";
const blockingFinding = {
  severity: "blocking",
  category: "functional",
  path: "file-1.txt",
  line: 1,
  message: "Submitting the form loses the selected value.",
};
const rejected = { status: "REJECTED", score: 54, hardBlockers: [hardBlocker], findings: [blockingFinding] };
const approved = { status: "APPROVED", score: 97, hardBlockers: [], findings: [] };
const adjudicationReason = "Reopening is handled by the existing restore path.";
const synthesisSkipped = /synthesis was skipped|síntese foi ignorada/i;

const providerScript = `
const fs = require("node:fs");
const [capture, responsesPath] = process.argv.slice(2);
const previous = fs.readFileSync(capture, "utf8").trim();
const index = previous ? previous.split("\\n").length : 0;
const prompt = fs.readFileSync(0, "utf8");
fs.appendFileSync(capture, JSON.stringify(prompt) + "\\n");
const response = JSON.parse(fs.readFileSync(responsesPath, "utf8"))[index];
if (response === undefined || response === null) {
  process.stderr.write("No successful scripted response for request " + (index + 1));
  process.exitCode = 1;
} else {
  process.stdout.write(typeof response === "string" ? response : JSON.stringify(response));
}
`;

function reviewFixture(t, responses, sizes = [22_000, 22_000], configOverrides = {}) {
  const scratch = fs.existsSync(workspaceScratch) ? workspaceScratch : os.tmpdir();
  const directory = fs.mkdtempSync(path.join(scratch, "semantic-audit-a2-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const cwd = path.join(directory, "repo");
  fs.mkdirSync(cwd);
  execFileSync("git", ["init", "--quiet"], { cwd });
  sizes.forEach((size, index) => {
    fs.writeFileSync(path.join(cwd, `file-${index + 1}.txt`), "a".repeat(size));
  });

  const script = path.join(directory, "provider.cjs");
  const responsesPath = path.join(directory, "responses.json");
  const capture = path.join(directory, "prompts.jsonl");
  const rubric = path.join(directory, "rubric.md");
  fs.writeFileSync(script, providerScript);
  fs.writeFileSync(responsesPath, JSON.stringify(responses));
  fs.writeFileSync(capture, "");
  fs.writeFileSync(rubric, "Report concrete issues and cite the reviewed files.\n");

  const config = {
    ...defaultConfig,
    scope: "full",
    provider: "command",
    command: process.execPath,
    commandArgs: [script, capture, responsesPath],
    maxContextChars: ceiling,
    contextStrategy: "chunked",
    prompts: { review: { mode: "replace", file: rubric } },
    timeoutMs: 10_000,
    writeReports: false,
    ...configOverrides,
  };
  return {
    run: async () => (await runSemanticGate({ cwd, config, objective })).result,
    prompts: () => fs.readFileSync(capture, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)),
  };
}

function assertChunkRequests(prompts, count) {
  for (let index = 0; index < count; index += 1) {
    assert.match(prompts[index], new RegExp(`^## File Context Chunk ${index + 1}$`, "m"));
    assert.deepEqual(prompts[index].match(/^### file-\d+\.txt$/gm), [`### file-${index + 1}.txt`]);
  }
}

function assertBoundedRequests(prompts) {
  prompts.forEach((prompt, index) => {
    assert.match(prompt, /^## Output Contract$/m);
    assert.ok(prompt.length <= ceiling, `Request ${index + 1} has ${prompt.length} characters, limit ${ceiling}`);
  });
}

function assertBlockerEvidence(result, firstDisposition = "retained") {
  assert.equal(result.status, "REJECTED");
  assert.equal(result.score, 54);
  const blockingFindings = result.findings.filter((finding) => finding.severity === "blocking");
  assert.deepEqual(blockingFindings.map(({ path, line, message }) => ({ path, line, message })), [
    { path: blockingFinding.path, line: blockingFinding.line, message: blockingFinding.message },
  ]);
  assert.equal(result.hardBlockers.length, firstDisposition === "retained" ? 2 : 1);
  assert.equal(result.hardBlockers.includes(hardBlocker), firstDisposition === "retained");
  assert.ok(result.hardBlockers.some((text) => text.includes(blockingFinding.message)));

  const ledger = result.blockerLedger;
  assert.ok(Array.isArray(ledger), "The verdict must expose the blocker ledger");
  assert.deepEqual(ledger.map(({ id, chunk, files, source, disposition }) => ({ id, chunk, files, source, disposition })), [
    { id: "B1", chunk: "chunk-1", files: ["file-1.txt"], source: "hard-blocker", disposition: firstDisposition },
    { id: "B2", chunk: "chunk-1", files: ["file-1.txt"], source: "blocking-finding", disposition: "retained" },
  ]);
  assert.equal(ledger[0].text, hardBlocker);
  assert.ok(ledger[1].text.includes(blockingFinding.message));
}

test("03: synthesis cannot omit a chunk hard blocker or blocking finding", async (t) => {
  const addedFinding = { severity: "suggestion", path: "file-2.txt", message: "Clarify the empty-state label." };
  const fixture = reviewFixture(t, [rejected, approved, { ...approved, findings: [addedFinding] }]);
  const result = await fixture.run();
  const prompts = fixture.prompts();
  assert.equal(prompts.length, 3);
  assertChunkRequests(prompts, 2);
  assertBlockerEvidence(result);
  assert.match(prompts[2], /blockerDispositions/);
  assert.match(prompts[2], /\bB1\b/);
  assert.match(prompts[2], /\bB2\b/);
  assert.match(prompts[2], /chunk-1/);
  assert.match(prompts[2], /file-1\.txt/);
  assert.ok(result.findings.some((finding) => finding.path === addedFinding.path && finding.message === addedFinding.message));
  assert.equal(result.consolidation, "synthesis");
});

test("03: a reasoned adjudication removes only that blocker from the verdict and stays visible", async (t) => {
  const fixture = reviewFixture(t, [rejected, approved, {
    ...approved,
    blockerDispositions: [{ id: "B1", disposition: "adjudicated", reason: adjudicationReason }],
  }]);
  const result = await fixture.run();
  assert.equal(fixture.prompts().length, 3);
  assertBlockerEvidence(result, "adjudicated");
  assert.equal(result.blockerLedger[0].reason, adjudicationReason);
  assert.ok(result.contextWarnings.some((warning) => warning.includes("B1") && warning.includes(adjudicationReason)));
});

test("03: absent or blank adjudication reasons retain the corresponding blockers", async (t) => {
  const fixture = reviewFixture(t, [rejected, approved, {
    ...approved,
    blockerDispositions: [
      { id: "B1", disposition: "adjudicated" },
      { id: "B2", disposition: "adjudicated", reason: " \t " },
      { id: "B99", disposition: "adjudicated", reason: adjudicationReason },
    ],
  }]);
  const result = await fixture.run();
  assert.equal(fixture.prompts().length, 3);
  assertBlockerEvidence(result);
});

test("03: two approving chunks still approve after synthesis", async (t) => {
  const fixture = reviewFixture(t, [approved, approved, approved]);
  const result = await fixture.run();
  assert.equal(fixture.prompts().length, 3);
  assert.equal(result.status, "APPROVED");
  assert.equal(result.score, 97);
  assert.deepEqual(result.hardBlockers, []);
});

test("03: a failed synthesis call preserves the deterministic chunk verdict", async (t) => {
  const fixture = reviewFixture(t, [rejected, approved, null]);
  const result = await fixture.run();
  assert.equal(fixture.prompts().length, 3);
  assertBlockerEvidence(result);
  assert.equal(result.consolidation, "deterministic");
  assert.match(result.contextWarnings.join("\n"), synthesisSkipped);
});

test("03: an invalid synthesis response falls back to the valid chunk verdict", async (t) => {
  const fixture = reviewFixture(t, [rejected, approved, "unparseable verdict"]);
  const result = await fixture.run();
  assert.equal(fixture.prompts().length, 3);
  assertBlockerEvidence(result);
  assert.equal(result.consolidation, "deterministic");
  assert.match(result.contextWarnings.join("\n"), synthesisSkipped);
});

test("03: an invalid chunk still produces incomplete-chunk without synthesis", async (t) => {
  const fixture = reviewFixture(t, [approved, "unparseable verdict"]);
  const result = await fixture.run();
  const prompts = fixture.prompts();
  assert.equal(prompts.length, 2);
  assertChunkRequests(prompts, 2);
  assert.equal(result.status, "INVALID");
  assert.equal(result.score, 0);
  assert.equal(result.reasonCode, "incomplete-chunk");
  assert.deepEqual(result.reasons, ["Provider output is not valid JSON."]);
  assert.match(result.approvalNotes, /Invalid model output \(incomplete-chunk\)/);
});

test("19: two near-ceiling chunks and their synthesis stay within the serialized prompt allowance", async (t) => {
  // Compacting these answers leaves room for both, but the full normalized answers overflow one request.
  const partial = { ...approved, approvalNotes: `Review notes: ${"a".repeat(17_000)}` };
  const fixture = reviewFixture(t, [partial, partial, approved], [34_500, 34_500]);
  const result = await fixture.run();
  const prompts = fixture.prompts();
  assert.equal(prompts.length, 3);
  assertChunkRequests(prompts, 2);
  assert.ok(prompts[2].includes(partial.approvalNotes));
  assertBoundedRequests(prompts);
  assert.equal(result.status, "APPROVED");
  assert.equal(result.score, 97);
  assert.equal(result.consolidation, "synthesis");
});

test("19: large partials use two synthesis rounds with one final request", async (t) => {
  const chunkPartials = Array.from({ length: 4 }, (_, index) => ({
    ...approved,
    approvalNotes: `Original chunk ${index + 1}: ${"a".repeat(13_000)}`,
  }));
  const firstBatch = { ...approved, approvalNotes: "Summary from the first batch." };
  const secondBatch = { ...approved, approvalNotes: "Summary from the second batch." };
  const final = { ...approved, score: 92 };
  const fixture = reviewFixture(t, [...chunkPartials, firstBatch, secondBatch, final], Array(4).fill(22_000));
  const result = await fixture.run();
  const prompts = fixture.prompts();
  assertBoundedRequests(prompts);
  assert.equal(prompts.length, 7);
  assertChunkRequests(prompts, 4);
  assert.deepEqual(prompts[4].match(/Original chunk \d/g), ["Original chunk 1", "Original chunk 2"]);
  assert.deepEqual(prompts[5].match(/Original chunk \d/g), ["Original chunk 3", "Original chunk 4"]);
  assert.ok(prompts[6].includes(firstBatch.approvalNotes));
  assert.ok(prompts[6].includes(secondBatch.approvalNotes));
  assert.equal(result.consolidation, "staged-synthesis");
  assert.equal(result.status, "APPROVED");
  assert.equal(result.score, 92);
});

test("03: staged adjudication affects only the blocker occurrence shown to that stage", async (t) => {
  const partial = { ...rejected, findings: [], approvalNotes: "a".repeat(20_000) };
  const firstBatch = {
    ...approved,
    blockerDispositions: [{ id: "B1", disposition: "adjudicated", reason: adjudicationReason }],
  };
  const secondBatch = { ...approved, blockerDispositions: [{ id: "B1", disposition: "retained" }] };
  const fixture = reviewFixture(t, [partial, partial, firstBatch, secondBatch, approved]);
  const result = await fixture.run();
  const prompts = fixture.prompts();
  assertBoundedRequests(prompts);
  assert.equal(prompts.length, 5);
  assert.match(prompts[3], /"id":"B2"/);
  assert.doesNotMatch(prompts[3], /"id":"B1"/);
  assert.equal(result.consolidation, "staged-synthesis");
  assert.equal(result.status, "REJECTED");
  assert.deepEqual(result.hardBlockers, [hardBlocker]);
  assert.deepEqual(result.blockerLedger.map(({ id, disposition }) => [id, disposition]), [
    ["B1", "adjudicated"],
    ["B2", "retained"],
  ]);
});

test("19: a partial too large for synthesis falls back with a warning before sending it", async (t) => {
  const oversizedPartial = { ...rejected, approvalNotes: "a".repeat(ceiling) };
  const fixture = reviewFixture(t, [oversizedPartial, approved]);
  const result = await fixture.run();
  const prompts = fixture.prompts();
  assert.equal(prompts.length, 2);
  assertChunkRequests(prompts, 2);
  assertBoundedRequests(prompts);
  assertBlockerEvidence(result);
  assert.equal(result.consolidation, "deterministic");
  assert.match(result.contextWarnings.join("\n"), synthesisSkipped);
});

test("19: a lone block that fits only without the output contract is rejected before the provider call", async (t) => {
  const fixture = reviewFixture(t, [approved], [36_000]);
  await assert.rejects(fixture.run, /A single file context block exceeds maxContextChars/);
  assert.deepEqual(fixture.prompts(), []);
});

test("19: a lone block that exceeds the allowance even without the contract still throws the existing error", async (t) => {
  const fixture = reviewFixture(t, [approved], [38_000]);
  await assert.rejects(fixture.run, /A single file context block exceeds maxContextChars/);
  assert.deepEqual(fixture.prompts(), []);
});

test("19: a fitting single prompt still makes exactly one provider request", async (t) => {
  const fixture = reviewFixture(t, [approved], [34_500], { contextStrategy: "single" });
  const result = await fixture.run();
  const prompts = fixture.prompts();
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /^## File Context$/m);
  assertBoundedRequests(prompts);
  assert.equal(result.status, "APPROVED");
  assert.equal(result.score, 97);
});

test("19: single strategy still reports Context exceeds maxContextChars", async (t) => {
  const fixture = reviewFixture(t, [approved], [36_000], { contextStrategy: "single" });
  await assert.rejects(fixture.run, /^SemanticGateError: Context exceeds maxContextChars/);
  assert.deepEqual(fixture.prompts(), []);
});

const adjudicateBoth = {
  ...approved,
  blockerDispositions: [
    { id: "B1", disposition: "adjudicated", reason: adjudicationReason },
    { id: "B2", disposition: "adjudicated", reason: adjudicationReason },
  ],
};

test("R1: adjudicating every blocker of a rejected chunk clears its rejection and keeps its score", async (t) => {
  const fixture = reviewFixture(t, [{ ...rejected, score: 60 }, approved, adjudicateBoth]);
  const result = await fixture.run();
  assert.equal(fixture.prompts().length, 3);
  assert.deepEqual(result.hardBlockers, []);
  assert.equal(result.score, 60);
  assert.equal(result.status, "NEEDS_CHANGES");
  assert.deepEqual(result.blockerLedger.map(({ disposition }) => disposition), ["adjudicated", "adjudicated"]);
});

test("R1: a chunk rejected only by its adjudicated blocker gets back the model's own verdict", async (t) => {
  const blockedApproval = { status: "APPROVED", score: 95, hardBlockers: [], findings: [blockingFinding] };
  const fixture = reviewFixture(t, [blockedApproval, approved, {
    ...approved,
    blockerDispositions: [{ id: "B1", disposition: "adjudicated", reason: adjudicationReason }],
  }]);
  const result = await fixture.run();
  assert.deepEqual(result.hardBlockers, []);
  assert.equal(result.status, "APPROVED");
  assert.equal(result.score, 95);
});

test("R1: control: a blocker left unadjudicated still rejects the consolidated verdict", async (t) => {
  const fixture = reviewFixture(t, [{ ...rejected, score: 60 }, approved, {
    ...approved,
    blockerDispositions: [{ id: "B1", disposition: "adjudicated", reason: adjudicationReason }],
  }]);
  const result = await fixture.run();
  assert.equal(result.status, "REJECTED");
  assert.equal(result.score, 60);
  assert.equal(result.hardBlockers.length, 1);
  assert.ok(result.hardBlockers[0].includes(blockingFinding.message));
});

test("R1: control: a chunk rejected without any blocker still rejects", async (t) => {
  const fixture = reviewFixture(t, [{ status: "REJECTED", score: 95, hardBlockers: [], findings: [] }, approved, approved]);
  const result = await fixture.run();
  assert.deepEqual(result.hardBlockers, []);
  assert.equal(result.status, "REJECTED");
});

test("R1: consolidation messages follow the same locale rule as the CLI messages", async (t) => {
  const saved = { JGATES_LOCALE: process.env.JGATES_LOCALE, LC_ALL: process.env.LC_ALL };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.JGATES_LOCALE = "pt-BR";
  process.env.LC_ALL = "en_US.UTF-8";
  const fixture = reviewFixture(t, [rejected, approved, null]);
  const result = await fixture.run();
  assert.equal(result.consolidation, "deterministic");
  assert.match(result.contextWarnings.join("\n"), /A síntese foi ignorada/);
  assert.match(result.approvalNotes, /síntese final não estava disponível/);
});
