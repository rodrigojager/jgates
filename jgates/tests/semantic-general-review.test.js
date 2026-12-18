import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The general review module (core/semantic-modules/general-review, method `general-review`): the six dimensions of the
// semantic-gate rubric under evidence planning, hypothesis testing and an independent challenge, run through the real
// executor with a scripted fake model (no tokens). The host decides each dimension's state: examined only for files the
// hunting context read, pending (with its reason) for everything else, in full, selected and incremental scope alike.

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..");
const helpers = await import(pathToFileURL(path.join(ROOT, "tests", "v2", "fixtures", "semantic-executor", "helpers.mjs")).href);
const { load, setupWorkspace, readJson } = helpers;
const modules = await load("core/semantic-modules/index.js");
const { buildSemanticPlan, executeSemanticRun } = await load("core/semantic/index.js");
const gr = modules.generalReview;

const DIMENSIONS = ["functional-correctness", "tests", "maintainability", "architecture", "performance-reliability", "security"];
const FILES = {
  "src/app.js": ["exports.total = (items) => {", "  let sum = 0;", "  for (const i of items) sum += i.price;", "  return sum;", "};", ""].join("\n"),
  "src/app.test.js": ['const { total } = require("./app");', 'console.log(total([{ price: 1 }]));', ""].join("\n"),
};

const read = (paths) => ({ toolCalls: paths.map((p) => ({ name: "read_file", arguments: { path: p } })) });
const answer = (value) => ({ text: JSON.stringify(value), usage: { inputTokens: 100, outputTokens: 50 } });
function listed(brief, heading) {
  const at = brief.indexOf(heading);
  if (at < 0) return [];
  const out = [];
  for (const l of brief.slice(at).split("\n").slice(1)) {
    const m = /^ {2}- (.+)$/.exec(l);
    if (!m) break;
    out.push(m[1]);
  }
  return out;
}

/** A scripted reviewer. `pending` dimensions are reported pending; `overclaim` marks one examined without reading anything. */
function fakeReviewer({ pending = ["performance-reliability"], overclaim = null, omit = [], requests = [] } = {}) {
  return (request) => {
    requests.push({ label: request.contextLabel, brief: request.messages[0].text });
    const stage = request.contextLabel.split(":")[0];
    const turn = request.messages.filter((m) => m.role === "assistant").length;
    const brief = request.messages[0].text;
    const subjects = listed(brief, "Subjects to examine");
    if (stage === "evidence-planning") {
      if (turn === 0) return read(subjects);
      return answer({ summary: "A pricing helper and its test.", dimensions: DIMENSIONS.map((id) => ({ id, files: subjects, hypotheses: [`${id}: a hypothesis to test`] })) });
    }
    if (stage === "hunting") {
      if (turn === 0) return read(subjects);
      const dimensions = DIMENSIONS.filter((id) => !omit.includes(id)).map((id) =>
        pending.includes(id)
          ? { id, state: "pending", reviewed_paths: [], checks: [], reason: "ran out of budget before the loops were examined" }
          : id === overclaim
            ? { id, state: "examined", reviewed_paths: ["src/never-read.js"], checks: ["looked at it"] }
            : { id, state: "examined", reviewed_paths: subjects.filter((p) => !p.endsWith(".test.js")), checks: [`checked ${id}`] },
      );
      return answer({
        summary: "One candidate.",
        dimensions,
        candidates: [{ title: "Items without a price add NaN", path: "src/app.js", line: 3, severity: "important", category: "functional-correctness", rationale: "i.price may be undefined and sum becomes NaN.", hypothesis: "functional-correctness: a hypothesis to test" }],
        gaps: [],
      });
    }
    if (stage === "challenge") {
      if (turn === 0) return read(["src/app.js"]);
      return answer({ candidateId: "C1", confirmation: "confirmed", reason: "No guard on price before the addition.", evidence: [{ path: "src/app.js", line: 3, note: "the addition has no guard" }] });
    }
    return { text: "" };
  };
}

