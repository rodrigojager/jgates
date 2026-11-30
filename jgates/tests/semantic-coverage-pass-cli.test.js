import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";

// The coverage pass of the security audit on the agent-CLI path (the backends that start Claude Code or Codex, one
// process per context). There the host observes no read: a file counts as read only when a validated artifact names
// it (`coverage.basis` is "agent-cli-validated-claims"), so the pass depends on what the CLI declares in `examined`.
// Whole runs through the real phase pipeline with a stub CLI on disk (tests/v2/fixtures/cloudflare/fake-audit-cli.mjs)
// that opens the files of the staged folder and answers as the fake auditor does: a pass that declares what it read
// ends the audit complete; one that read and did not declare ends the pass as no-progress and the audit incomplete,
// naming the files; one that declares part is followed by a context that is given only the rest; an answer followed
// by stray closing characters is read; a file declared by its absolute path in the staged folder (the form a CLI
// whose read tool takes absolute paths writes) counts as read. No test starts a real CLI or spends model tokens.

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..");
const CLOUDFLARE = path.join(ROOT, "tests", "v2", "fixtures", "cloudflare");
const FAKE_CLI = path.join(CLOUDFLARE, "fake-audit-cli.mjs");
const { FIXTURES, load, readEvents, readJson, setupWorkspace } = await import(pathToFileURL(path.join(CLOUDFLARE, "auditor.mjs")).href);
const cf = (await load("core/semantic-modules/index.js")).securityAudit;
const { buildSemanticPlan, executeSemanticRun } = await load("core/semantic/index.js");
const { RESUME_STATE } = await load("core/semantic-executor/index.js");
const { setLocale, getLocale } = await load("i18n/index.js");

// The clean fixture's code with the files a real project has around it (the same set as semantic-cloudflare.test.js).
const AROUND = {
  "requirements.txt": "flask==3.0.3\n",
  "pyproject.toml": '[project]\nname = "sample"\nversion = "0.1.0"\n',
  "pkg/version.py": '"""The version of the package."""\n\n__version__ = "0.1.0"\n',
  "pkg/__init__.py": '"""Package marker: nothing runs here."""\n',
  "README.md": "# Sample\n\nHow to run it.\n",
  ".gitignore": "*.log\n",
  "cspell.json": '{ "version": "0.2", "words": ["jgates"] }\n',
};
// What the first four stages claim through their artifacts: reconnaissance cites the handler and the helper, the
// hunter reviews the same two. Every other file of the focus is unread when the pass starts, whatever the CLI opened.
const CLAIMED = ["src/db.js", "src/routes.js"];
const UNREAD = ["jgates.yml", "pkg/version.py", "pyproject.toml", "requirements.txt", "src/driver.js"];
const OUTSIDE = [".gitignore", "README.md", "cspell.json", "pkg/__init__.py"];
const STAGED = [...CLAIMED, ...UNREAD, ...OUTSIDE].sort();
const CLI = { claude: "claude-code", codex: "codex-cli" };
const NOT_DECLARED = "the coverage pass asked a context to read it and no artifact declared it as read";

const gapsOf = (investigation, code) => investigation.coverage.gaps.filter((g) => g.code === code).map((g) => g.path).sort();
const stageOf = (investigation, id) => investigation.stages.find((s) => s.id === id);
const sorted = (items) => [...items].sort();

/** One security audit through the agent-CLI backend, with the stub as the CLI; `contexts` is what each process did. */
async function runCliAudit(ws, { cli = "claude", pass = "declare" } = {}) {
  const record = path.join(ws.root, "cli-contexts.jsonl");
  const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, scope: null, rigor: "standard", budget: null, purpose: "security" });
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
  assert.deepEqual(plan.methods.map((m) => m.id), ["security-audit"]);
  const result = await executeSemanticRun({
    workspacePath: ws.dir,
    home: ws.home,
    env: ws.env,
    version: "0.0.0-test",
    plan,
    cancelPollMs: 50,
    investigation: { agentCli: { command: process.execPath, prefixArgs: [FAKE_CLI, `--fake-cli=${cli}`, `--fake-pass=${pass}`, `--fake-record=${record}`] } },
  });
  const outcome = result.semanticRun.outcome;
  const contexts = fs.existsSync(record) ? fs.readFileSync(record, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  const processes = readEvents(result.runDir).filter((e) => e.type === "process-finished").map((e) => [e.data.context, e.data.exitCode]);
  return { result, outcome, investigation: outcome.investigation, contexts, processes, passContexts: contexts.filter((c) => c.stage === "coverage-pass"), json: (name) => readJson(path.join(result.runDir, "evidence", "security-audit", name)) };
}

