import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as H from "../../tests/v2/fixtures/complementary-b/helpers.mjs";

const { postPatchModule, checkClaimCases, EXECUTION_FILE, VALIDATION_FILE } = await H.load("core/semantic-modules/post-patch/index.js");
const { PROPOSALS_FILE, REGRESSIONS_DIR, readRunProposals, sha256 } = await H.load("core/regressions/proposals.js");
const runner = await H.load("core/regressions/runner.js");
const { setLocale } = await H.load("i18n/index.js");
setLocale("en");
const engine = fileURLToPath(new URL("./fixtures/semantic-test-runner/replay-engine.cjs", import.meta.url));

const python = {
  runner: "pytest",
  target: "src/stock.py",
  baseline: "def sum_stock(items):\n    return -sum(items)\n",
  repaired: "def sum_stock(items):\n    return sum(items)\n",
  deceptive: "def sum_stock(items):\n    if not items:\n        return sum(items)\n    return -sum(items)\n",
};
// What each reproducer declares beside its content (post-patch: the asserting case, its failure text and the
// controls); artifact() sends it with the reproducer.
const pythonControl = "test_stock_of_nothing";
const pythonClaim = { expected: { failure: "assert -5 == 5", assertion: "test_stock" }, controls: { valid_path: { name: pythonControl } } };
const pythonReproducer = {
  source: "proposed",
  name: "test_stock.py",
  content: `from stock import sum_stock\n\ndef test_stock():\n    assert sum_stock([2, 3]) == 5\n\ndef ${pythonControl}():\n    assert sum_stock([]) == 0\n`,
  claim: pythonClaim,
};
const sourceOnly = {
  ...pythonReproducer,
  content: [
    "from pathlib import Path",
    "",
    "def test_stock():",
    '    text = Path("src/stock.py").read_text(encoding="utf-8")',
    '    assert "return sum(items)" in text',
    "",
  ].join("\n"),
  claim: { expected: { failure: 'assert "return sum(items)" in text', assertion: "test_stock" } },
};
const node = {
  runner: "node:test",
  target: "src/stock.cjs",
  baseline: 'module.exports = { mode: "enabled", sumStock: () => -5 };\n',
  skipped: 'module.exports = { mode: "disabled", sumStock: () => -5 };\n',
  todo: 'module.exports = { mode: "todo", sumStock: () => -5 };\n',
  repaired: 'module.exports = { mode: "enabled", sumStock: () => 5 };\n',
};
const stockCase = "stock sums positive quantities";
const unrelatedCase = "stock exports an operation";
const nodeReproducer = {
  source: "proposed",
  name: "stock.test.mjs",
  content: [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import stock from "../../src/stock.cjs";',
    `test(${JSON.stringify(stockCase)}, { skip: stock.mode === "disabled", todo: stock.mode === "todo" }, () => {`,
    "  assert.equal(stock.sumStock([2, 3]), 5);",
    "});",
    "",
  ].join("\n"),
  // No control case: these cases are about the runner's verdicts, so a repair is shown fixed but never closed.
  claim: { expected: { failure: "-5 !== 5", assertion: stockCase } },
};

function artifact(target, { claim, ...reproducer }) {
  return {
    summary: "Verify the stock total through the patch.",
    defect: "Positive stock quantities produce a negative total.",
    target: { path: target, line: 1 },
    reproducer,
    ...(claim ?? {}),
    neighbours: [],
  };
}

function analyst(target, reproducer) {
  const paths = reproducer.source === "patch-test" ? [target, reproducer.path] : [target];
  return H.recorder((stage, request, turn, brief) => {
    if (stage === "reproducer") {
      return turn === 0 ? H.read(paths) : H.answer(artifact(target, reproducer));
    }
    assert.equal(stage, "assessment");
    if (turn === 0) return H.read([target]);
    const candidateId = /"candidateId": "([^"]+)"/.exec(brief)?.[1];
    assert.ok(candidateId, brief);
    return H.answer({
      candidateId,
      confirmation: "confirmed",
      reason: "The execution record shows the patch did not establish a repair.",
      evidence: [{ path: target, line: 1, note: "Changed stock implementation" }],
      cause: "patch",
    });
  });
}