async function run(ws, { scope = null, script }) {
  const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, scope, purpose: "general-review" });
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
  assert.deepEqual(plan.methods.map((m) => m.id), ["general-review"]);
  const result = await executeSemanticRun({ workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test", plan, cancelPollMs: 50, investigation: { deps: { script } } });
  const outcome = result.semanticRun.outcome;
  const coverage = readJson(path.join(result.runDir, "evidence", "general-review", "dimension-coverage.json"));
  return { plan, result, outcome, investigation: outcome.investigation, coverage };
}

const byId = (doc, id) => doc.dimensions.find((d) => d.id === id);

test("registration: the general review is an investigation module with the six dimensions and four stages (the coverage pass runs only for an unread subject)", () => {
  assert.deepEqual(modules.unavailableModules, []);
  assert.ok(modules.registeredInvestigationModules().some((m) => m.methodId === "general-review" && m.module === "general-review"));
  assert.deepEqual(gr.DIMENSIONS.map((d) => d.id), DIMENSIONS);
  assert.deepEqual(gr.generalReviewModule().stages.map((s) => s.id), ["evidence-planning", "hunting", "coverage-pass", "challenge"]);
  // The challenge is a custom artifact built on the shared verdict check, so it can carry the behavior answers.
  const challenge = gr.generalReviewModule().stages.find((s) => s.id === "challenge");
  assert.equal(challenge.artifact.kind, "custom");
  assert.match(challenge.artifact.shape, /"candidateId"/);
});

test("purpose general-review reports each of the six dimensions as examined or pending with a scripted model", async () => {
  const ws = setupWorkspace("gr-full", FILES);
  try {
    const requests = [];
    const { result, outcome, investigation, coverage } = await run(ws, { script: fakeReviewer({ requests }) });
    assert.equal(coverage.dimensions.length, 6);
    assert.deepEqual(coverage.dimensions.map((d) => d.id), DIMENSIONS);
    for (const d of coverage.dimensions) assert.ok(d.state === "examined" || d.state === "pending", d.id);
    assert.equal(byId(coverage, "performance-reliability").state, "pending");
    assert.match(byId(coverage, "performance-reliability").reason, /budget/);
    assert.equal(byId(coverage, "security").state, "examined");
    assert.ok(byId(coverage, "security").reviewedPaths.includes("src/app.js"), "files the hunting context read count");
    assert.equal(byId(coverage, "security").reviewedPaths.includes("src/app.test.js"), false, "the script did not list the test file for this dimension");
    assert.equal(byId(coverage, "functional-correctness").candidates.confirmed, 1, "the independent challenge confirmed the candidate");
    // The coverage is also in the investigation record and the pending dimension is a coverage gap.
    assert.equal(investigation.report.examined, 5);
    assert.equal(investigation.report.pending, 1);
    assert.ok(investigation.coverage.gaps.some((g) => g.code === "DIMENSION_PENDING" && /Performance/.test(g.reason)));
    assert.equal(outcome.state, "completed");
    // The work ended, but a review that left a dimension unexamined is not whole.
    assert.equal(investigation.complete, false);
    assert.match(outcome.reason, /1 of the 6 review dimensions was not examined \(Performance and reliability\)\./);
    assert.ok(requests.some((r) => r.label.startsWith("challenge")), "a fresh context challenged the candidate");
    assert.match(requests.find((r) => r.label.startsWith("evidence-planning")).brief, /Scope mode: full/);
    // The challenge verdict, now a custom artifact, still decides the candidate and keeps its dimension; a reviewer that
    // answers no behavior question leaves them omitted, which never changes what the dimensions decide.
    const [candidate] = investigation.candidates;
    assert.equal(candidate.status, "confirmed");
    assert.equal(candidate.details.dimension, "functional-correctness");
    assert.equal(candidate.details.verdict.behavior.guarantee.state, "omitted");
    const behavior = readJson(path.join(result.runDir, "evidence", "general-review", "behavior.json"));
    assert.equal(behavior.plan.guarantee.state, "omitted");
    assert.equal(behavior.plan.classes.state, "omitted");
    assert.equal(behavior.challenge.C1.guarantee.state, "omitted");
  } finally {
    ws.cleanup();
  }
});

test("a dimension claimed examined for a file nobody read, or left out of the report, stays pending", async () => {
  const ws = setupWorkspace("gr-honest", FILES);
  try {
    const { coverage } = await run(ws, { script: fakeReviewer({ pending: [], overclaim: "tests", omit: ["architecture"] }) });
    assert.equal(byId(coverage, "tests").state, "pending");
    assert.match(byId(coverage, "tests").reason, /no file listed|never read|read in this context/);
    assert.equal(byId(coverage, "architecture").state, "pending");
    assert.match(byId(coverage, "architecture").reason, /did not report/);
    assert.equal(byId(coverage, "maintainability").state, "examined");
  } finally {
    ws.cleanup();
  }
});

test("the same module runs in selected and incremental scope and retains all six dimensions", async () => {
  const ws = setupWorkspace("gr-scopes", FILES);
  try {
    const selected = await run(ws, { scope: { mode: "selected", subjects: [{ kind: "path", value: "src/app.js" }] }, script: fakeReviewer() });
    assert.deepEqual(selected.coverage.dimensions.map((d) => d.id), DIMENSIONS);
    assert.equal(selected.coverage.scopeMode, "selected");
    assert.equal(byId(selected.coverage, "security").state, "examined");

    const base = ws.git("rev-parse", "HEAD");
    fs.writeFileSync(path.join(ws.dir, "src", "app.js"), `${FILES["src/app.js"]}// reviewed change\n`);
    ws.git("add", "-A");
    ws.git("commit", "-q", "-m", "change");
    const incremental = await run(ws, { scope: { mode: "incremental", base }, script: fakeReviewer({ pending: ["tests", "architecture"] }) });
    assert.deepEqual(incremental.coverage.dimensions.map((d) => d.id), DIMENSIONS);
    assert.equal(incremental.coverage.scopeMode, "incremental");
    assert.deepEqual(incremental.coverage.dimensions.filter((d) => d.state === "pending").map((d) => d.id), ["tests", "architecture"]);
    assert.equal(byId(incremental.coverage, "functional-correctness").state, "examined");
    assert.deepEqual(gr.readDimensionCoverage(incremental.result.runDir).map((d) => d.id), DIMENSIONS);
  } finally {
    ws.cleanup();
  }
});

// ---- through an agent CLI: the host sees no read, so only what the artifacts say was read counts ----

const FAKE_REVIEW_CLI = path.join(ROOT, "tests", "v2", "fixtures", "general-review", "fake-review-cli.mjs");

/** A general review through the agent-CLI backend with the stub CLI (`reads`: what it could read and says about it). */
async function runCli(prefix, reads) {
  const ws = setupWorkspace(prefix, FILES, { provider: "claude-code" });
  try {
    const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, purpose: "general-review" });
    assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
    const result = await executeSemanticRun({ workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test", plan, cancelPollMs: 50, investigation: { agentCli: { command: process.execPath, prefixArgs: [FAKE_REVIEW_CLI, `--fake-reads=${reads}`] } } });
    const outcome = result.semanticRun.outcome;
    assert.equal(outcome.investigation.backend.kind, "agent-cli", JSON.stringify(outcome.reason));
    return { result, outcome, investigation: outcome.investigation, coverage: readJson(path.join(result.runDir, "evidence", "general-review", "dimension-coverage.json")) };
  } finally {
    ws.cleanup();
  }
}

test("agent CLI: a review whose agent read every file and examined the six dimensions is complete, on the files its artifacts list as read", async () => {
  const { result, outcome, investigation } = await runCli("gr-cli-all", "all");
  assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
  assert.equal(investigation.complete, true, JSON.stringify(outcome.reason));
  assert.equal(result.decision, "passed");
  assert.equal(investigation.coverage.basis, "agent-cli-validated-claims");
  assert.deepEqual([investigation.coverage.subjects, investigation.coverage.examined, investigation.coverage.notExamined], [3, 3, 0]);
  assert.deepEqual([investigation.report.examined, investigation.report.pending], [6, 0]);
});

test("agent CLI: a subject the plan and hunting never named is given to the coverage pass, which reads it and says what it holds; the review completes", async () => {
  const { result, outcome, investigation, coverage } = await runCli("gr-cli-forgets", "forgets-one");
  assert.equal(investigation.complete, true, JSON.stringify(outcome.reason));
  assert.equal(result.decision, "passed");
  assert.deepEqual([investigation.coverage.subjects, investigation.coverage.examined, investigation.coverage.notExamined], [3, 3, 0]);
  const pass = investigation.stages.find((s) => s.id === "coverage-pass");
  assert.equal(pass.contexts.length, 1);
  assert.equal(coverage.coveragePass.examined.length, 1);
  assert.equal(coverage.coveragePass.examined[0].note, "nothing for this review");
});

test("agent CLI: an agent that could read nothing never ends approved: the files its plan names are not read files, and every dimension is pending", async () => {
  const { result, outcome, investigation } = await runCli("gr-cli-none", "none");
  assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
  assert.equal(investigation.complete, false);
  assert.notEqual(result.decision, "passed");
  // The plan named every subject (the two sources and jgates.yml) for every dimension; none counts as examined.
  assert.deepEqual([investigation.coverage.examined, investigation.coverage.notExamined, investigation.coverage.read], [0, 3, 0]);
  assert.deepEqual(investigation.coverage.evidence, { observed: 0, declared: 0, available: 3 });
  assert.deepEqual([investigation.report.examined, investigation.report.pending], [0, 6]);
  assert.match(outcome.reason, /6 of the 6 review dimensions were not examined/);
  assert.equal(investigation.coverage.gaps.filter((g) => g.code === "NOT_EXAMINED").length, 3);
});

test("agent CLI: a file the plan lists as read that the folder does not hold is dropped and credits nothing", async () => {
  const { result, investigation } = await runCli("gr-cli-overclaim", "overclaim");
  assert.equal(investigation.coverage.examined, 0);
  assert.notEqual(result.decision, "passed");
  const planning = investigation.stages.find((s) => s.id === "evidence-planning").contexts[0];
  assert.ok(planning.artifact.problems.some((p) => /read file "src\/never-staged\.js" is dropped: this context never read it/.test(p)), JSON.stringify(planning.artifact.problems));
});

test("agent CLI: every file read but one dimension left pending is an incomplete review that names the dimension", async () => {
  const { result, outcome, investigation } = await runCli("gr-cli-pending", "one-pending");
  assert.deepEqual([investigation.coverage.examined, investigation.coverage.notExamined], [3, 0]);
  assert.equal(investigation.complete, false);
  assert.notEqual(result.decision, "passed");
  assert.match(outcome.reason, /1 of the 6 review dimensions was not examined \(Performance and reliability\)\./);
});

test("agent CLI: a dimension the plan found not applicable, with its reason, is not work left undone", async () => {
  const { result, outcome, investigation, coverage } = await runCli("gr-cli-na", "not-applicable");
  assert.equal(investigation.complete, true, JSON.stringify(outcome.reason));
  assert.equal(result.decision, "passed");
  assert.deepEqual([byId(coverage, "tests").state, byId(coverage, "tests").reason], ["not-applicable", "the scope holds no behavior a test could cover"]);
  assert.deepEqual([investigation.report.examined, investigation.report.pending, investigation.report.notApplicable], [5, 0, 1]);
  assert.equal(investigation.coverage.gaps.some((g) => g.code === "DIMENSION_PENDING"), false);
});

test("incremental scope: every stage is given what changed (added and removed lines) and told to review the change; a full scope gets none of it", async () => {
  const ws = setupWorkspace("gr-changes", FILES);
  try {
    const whole = [];
    await run(ws, { script: fakeReviewer({ requests: whole }) });
    assert.ok(whole.length >= 3);
    for (const r of whole) assert.ok(!r.brief.includes("Changes under review") && !r.brief.includes("against the baseline"), r.label);

    const base = ws.git("rev-parse", "HEAD");
    // The change rewrites one line: the old one exists only at the baseline.
    fs.writeFileSync(path.join(ws.dir, "src", "app.js"), FILES["src/app.js"].replace("sum += i.price;", "sum += i.price * i.quantity;"));
    ws.git("add", "-A");
    ws.git("commit", "-q", "-m", "quantity");
    const requests = [];
    const incremental = await run(ws, { scope: { mode: "incremental", base }, script: fakeReviewer({ requests }) });
    const briefOf = (stage) => requests.find((r) => r.label.split(":")[0] === stage)?.brief ?? "";
    for (const stage of ["evidence-planning", "hunting"]) {
      const brief = briefOf(stage);
      assert.match(brief, /Changes under review \(incremental scope against /, stage);
      assert.match(brief, /Review the change and what it affects/, stage);
      assert.match(brief, /report a problem in code the change did not touch only when the change causes it or makes it reachable/, stage);
      assert.match(brief, /"path": "src\/app\.js"/, stage);
      assert.match(brief, /"added_lines": "3"/, stage);
      assert.ok(brief.includes("sum += i.price;"), `${stage}: the removed line is quoted`);
      assert.match(brief, /"changed_functions": \[\s*"total"/, stage);
      // The file the change did not touch is not listed as changed.
      assert.doesNotMatch(brief, /"path": "src\/app\.test\.js",\s*"change"/, stage);
    }
    // The challenge of a candidate is given the change of the file it points at.
    assert.match(briefOf("challenge"), /The change in src\/app\.js against the baseline/);
    assert.match(briefOf("challenge"), /"added_lines": "3"/);
    // The record of the run says which changes the review was given.
    assert.deepEqual(incremental.investigation.applicability.reviewChanges.changed, ["src/app.js"]);
    assert.equal(incremental.investigation.applicability.reviewChanges.baseline.commit, base);
    assert.equal(incremental.coverage.scopeMode, "incremental");
  } finally {
    ws.cleanup();
  }
});
