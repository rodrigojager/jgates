import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { load, readJson, recordingScript, setupWorkspace } from "../../tests/v2/fixtures/semantic-executor/helpers.mjs";
import { answer, read, recorder, runModule } from "../../tests/v2/fixtures/complementary-a/analyst.mjs";

const { buildSemanticPlan, executeSemanticRun } = await load("core/semantic/index.js");
const { DIMENSIONS, generalReviewModule } = await load("core/semantic-modules/general-review/index.js");
const { insecureDefaultsModule } = await load("core/semantic-modules/insecure-defaults/index.js");
const { parseArtifactText, MAX_STRAY_TAIL, EXPLORATION_SHAPE } = await load("core/semantic-executor/artifacts.js");
const { FINDING_SEVERITIES, SEVERITY_SHAPE } = await load("core/semantic-executor/types.js");
const { runSemanticReview } = await load("adapters/semantic-gate/index.js");

const selected = (paths) => ({ mode: "selected", subjects: paths.map((value) => ({ kind: "path", value })) });
const raw = (text) => ({ ...answer(null), text });
const catalog = {
  "catalog.js": "exports.stock = (items) => {\n  return items.reduce((sum, item) => sum + item.quantity, 0);\n};\nconst unusedQaMarker = 42;\n",
  "catalog.test.js": "const { test } = require('node:test');\nconst { equal } = require('node:assert/strict');\nconst { stock } = require('./catalog');\ntest('counts stock', () => equal(stock([{quantity:2},{quantity:3}]), 5));\n",
};

function catalogCandidate(line, title) {
  return { path: "catalog.js", line, title, severity: "suggestion", category: "maintainability", rationale: title };
}

function verdict(candidateId, candidate, confirmation = "confirmed") {
  return { candidateId, confirmation, reason: candidate.title, evidence: [{ path: candidate.path, line: candidate.line, note: candidate.rationale }] };
}

const catalogCandidates = [
  catalogCandidate(1, "Stock implementation"),
  catalogCandidate(2, "Quantity accumulation"),
  catalogCandidate(4, "Unused catalog marker"),
];
const catalogVerdict = verdict("C3", catalogCandidates[2]);
const truncatedVerdict = JSON.stringify(catalogVerdict).slice(0, -1);

async function general(t, overrides, {
  files = catalog, candidates = catalogCandidates, maxCalls = 11, module = generalReviewModule(),
} = {}) {
  const ws = setupWorkspace("jg-audit-c3-general", files);
  t.after(ws.cleanup);
  const paths = Object.keys(files);
  const { script, requests } = recordingScript({
    "evidence-planning": [
      read(paths),
      answer({ summary: "Plan a review of each subject.", dimensions: DIMENSIONS.map(({ id }) => ({ id, files: paths, hypotheses: [] })) }),
    ],
    hunting: [
      read(paths),
      answer({
        summary: "Reviewed the subjects.",
        dimensions: DIMENSIONS.map(({ id }) => ({ id, state: "examined", reviewed_paths: paths, checks: ["Inspected the selected files."] })),
        candidates,
      }),
    ],
    ...Object.fromEntries(candidates.map((candidate, index) => {
      const id = `C${index + 1}`;
      return [`challenge:${id}`, [read(paths), answer(verdict(id, candidate))]];
    })),
    ...overrides,
  });
  const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, scope: selected(paths), rigor: "standard", budget: { maxCalls } });
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
  const result = await executeSemanticRun({
    workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test", plan,
    investigation: { module, deps: { script } },
  });
  const { outcome } = result.semanticRun;
  return { result, outcome, investigation: outcome.investigation, requests };
}

const repairs = (requests) => requests.filter(({ contextLabel }) => contextLabel.endsWith(":repair"));
const candidateStates = (investigation) => investigation.candidates.map(({ id, status }) => [id, status]);
const stageOf = (investigation, id) => investigation.stages.find((stage) => stage.id === id);

function assertCalls({ outcome, investigation, requests }, calls) {
  assert.equal(outcome.calls, calls);
  assert.equal(investigation.usage.calls, calls);
  assert.equal(requests.length, calls);
}

