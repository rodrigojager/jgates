import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// How the coverage pass of the security audit is told to read its files, on each backend. The pass's task is shared
// (read every listed file, judge it, declare honestly what was read); how to read depends on the backend: the provider
// tool loop offers the host's read_file, while an agent CLI process has only its own tools in the staged copy of the
// scope. Codex reads with its shell inside its read-only sandbox, so a prompt that requires read_file or forbids
// every command leaves it unable to read (it then answers, with exit code 0 and a valid artifact, that it read
// nothing, and the audit stays incomplete). Every run goes through the real prompt assembly and phase pipeline: the
// agent-CLI runs with the stub CLI on disk (tests/v2/fixtures/cloudflare/fake-audit-cli.mjs), the provider run with the
// fake auditor as the mock provider. No test starts a real CLI or spends model tokens.

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..");
const CLOUDFLARE = path.join(ROOT, "tests", "v2", "fixtures", "cloudflare");
const FAKE_CLI = path.join(CLOUDFLARE, "fake-audit-cli.mjs");
const { FIXTURES, fakeAuditor, listed, load, runAudit, setupWorkspace } = await import(pathToFileURL(path.join(CLOUDFLARE, "auditor.mjs")).href);
const cf = (await load("core/semantic-modules/index.js")).securityAudit;
const { buildSemanticPlan, executeSemanticRun } = await load("core/semantic/index.js");

// The clean fixture: the first stages claim the handler and the helper, so the pass is given the two other files.
const CLAIMED = ["src/db.js", "src/routes.js"];
const UNREAD = ["jgates.yml", "src/driver.js"];
const CLI = { claude: "claude-code", codex: "codex-cli" };
const sorted = (items) => [...items].sort();
const gapsOf = (investigation, code) => investigation.coverage.gaps.filter((g) => g.code === code).map((g) => g.path).sort();
const stageOf = (investigation, id) => investigation.stages.find((s) => s.id === id);

async function runCliAudit(ws, { cli, pass }) {
  const record = path.join(ws.root, "cli-contexts.jsonl");
  const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, scope: null, rigor: "standard", budget: null, purpose: "security" });
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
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
  const contexts = fs.readFileSync(record, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { result, outcome, investigation: outcome.investigation, contexts, passContexts: contexts.filter((c) => c.stage === "coverage-pass") };
}

/** What the coverage pass's prompt must say on every agent CLI: the shared task, and nothing that needs a host tool. */
function assertSharedTask(prompt) {
  assert.match(prompt, /Read every listed file\./);
  assert.match(prompt, /In examined, list only files you really read/);
  assert.doesNotMatch(prompt, /\(read_file\)/, "the host's read_file is not given as the way to read");
  assert.doesNotMatch(prompt, /\brun nothing\b/i, "no blanket ban that also forbids reading commands");
  assert.match(prompt, /not registered in this session/);
}