// Native stdout replay excerpts. The engine matches the recipe, mounted source and reproducer bytes.
function pytestOutput(file, status, failure, control = null) {
  const failed = status === "FAILED";
  const passed = (failed ? 0 : 1) + (control ? 1 : 0);
  return [
    `${failed ? "F" : "."}${control ? "." : ""} [100%]`,
    "=========================== short test summary info ============================",
    ...(control ? [`PASSED ${file}::${control}`] : []),
    `${status} ${file}::test_stock${failed ? ` - ${failure}` : ""}`,
    `${[failed ? "1 failed" : null, passed > 0 ? `${passed} passed` : null].filter(Boolean).join(", ")} in 0.02s`,
    "",
  ].join("\n");
}

function tapOutput(caseLines, { pass = 0, fail = 0, skipped = 0, todo = 0 }) {
  const count = caseLines.filter((line) => /^(?:not )?ok \d+ - /.test(line)).length;
  return [
    "TAP version 13",
    ...caseLines,
    `1..${count}`,
    `# tests ${count}`,
    "# suites 0",
    `# pass ${pass}`,
    `# fail ${fail}`,
    "# cancelled 0",
    `# skipped ${skipped}`,
    `# todo ${todo}`,
    "",
  ].join("\n");
}

// A failing case carries node:test's YAML block, where the runner reads the failure of the asserting case.
const nodeFailed = tapOutput([`not ok 1 - ${stockCase}`, "  ---", "  error: |-", "    Expected values to be strictly equal:", "    ", "    -5 !== 5", "    ", "  code: 'ERR_ASSERTION'", "  name: 'AssertionError'", "  ..."], { fail: 1 });
const nodePassed = tapOutput([`ok 1 - ${stockCase}`], { pass: 1 });
const nodeSkipped = tapOutput([`ok 1 - ${stockCase} # SKIP`], { skipped: 1 });
const nodeTodo = tapOutput([`not ok 1 - ${stockCase} # TODO`], { todo: 1 });
const nodeMixed = tapOutput([`ok 1 - ${stockCase} # SKIP`, `ok 2 - ${unrelatedCase}`], { pass: 1, skipped: 1 });
const nodeRenamed = tapOutput([`ok 1 - ${unrelatedCase}`], { pass: 1 });