function assertIncomplete(run, stageId, candidateId, problem, artifactCode) {
  const { result, outcome, investigation } = run;
  assert.equal(result.decision, "incomplete", outcome.reason);
  assert.equal(result.complete, false);
  assert.equal(outcome.state, "budget-exhausted");
  assert.equal(outcome.conclusion.status, "INCOMPLETE");
  assert.match(outcome.reason, new RegExp(`\\b${candidateId}\\b`));
  const label = `${stageId}:${candidateId}`;
  const stage = stageOf(investigation, stageId);
  assert.equal(stage.state, "completed");
  const invalid = stage.limitations.find(({ code }) => code === "CONTEXT_ARTIFACT_INVALID");
  assert.ok(invalid, JSON.stringify(stage.limitations));
  assert.ok(JSON.stringify(invalid).includes(label));
  const context = stage.contexts.find((entry) => entry.label === label);
  assert.equal(context.artifact.valid, false);
  assert.equal(context.artifact.code, artifactCode);
  assert.match(context.artifact.problems.join("; "), problem);
  const target = investigation.candidates.find(({ id }) => id === candidateId);
  assert.equal(target.status, "unresolved");
  assert.ok(target.reason.startsWith(`not validated: ${label}: `), target.reason);
  assert.match(target.reason, problem);
  return context;
}

test("72: a wrong candidate ID gets one repair bound to C3, and only C3 receives the repaired verdict", async (t) => {
  const run = await general(t, {
    "challenge:C3": [read(Object.keys(catalog)), raw(RECORDED_WRONG_CANDIDATE)],
    "challenge:C3:repair": [answer({ ...catalogVerdict, confirmation: "rejected", reason: "Repaired C3 verdict." })],
  });
  const [request] = repairs(run.requests);
  assert.deepEqual(repairs(run.requests).map(({ contextLabel }) => contextLabel), ["challenge:C3:repair"]);
  assert.match(request.messages.map(({ text }) => text).join("\n"), /candidateId must be C3/);
  assert.equal(run.outcome.state, "completed", run.outcome.reason);
  assert.equal(run.result.decision, "passed");
  assert.deepEqual(candidateStates(run.investigation), [["C1", "confirmed"], ["C2", "confirmed"], ["C3", "rejected"]]);
  const [first, second, third] = run.investigation.candidates;
  assert.equal(first.validation.reason, catalogCandidates[0].title);
  assert.equal(second.validation.reason, catalogCandidates[1].title);
  assert.equal(third.validation.reason, "Repaired C3 verdict.");
  assert.equal(third.validation.evidence[0].line, 4);
  assertCalls(run, 11);
});

test("72: invalid JSON followed by a valid repair recovers within the budget and records the extra call", async (t) => {
  const run = await general(t, {
    "challenge:C3": [read(Object.keys(catalog)), raw(truncatedVerdict)],
    "challenge:C3:repair": [answer(catalogVerdict)],
  });
  assert.equal(run.outcome.state, "completed", run.outcome.reason);
  assert.equal(run.result.decision, "passed");
  assert.deepEqual(candidateStates(run.investigation), [["C1", "confirmed"], ["C2", "confirmed"], ["C3", "confirmed"]]);
  assert.deepEqual(repairs(run.requests).map(({ contextLabel }) => contextLabel), ["challenge:C3:repair"]);
  assertCalls(run, 11);
  const context = stageOf(run.investigation, "challenge").contexts.find(({ label }) => label === "challenge:C3");
  assert.equal(context.artifact.valid, true);
  assert.match(context.notes.join("\n"), /repair|asked once to return it as valid JSON/i);
  const transcript = readJson(path.join(run.result.runDir, context.transcript));
  assert.ok(transcript.entries.some(({ role, text }) => role === "assistant" && text === JSON.stringify(catalogVerdict)));
});