const workspace = (prefix, cli) => setupWorkspace(prefix, { ...FIXTURES.clean, ...AROUND }, { provider: CLI[cli] });

test("agent CLI, coverage pass: the files the first stages did not claim are declared by the pass, and the audit ends complete", async () => {
  const ws = workspace("cf-cli-pass", "claude");
  try {
    const { result, outcome, investigation, contexts, processes, passContexts, json } = await runCliAudit(ws);
    assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
    assert.equal(investigation.backend.kind, "agent-cli");
    assert.equal(investigation.coverage.basis, "agent-cli-validated-claims");
    // One process per context, each in the staged copy of the readable scope (the files outside the focus included).
    assert.deepEqual(processes, [["version", 0], ["reconnaissance", 0], ["coverage-planning", 0], ["hunting", 0], ["coverage-critic", 0], ["coverage-pass:1", 0]]);
    assert.deepEqual(contexts.map((c) => c.stage), ["reconnaissance", "coverage-planning", "hunting", "coverage-critic", "coverage-pass"]);
    for (const c of contexts) assert.deepEqual(c.files, STAGED, c.stage);
    // Reconnaissance opened every file and lists them all as the paths of a subsystem, but on this path a file counts
    // only where an artifact cites it as evidence (a line reference of reconnaissance, a reviewed path of the
    // hunter): the pass is asked to read the files of the focus nobody cited, never the cited ones and never the ones
    // outside the focus.
    assert.deepEqual(contexts[0].opened, STAGED);
    assert.deepEqual(sorted(JSON.parse(contexts[0].answer).subsystems.flatMap((s) => s.paths)), STAGED);
    assert.equal(passContexts.length, 1);
    assert.deepEqual(sorted(passContexts[0].asked), UNREAD);
    assert.deepEqual(passContexts[0].opened, UNREAD);
    assert.deepEqual(sorted(JSON.parse(passContexts[0].answer).examined.map((e) => e.path)), UNREAD);
    const pass = stageOf(investigation, "coverage-pass");
    assert.equal(pass.state, "completed");
    assert.deepEqual(pass.contexts.map((c) => [c.label, c.status, c.turns, c.artifact.valid, c.artifact.problems]), [["coverage-pass:1", "answered", 1, true, []]]);
    // What the pass did and what the run read are in the record.
    assert.deepEqual({ ...investigation.coverage.pass, read: sorted(investigation.coverage.pass.read) }, { stage: "coverage-pass", contexts: 1, read: UNREAD, stopped: null });
    assert.deepEqual(sorted(outcome.context.paths), sorted([...CLAIMED, ...UNREAD]));
    assert.deepEqual([investigation.coverage.subjects, investigation.coverage.examined, investigation.coverage.read], [STAGED.length, CLAIMED.length + UNREAD.length, CLAIMED.length + UNREAD.length]);
    assert.deepEqual(gapsOf(investigation, "NOT_EXAMINED"), []);
    assert.deepEqual(gapsOf(investigation, "OUT_OF_METHOD_FOCUS"), OUTSIDE);
    for (const g of investigation.coverage.gaps.filter((x) => x.code === "OUT_OF_METHOD_FOCUS")) assert.equal(g.reason, `outside what this method examines (${cf.SECURITY_AUDIT_FOCUS})`);
    assert.equal(investigation.complete, true, JSON.stringify(investigation.incomplete));
    assert.equal(result.decision, "passed");
    assert.equal(outcome.conclusion.status, "APPROVED");
    assert.deepEqual([investigation.usage.calls, investigation.usage.tokens.reported, investigation.budget.exhausted], [5, true, null]);
    const meta = json("run-metadata.json");
    assert.equal(meta.run_status, "complete", JSON.stringify(meta.incomplete_reason));
    assert.deepEqual({ ...meta.coverage_pass, files_read: sorted(meta.coverage_pass.files_read) }, { state: "completed", contexts: 1, files_read: UNREAD });
    assert.deepEqual(meta.subjects_not_read, []);
    // A run that resumes this one restores the claims (this path has no host-observed reads to restore).
    const state = readJson(path.join(result.runDir, RESUME_STATE));
    assert.ok(state.completedStages.includes("coverage-pass"));
    assert.deepEqual(state.claimed, sorted([...CLAIMED, ...UNREAD]));
    assert.deepEqual(state.coveragePass, investigation.coverage.pass);
    // The result and every event of the run (the new stage's included) follow their schemas.
    const ajv = () => new Ajv2020({ strict: false, allErrors: true });
    const validResult = ajv().compile(readJson(path.join(here, "..", "schemas", "result", "result.schema.json")));
    assert.equal(validResult(readJson(path.join(result.runDir, "result.json"))), true, JSON.stringify(validResult.errors));
    const validEvent = ajv().compile(readJson(path.join(here, "..", "schemas", "events", "event.schema.json")));
    for (const e of readEvents(result.runDir)) assert.equal(validEvent(e), true, `${JSON.stringify(e)} ${JSON.stringify(validEvent.errors)}`);
    assert.equal(fs.existsSync(path.join(result.runDir, "work", "scope")), false, "the staged folder is removed");
  } finally {
    ws.cleanup();
  }
});