async function validatePatch(t, project, targetSource, reproducer, output, patchFiles = {}) {
  const { target, runner: recipe, baseline } = project;
  const ws = H.setupWorkspace("audit-c8", { [target]: baseline });
  t.after(() => ws.cleanup());
  const base = ws.git("rev-parse", "HEAD");
  const files = { [target]: targetSource, ...patchFiles };
  for (const [name, content] of Object.entries(files)) {
    const dest = path.join(ws.dir, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }
  ws.git("add", "--", ...Object.keys(files));
  ws.git("commit", "-qm", "Change the stock implementation");
  const commit = ws.git("rev-parse", "HEAD");
  const file = reproducer.path ?? `${REGRESSIONS_DIR}/${reproducer.name}`;
  const content = reproducer.content ?? patchFiles[file];
  const recordings = path.join(ws.root, "audit-c8-replays.json");
  const runs = output.map(({ stdout, exitCode }, index) => ({
    id: index === 0 ? "before" : "after",
    runner: recipe,
    file,
    when: [
      // Match each source line so the deceptive Python variant cannot reuse the repaired replay.
      ...(index === 0 ? baseline : targetSource).trimEnd().split("\n").map((line) => ({ path: target, contains: line })),
      ...content.trimEnd().split("\n").filter(Boolean).map((line) => ({ path: file, contains: line })),
      ...(target === python.target && index === 0 ? [{ path: target, lacks: "if not items" }] : []),
    ],
    stdout,
    exitCode,
  }));
  fs.writeFileSync(recordings, JSON.stringify({ runs }));
  Object.assign(ws.env, H.containerEnv(ws, { engine, env: { JGATES_RUNNER_RECORDINGS: recordings } }));
  const model = analyst(target, reproducer);
  const { result, outcome, investigation } = await H.runModule(ws, postPatchModule(), {
    script: model.script,
    scope: { mode: "incremental", base, target: commit },
  });

  if (output.length === 0) {
    assert.equal(H.testContainers(ws).length, 0);
    assert.ok(!fs.existsSync(path.join(result.runDir, VALIDATION_FILE)));
    assert.deepEqual(readRunProposals(result.runDir).proposals, []);
    return { result, outcome, investigation };
  }

  const receiptPath = path.join(result.runDir, VALIDATION_FILE);
  assert.ok(fs.existsSync(receiptPath), JSON.stringify({ state: outcome.state, reason: outcome.reason, investigation }));
  const receipt = H.readJson(receiptPath);
  const execution = H.readJson(path.join(result.runDir, EXECUTION_FILE));
  const replayLog = fs.readFileSync(path.join(ws.root, "engine-state", "semantic-test-runner.jsonl"), "utf8");
  const replays = replayLog.trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(replays.map((run) => [run.runner, run.file, run.recording]), [
    [recipe, file, "before"],
    [recipe, file, "after"],
  ]);
  if (recipe === "pytest") {
    for (const container of H.testContainers(ws)) {
      assert.ok(container.command.some((arg) => /(?:^|\s)-rA(?:\s|$)/.test(arg)), "pytest must report passed case identities");
    }
  }
  assert.equal(receipt.baseline.commit, base);
  assert.equal(receipt.target.commit, commit);
  assert.equal(receipt.executed, true);
  // The before end showed the declared failure; reproduced also needs the asserting case to reach a verdict after it.
  assert.notEqual(receipt.outcome.original, "not-reproduced", JSON.stringify(receipt.outcome));
  assert.equal(receipt.reproduced, ["fixed", "not-fixed"].includes(receipt.outcome.original));
  assert.equal(receipt.reproducer.sha256, sha256(content));
  assert.deepEqual(execution.reproducer, receipt.reproducer);
  assert.equal(investigation.report.executed, receipt.executed);
  assert.equal(investigation.report.reproduced, receipt.reproduced);
  assert.equal(investigation.report.fixed, receipt.fixed);
  assert.equal(investigation.report.proposal, receipt.proposal !== null);
  return { ws, result, receipt, execution, proposals: readRunProposals(result.runDir).proposals };
}

function pythonRuns(reproducer, afterStatus) {
  const file = reproducer.path ?? `${REGRESSIONS_DIR}/${reproducer.name}`;
  const failure = reproducer === sourceOnly ? 'assert "return sum(items)" in text' : "assert -5 == 5";
  const control = reproducer.claim?.controls?.valid_path?.name ?? null;
  return [
    { stdout: pytestOutput(file, "FAILED", failure, control), exitCode: 1 },
    { stdout: pytestOutput(file, afterStatus, failure, control), exitCode: afterStatus === "FAILED" ? 1 : 0 },
  ];
}

test("118: only the genuine Python repair earns behavioral confirmation and a regression proposal", async (t) => {
  for (const [name, source, fixed] of [
    ["genuine repair", python.repaired, true],
    ["same return expression in an unused branch", python.deceptive, false],
  ]) {
    await t.test(name, async (t) => {
      const { result, receipt, proposals } = await validatePatch(
        t, python, source, pythonReproducer, pythonRuns(pythonReproducer, fixed ? "PASSED" : "FAILED"),
      );
      assert.equal(result.decision, fixed ? "passed" : "failed");
      assert.equal(receipt.before.outcome, "failed");
      assert.equal(receipt.before.tests.fail, 1);
      assert.equal(receipt.after.outcome, fixed ? "passed" : "failed");
      assert.equal(receipt.after.tests.pass, fixed ? 2 : 1, "the control case passes on both versions");
      assert.equal(receipt.after.tests.fail, fixed ? 0 : 1);
      assert.equal(receipt.fixed, fixed);
      assert.equal(receipt.fixClaim, fixed ? "confirmed" : "not-fixed");
      assert.equal(receipt.evidence.kind, "behavioral");
      if (fixed) {
        assert.equal(proposals.length, 1);
        const [proposal] = proposals;
        assert.equal(receipt.proposal, proposal.id);
        assert.equal(proposal.runner, "pytest");
        assert.equal(proposal.file, pythonReproducer.name);
        assert.equal(proposal.content, pythonReproducer.content);
        assert.equal(proposal.execution.evidence.kind, "behavioral");
      } else {
        assert.equal(receipt.proposal, null);
        assert.deepEqual(proposals, []);
      }
    });
  }
});

test("118: pytest can execute a changed Python test as the reproducer at both revisions", async (t) => {
  const reproducer = { source: "patch-test", path: "tests/test_stock.py", claim: pythonClaim };
  const { receipt, proposals } = await validatePatch(
    t, python, python.repaired, reproducer, pythonRuns(reproducer, "PASSED"),
    { [reproducer.path]: pythonReproducer.content },
  );
  assert.equal(receipt.reproducer.source, "patch-test");
  assert.equal(receipt.reproducer.path, reproducer.path);
  assert.equal(receipt.fixed, true);
  assert.equal(receipt.fixClaim, "confirmed");
  assert.deepEqual(proposals, []);
});

test("118: the reproducer artifact rejects a Node test for the changed Python source", () => {
  const { artifact: contract } = postPatchModule().stages.find((stage) => stage.id === "reproducer");
  const reproducer = {
    ...nodeReproducer,
    content: [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { readFileSync } from "node:fs";',
      'test("stock", () => assert.match(readFileSync("src/stock.py", "utf8"), /return sum/));',
      "",
    ].join("\n"),
  };
  const check = contract.validate(artifact(python.target, reproducer), {
    candidate: null,
    seen: new Set([python.target]),
    lines: () => 2,
    readable: (file) => file === python.target,
    run: {
      inputs: { facts: { changes: [{ path: python.target, change: "modified" }], patchTests: [], nearbyTests: [] } },
      readFile: () => python.repaired,
    },
  });
  assert.equal(check.ok, false);
  assert.match(check.problems.join("\n"), /pytest|python|language/i);
});

test("QA-21: a green pytest source-text assertion produces source-only evidence and no proposal", async (t) => {
  const { receipt, proposals } = await validatePatch(
    t, python, python.deceptive, sourceOnly, pythonRuns(sourceOnly, "PASSED"),
  );
  assert.equal(receipt.before.outcome, "failed");
  assert.equal(receipt.after.outcome, "passed");
  assert.equal(receipt.after.tests.pass, 1);
  assert.equal(receipt.evidence.kind, "source-only");
  assert.match(receipt.evidence.reason, /source|text/i);
  assert.equal(receipt.fixClaim, "source-only");
  assert.equal(receipt.fixed, false);
  assert.equal(receipt.proposal, null);
  assert.deepEqual(proposals, []);
});

test("118: the finalizer cannot use a green source-text assertion to certify the faulty Python variant", (t) => {
  const file = `${REGRESSIONS_DIR}/${sourceOnly.name}`;
  const name = `${file}::test_stock`;
  const [before, after] = pythonRuns(sourceOnly, "PASSED");
  const { receipt, finalized } = finalizeValidation(
    t,
    python.target,
    { source: "proposed", path: file, content: sourceOnly.content, claim: sourceOnly.claim },
    {
      executed: true, outcome: "failed", exitCode: before.exitCode, reason: null, output: before.stdout, missingPackage: null, collected: 1,
      tests: { total: 1, pass: 0, fail: 1, cancelled: 0 },
      cases: [{ name, status: "failed", failure: { message: sourceOnly.claim.expected.failure, kind: "assertion" } }],
    },
    {
      executed: true, outcome: "passed", exitCode: after.exitCode, reason: null, output: after.stdout, missingPackage: null, collected: 1,
      tests: { total: 1, pass: 1, fail: 0, cancelled: 0 },
      cases: [{ name, status: "passed", failure: null }],
    },
  );
  // The runs alone would read as fixed; only the source-text evidence keeps the claim from certifying it.
  assert.equal(receipt.outcome.original, "fixed");
  assert.equal(receipt.fixed, false);
  assert.equal(finalized.report.fixed, false);
  assert.equal(receipt.fixClaim, "source-only");
  assert.equal(receipt.evidence.kind, "source-only");
  assert.equal(receipt.proposal, null);
  assert.ok(finalized.files.every((entry) => entry.path !== PROPOSALS_FILE));
});

test("QA-21: the CLI labels archived source-only proposal evidence in English and Portuguese", async (t) => {
  const { ws, result } = await validatePatch(t, node, node.repaired, nodeReproducer, nodeRuns(nodePassed));
  const file = path.join(result.runDir, PROPOSALS_FILE);
  const archive = H.readJson(file);
  const proposal = archive.proposals[0];
  proposal.content = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { readFileSync } from "node:fs";',
    'test("stock", () => assert.match(readFileSync("src/stock.cjs", "utf8"), /=> 5/));',
    "",
  ].join("\n");
  proposal.sha256 = sha256(proposal.content);
  proposal.execution.evidence = { kind: "source-only", reason: "The test only reads project source text." };
  fs.writeFileSync(file, JSON.stringify(archive));
  // The archive stands for one the run wrote: its investigation record lists the new file's digest.
  const digest = sha256(fs.readFileSync(file, "utf8"));
  const relist = (record) => {
    for (const entry of record?.artifacts?.module ?? []) if (entry.path === PROPOSALS_FILE) entry.sha256 = digest;
  };
  const recordFile = path.join(result.runDir, "evidence", "investigation.json");
  const record = H.readJson(recordFile);
  relist(record);
  fs.writeFileSync(recordFile, JSON.stringify(record));
  const resultFile = path.join(result.runDir, "result.json");
  const stored = H.readJson(resultFile);
  relist(stored?.semanticRun?.outcome?.investigation);
  fs.writeFileSync(resultFile, JSON.stringify(stored));
  const list = H.cliFor(ws);
  for (const [locale, label] of [["en", "source-only"], ["pt-BR", "só leitura do código"]]) {
    const listed = list(["regressions", "list", "--cwd", ws.dir], { env: { JGATES_LOCALE: locale } });
    assert.equal(listed.code, 0, listed.err);
    const entry = listed.out.split(/\r?\n/).find((line) => line.includes(proposal.file));
    assert.ok(entry?.includes(label), listed.out);
  }
});