test("72: repeated invalid answers leave C3 unresolved, retain other verdicts, and report the JSON failure", async (t) => {
  const candidates = [...catalogCandidates, catalogCandidate(3, "Stock result boundary")];
  const run = await general(t, {
    "challenge:C3": [read(Object.keys(catalog)), raw(truncatedVerdict)],
    "challenge:C3:repair": [raw(RECORDED_MALFORMED_REPAIR)],
  }, { candidates, maxCalls: 13 });
  const context = assertIncomplete(run, "challenge", "C3", /not valid JSON/i, "malformed-output");
  assert.match(context.notes.join("\n"), /repair/i);
  assert.deepEqual(candidateStates(run.investigation), [
    ["C1", "confirmed"], ["C2", "confirmed"], ["C3", "unresolved"], ["C4", "confirmed"],
  ]);
  assert.deepEqual(run.outcome.conclusion.findings.map(({ line, confirmation }) => [line, confirmation]), [
    [1, "confirmed"], [2, "confirmed"], [4, "needs-validation"], [3, "confirmed"],
  ]);
  assert.deepEqual(repairs(run.requests).map(({ contextLabel }) => contextLabel), ["challenge:C3:repair"]);
  assertCalls(run, 13);
});

test("72: a spent call budget leaves the malformed candidate unresolved without another provider call", async (t) => {
  const run = await general(t, {
    "challenge:C3": [read(Object.keys(catalog)), raw(truncatedVerdict)],
  }, { maxCalls: 10 });
  assert.equal(run.result.decision, "incomplete", run.outcome.reason);
  assert.equal(run.outcome.state, "budget-exhausted");
  assert.equal(run.outcome.conclusion.status, "INCOMPLETE");
  assert.match(run.outcome.reason, /\bC3\b/);
  assert.deepEqual(candidateStates(run.investigation), [["C1", "confirmed"], ["C2", "confirmed"], ["C3", "unresolved"]]);
  const candidate = run.investigation.candidates[2];
  assert.match(candidate.reason, /challenge:C3.*not valid JSON/i);
  const context = stageOf(run.investigation, "challenge").contexts.find(({ label }) => label === "challenge:C3");
  assert.match(context.notes.join("\n"), /budget|no call|limit/i);
  assert.deepEqual(repairs(run.requests), []);
  assertCalls(run, 10);
});

test("72: a required once-stage stays invalid after a failed repair and keeps prior candidates", async (t) => {
  const module = generalReviewModule();
  const once = module.stages.find(({ id }) => id === "hunting");
  const run = await general(t, {
    synthesis: [raw('{"summary":')],
    "synthesis:repair": [raw('{"summary":"Still truncated"')],
  }, { maxCalls: 12, module: { ...module, stages: [...module.stages, { ...once, id: "synthesis", role: "validate" }] } });
  const { result, outcome, investigation, requests } = run;
  assert.equal(result.decision, "invalid", outcome.reason);
  assert.equal(result.complete, false);
  assert.equal(outcome.state, "invalid");
  assert.equal(outcome.conclusion.status, "INVALID");
  assert.equal(outcome.conclusion.reasonCode, "malformed-output");
  assert.match(outcome.conclusion.reasons.join("; "), /synthesis: .*not valid JSON/i);
  assert.deepEqual(candidateStates(investigation), [["C1", "confirmed"], ["C2", "confirmed"], ["C3", "confirmed"]]);
  assert.deepEqual(repairs(requests).map(({ contextLabel }) => contextLabel), ["synthesis:repair"]);
  assertCalls(run, 12);
});

const publishing = "qa-flows/src/publishing.js";
const dockerfile = "qa-flows/deploy/Dockerfile";
const main = "qa-flows/deploy/main.cjs";
const defaultsFiles = {
  [publishing]: "const publishMode = process.env.PUBLISH_MODE ?? 'preview';\nexports.publish = (mode) => mode === 'preview';\nexports.mode = publishMode;\n",
  [dockerfile]: "FROM node:22\nWORKDIR /app\nCOPY package*.json ./\nCOPY main.cjs ./\n",
  [main]: "require('qa-format-runtime');\n",
};
const defaultsCandidates = [
  { path: publishing, line: 3, title: "Configured publication decision", shape: "configurable", setting: "PUBLISH_MODE" },
  { path: publishing, line: 2, title: "Unconditional publication decision", shape: "unconditional", setting: "publish" },
];
const defaultsVerdict = {
  candidateId: "C2",
  confirmation: "confirmed",
  reason: "The default reaches the publication decision.",
  evidence: [{ path: publishing, line: 2, note: "The mode decides the outcome." }],
  severity: "nit",
  decided_at_step: 4,
  shape: "unconditional",
  sink: { path: publishing, line: 2 },
  deployment_supplies_var: "never",
};