test("agent CLI, coverage pass: a context that read the files and did not declare them ends the pass as no-progress; the audit stays incomplete and names them", async () => {
  const ws = workspace("cf-cli-pass-silent", "claude");
  const before = getLocale();
  setLocale("en");
  try {
    const { result, outcome, investigation, processes, passContexts, json } = await runCliAudit(ws, { pass: "silent" });
    // The CLI opened every file it was asked to read; its artifact is valid and names none of them.
    assert.equal(passContexts.length, 1, "one context: the pass does not ask again");
    assert.deepEqual(sorted(passContexts[0].asked), UNREAD);
    assert.deepEqual(passContexts[0].opened, UNREAD);
    assert.deepEqual(JSON.parse(passContexts[0].answer).examined, []);
    assert.deepEqual(processes.map(([context]) => context), ["version", "reconnaissance", "coverage-planning", "hunting", "coverage-critic", "coverage-pass:1"]);
    const pass = stageOf(investigation, "coverage-pass");
    assert.equal(pass.state, "completed");
    assert.deepEqual(pass.contexts.map((c) => [c.label, c.status, c.artifact.valid]), [["coverage-pass:1", "answered", true]]);
    // The host has only the artifact to go by: nothing was declared, so nothing counts and the pass stops.
    assert.deepEqual(investigation.coverage.pass, { stage: "coverage-pass", contexts: 1, read: [], stopped: "no-progress" });
    assert.equal(investigation.budget.exhausted, null, "the budget did not stop it");
    assert.ok(investigation.usage.calls < investigation.budget.limits.maxCalls);
    assert.equal(outcome.state, "completed");
    assert.equal(investigation.complete, false);
    assert.equal(result.decision, "incomplete");
    assert.equal(result.complete, false);
    assert.equal(outcome.conclusion.status, "INCOMPLETE");
    // The reason names the files, for the person and in the record.
    assert.equal(outcome.reason, `The review finished, but no artifact declared 5 files of the scope as read (${UNREAD.join(", ")}), so it is not complete.`);
    assert.equal(investigation.incomplete, `5 subject(s) to examine were not declared as read by any artifact (${UNREAD.join(", ")})`);
    assert.deepEqual(gapsOf(investigation, "NOT_EXAMINED"), UNREAD);
    for (const g of investigation.coverage.gaps.filter((x) => x.code === "NOT_EXAMINED")) assert.equal(g.reason, NOT_DECLARED, g.path);
    assert.deepEqual(gapsOf(investigation, "OUT_OF_METHOD_FOCUS"), OUTSIDE);
    assert.deepEqual(sorted(outcome.context.paths), CLAIMED);
    const meta = json("run-metadata.json");
    assert.deepEqual([meta.run_status, meta.incomplete_reason], ["incomplete", "subjects_not_read"]);
    assert.deepEqual(sorted(meta.subjects_not_read), UNREAD);
    assert.deepEqual(meta.coverage_pass, { state: "completed", contexts: 1, files_read: [] });
  } finally {
    setLocale(before);
    ws.cleanup();
  }
});