test("118: an unsupported Go target leaves post-patch validation unavailable", async (t) => {
  const project = { target: "stock.go", baseline: "package main\nfunc sumStock() int { return -5 }\n" };
  const { result, outcome, investigation } = await validatePatch(
    t, project, "package main\nfunc sumStock() int { return 5 }\n", nodeReproducer, [],
  );
  assert.equal(outcome.state, "unavailable");
  assert.notEqual(result.decision, "passed");
  assert.match(JSON.stringify({ code: outcome.code, investigation }), /TEST_RUNNER_NOT_SUPPORTED/);
  assert.match(JSON.stringify({ reason: outcome.reason, investigation }), /go test|stock\.go/i);
});

function nodeRuns(after, exitCode = 0) {
  return [{ stdout: nodeFailed, exitCode: 1 }, { stdout: after, exitCode }];
}

for (const [name, target, stdout, exitCode, expected] of [
  ["still failing", node.baseline.replace("=> -5", "=> -6"), nodeFailed, 1, { outcome: "failed", fixed: false, fail: 1 }],
  ["skipped", node.skipped, nodeSkipped, 0, { outcome: "error", fixed: false, skipped: 1 }],
  ["TODO", node.todo, nodeTodo, 0, { outcome: "error", fixed: false, todo: 1 }],
  ["repaired", node.repaired, nodePassed, 0, { outcome: "passed", fixed: true, pass: 1 }],
]) {
  test(`119: unchanged reproducer bytes on the ${name} target`, async (t) => {
    const { receipt, execution, proposals } = await validatePatch(t, node, target, nodeReproducer, nodeRuns(stdout, exitCode));
    assert.equal(receipt.before.outcome, "failed");
    assert.equal(receipt.before.tests.total, 1);
    assert.equal(receipt.before.tests.fail, 1);
    assert.equal(receipt.after.executed, true);
    assert.equal(receipt.after.outcome, expected.outcome);
    assert.equal(receipt.after.tests.total, 1);
    assert.equal(receipt.after.tests.pass, expected.pass ?? 0);
    assert.equal(receipt.after.tests.fail, expected.fail ?? 0);
    assert.equal(receipt.after.tests.cancelled, 0);
    assert.deepEqual(receipt.before.tests, execution.before.tests);
    assert.deepEqual(receipt.after.tests, execution.after.tests);
    if (expected.outcome === "error") {
      assert.equal(receipt.after.tests.skipped ?? 0, expected.skipped ?? 0);
      assert.equal(receipt.after.tests.todo ?? 0, expected.todo ?? 0);
      assert.match(receipt.after.reason, new RegExp(`no test executed an assertion.*${expected.skipped ?? 0} skipped, ${expected.todo ?? 0} TODO`, "i"));
    }
    assert.equal(receipt.fixed, expected.fixed);
    assert.equal(proposals.length, expected.fixed ? 1 : 0);
  });
}