async function defaults(t, overrides) {
  const ws = setupWorkspace("jg-audit-c3-defaults", defaultsFiles);
  t.after(ws.cleanup);
  const module = insecureDefaultsModule();
  const categories = module.provenance.categories;
  const files = Object.keys(defaultsFiles);
  const contexts = {
    recon: [read(files), answer({ summary: "Read publishing initialization and deployment files.", stack: ["Node.js"], manifests: [dockerfile] })],
    sweep: [
      read(files),
      answer({
        summary: "Checked all categories.",
        categories: categories.map((id) => ({ id, state: "searched", derived_patterns: ["PUBLISH_MODE"], files_scanned: files.length })),
        candidates: defaultsCandidates.map((candidate) => ({
          ...candidate, severity: "suggestion", rationale: candidate.title, category_id: categories[0],
        })),
      }),
    ],
    "verify:C1": [read(files), answer({ ...JSON.parse(RECORDED_DEFAULTS_C1), severity: "suggestion" })],
    "verify:C2": [read(files), answer(defaultsVerdict)],
    ...overrides,
  };
  const { script, requests } = recorder((_stage, request, turn) => {
    return contexts[request.contextLabel]?.[turn] ?? raw("");
  });
  return { ...await runModule(ws, module, { script, scope: selected(files) }), requests };
}

test("124: both recorded unsupported verify severities and medium get one candidate-bound repair each", async (t) => {
  const repairedC1 = { ...JSON.parse(RECORDED_DEFAULTS_C1), severity: "suggestion" };
  const repairedC2 = { ...JSON.parse(RECORDED_DEFAULTS_C2), severity: "nit" };
  for (const [label, firstAnswer, repairAnswer, expectedC2] of [
    ["verify:C1", RECORDED_DEFAULTS_C1, repairedC1, defaultsVerdict],
    ["verify:C2", RECORDED_DEFAULTS_C2, repairedC2, repairedC2],
    ["verify:C2", JSON.stringify({ ...defaultsVerdict, severity: "medium" }), defaultsVerdict, defaultsVerdict],
  ]) {
    await t.test(`124: repair ${label} and keep both verdicts (${JSON.parse(firstAnswer).severity})`, async (caseTest) => {
      const run = await defaults(caseTest, {
        [label]: [read(Object.keys(defaultsFiles)), raw(firstAnswer)],
        [`${label}:repair`]: [answer(repairAnswer)],
      });
      const requests = repairs(run.requests);
      assert.deepEqual(requests.map(({ contextLabel }) => contextLabel), [`${label}:repair`]);
      const prompt = requests[0].messages.map(({ text }) => text).join("\n");
      assert.match(prompt, /severity must be one of blocking, important, suggestion, nit/);
      assert.ok(prompt.includes(`candidateId must be ${repairAnswer.candidateId}`));
      assert.equal(run.outcome.state, "completed", run.outcome.reason);
      assert.equal(run.result.decision, "passed");
      assert.deepEqual(candidateStates(run.investigation), [["C1", "rejected"], ["C2", expectedC2.confirmation]]);
      assert.deepEqual(run.investigation.candidates[1].validation.evidence, expectedC2.evidence);
      assert.equal(run.investigation.candidates[1].validation.reason, expectedC2.reason);
      assert.equal(run.outcome.conclusion.findings[0].severity, "nit");
      assertCalls(run, 9);
    });
  }
});

test("124: an already valid severity completes without any repair call", async (t) => {
  const run = await defaults(t, {});
  assert.equal(run.outcome.state, "completed", run.outcome.reason);
  assert.equal(run.result.decision, "passed");
  assert.deepEqual(candidateStates(run.investigation), [["C1", "rejected"], ["C2", "confirmed"]]);
  assert.equal(run.outcome.conclusion.findings[0].severity, "nit");
  assert.deepEqual(repairs(run.requests), []);
  assertCalls(run, 8);
});