test("agent CLI, coverage pass: a context that declares part of what it read is followed by one that is given only the rest", async () => {
  const ws = workspace("cf-cli-pass-partial", "codex");
  try {
    const { result, outcome, investigation, processes, passContexts } = await runCliAudit(ws, { cli: "codex", pass: "partial" });
    assert.equal(investigation.backend.provider, "codex-cli");
    assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
    // Each context opened all it was asked and declared two: the next one is asked only what no artifact named yet.
    assert.deepEqual(passContexts.map((c) => sorted(c.asked)), [UNREAD, UNREAD.slice(2), UNREAD.slice(4)]);
    for (const c of passContexts) assert.deepEqual(c.opened, sorted(c.asked));
    assert.deepEqual(processes.slice(5), [["coverage-pass:1", 0], ["coverage-pass:2", 0], ["coverage-pass:3", 0]]);
    assert.deepEqual(stageOf(investigation, "coverage-pass").contexts.map((c) => [c.label, c.artifact.valid]), [["coverage-pass:1", true], ["coverage-pass:2", true], ["coverage-pass:3", true]]);
    assert.deepEqual({ ...investigation.coverage.pass, read: sorted(investigation.coverage.pass.read) }, { stage: "coverage-pass", contexts: 3, read: UNREAD, stopped: null });
    assert.deepEqual(gapsOf(investigation, "NOT_EXAMINED"), []);
    assert.equal(investigation.complete, true, JSON.stringify(investigation.incomplete));
    assert.equal(result.decision, "passed");
    // Codex prints no usage: the calls are counted and the tokens are disclosed as estimates.
    assert.deepEqual([investigation.usage.calls, investigation.usage.tokens.reported], [7, false]);
  } finally {
    ws.cleanup();
  }
});

// A file the CLI names by its absolute path in the staged folder is the same file (the backend reads such a path as
// scope-relative): it counts as read. This was refused once as "this context never read it" (D1 of
// reports/coverage-pass-cli.md).
test("agent CLI, coverage pass: a file declared by its absolute path in the staged folder counts as read", async () => {
  const ws = workspace("cf-cli-pass-absolute", "claude");
  try {
    const { result, outcome, investigation, passContexts } = await runCliAudit(ws, { pass: "absolute" });
    assert.equal(passContexts.length, 1);
    for (const e of JSON.parse(passContexts[0].answer).examined) assert.equal(path.isAbsolute(e.path), true, e.path);
    const [context] = stageOf(investigation, "coverage-pass").contexts;
    assert.deepEqual([context.label, context.artifact.valid, context.artifact.problems], ["coverage-pass:1", true, []]);
    assert.deepEqual({ ...investigation.coverage.pass, read: sorted(investigation.coverage.pass.read) }, { stage: "coverage-pass", contexts: 1, read: UNREAD, stopped: null });
    assert.deepEqual(gapsOf(investigation, "NOT_EXAMINED"), []);
    assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
    assert.equal(investigation.complete, true, JSON.stringify(investigation.incomplete));
    assert.equal(result.decision, "passed");
  } finally {
    ws.cleanup();
  }
});

// The same slip in the two forms a CLI's final answer reaches the host: inside Claude Code's JSON result, and as
// Codex's plain final message.
for (const cli of ["claude", "codex"]) {
  test(`agent CLI, coverage pass (${CLI[cli]}): an answer that is one JSON object followed by stray closing characters is read, with no repair process`, async () => {
    const ws = workspace(`cf-cli-pass-stray-${cli}`, cli);
    try {
      const { result, outcome, investigation, processes, passContexts } = await runCliAudit(ws, { cli, pass: "stray" });
      assert.equal(investigation.backend.provider, CLI[cli]);
      assert.equal(passContexts.length, 1);
      assert.ok(passContexts[0].answer.endsWith('}"}'), "the answer the CLI printed carries the stray tail");
      assert.throws(() => JSON.parse(passContexts[0].answer), SyntaxError);
      const [context] = stageOf(investigation, "coverage-pass").contexts;
      assert.deepEqual([context.label, context.status, context.artifact.valid, context.artifact.problems], ["coverage-pass:1", "answered", true, []]);
      assert.deepEqual(context.notes, ['the final answer was one complete JSON object followed by 2 stray closing character(s) ("\\"}"); they were dropped and the object was read']);
      // No repair request: the pass is its one process, and nothing more was spent.
      assert.deepEqual(processes.map(([name]) => name), ["version", "reconnaissance", "coverage-planning", "hunting", "coverage-critic", "coverage-pass:1"]);
      assert.equal(fs.readdirSync(path.join(result.runDir, "logs", "agent-cli")).some((f) => f.includes("repair")), false);
      assert.equal(investigation.usage.calls, 5);
      // The object counts like any other: its declared files are read and the audit is complete.
      assert.deepEqual({ ...investigation.coverage.pass, read: sorted(investigation.coverage.pass.read) }, { stage: "coverage-pass", contexts: 1, read: UNREAD, stopped: null });
      assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
      assert.equal(investigation.complete, true, JSON.stringify(investigation.incomplete));
      assert.equal(result.decision, "passed");
    } finally {
      ws.cleanup();
    }
  });
}