test("coverage pass on Codex CLI: a shell-only agent may read the two unread files, opens them, declares them, and the audit ends complete", async () => {
  const ws = setupWorkspace("cf-pass-codex-read", { ...FIXTURES.clean }, { provider: CLI.codex });
  try {
    const { result, outcome, investigation, passContexts } = await runCliAudit(ws, { cli: "codex", pass: "literal" });
    assert.equal(investigation.backend.provider, "codex-cli");
    assert.equal(passContexts.length, 1);
    const [pass] = passContexts;
    assert.deepEqual(sorted(pass.asked), UNREAD);
    // The agent followed the prompt it received: it opened both files and declared them.
    assert.deepEqual(pass.opened, UNREAD, `the agent answered: ${pass.answer}`);
    assert.deepEqual(sorted(JSON.parse(pass.answer).examined.map((e) => e.path)), UNREAD);
    assert.deepEqual({ ...investigation.coverage.pass, read: sorted(investigation.coverage.pass.read) }, { stage: "coverage-pass", contexts: 1, read: UNREAD, stopped: null });
    assert.deepEqual(gapsOf(investigation, "NOT_EXAMINED"), []);
    assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
    assert.equal(investigation.complete, true, JSON.stringify(investigation.incomplete));
    assert.equal(result.decision, "passed");
    assert.deepEqual(sorted(outcome.context.paths), sorted([...CLAIMED, ...UNREAD]));
    // What the agent received: reading through the shell is allowed for reading only; everything else stays forbidden.
    assertSharedTask(pass.prompt);
    assert.match(pass.prompt, /commands whose only purpose is to read the files of this folder or to list or search paths inside it are allowed/);
    assert.match(pass.prompt, /Never run, build or test the project's code, install dependencies, create, modify or delete any file, or access the network/);
    // The restricted invocation is unchanged: Codex runs in its read-only sandbox, in the staged folder.
    assert.ok(pass.argv.join(" ").includes("exec --sandbox read-only --skip-git-repo-check --cd"), pass.argv.join(" "));
  } finally {
    ws.cleanup();
  }
});

test("coverage pass on Claude Code: the prompt names its read-only tools and grants no shell", async () => {
  const ws = setupWorkspace("cf-pass-claude-read", { ...FIXTURES.clean }, { provider: CLI.claude });
  try {
    const { investigation, passContexts } = await runCliAudit(ws, { cli: "claude", pass: "declare" });
    const [pass] = passContexts;
    assertSharedTask(pass.prompt);
    assert.match(pass.prompt, /Your tools are read-only \(Read, Grep, Glob\)/);
    assert.match(pass.prompt, /You have no shell/);
    assert.doesNotMatch(pass.prompt, /commands whose only purpose/, "the Codex read-command permission is not given to Claude Code");
    const argv = pass.argv.join(" ");
    assert.ok(argv.includes("--tools Read,Grep,Glob") && argv.includes("--disallowedTools Bash,"), argv);
    assert.equal(investigation.complete, true, JSON.stringify(investigation.incomplete));
  } finally {
    ws.cleanup();
  }
});

test("coverage pass on the provider tool loop: the agent is told to use read_file, is offered it, and its read_file calls count", async () => {
  const ws = setupWorkspace("cf-pass-provider-read", { ...FIXTURES.clean });
  try {
    const requests = [];
    // Reconnaissance reads only the files the hunter reads, so the host has observed no read of the two others.
    const { result, outcome, investigation } = await runAudit(ws, { script: fakeAuditor({ coverageId: cf.coverageId, reconReads: CLAIMED, requests }) });
    const pass = requests.filter((r) => r.contextLabel.startsWith("coverage-pass"));
    assert.ok(pass.length >= 2, "the pass read with tools, then answered");
    assert.match(pass[0].system, /Read every listed file\./);
    assert.match(pass[0].system, /read a file with read_file/);
    assert.doesNotMatch(pass[0].system, /not registered in this session|commands whose only purpose/);
    assert.ok(pass[0].tools.includes("read_file"), JSON.stringify(pass[0].tools));
    assert.deepEqual(sorted(listed(pass[0].messages[0].text, "Files to read")), UNREAD);
    const calls = pass[1].messages.filter((m) => m.role === "assistant").flatMap((m) => m.toolCalls);
    assert.deepEqual(sorted(calls.map((c) => `${c.name} ${c.arguments.path}`)), UNREAD.map((p) => `read_file ${p}`));
    const results = pass[1].messages.filter((m) => m.role === "tool").flatMap((m) => m.results);
    assert.ok(results.every((r) => !r.isError && r.content.startsWith("<repository-file")), JSON.stringify(results));
    assert.deepEqual({ ...investigation.coverage.pass, read: sorted(investigation.coverage.pass.read) }, { stage: "coverage-pass", contexts: 1, read: UNREAD, stopped: null });
    assert.equal(investigation.complete, true, JSON.stringify(investigation.incomplete));
    assert.equal(outcome.state, "completed");
    assert.equal(result.decision, "passed");
  } finally {
    ws.cleanup();
  }
});

test("coverage pass on Codex CLI: a file still not declared as read keeps the audit incomplete, although every process exited 0 with a valid artifact", async () => {
  const ws = setupWorkspace("cf-pass-codex-gap", { ...FIXTURES.clean }, { provider: CLI.codex });
  try {
    const { result, outcome, investigation, passContexts } = await runCliAudit(ws, { cli: "codex", pass: "skip-last" });
    const last = UNREAD.at(-1);
    // The first context declares one file and reports the other unread; the next is asked only that one and declares nothing.
    assert.deepEqual(passContexts.map((c) => sorted(c.asked)), [UNREAD, [last]]);
    const contexts = stageOf(investigation, "coverage-pass").contexts;
    assert.deepEqual(contexts.map((c) => [c.label, c.status, c.artifact.valid]), [["coverage-pass:1", "answered", true], ["coverage-pass:2", "answered", true]]);
    assert.deepEqual(investigation.coverage.pass, { stage: "coverage-pass", contexts: 2, read: [UNREAD[0]], stopped: "no-progress" });
    assert.deepEqual(gapsOf(investigation, "NOT_EXAMINED"), [last]);
    assert.equal(outcome.state, "completed");
    assert.equal(investigation.complete, false);
    assert.equal(result.decision, "incomplete");
    assert.equal(outcome.conclusion.status, "INCOMPLETE");
  } finally {
    ws.cleanup();
  }
});