test("124: a second malformed severity leaves the method incomplete and retains its valid finding", async (t) => {
  const run = await defaults(t, {
    "verify:C1": [read(Object.keys(defaultsFiles)), raw(RECORDED_DEFAULTS_C1)],
    "verify:C1:repair": [raw(RECORDED_DEFAULTS_C1)],
  });
  const context = assertIncomplete(run, "verify", "C1", /severity must be one of blocking, important, suggestion, nit/, "invalid-field");
  assert.match(context.notes.join("\n"), /repair/i);
  assert.deepEqual(candidateStates(run.investigation), [["C1", "unresolved"], ["C2", "confirmed"]]);
  assert.deepEqual(run.investigation.candidates[1].validation.evidence, defaultsVerdict.evidence);
  assert.ok(run.outcome.conclusion.findings.some(({ path: file, severity, confirmation }) => file === publishing && severity === "nit" && confirmation === "confirmed"));
  assert.deepEqual(repairs(run.requests).map(({ contextLabel }) => contextLabel), ["verify:C1:repair"]);
  assertCalls(run, 9);
});

test("124: every C3 provider shape with a severity lists exactly FINDING_SEVERITIES", async () => {
  const expected = FINDING_SEVERITIES.join("|");
  const modules = [
    generalReviewModule(), insecureDefaultsModule(),
    ...await Promise.all([
      ["differential", "differentialReviewModule"],
      ["variant", "variantAnalysisModule"],
      ["supply-chain", "supplyChainModule"],
      ["cross-component", "crossComponentModule"],
      ["property", "propertyReasoningModule"],
      ["asvs-review", "asvsReviewModule"],
    ].map(async ([moduleId, factory]) => (await load(`core/semantic-modules/${moduleId}/index.js`))[factory]())),
  ];
  const shapes = new Map([["exploration", EXPLORATION_SHAPE]]);
  for (const module of modules) {
    for (const { id, artifact } of module.stages) {
      if (artifact.kind === "custom" && /"severity"\s*:/.test(artifact.shape)) {
        shapes.set(`${module.id}/${id}`, artifact.shape);
      }
    }
  }
  for (const name of [
    "exploration", "insecure-defaults/sweep", "insecure-defaults/verify",
    "differential-review/analysis", "differential-review/challenge",
    "variant-analysis/sweep", "variant-analysis/triage", "supply-chain-assessment/interpret",
    "general-review/hunting", "cross-component/chain-hunt", "property-reasoning/invariants", "asvs-review/requirement-review",
  ]) {
    assert.ok(shapes.has(name), `missing severity shape: ${name}`);
  }
  for (const name of [
    "insecure-defaults/verify", "differential-review/challenge", "supply-chain-assessment/verify",
    "cross-component/chain-challenge", "property-reasoning/falsify",
  ]) {
    assert.ok(shapes.get(name)?.includes(`"${expected} (optional correction)"`), name);
  }
  for (const [name, shape] of shapes) {
    const values = [...shape.matchAll(/"severity"\s*:\s*"([^"]+)"/g)].map(([, value]) => value);
    assert.ok(values.length > 0, name);
    for (const value of values) {
      assert.equal(value.replace(/ \([^()]+\)$/, ""), expected, name);
    }
  }
  assert.equal(SEVERITY_SHAPE, expected);
});

const advisoryApproved = { status: "APPROVED", score: 95, findings: [], hardBlockers: [], approvalNotes: "The review completed." };
const validAdvisory = JSON.stringify(advisoryApproved);
const advisoryFailures = [
  [validAdvisory.slice(0, -1), "malformed-output", /not valid JSON/i],
  [JSON.stringify({ ...advisoryApproved, score: 101 }), "invalid-field", /score must be a number between 0 and 100/i],
];

async function advisory(t, maxCalls, responses) {
  const ws = setupWorkspace("jg-audit-c3-advisory", { "Stock.cs": "public record Stock(int Quantity);\n" }, {
    provider: "command", extra: ["    command: node", "    scope: paths", "    paths: [Stock.cs]", `    maxCalls: ${maxCalls}`],
  });
  t.after(ws.cleanup);
  const requests = [];
  const outcome = await runSemanticReview(ws.dir, { env: ws.env }, {
    callProvider: async (request) => {
      requests.push(request);
      return { text: responses[requests.length - 1] ?? "", raw: null };
    },
  });
  return { outcome, requests };
}