test("119: an unrelated passing case does not confirm the skipped case that failed before", async (t) => {
  const reproducer = {
    ...nodeReproducer,
    content: nodeReproducer.content + `if (stock.mode === "disabled") test("${unrelatedCase}", () => assert.equal(typeof stock.sumStock, "function"));\n`,
  };
  const { receipt, proposals } = await validatePatch(t, node, node.skipped, reproducer, nodeRuns(nodeMixed));
  assert.equal(receipt.after.outcome, "passed");
  assert.equal(receipt.after.tests.total, 2);
  assert.equal(receipt.after.tests.pass, 1);
  assert.equal(receipt.fixed, false);
  assert.equal(receipt.fixClaim, "unconfirmed");
  assert.equal(receipt.after.tests.skipped, 1);
  assert.deepEqual(proposals, []);
});

test("119: an absent failing case cannot be replaced by another passing case", async (t) => {
  const reproducer = {
    ...nodeReproducer,
    content: nodeReproducer.content.replace(
      `test("${stockCase}"`,
      `if (stock.mode === "disabled") test("${unrelatedCase}", () => assert.equal(typeof stock.sumStock, "function"));\nelse test("${stockCase}"`,
    ),
  };
  const { receipt, proposals } = await validatePatch(t, node, node.skipped, reproducer, nodeRuns(nodeRenamed));
  assert.equal(receipt.after.outcome, "passed");
  assert.equal(receipt.after.tests.pass, 1);
  assert.equal(receipt.fixed, false);
  assert.equal(receipt.fixClaim, "unconfirmed");
  assert.deepEqual(proposals, []);
});

