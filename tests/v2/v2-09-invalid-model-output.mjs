import assert from "node:assert/strict";
import test from "node:test";
import { recordingScript, runInvestigation, setupWorkspace, usage } from "./fixtures/semantic-executor/helpers.mjs";

// V2-09: model output that is empty or malformed is never favorable, and a claim about a file nobody read never
// becomes a finding. Each case is one Semantic run whose scripted model reads the subject and then answers its only
// stage with that output. No test spends model tokens.

const SUBJECT = "src/app.js";

async function review(answer) {
  const ws = setupWorkspace("v2-09", { [SUBJECT]: "exports.answer = () => 42;\n" });
  try {
    const { script } = recordingScript({
      hunt: [
        { toolCalls: [{ name: "read_file", arguments: { path: SUBJECT } }], usage: usage(10, 5) },
        { text: answer, usage: usage(10, 5) },
        // The one repair the host asks for gets the same answer.
        { text: answer, usage: usage(10, 5) },
      ],
    });
    return await runInvestigation(ws, { scope: { mode: "selected", subjects: [{ kind: "path", value: "src" }] }, script });
  } finally {
    ws.cleanup();
  }
}

test("V2-09: empty and malformed model output is never favorable", async () => {
  const cases = [
    ["empty text", "", "empty-output"],
    ["malformed text", "Looks great, ship it!", "malformed-output"],
  ];
  for (const [label, answer, code] of cases) {
    const { result, outcome, investigation } = await review(answer);
    const context = investigation.stages[0].contexts[0];
    assert.equal(context.artifact.code, code, `${label}: ${JSON.stringify(context.artifact)}`);
    assert.equal(outcome.state, "invalid", label);
    assert.equal(outcome.conclusion.status, "INVALID", label);
    assert.equal(result.decision, "invalid", label);
    assert.equal(result.complete, false, label);
    assert.notEqual(result.exitCode, 0, label);
  }
});

test("V2-09: a candidate at a file the context never read is dropped and never becomes a finding", async () => {
  const unknownFile = JSON.stringify({
    summary: "One nit.",
    examined: [SUBJECT],
    candidates: [{ title: "Rename this", path: "src/does-not-exist.ts", line: 1, severity: "nit", category: "maintainability", rationale: "The name is unclear." }],
  });
  const { result, investigation } = await review(unknownFile);
  const context = investigation.stages[0].contexts[0];
  assert.match(context.artifact.problems.join("\n"), /src\/does-not-exist\.ts is dropped: this context never read it/);
  assert.deepEqual(investigation.candidates, []);
  assert.deepEqual(result.findings, []);
});