test("QA-56: malformed JSON and an out-of-range score each recover with one advisory call left", async (t) => {
  for (const [bad, code, problem] of advisoryFailures) {
    await t.test(`QA-56: repair ${code} within two calls`, async (caseTest) => {
      const { outcome, requests } = await advisory(caseTest, 2, [bad, validAdvisory]);
      assert.equal(outcome.state, "completed", outcome.reason);
      assert.equal(outcome.conclusion.status, "APPROVED");
      assert.equal(outcome.conclusion.score, 95);
      assert.equal(outcome.conclusion.summary, advisoryApproved.approvalNotes);
      assert.deepEqual(outcome.conclusion.findings, []);
      assert.equal(outcome.conclusion.reasonCode, undefined);
      assert.equal(outcome.calls, 2);
      assert.equal(requests.length, 2);
      assert.match(requests[1].prompt, problem);
    });
  }
});

test("QA-56: with maxCalls 1 the original advisory error includes the repair budget diagnostic", async (t) => {
  for (const [bad, code, problem] of advisoryFailures) {
    await t.test(`QA-56: retain ${code} when no call is left`, async (caseTest) => {
      const { outcome, requests } = await advisory(caseTest, 1, [bad, validAdvisory]);
      assert.equal(outcome.state, "invalid");
      assert.equal(outcome.conclusion.status, "INVALID");
      assert.equal(outcome.conclusion.reasonCode, code);
      assert.match(outcome.conclusion.reasons.join("; "), problem);
      assert.ok(outcome.conclusion.reasons.includes("no call was left for a repair (limit 1)"));
      assert.match(outcome.reason, /no call was left for a repair \(limit 1\)/);
      assert.equal(outcome.calls, 1);
      assert.equal(requests.length, 1);
    });
  }
});

test("B-28: both recorded stray tails parse and complete General review without a repair call", async (t) => {
  const value = JSON.parse(REAL_VERDICT);
  const files = {
    "hello/infrastructure/config.py": "\n".repeat(5) + "    return greeting_override\n",
    "hello/cli.py": "\n".repeat(27) + "    return greet(override)\n",
    "tests/test_greeting.py": "\n".repeat(41) + "    assert greeting == expected\n",
  };
  const paths = Object.keys(files);
  const candidates = [
    { ...catalogCandidates[0], path: "hello/infrastructure/config.py", line: 6 },
    { ...catalogCandidates[1], path: "hello/cli.py", line: 28 },
  ];
  assert.equal(MAX_STRAY_TAIL, 8);
  const limitTail = "}".repeat(8);
  assert.deepEqual(parseArtifactText(REAL_VERDICT + limitTail), { value, droppedTail: limitTail });
  assert.equal(parseArtifactText(REAL_VERDICT + "}".repeat(9)).code, "malformed-output");
  for (const [text, tail] of [[REAL_FIRST_ANSWER, '"}'], [REAL_REPAIR_ANSWER, "]}"]]) {
    await t.test(`B-28: tolerate a recorded ${JSON.stringify(tail)} tail`, async (caseTest) => {
      assert.deepEqual(parseArtifactText(text), { value, droppedTail: tail });
      const run = await general(caseTest, { "challenge:C2": [read(paths), raw(text)] }, { files, candidates });
      assert.equal(run.outcome.state, "completed", run.outcome.reason);
      assert.equal(run.result.decision, "passed");
      assert.deepEqual(candidateStates(run.investigation), [["C1", "confirmed"], ["C2", "needs-validation"]]);
      assert.equal(run.investigation.candidates[1].validation.reason, value.reason);
      assert.deepEqual(repairs(run.requests), []);
      assertCalls(run, 8);
    });
  }
});

// B-28 answers from the existing executor regression test.
const REAL_VERDICT =
  '{"candidateId":"C2","confirmation":"needs-validation","reason":"The source confirms that HELLO_GREETING is returned without validation and passed from the CLI to greeting logic. The domain tests confirm that the domain does not read the environment directly, but this does not establish that the application enforces input validation at a trusted service layer. This source review is only a lead for human validation.","evidence":[{"path":"hello/infrastructure/config.py","line":6,"note":"greeting_override reads HELLO_GREETING and returns its supplied non-empty value without validation."},{"path":"hello/cli.py","line":28,"note":"The CLI passes the override into greet."},{"path":"tests/test_greeting.py","line":42,"note":"The test states that the domain does not read HELLO_GREETING; it does not show validation at a trusted service layer."}]}';
