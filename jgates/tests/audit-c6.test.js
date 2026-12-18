import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { SEMANTIC_MASCOTS, projectSemanticMascots } from "../dist/core/semantic-mascots/index.js";
import { createReportText } from "../dist/core/semantic/report-text.js";
import { loadCatalog, translator } from "../dist/i18n/index.js";
import { semanticMascotsOf, semanticReportOf } from "../dist/server/routes/semantic-views.js";

const passed = { decision: "passed", exitCode: 0 };
const laterMethods = ["property-reasoning"];
const preflightStop = "The next method could not start.";

async function finalExitCode(runs, notStarted, stopped) {
  const { finalOutcome } = await import("../dist/cli/commands/semantic-outcome.js");
  return finalOutcome(runs, notStarted, stopped).exitCode;
}

test("20: a cut-short queue publishes the same exit code in JSON and at process exit", async () => {
  // The command imports the executor without a replaceable export. Check the command's wiring
  // separately from the result of the pure helper so the expected code is still exercised.
  const command = fs.readFileSync(new URL("../src/cli/commands/semantic.ts", import.meta.url), "utf8");
  const queue = command.slice(command.indexOf("const notStarted ="));
  const assignment = queue.match(/const\s+(\{\s*exitCode\s*\}|\w+)\s*=\s*finalOutcome\(\s*results\s*,\s*notStarted\s*,\s*stopped\s*\)(\s*\.exitCode)?/);
  assert.ok(assignment, "the queue computes its exit code after collecting the methods that never started");
  assert.equal((queue.match(/\bfinalOutcome\s*\(/g) ?? []).length, 1);
  const binding = assignment[1].startsWith("{") ? "exitCode" : assignment[1];
  const code = assignment[1].startsWith("{") || assignment[2] ? binding : `${binding}\\.exitCode`;
  const json = queue.match(/writeJson\(ctx,\s*\{([\s\S]*?)\}\s*\)\s*;/)?.[1];
  assert.ok(json, "the multi-method branch writes JSON");
  assert.match(json, /\bruns:\s*results\b/);
  assert.match(json, /\bnotStarted\b/);
  assert.match(json, /\bstopped\b/);
  assert.match(json, new RegExp(code === "exitCode"
    ? "(?:^|,)\\s*exitCode(?:\\s*:\\s*exitCode)?\\s*(?:,|$)"
    : `(?:^|,)\\s*exitCode\\s*:\\s*${code}\\s*(?:,|$)`));
  assert.match(queue, new RegExp(`\\breturn\\s+${code}\\s*;`));
  assert.equal(await finalExitCode([passed], laterMethods, preflightStop), 2);
  assert.equal(passed.exitCode, 0);
});

test("20: an all-passed queue with every method started exits zero", async () => {
  assert.equal(await finalExitCode([passed, passed], [], null), 0);
});

test("20: a cut-short queue preserves the worst completed run code", async () => {
  const failed = { decision: "failed", exitCode: 1 };
  const invalid = { decision: "invalid", exitCode: 3 };
  assert.equal(await finalExitCode([passed, failed], laterMethods, preflightStop), 1);
  assert.equal(await finalExitCode([passed, invalid, failed], laterMethods, preflightStop), 3);
});

test("20: a cancelled queue preserves exit 130", async () => {
  const cancelled = { decision: "cancelled", exitCode: 130 };
  assert.equal(await finalExitCode([passed, cancelled], laterMethods, "cancelled"), 130);
});

const stage = (id, state, extra = {}) => ({ id, state, required: true, ...extra });
const propertyStages = [stage("invariants", "not-run", { role: "explore" }), stage("falsify", "not-run", { role: "validate" })];

function assertSkipped(snapshot, stageIds) {
  assert.equal(snapshot.skipped, true);
  assert.equal(snapshot.running, false);
  assert.deepEqual(snapshot.mascots.map(({ mascot }) => mascot), [...SEMANTIC_MASCOTS]);
  assert.deepEqual(new Set(snapshot.mascots.map(({ state }) => state)), new Set(["skipped"]));
  const stages = snapshot.mascots.flatMap((mascot) => mascot.stages);
  assert.deepEqual(stages.map(({ id }) => id).sort(), [...stageIds].sort());
  assert.deepEqual(new Set(stages.map(({ state }) => state)), new Set(["skipped"]));
}

test("103: a skipped method projects every mascot and every not-run stage as skipped", () => {
  const stages = propertyStages.map((s) => ({ ...s, id: `property-reasoning/${s.id}` }));
  assertSkipped(projectSemanticMascots({ stages, skipped: true }), ["property-reasoning/invariants", "property-reasoning/falsify"]);
});

function storedView(fixture, method, outcome, stages, subjects = 1) {
  return {
    dir: fileURLToPath(new URL(`./fixtures/audit-c6/${fixture}/`, import.meta.url)),
    runId: "sem_20261127T000000Z_00000001",
    lifecycle: "settled",
    decision: "incomplete",
    complete: false,
    partial: false,
    reviewState: outcome.state,
    plan: { scope: { resolution: { completion: { subjects, toExamine: subjects, repositoryFiles: subjects } } } },
    result: { decision: "incomplete", complete: false, exitCode: 2, stages, semanticRun: { methods: [method], outcome } },
  };
}

const propertyReason = "Property reasoning needs boundary, parsing or business-rule code in the readable scope.";

test("103: the UI-46 prerequisite disposition overrides a stored context error and reports zero calls", () => {
  const outcome = {
    state: "unavailable",
    code: "METHOD_NOT_APPLICABLE",
    reason: propertyReason,
    calls: 0,
    investigation: {
      module: { id: "property-reasoning" },
      applicability: { state: "not-applicable", code: "PROPERTY_NO_TARGETS", reason: propertyReason },
      stages: propertyStages,
    },
  };
  const view = storedView("property", "property-reasoning", outcome, [
    stage("semantic-context", "error"), stage("semantic-review", "blocked"),
  ]);
  const report = semanticReportOf(view);
  assert.equal(report.decision, "incomplete");
  assert.equal(report.complete, false);
  assert.equal(report.reviewState, "unavailable");
  assert.equal(report.code, "METHOD_NOT_APPLICABLE");
  assert.deepEqual(report.explanation, { kind: "not-applicable", cause: "PROPERTY_NO_TARGETS", recorded: propertyReason });
  assert.equal(report.usage.calls, 0);
  assertSkipped(semanticMascotsOf(view), ["semantic-context", "property-reasoning/invariants", "property-reasoning/falsify"]);
});

test("103: an applicable method with a real phase error still projects a failed phase", () => {
  const view = storedView("property", "property-reasoning", {
    state: "error",
    calls: 1,
    investigation: {
      module: { id: "property-reasoning" },
      applicability: { state: "applicable" },
      stages: [stage("invariants", "completed", { role: "explore" }), stage("falsify", "error", { role: "validate" })],
    },
  }, [stage("semantic-context", "completed"), stage("semantic-review", "error")]);
  const report = semanticReportOf(view);
  assert.equal(report.decision, "incomplete");
  assert.equal(report.code, null);
  assert.equal(report.usage.calls, 1);
  const snapshot = semanticMascotsOf(view);
  assert.equal(snapshot.skipped ?? false, false);
  const validation = snapshot.mascots.find(({ mascot }) => mascot === "verdict");
  assert.equal(validation.state, "failed");
  assert.deepEqual(validation.stages, [{ id: "property-reasoning/falsify", state: "failed" }]);
});

function budgetReport(fixture, terminalStage, subjects, examined, candidateStates) {
  const outcome = {
    state: "budget-exhausted",
    calls: 8,
    investigation: {
      module: { id: "general-review" },
      stages: [
        stage("evidence-planning", "completed", { role: "explore" }),
        stage("hunting", "completed", { role: "explore" }),
        stage(terminalStage, "budget-exhausted", { role: terminalStage === "challenge" ? "validate" : "explore" }),
      ],
      budget: { exhausted: { dimension: "calls", stage: terminalStage } },
      coverage: {
        subjects,
        examined,
        notExamined: subjects - examined,
        ...(terminalStage === "coverage-pass" ? {
          pass: { stopped: "budget" },
          gaps: [{ code: "NOT_EXAMINED", path: "prices.js" }],
        } : {}),
      },
      candidates: candidateStates.map((status, i) => ({ id: `C${i + 1}`, status })),
    },
    conclusion: {
      findings: candidateStates.map((status, i) => ({
        path: "catalog.js",
        line: i + 1,
        confirmation: status === "confirmed" ? "confirmed" : "needs-validation",
      })),
    },
  };
  return semanticReportOf(storedView(fixture, "general-review", outcome, [
    stage("semantic-context", "completed"), stage("semantic-review", "blocked"),
  ], subjects));
}

function assertHeadlineText(headline, phase, numbers) {
  return ["en", "pt-BR"].map((locale) => {
    const catalog = loadCatalog("semantic-report", locale);
    assert.ok(Object.hasOwn(catalog, `semres_headline_${phase}`), `headline catalog key for ${locale}`);
    const translate = translator("semantic-report", locale);
    const keys = [];
    const { headlineText } = createReportText({
      t: (key, params) => {
        keys.push(key);
        return translate(key, params);
      },
      tOr: (key, fallback) => {
        keys.push(key);
        return Object.hasOwn(catalog, key) ? translate(key) : fallback;
      },
    });
    const words = headlineText(headline);
    assert.ok(keys.includes(`semres_headline_${phase}`));
    const displayed = (words.match(/\d+/g) ?? []).map(Number);
    for (const value of new Set(numbers)) {
      assert.ok(displayed.filter((number) => number === value).length >= numbers.filter((number) => number === value).length,
        `expected counts ${numbers.join(", ")} in ${locale} headline: ${words}`);
    }
    return words;
  });
}

const challengeCandidates = [
  ...Array(6).fill("confirmed"),
  ...Array(2).fill("needs-validation"),
  ...Array(4).fill("unresolved"),
];

test("76: source exhaustion and confirmation exhaustion have distinct headlines and both withhold approval", () => {
  const source = budgetReport("unread-source", "coverage-pass", 2, 1, []);
  const confirmation = budgetReport("read-source", "challenge", 1, 1, challengeCandidates);
  for (const report of [source, confirmation]) {
    assert.equal(report.decision, "incomplete");
    assert.equal(report.complete, false);
    assert.equal(report.reviewState, "budget-exhausted");
    assert.equal(report.explanation.kind, "budget");
    assert.equal(report.explanation.dimension, "calls");
  }
  assert.equal(source.explanation.stage, "coverage-pass");
  assert.deepEqual(source.explanation.unread, ["prices.js"]);
  assert.deepEqual(source.headline, {
    phase: "source",
    source: { covered: 1, toExamine: 2 },
    candidates: { confirmed: 0, pending: 0 },
  });
  assert.equal(confirmation.explanation.stage, "challenge");
  assert.equal(confirmation.explanation.pending, 4);
  assert.equal(confirmation.investigation.notExamined, 0);
  assert.deepEqual(confirmation.units.unresolved, []);
  assert.deepEqual(confirmation.headline, {
    phase: "confirmation",
    source: { covered: 1, toExamine: 1 },
    candidates: { confirmed: 6, pending: 6 },
  });
  const sourceWords = assertHeadlineText(source.headline, "source", [1, 2]);
  const confirmationWords = assertHeadlineText(confirmation.headline, "confirmation", [6, 6]);
  for (const [index, words] of sourceWords.entries()) assert.notEqual(words, confirmationWords[index]);
});

test("76: full reading and an unresolved unit stay separate when challenge exhausts the budget", () => {
  const report = budgetReport("unresolved-after-reading", "challenge", 1, 1, challengeCandidates);
  assert.equal(report.decision, "incomplete");
  assert.equal(report.complete, false);
  assert.equal(report.investigation.notExamined, 0);
  assert.deepEqual(report.units.unresolved.map(({ id }) => id), ["catalog.js"]);
  assert.deepEqual(report.headline, {
    phase: "both",
    source: { covered: 1, toExamine: 1 },
    candidates: { confirmed: 6, pending: 6 },
  });
  assertHeadlineText(report.headline, "both", [1, 1, 6, 6]);
});