function finalizeValidation(t, target, reproducer, before, after) {
  const executedAt = "2026-11-28T00:00:00.000Z";
  const baseline = { ref: "base", commit: "1".repeat(40) };
  const head = { ref: "target", commit: "2".repeat(40) };
  const recipe = target.endsWith(".py") ? "pytest" : "node:test";
  const trees = { before: { commit: baseline.commit, manifest: "a".repeat(64) }, after: { commit: head.commit, manifest: "b".repeat(64) } };
  const execution = {
    executed: true,
    executedAt,
    reason: null,
    recipe,
    trees,
    skipped: null,
    reproducer: { source: reproducer.source, path: reproducer.path, sha256: sha256(reproducer.content) },
    before,
    after,
    fixtures: { before: { files: 2, dependencies: false }, after: { files: 2, dependencies: false } },
    neighbours: [],
  };
  // The attempts the reproducer stage records for its two ends (post-patch reproducerAttempts).
  const attempts = ["before", "after"].map((end) => ({
    schemaVersion: 1, attemptId: `att_${end}`, at: executedAt, proposal: null, occurrence: null, digest: sha256(reproducer.content), adaptedFrom: null,
    tree: { role: end, ...trees[end] }, claim: end === "before" ? "defect-present" : "defect-absent", recipe, image: null, placement: "container", dependencies: "none",
    run: execution[end], origin: "method", skipped: null,
  }));
  const runDir = fs.mkdtempSync(path.join(process.env.TEMP ?? process.env.TMPDIR ?? "/tmp", "audit-c8-finalize-"));
  t.after(() => fs.rmSync(runDir, { recursive: true, force: true }));
  const finalized = postPatchModule().finalize({
    stages: [], candidates: [], runDir, now: new Date(executedAt),
    inputs: { facts: { baseline, target: head, changes: [], patchTests: [], nearbyTests: [] } },
    accepted: { reproducer: { ...artifact(target, reproducer), ...checkClaimCases(artifact(target, reproducer), []), execution, attempts } },
  });
  const receipt = JSON.parse(finalized.files.find((entry) => entry.path === VALIDATION_FILE).content);
  return { finalized, receipt };
}