const REAL_FIRST_ANSWER = `${REAL_VERDICT}"}\n`;
const REAL_REPAIR_ANSWER = `${REAL_VERDICT}]}\n`;

// QA-04 and QA-23 provider answer text, without the process envelopes.
const RECORDED_WRONG_CANDIDATE = "{\"candidateId\": \"C1\", \"confirmation\": \"needs-validation\", \"reason\": \"The candidate's C3 claim, the only test-suite claim in this run, is partly settled by the excerpt. catalog.test.js contains exactly one test, 'counts stock', which asserts stock() over two valid items returns 5, so the suite does not exercise empty arrays, missing or string quantities, null entries, or negative values. Whether that gap matters depends on how stock() handles those inputs. The implementation in catalog.js is not in the listed context, so I cannot tell whether stock() has error or boundary behavior that the missing tests should protect. The regression-risk claim is therefore unverified. The candidate also cites catalog.test.js:4, which is consistent with the excerpt, but it is labeled C3 in the brief while my assignment is C1; I judged the candidate as given.\", \"evidence\": [{\"path\": \"catalog.test.js\", \"line\": 4, \"note\": \"Only test in the file: asserts stock([{quantity:2},{quantity:3}]) equals 5. No empty-array, missing-quantity, null-entry, string, or negative-value case is present in the read excerpt (lines 1-5).\"}]}";
const RECORDED_MALFORMED_REPAIR = "Confirmed. The excerpt is the whole of `catalog.js` (lines 1-5 of 5). Line 4 declares `const unusedQaMarker = 42;` at module scope, and no other line in the file reads it. It is not exported, so no other module, including `catalog.test.js`, can reference it. I examined maintainability and functional correctness for this file. Tests and regression, architecture, performance and reliability, and semantic security stay pending, since I did not read `catalog.test.js` or any other file.\n\n{\"candidateId\": \"C6\", \"confirmation\": \"confirmed\", \"reason\": \"The read excerpt is the complete catalog.js (lines 1-5 of 5). Line 4 declares a module-scope constant, unusedQaMarker = 42, that nothing in the file reads. It is not exported, so no other module, including catalog.test.js, can reference it; the dead-code claim holds and the non-descriptive name adds noise. Dimensions examined: maintainability and functional correctness of catalog.js. Pending: tests and regression, architecture, performance and reliability, semantic security (catalog.test.js not read).\", \"evidence\": [{\"path\": \"catalog.js\", \"line\": 4, \"note\": \"Module-scope `const unusedQaMarker = 42;` is declared, not exported, and never read in the file (the file is 5 lines, all shown in the excerpt).\"}, {\"path\": \"catalog.js\", \"line\": 1, \"note\": \"The only export is `stock`, which does not reference unusedQaMarker (lines 1-3), so the constant has no consumers.\"}]}";
const RECORDED_DEFAULTS_C1 = "{\"candidateId\":\"C1\",\"confirmation\":\"rejected\",\"reason\":\"Step 1: the candidate is not reachable in the scoped production deployment. The Dockerfile copies only package files and main.cjs into the image; main.cjs invokes qa-format-runtime and does not import publishing.js. No publication decision is made by this deployment.\",\"evidence\":[{\"path\":\"qa-flows/deploy/Dockerfile\",\"line\":4,\"note\":\"Production image copies only main.cjs, not src/publishing.js.\"},{\"path\":\"qa-flows/deploy/main.cjs\",\"line\":1,\"note\":\"Deployment entry point imports only qa-format-runtime.\"}],\"severity\":\"optional correction\",\"decided_at_step\":1,\"shape\":\"configurable\",\"sink\":{\"path\":\"qa-flows/src/publishing.js\",\"line\":3},\"deployment_supplies_var\":\"unknown\"}\n";
const RECORDED_DEFAULTS_C2 = "{\"candidateId\":\"C2\",\"confirmation\":\"needs-validation\",\"reason\":\"The supplied scope contains only the `qa-flows` configuration and publishing code, with no deployment manifests or evidence that this code is reachable in production. Production reachability could not be established at step 1.\",\"evidence\":[],\"severity\":\"optional correction\",\"decided_at_step\":1,\"shape\":\"unconditional\",\"sink\":{\"path\":\"qa-flows/src/publishing.js\",\"line\":3},\"deployment_supplies_var\":\"unknown\"}\n";
