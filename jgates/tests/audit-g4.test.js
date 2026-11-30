import test from "node:test";
import assert from "node:assert/strict";

process.env.JGATES_LOCALE = "en";
const { executeSteps } = await import("../dist/core/runner/index.js");
const { translator } = await import("../dist/i18n/index.js");
const runnerMessage = translator("runner", "en");

function output(id, state) {
  return {
    stages: [{ id, state, ...(state === "completed" ? { interpreted: true, blockingViolations: 0 } : {}) }],
    requirements: [{ id, required: true }],
    disabled: [],
    findings: [],
    logs: [],
    outputs: [],
  };
}

async function runGraph(graph, expectedToRun) {
  const ran = [];
  const steps = graph.map(([id, dependsOn]) => ({
    id,
    dependsOn,
    skeleton: () => output(id, "pending"),
    run: async () => {
      ran.push(id);
      return output(id, "completed");
    },
  }));
  const { reports } = await executeSteps(steps);
  assert.deepEqual(ran, expectedToRun);
  assert.equal(reports.length, steps.length);
  return new Map(reports.map((report) => [report.step.id, report]));
}

function assertBlocked(reports, id, steps, detail) {
  const report = reports.get(id);
  assert.equal(report.status, "not-run", id);
  assert.equal(report.cause, "dependency", id);
  assert.equal(report.output.stages.length, 1, id);
  const [stage] = report.output.stages;
  assert.equal(stage.id, id);
  assert.equal(stage.state, "blocked", id);
  assert.deepEqual(stage.execution, { step: id, notRun: { cause: "dependency", detail, steps } }, id);
  assert.equal(stage.reason, detail, id);
}

test("127: two disjoint cycles are named separately", async () => {
  const reports = await runGraph([
    ["alpha-b", ["alpha-a"]],
    ["beta-b", ["beta-a"]],
    ["alpha-a", ["alpha-b"]],
    ["beta-a", ["beta-b"]],
  ], []);

  for (const members of [["alpha-b", "alpha-a"], ["beta-b", "beta-a"]]) {
    const detail = runnerMessage("runner_dependency_cycle", { steps: members.join(", ") });
    for (const id of members) assertBlocked(reports, id, members, detail);
  }
});

test("127: a leaf depending on a cycle member is blocked by that cycle, not called circular", async () => {
  const reports = await runGraph([
    ["tail", ["leaf"]],
    ["leaf", ["alpha-a"]],
    ["alpha-b", ["alpha-a"]],
    ["alpha-a", ["alpha-b"]],
  ], []);
  const members = ["alpha-b", "alpha-a"];
  const cycle = members.join(", ");
  const detail = runnerMessage("runner_blocked_by_cycle", { steps: "alpha-a", cycle });

  assertBlocked(reports, "leaf", ["alpha-a"], detail);
  assert.ok(detail.includes(cycle), "the rendered message names the cycle in plan order");
  const otherMember = runnerMessage("runner_blocked_by_cycle", { steps: "alpha-b", cycle });
  assert.notEqual(detail, otherMember, "the rendered message identifies the direct dependency");
  assertBlocked(reports, "tail", ["leaf"], runnerMessage("runner_blocked_dependency", {
    steps: "leaf",
    states: "leaf: not-run",
  }));
  for (const id of members) {
    assertBlocked(reports, id, members, runnerMessage("runner_dependency_cycle", { steps: cycle }));
  }
});

test("127: an unknown dependency keeps its own reason", async () => {
  const reports = await runGraph([
    ["missing-input", ["absent"]],
    ["alpha-a", ["alpha-b"]],
    ["alpha-b", ["alpha-a"]],
  ], []);

  assertBlocked(reports, "missing-input", ["absent"], runnerMessage("runner_unknown_dependency", {
    steps: "absent",
  }));
});

test("127: an independent step still runs", async () => {
  const reports = await runGraph([
    ["leaf", ["alpha-a"]],
    ["alpha-a", ["alpha-b"]],
    ["independent", []],
    ["alpha-b", ["alpha-a"]],
    ["missing-input", ["absent"]],
  ], ["independent"]);

  const report = reports.get("independent");
  assert.equal(report.status, "succeeded");
  assert.equal(report.cause, undefined);
  const [stage] = report.output.stages;
  assert.equal(stage.state, "completed");
  assert.equal(stage.interpreted, true);
  assert.equal(stage.blockingViolations, 0);
  assert.equal(stage.execution.notRun, undefined);
});

test("127: a step depending on itself is a cycle of one", async () => {
  const reports = await runGraph([["self", ["self"]]], []);

  assertBlocked(reports, "self", ["self"], runnerMessage("runner_dependency_cycle", { steps: "self" }));
});