test("119: counts without case identity cannot confirm a fix", (t) => {
  const file = `${REGRESSIONS_DIR}/${nodeReproducer.name}`;
  const reproducer = { source: "proposed", path: file, content: nodeReproducer.content, claim: nodeReproducer.claim };
  const afterPassed = {
    executed: true, outcome: "passed", exitCode: 0, reason: null, output: nodePassed, missingPackage: null, collected: 1,
    tests: { total: 1, pass: 1, fail: 0, cancelled: 0 },
    cases: [{ name: stockCase, status: "passed", failure: null }],
  };
  const beforeFailed = {
    executed: true, outcome: "failed", exitCode: 1, reason: null, output: nodeFailed, missingPackage: null, collected: 1,
    tests: { total: 1, pass: 0, fail: 1, cancelled: 0 },
    cases: [{ name: stockCase, status: "failed", failure: { message: "Expected values to be strictly equal:\n\n-5 !== 5", kind: "assertion" } }],
  };
  for (const missing of ["before", "after"]) {
    const before = missing === "before" ? { ...beforeFailed, cases: null } : beforeFailed;
    const after = missing === "after" ? { ...afterPassed, cases: null } : afterPassed;
    const { finalized, receipt } = finalizeValidation(t, node.target, reproducer, before, after);
    assert.equal(receipt.fixed, false, missing);
    assert.equal(receipt.fixClaim, "unconfirmed", missing);
    assert.equal(receipt.proposal, null, missing);
    // The runner's report does not name the asserting case on that end: the original stays an open question.
    assert.deepEqual([receipt.outcome.original, receipt.outcome.because], ["unknown", "case-not-named"], missing);
    assert.ok(finalized.gaps.some((g) => g.code === "PATCH_OPEN_CASE_NOT_NAMED"), missing);
  }
});

test("119: TAP case parsing distinguishes failed, skipped, TODO and passed assertions", () => {
  const output = tapOutput([
    `not ok 1 - ${stockCase}`,
    "ok 2 - optional stock check # SKIP feature disabled",
    "not ok 3 - planned stock check # TODO later",
    "ok 4 - passing TODO # TODO still pending",
    `ok 5 - ${unrelatedCase}`,
  ], { pass: 1, fail: 1, skipped: 1, todo: 2 });
  assert.deepEqual(runner.tapCases(output), [
    { name: stockCase, status: "failed", failure: null },
    { name: "optional stock check", status: "skipped", failure: null },
    { name: "planned stock check", status: "todo", failure: null },
    { name: "passing TODO", status: "todo", failure: null },
    { name: unrelatedCase, status: "passed", failure: null },
  ]);
});

test("119: pytest parses short-summary identities and records a source-location skip", () => {
  const output = [
    "=========================== short test summary info ============================",
    "PASSED tests/test_stock.py::test_stock[2-3]",
    "SKIPPED [1] tests/test_stock.py:8: feature disabled",
    "FAILED tests/test_stock.py::test_stock[3-4] - assert -7 == 7",
    "1 failed, 1 passed, 1 skipped in 0.02s",
    "",
  ].join("\n");
  const cases = runner.pytestCases(output);
  assert.deepEqual(cases.filter((item) => item.status !== "skipped"), [
    { name: "tests/test_stock.py::test_stock[2-3]", status: "passed", failure: null },
    { name: "tests/test_stock.py::test_stock[3-4]", status: "failed", failure: { message: "assert -7 == 7", kind: "assertion" } },
  ]);
  assert.equal(cases.filter((item) => item.status === "skipped").length, 1);
});

test("119: a skipped-only pytest run reports no executed assertion and retains the count", () => {
  const ignored = "SKIPPED [1] tests/test_stock.py:8: feature disabled\n1 skipped in 0.02s\n";
  const verdict = runner.TEST_RECIPES.pytest.verdict(ignored, 0);
  assert.equal(verdict.outcome, "error");
  assert.equal(verdict.tests.total, 1);
  assert.equal(verdict.tests.pass, 0);
  assert.equal(verdict.tests.skipped, 1);
  assert.match(verdict.reason, /no test executed an assertion.*1 skipped, 0 TODO/i);
});
