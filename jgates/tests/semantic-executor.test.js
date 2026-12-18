import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";

// The bounded investigation executor (core/semantic-executor) and the tool calling of the semantic-gate package: the
// budget and its validation reserve, the host tools inside the scope guard (sensitive files, settings, masking,
// untrusted-data envelope, unknown tools), artifact validation, the provider tool loop over real HTTP formats
// (Anthropic Messages and OpenAI-compatible chat against a local fake server), the agent CLI wrapper (restricted
// arguments, staged scope, claims only from the validated artifact, real usage) and invalid or unsupported cases.
// Every model is scripted or a local fake: no test spends model tokens.

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..");
const fixtures = await import(pathToFileURL(path.join(ROOT, "tests", "v2", "fixtures", "semantic-executor", "helpers.mjs")).href);
const { load, loadGate, recordingScript, runInvestigation, setupWorkspace, usage, readJson, FIXTURES } = fixtures;
const FAKE_CLI = path.join(FIXTURES, "fake-agent-cli.mjs");

const exec = await load("core/semantic-executor/index.js");
const scopeLib = await load("core/semantic-scope/index.js");

test("budget: the validation reserve is set aside before exploration; validation may spend it; estimates are disclosed", () => {
  const limits = exec.budgetLimits({ rigor: "standard", maxCalls: 10, maxTokens: 1000, maxSeconds: null, callTimeoutSeconds: 30 });
  assert.deepEqual(limits, { maxCalls: 10, maxTokens: 1000, maxSeconds: 300 });
  const reserve = exec.reserveFor(limits, "standard", true);
  assert.deepEqual(reserve, { calls: 4, tokens: 340, seconds: 102 });
  assert.deepEqual(exec.reserveFor(limits, "deep", false), { calls: 0, tokens: 0, seconds: 0 });
  assert.equal(exec.reserveFor({ maxCalls: 2, maxTokens: null, maxSeconds: 10 }, "quick", true).calls, 1, "at least one call is reserved");
  const meter = new exec.BudgetMeter(limits, reserve);
  for (let i = 0; i < 5; i++) assert.equal(meter.check("explore").ok, true);
  const last = meter.check("explore");
  meter.record("hunt", { inputTokens: 100, outputTokens: 10, reported: true });
  for (let i = 0; i < 4; i++) meter.record("hunt", { inputTokens: 10, outputTokens: 1, reported: true });
  assert.equal(last.ok && last.finalCall, false);
  meter.record("hunt", { inputTokens: 10, outputTokens: 1, reported: false });
  const explore = meter.check("explore");
  assert.equal(explore.ok, false);
  assert.equal(explore.dimension, "calls");
  const validate = meter.check("validate");
  assert.equal(validate.ok, true, "validation spends the reserve");
  const snap = meter.snapshot();
  assert.equal(snap.calls, 6);
  assert.equal(snap.tokens.reported, false, "one call had no usage report: the total is not presented as real");
  assert.equal(snap.tokens.estimatedCalls, 1);
  meter.record("validate", { inputTokens: 900, outputTokens: 0, reported: true });
  const spent = meter.check("validate");
  assert.equal(spent.ok, false);
  assert.equal(spent.dimension, "tokens");
});

test("host tools: reads go through the scope guard, sensitive and excluded files are refused, text is masked and wrapped as data", () => {
  const ws = setupWorkspace("jg-exec-tools", {
    "src/app.js": 'const admin = "ops@example.com";\nexports.x = 1;\n',
    "src/b.js": "exports.y = 2; // needle\n",
    ".env": "TOKEN=abc\n",
    "vendor/lib.js": "exports.z = 3; // needle\n",
  });
  try {
    const resolution = scopeLib.resolveSemanticScope({ workspacePath: ws.dir, request: { mode: "selected", subjects: [{ kind: "path", value: "src" }, { kind: "path", value: ".env" }, { kind: "path", value: "vendor" }] }, home: ws.home, env: ws.env, methods: ["general-review"] });
    const guard = scopeLib.createScopeGuard({ workspacePath: ws.dir, resolution, env: ws.env });
    const candidates = [];
    const tools = new exec.HostTools({
      guard,
      masking: { entities: { email: true }, patterns: [] },
      counts: {},
      excludes: ["vendor/**"],
      include: [],
      recommended: [],
      policy: { context: "strict", maxFiles: 25, maxBytes: 1000 },
      onCandidate: (input) => (candidates.push(input), { id: `C${candidates.length}` }),
    });
    const ctx = { stage: "hunt", label: "hunt", seen: new Set(), refused: [] };
    const run = (name, args) => tools.execute({ id: "1", name, arguments: args }, ctx);
    const read = run("read_file", { path: "src/app.js" });
    assert.equal(read.isError, false);
    assert.match(read.content, /^<repository-file path="src\/app\.js" lines="1-2" of="2" trust="untrusted-data">/);
    assert.equal(read.content.includes("ops@example.com"), false, "the e-mail is masked before it leaves");
    assert.match(run("read_file", { path: ".env" }).content, /^REFUSED \(SENSITIVE_FILE\)/);
    assert.match(run("read_file", { path: "vendor/lib.js" }).content, /^REFUSED \(EXCLUDED_BY_SETTINGS\)/);
    assert.match(run("read_file", { path: "../outside.txt" }).content, /^REFUSED \(PATH_ESCAPE\)/);
    assert.match(run("read_file", { path: "jgates.yml" }).content, /^REFUSED \(OUTSIDE_SCOPE\)/);
    assert.match(run("request_context", { path: "jgates.yml", reason: "curious" }).content, /^REFUSED \(OUTSIDE_SCOPE\)/);
    assert.match(run("shell", { command: "cat /etc/passwd" }).content, /^REFUSED \(UNKNOWN_TOOL\)/);
    const search = run("search_files", { query: "needle" });
    assert.match(search.content, /src\/b\.js:1:/);
    assert.equal(search.content.includes("vendor/lib.js"), false, "a search never reaches an excluded file");
    const listing = run("list_files", {});
    assert.equal(listing.content.includes(".env"), false);
    assert.match(run("report_candidate", { title: "t", path: "src/unread.js", severity: "nit", category: "x", rationale: "r" }).content, /^ERROR/);
    assert.match(run("report_candidate", { title: "t", path: "src/app.js", line: 1, severity: "major", category: "x", rationale: "r" }).content, /severity must be one of/);
    assert.match(run("report_candidate", { title: "Hard-coded address", path: "src/app.js", line: 1, severity: "nit", category: "privacy", rationale: "r" }).content, /^RECORDED: candidate C1/);
    assert.deepEqual([...ctx.seen].sort(), ["src/app.js", "src/b.js"]);
    assert.deepEqual(tools.refusals().map((r) => [r.code, r.violation]), [
      ["SENSITIVE_FILE", true],
      ["EXCLUDED_BY_SETTINGS", true],
      ["PATH_ESCAPE", true],
      ["OUTSIDE_SCOPE", true],
      ["OUTSIDE_SCOPE", true],
      ["UNKNOWN_TOOL", true],
    ]);
  } finally {
    ws.cleanup();
  }
});

test("artifacts: only a valid JSON artifact counts; evidence must have been read in the context", () => {
  const candidate = { id: "C1", path: "src/app.js" };
  const ctx = { seen: new Set(["src/app.js"]), candidate, readable: () => true, lines: () => 10 };
  assert.equal(exec.parseArtifactText("").code, "empty-output");
  assert.equal(exec.parseArtifactText("all good").code, "malformed-output");
  assert.equal(exec.parseArtifactText("[1]").code, "not-an-object");
  assert.deepEqual(exec.parseArtifactText('```json\n{"a":1}\n```').value, { a: 1 });
  assert.equal("droppedTail" in exec.parseArtifactText('{"a":1}'), false, "a clean answer drops nothing");
  const verdict = exec.validateArtifact({ kind: "verdict" }, { candidateId: "C1", confirmation: "confirmed", reason: "r", evidence: [{ path: "src/other.js", line: 2 }] }, ctx);
  assert.equal(verdict.ok, false);
  assert.ok(verdict.problems.some((p) => /never read/.test(p)));
  assert.equal(exec.validateArtifact({ kind: "verdict" }, { candidateId: "C1", confirmation: "rejected", reason: "r", evidence: [] }, ctx).ok, false);
  assert.equal(exec.validateArtifact({ kind: "verdict" }, { candidateId: "C1", confirmation: "confirmed", reason: "r", evidence: [{ path: "src/app.js", line: 11 }] }, ctx).ok, false, "a line beyond the file");
  assert.equal(exec.validateArtifact({ kind: "verdict" }, { candidateId: "C2", confirmation: "needs-validation", reason: "r", evidence: [] }, ctx).ok, false, "another candidate's verdict");
  assert.equal(exec.validateArtifact({ kind: "verdict" }, { candidateId: "C1", confirmation: "needs-validation", reason: "r" }, ctx).ok, true);
  const exploration = exec.validateArtifact({ kind: "exploration" }, { summary: "s", examined: ["src/app.js", "src/never.js"], policy: { context: "unrestricted" } }, { ...ctx, candidate: null });
  assert.equal(exploration.ok, true);
  assert.deepEqual(exploration.value.examined, ["src/app.js"]);
  assert.equal("policy" in exploration.value, false, "fields outside the contract are never taken");
});

// The two answers of a real ASVS review (sem_20261127T091807Z_0dea332c, requirement-validation:C2, Codex CLI): the
// first ends with `"}` after its object, and the answer to the repair request with `]}`. Copied from the run's logs.
const REAL_VERDICT =
  '{"candidateId":"C2","confirmation":"needs-validation","reason":"The source confirms that HELLO_GREETING is returned without validation and passed from the CLI to greeting logic. The domain tests confirm that the domain does not read the environment directly, but this does not establish that the application enforces input validation at a trusted service layer. This source review is only a lead for human validation.","evidence":[{"path":"hello/infrastructure/config.py","line":6,"note":"greeting_override reads HELLO_GREETING and returns its supplied non-empty value without validation."},{"path":"hello/cli.py","line":28,"note":"The CLI passes the override into greet."},{"path":"tests/test_greeting.py","line":42,"note":"The test states that the domain does not read HELLO_GREETING; it does not show validation at a trusted service layer."}]}';
const REAL_FIRST_ANSWER = `${REAL_VERDICT}"}\n`;
const REAL_REPAIR_ANSWER = `${REAL_VERDICT}]}\n`;

test("artifacts: one complete object followed only by stray closing characters is read; anything else after or before it is refused", () => {
  const expected = JSON.parse(REAL_VERDICT);
  // The two real answers: the object is read and the tail is reported, so the evidence can say what was dropped.
  const first = exec.parseArtifactText(REAL_FIRST_ANSWER);
  assert.deepEqual(first.value, expected);
  assert.equal(first.droppedTail, '"}');
  const repair = exec.parseArtifactText(REAL_REPAIR_ANSWER);
  assert.deepEqual(repair.value, expected);
  assert.equal(repair.droppedTail, "]}");
  // What validates is the object, like any other answer.
  const seen = new Set(["hello/infrastructure/config.py", "hello/cli.py", "tests/test_greeting.py"]);
  const check = exec.validateArtifact({ kind: "verdict" }, first.value, { seen, candidate: { id: "C2", path: "hello/cli.py" }, readable: () => true, lines: () => 100 });
  assert.equal(check.ok, true, JSON.stringify(check.problems));
  assert.equal(exec.validateArtifact({ kind: "verdict" }, first.value, { seen, candidate: { id: "C1", path: "hello/cli.py" }, readable: () => true, lines: () => 100 }).ok, false, "the content is checked as before");
  // The tolerated tail: closing punctuation and whitespace, at most MAX_STRAY_TAIL characters, also inside a fence.
  assert.equal(exec.MAX_STRAY_TAIL, 8);
  for (const tail of ["}", "]", '"', "'", ")", "```", "}\n}", ' "} ', "}]})`'\"}"]) {
    const r = exec.parseArtifactText(`{"a":{"b":[1,"}"]}}${tail}`);
    assert.deepEqual(r.value, { a: { b: [1, "}"] } }, JSON.stringify(tail));
    assert.equal(r.droppedTail, tail.trimEnd(), JSON.stringify(tail));
  }
  assert.equal(exec.parseArtifactText('```json\n{"a":1}}\n```').droppedTail, "}");
  // A brace, a bracket or an escaped quote inside a string never ends the object.
  assert.deepEqual(exec.parseArtifactText('{"a":"x\\"}]","b":2}"}').value, { a: 'x"}]', b: 2 });
  // Nothing else is tolerated.
  const refused = [
    `${REAL_VERDICT}${REAL_VERDICT}`, // a second object
    `${REAL_VERDICT}\n{"candidateId":"C3"}`,
    `Here is the verdict: ${REAL_VERDICT}`, // text before the object
    `${REAL_VERDICT} I hope this helps.`, // text after the object
    `${REAL_VERDICT}]}]}]}]}]}`, // closing characters, but more than the bound
    `${REAL_VERDICT},`,
    `${REAL_VERDICT}{`,
    REAL_VERDICT.slice(0, -3), // an object that never closes and sent no closing bracket (it may be cut short)
    '{"a":1]}', // brackets that do not match
  ];
  for (const text of refused) assert.equal(exec.parseArtifactText(text).code, "malformed-output", text.slice(-40));
  assert.equal(exec.parseArtifactText('[1]"}').code, "malformed-output", "only an object is looked for");
});

test("artifacts: a repair answer one or two closing brackets short at its end is read with the closers it needed", () => {
  // The shapes of the real answers of the 0.6.0 agent check (general review, Codex evidence-planning and its repair,
  // Claude Code hunting and its repair): every value complete, the last run of closers miscounted.
  const plan = { summary: "s", dimensions: [{ id: "tests", guarantees: [{ key: "g", omitted: [{ class: "c", kind: "not-relevant" }] }] }], behavior: { b: [{ k: 1 }] } };
  const full = JSON.stringify(plan);
  assert.ok(full.endsWith("}]}}"));
  for (const [sent, label] of [["}]}", "one closer missing"], ["}}", "two closers missing"], ["}}}", "an array closer swapped for a brace and one missing"]]) {
    assert.equal(exec.parseArtifactText(full.slice(0, -4) + sent).code, "malformed-output", `${label}: a first answer gets the repair request`);
    const r = exec.parseArtifactText(full.slice(0, -4) + sent, { closeTail: true });
    assert.deepEqual(r.value, plan, label);
    assert.deepEqual(r.closedTail, { sent, used: "}]}}" }, label);
    assert.equal("droppedTail" in r, false, label);
  }
  const fenced = exec.parseArtifactText("```json\n" + full.slice(0, -1) + "\n```", { closeTail: true });
  assert.deepEqual(fenced.value, plan, "inside a fence");
  // A clean answer and the stray-tail slip are unchanged.
  assert.equal("closedTail" in exec.parseArtifactText(full, { closeTail: true }), false);
  assert.equal(exec.parseArtifactText(full + "}", { closeTail: true }).droppedTail, "}");
  // Not rewritten: three closers short, no closer at all, a string left open, a mismatch before the final run, text
  // after the run, an array at the top.
  for (const text of [full.slice(0, -3), full.slice(0, -4), '{"a":"b}}', '{"a":[1}]', `${full.slice(0, -1)} ok`, "[{\"a\":1}"]) {
    assert.equal(exec.parseArtifactText(text, { closeTail: true }).code, "malformed-output", text.slice(-30));
  }
});

test("artifacts: evidence at line 1 of an empty file names the file without a line", () => {
  const seen = new Set(["pkg/__init__.py", "pkg/core.py"]);
  const ctx = { seen, candidate: { id: "C5", path: "pkg/core.py" }, readable: () => true, lines: (p) => (p === "pkg/__init__.py" ? 0 : 10) };
  const verdict = (evidence) => exec.validateArtifact({ kind: "verdict" }, { candidateId: "C5", confirmation: "rejected", reason: "r", evidence }, ctx);
  const ok = verdict([{ path: "pkg/__init__.py", line: 1, note: "the file is empty" }]);
  assert.equal(ok.ok, true, JSON.stringify(ok.problems));
  assert.deepEqual(ok.value.evidence, [{ path: "pkg/__init__.py", note: "the file is empty" }]);
  assert.equal(verdict([{ path: "pkg/__init__.py", line: 2 }]).ok, false, "any other line of an empty file points nowhere");
  assert.equal(verdict([{ path: "pkg/core.py", line: 11 }]).ok, false, "a line past a non-empty file still points nowhere");
});

test("artifacts: an object that repeats a key is refused, compared after its escapes, at any depth up to the bound", () => {
  // JSON.parse alone keeps the last value: the baseline read these answers with half of them silently dropped.
  assert.deepEqual(JSON.parse('{"a":1,"\\u0061":2}'), { a: 2 });
  const escaped = exec.parseArtifactText('{"confirmation":"confirmed","confirm\\u0061tion":"rejected"}');
  assert.equal(escaped.code, "duplicate-key");
  assert.match(escaped.problem, /repeats the key "confirmation"/);
  assert.equal(exec.parseArtifactText('{"a":1,"a":1}').code, "duplicate-key", "also when both values agree");
  assert.equal(exec.parseArtifactText('{"x":{"y":[{"k":1,"k":2}]}}').code, "duplicate-key", "inside an array of a nested object");
  assert.equal(exec.parseArtifactText('```json\n{"a":1,"a":2}\n```').code, "duplicate-key", "inside a fence");
  assert.equal(exec.parseArtifactText('{"a":1,"a":2}"}').code, "duplicate-key", "on the object read after dropping a stray tail");
  // The same key in different objects, a key as a value, and escaped quotes or colons in strings are not repeats.
  for (const ok of ['{"a":{"a":1},"b":[{"a":1},{"a":2}]}', '{"a":"a","b":"a"}', '{"a":"x\\":","b":"\\"a\\":1"}', '{"a" : 1, "b" :2}']) {
    assert.ok("value" in exec.parseArtifactText(ok), ok);
  }
  // The bound: 64 levels of objects are checked, a repeat below them is not looked for.
  const nest = (depth, inner) => `${'{"n":'.repeat(depth - 1)}${inner}${"}".repeat(depth - 1)}`;
  assert.equal(exec.DUPLICATE_KEY_DEPTH, 64);
  assert.equal(exec.duplicateKey(nest(64, '{"k":1,"k":2}')), "k");
  assert.equal(exec.duplicateKey(nest(65, '{"k":1,"k":2}')), null);
  assert.equal(exec.duplicateKey(REAL_VERDICT), null, "the existing fixtures repeat no key");
  assert.ok("value" in exec.parseArtifactText(REAL_FIRST_ANSWER));
});

/** A local fake provider: answers each request with the next scripted body and records what it received. */
async function fakeServer(answers) {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push({ url: req.url, headers: req.headers, body: JSON.parse(body) });
      const next = answers[received.length - 1] ?? answers.at(-1);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(next));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, received, close: () => new Promise((r) => server.close(r)) };
}

test("provider tool turns: Anthropic Messages and OpenAI-compatible formats carry tools, tool results and real usage", async () => {
  const { callProviderTurn, supportsToolCalling } = await loadGate("providers.js");
  const { defaultConfig } = await loadGate("config.js");
  assert.equal(supportsToolCalling("anthropic"), true);
  assert.equal(supportsToolCalling("openrouter"), true);
  assert.equal(supportsToolCalling("no-such-provider"), false);
  assert.equal(supportsToolCalling("no-such-provider", "my-gateway"), true);
  process.env.JG_EXEC_FAKE_KEY = "test-key-not-real";
  const tools = [{ name: "read_file", description: "d", parameters: { type: "object", properties: { path: { type: "string" } } } }];
  const messages = [
    { role: "user", text: "start" },
    { role: "assistant", text: "", toolCalls: [{ id: "t1", name: "read_file", arguments: { path: "a.js" } }] },
    { role: "tool", results: [{ callId: "t1", name: "read_file", content: "<repository-file>", isError: false }] },
  ];
  try {
    const anthropic = await fakeServer([{ content: [{ type: "text", text: "reading" }, { type: "tool_use", id: "tu_2", name: "read_file", input: { path: "b.js" } }], stop_reason: "tool_use", usage: { input_tokens: 120, cache_read_input_tokens: 30, output_tokens: 15 } }]);
    try {
      const r = await callProviderTurn({ system: "sys", messages, tools, toolChoice: "none", config: { ...defaultConfig, provider: "anthropic", baseUrl: anthropic.url, model: "m", apiKeyEnv: "JG_EXEC_FAKE_KEY", secretStore: false } });
      assert.deepEqual(r.toolCalls, [{ id: "tu_2", name: "read_file", arguments: { path: "b.js" } }]);
      assert.deepEqual(r.usage, { inputTokens: 150, outputTokens: 15 });
      const body = anthropic.received[0].body;
      assert.equal(anthropic.received[0].url, "/v1/messages");
      assert.deepEqual(body.tools[0].input_schema, tools[0].parameters);
      assert.deepEqual(body.tool_choice, { type: "none" });
      assert.deepEqual(body.messages[1].content, [{ type: "tool_use", id: "t1", name: "read_file", input: { path: "a.js" } }]);
      assert.deepEqual(body.messages[2].content, [{ type: "tool_result", tool_use_id: "t1", content: "<repository-file>" }]);
    } finally {
      await anthropic.close();
    }
    const openai = await fakeServer([{ choices: [{ message: { content: null, tool_calls: [{ id: "c9", type: "function", function: { name: "read_file", arguments: '{"path":"c.js"}' } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 80, completion_tokens: 9 } }]);
    try {
      const r = await callProviderTurn({ system: "sys", messages, tools, config: { ...defaultConfig, provider: "openai-compatible", baseUrl: `${openai.url}/v1`, model: "m", apiKeyEnv: "JG_EXEC_FAKE_KEY", secretStore: false } });
      assert.deepEqual(r.toolCalls, [{ id: "c9", name: "read_file", arguments: { path: "c.js" } }]);
      assert.deepEqual(r.usage, { inputTokens: 80, outputTokens: 9 });
      const body = openai.received[0].body;
      assert.equal(openai.received[0].url, "/v1/chat/completions");
      assert.equal(openai.received[0].headers.authorization, "Bearer test-key-not-real");
      assert.deepEqual(body.messages[0], { role: "system", content: "sys" });
      assert.deepEqual(body.messages[2].tool_calls, [{ id: "t1", type: "function", function: { name: "read_file", arguments: '{"path":"a.js"}' } }]);
      assert.deepEqual(body.messages[3], { role: "tool", tool_call_id: "t1", content: "<repository-file>" });
      assert.equal(body.tool_choice, "auto");
      assert.equal(body.response_format, undefined);
    } finally {
      await openai.close();
    }
    await assert.rejects(() => callProviderTurn({ system: "s", messages, tools, config: { ...defaultConfig, provider: "no-such-provider", model: "m" } }), /does not support tool calling/);
  } finally {
    delete process.env.JG_EXEC_FAKE_KEY;
  }
});

test("a Semantic run with an OpenAI-compatible provider runs the tool loop over HTTP end to end", async () => {
  const server = await fakeServer([
    { choices: [{ message: { content: "", tool_calls: [{ id: "a1", type: "function", function: { name: "read_file", arguments: '{"path":"src/app.js"}' } }] } }], usage: { prompt_tokens: 300, completion_tokens: 20 } },
    { choices: [{ message: { content: JSON.stringify({ summary: "Nothing wrong in src/app.js.", examined: ["src/app.js"] }) } }], usage: { prompt_tokens: 500, completion_tokens: 40 } },
  ]);
  process.env.JG_EXEC_HTTP_KEY = "test-key-not-real";
  const ws = setupWorkspace("jg-exec-http", { "src/app.js": "exports.answer = () => 42;\n" }, { provider: "openai-compatible", extra: [`    baseUrl: ${server.url}/v1`, "    apiKeyEnv: JG_EXEC_HTTP_KEY", "    reasoningEffort: medium"] });
  try {
    const { result, outcome, investigation } = await runInvestigation(ws, { scope: { mode: "selected", subjects: [{ kind: "path", value: "src" }] } });
    assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
    assert.equal(result.decision, "passed");
    assert.equal(server.received.length, 2);
    assert.deepEqual(server.received.map((request) => request.body.reasoning_effort), ["medium", "medium"]);
    const second = server.received[1].body.messages;
    assert.equal(second.at(-1).role, "tool");
    assert.match(second.at(-1).content, /<repository-file path="src\/app\.js"/);
    assert.deepEqual([investigation.usage.tokens.input, investigation.usage.tokens.output, investigation.usage.tokens.reported], [800, 60, true]);
    assert.equal(investigation.coverage.basis, "host-observed-reads");
    assert.deepEqual(outcome.context.paths, ["src/app.js"]);
    assert.equal(readJson(path.join(result.runDir, "evidence", "scope-ledger.json")).units.find((u) => u.id === "src/app.js").state, "clean");
  } finally {
    delete process.env.JG_EXEC_HTTP_KEY;
    ws.cleanup();
    await server.close();
  }
});

test("agent CLI wrapper: restricted read-only arguments, a staged scope, claims only from the validated artifact, real usage", async () => {
  const ws = setupWorkspace("jg-exec-cli", { "src/app.js": 'exports.find = (db, id) => db.query("SELECT * FROM t WHERE id = " + id);\n', ".env": "TOKEN=abc\n", "docs/readme.md": "# readme\n" }, { provider: "claude-code", extra: ["    reasoningEffort: high"] });
  const recordFile = path.join(ws.root, "cli-calls.jsonl");
  try {
    const { result, outcome, investigation } = await runInvestigation(ws, { scope: { mode: "selected", subjects: [{ kind: "path", value: "src" }, { kind: "path", value: ".env" }] }, agentCli: { command: process.execPath, prefixArgs: [FAKE_CLI, "--fake-mode=answer", `--fake-record=${recordFile}`] } });
    const calls = fs.readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(calls.length, 2, "one process per context: hunting, then the validation of C1");
    for (const c of calls) {
      const argv = c.argv.join(" ");
      assert.match(argv, /--print --output-format json --model scripted-model --effort high --tools Read,Grep,Glob --disallowedTools Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch,Task --strict-mcp-config --permission-mode default/);
      assert.deepEqual(c.files, ["src/app.js"], "the CLI sees only the readable, non-sensitive scope");
      assert.match(path.resolve(c.cwd), new RegExp(`${path.join("work", "scope").replace(/\\/g, "\\\\")}$`));
    }
    assert.match(calls[1].prompt, /Candidate C1 \(reported by another context/);
    assert.equal(calls[1].prompt.includes("Read src/app.js; one injection candidate."), false, "the validation process never sees the hunting answer");
    assert.equal(investigation.backend.kind, "agent-cli");
    assert.deepEqual(investigation.candidates.map((c) => [c.id, c.status]), [["C1", "confirmed"]]);
    assert.ok(investigation.stages[0].contexts[0].artifact.problems.some((p) => /src\/not-staged\.js/.test(p)), "a claim about a file outside the staged scope is dropped");
    assert.equal(investigation.coverage.basis, "agent-cli-validated-claims");
    assert.deepEqual([investigation.usage.tokens.input, investigation.usage.tokens.output, investigation.usage.tokens.reported], [3000, 300, true]);
    assert.equal(JSON.stringify(investigation).includes("everything validated"), false, "the CLI's progress claims are never taken");
    // The selected .env can never be sent to a model, by the host's own rule: no method could examine it, so it is not
    // work the review left undone. It is reported as withheld, with the rule, and the review is judged on the rest:
    // complete, and failed on its confirmed blocking finding.
    assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
    assert.equal(investigation.complete, true);
    assert.deepEqual(investigation.coverage.gaps.filter((g) => g.path === ".env").map((g) => [g.code, g.refusal]), [["WITHHELD", "SENSITIVE_FILE"]], JSON.stringify(investigation.coverage.gaps));
    assert.equal(investigation.coverage.withheld, 1);
    assert.equal(outcome.conclusion.status, "REJECTED");
    assert.equal(result.decision, "failed");
    assert.deepEqual(outcome.conclusion.findings.map((f) => [f.path, f.confirmation, f.severity]), [["src/app.js", "confirmed", "blocking"]]);
    const events = fs.readFileSync(path.join(result.runDir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(events.filter((e) => e.type === "process-finished").map((e) => [e.data.context, e.data.exitCode]), [["version", 0], ["hunt", 0], ["validate:C1", 0]]);
    // The result and every event (stage and process events of the investigation included) follow their schemas.
    const ajv = () => new Ajv2020({ strict: false, allErrors: true });
    const validResult = ajv().compile(readJson(path.join(here, "..", "schemas", "result", "result.schema.json")));
    assert.equal(validResult(readJson(path.join(result.runDir, "result.json"))), true, JSON.stringify(validResult.errors));
    const validEvent = ajv().compile(readJson(path.join(here, "..", "schemas", "events", "event.schema.json")));
    for (const e of events) assert.equal(validEvent(e), true, `${JSON.stringify(e)} ${JSON.stringify(validEvent.errors)}`);
    assert.equal(fs.existsSync(path.join(result.runDir, "work", "scope")), false);

    // A malformed candidate verdict leaves the review incomplete after the bounded repair.
    const bad = await runInvestigation(ws, { scope: { mode: "selected", subjects: [{ kind: "path", value: "src" }] }, agentCli: { command: process.execPath, prefixArgs: [FAKE_CLI, "--fake-mode=answer", "--fake-verdict=probably"] } });
    assert.equal(bad.outcome.state, "budget-exhausted");
    assert.equal(bad.result.decision, "incomplete");
    assert.equal(bad.result.exitCode, 2);
    assert.equal(bad.investigation.candidates[0].status, "unresolved");
  } finally {
    ws.cleanup();
  }
});

test("agent CLI wrapper: one process gets the time of the turns its context may take, and a stop at the limit says what happened", async () => {
  const ws = setupWorkspace("jg-exec-cli-time", { "src/app.js": "exports.one = () => 1;\n" }, { provider: "claude-code" });
  const hang = { command: process.execPath, prefixArgs: [FAKE_CLI, "--fake-mode=hang"] };
  const scope = { mode: "selected", subjects: [{ kind: "path", value: "src" }] };
  const { setLocale, getLocale } = await load("i18n/index.js");
  const localeBefore = getLocale();
  try {
    // The limit of the process: the call limit (60 s in this workspace) for each of the 12 turns a standard
    // exploration context may take, as the provider loop gets it. Seen at the start; the run is then cancelled.
    const controller = new AbortController();
    const started = [];
    const cancelled = await runInvestigation(ws, {
      scope,
      agentCli: hang,
      signal: controller.signal,
      onEvent: (e) => {
        if (e.type !== "process-started" || e.data.context === "version") return;
        started.push(e.data);
        controller.abort();
      },
    });
    assert.equal(started.length, 1, JSON.stringify(started));
    assert.equal(started[0].limitSeconds, 60 * 12);
    assert.equal(cancelled.result.decision, "cancelled");

    // A budget with a few seconds left: the process is stopped there, and the reason names the stage, the time it
    // ran, the limit that applied and the log of what the CLI was doing.
    const events = [];
    setLocale("en");
    const { result, outcome } = await runInvestigation(ws, { scope, agentCli: hang, maxSeconds: 6, onEvent: (e) => events.push(e) });
    assert.equal(outcome.state, "timeout");
    assert.equal(result.decision, "incomplete");
    assert.match(outcome.reason, /claude-code was stopped in the stage ".+" after \d+ s, because the time limit of that stage was \d+ s\./);
    assert.match(outcome.reason, /raise the maximum time of the Semantic gate/);
    const log = /(logs\/agent-cli\/\d{3}-[A-Za-z0-9_.-]+\.stderr\.log)/.exec(outcome.reason)?.[1];
    assert.ok(log, outcome.reason);
    const ended = events.find((e) => e.type === "process-finished" && e.data.timedOut === true);
    assert.equal(ended.data.log, log, "the event names the same log");
    assert.match(result.summary, /Semantic run incomplete \(the time limit was reached\)/);
    // The same reason in Portuguese, from the same catalogue.
    setLocale("pt-BR");
    const translated = await runInvestigation(ws, { scope, agentCli: hang, maxSeconds: 6 });
    assert.match(translated.outcome.reason, /O claude-code foi interrompido na etapa ".+" depois de \d+ s, porque o limite de tempo dessa etapa era \d+ s\./);
    assert.match(translated.result.summary, /Execução semântica incompleta \(o tempo limite foi atingido\)/);
  } finally {
    setLocale(localeBefore);
    ws.cleanup();
  }
});

test("resume: a run that stopped after a completed stage is continued by a new run that runs only what is left", async () => {
  const ws = setupWorkspace("jg-exec-resume", { "src/app.js": 'exports.find = (db, id) => db.query("SELECT * FROM t WHERE id = " + id);\n' }, { provider: "claude-code" });
  const semantic = await load("core/semantic/index.js");
  const { RESUME_STATE } = exec;
  const { workspaceId } = await load("core/ids/index.js");
  const record = path.join(ws.root, "cli-calls.jsonl");
  const failing = path.join(ws.root, "fail-validation");
  // The fake CLI behind a wrapper that makes the validation of a candidate fail while the marker file exists.
  const wrapper = path.join(ws.root, "wrapper.mjs");
  fs.writeFileSync(
    wrapper,
    [
      'import { spawnSync } from "node:child_process";',
      'import fs from "node:fs";',
      "const argv = process.argv.slice(2);",
      'if (argv.includes("--version")) process.exit(spawnSync(process.execPath, argv, { stdio: "inherit" }).status ?? 1);',
      'const prompt = fs.readFileSync(0, "utf8");',
      `if (fs.existsSync(${JSON.stringify(failing)}) && prompt.includes("Candidate C1")) { process.stderr.write("the provider is down\\n"); process.exit(7); }`,
      'const r = spawnSync(process.execPath, argv, { input: prompt, encoding: "utf8" });',
      "process.stdout.write(r.stdout ?? ''); process.stderr.write(r.stderr ?? ''); process.exit(r.status ?? 1);",
    ].join("\n"),
  );
  const agentCli = { command: process.execPath, prefixArgs: [wrapper, FAKE_CLI, "--fake-mode=answer", `--fake-record=${record}`] };
  const scope = { mode: "selected", subjects: [{ kind: "path", value: "src" }] };
  const request = { schemaVersion: 1, method: "general-review", quality: null, scope };
  const calls = () => (fs.existsSync(record) ? fs.readFileSync(record, "utf8").trim().split("\n").filter(Boolean).length : 0);
  try {
    // The first run: the hunting stage completes and finds C1, then the validation of C1 fails.
    fs.writeFileSync(failing, "");
    const first = await runInvestigation(ws, { scope, agentCli, request });
    assert.equal(first.result.decision, "incomplete");
    assert.equal(first.result.complete, false);
    assert.deepEqual(first.investigation.stages.map((st) => st.state), ["completed", "error"]);
    assert.equal(calls(), 1, "the hunting answered; the validation never reached the model");
    const state = JSON.parse(fs.readFileSync(path.join(first.result.runDir, RESUME_STATE), "utf8"));
    assert.deepEqual(state.completedStages, [first.investigation.stages[0].id]);

    const wsId = workspaceId(ws.dir);
    const availability = semantic.resumeAvailability(ws.home, wsId, first.result.runId);
    assert.equal(availability.available, true, JSON.stringify(availability));
    assert.deepEqual([availability.completed, availability.remaining], [[first.investigation.stages[0].id], [first.investigation.stages[1].id]]);
    assert.deepEqual(availability.request.scope, scope);

    // The resumed run: a new run, linked to the first; the hunting is not run again and the validation runs.
    fs.rmSync(failing);
    const second = await runInvestigation(ws, { scope, agentCli, request, resume: first.result.runId });
    assert.notEqual(second.result.runId, first.result.runId);
    assert.equal(calls(), 2, "one more process: the validation of C1 only");
    assert.deepEqual(second.investigation.stages.map((st) => [st.state, st.reused?.runId ?? null]), [["completed", first.result.runId], ["completed", null]]);
    assert.deepEqual(second.investigation.candidates.map((c) => [c.id, c.status]), [["C1", "confirmed"]]);
    assert.equal(second.investigation.resumedFrom.runId, first.result.runId);
    assert.deepEqual(second.investigation.resumedFrom.stages, [first.investigation.stages[0].id]);
    assert.equal(second.investigation.resumedFrom.usage.calls, first.investigation.usage.calls, "what the first run spent is reported apart");
    assert.equal(second.investigation.usage.calls, 1, "the budget of the resumed run counts only its own calls");
    assert.equal(second.outcome.state, "completed");
    // The evidence of the stage that stands is in the new run's folder too, and the first run is not rewritten.
    const transcript = second.investigation.stages[0].contexts[0].transcript;
    assert.ok(transcript && fs.existsSync(path.join(second.result.runDir, transcript)), String(transcript));
    assert.equal(JSON.parse(fs.readFileSync(path.join(first.result.runDir, "result.json"), "utf8")).decision, "incomplete");
    assert.equal(semantic.resumeAvailability(ws.home, wsId, second.result.runId).available, false, "a run that finished has nothing to resume");

    // The API: the report of each run says what can be done, and a resume request is checked before anything starts.
    const { semanticRunRoutes } = await load("server/routes/semantic-runs.js");
    const views = await load("server/routes/semantic-views.js");
    const server = { home: ws.home, workspace: { id: wsId, path: ws.dir }, policyMode: false, log: () => undefined };
    const reportOf = (id) => views.routes.find((r) => r.method === "GET" && r.path === "/api/semantic/runs/:id/report").handler({ params: { id }, server }).json.report;
    assert.deepEqual(reportOf(first.result.runId).resume, { available: true, completed: [first.investigation.stages[0].id], remaining: [first.investigation.stages[1].id] });
    assert.equal(reportOf(first.result.runId).resumedFrom, null);
    assert.deepEqual(reportOf(second.result.runId).resumedFrom, { runId: first.result.runId, stages: [first.investigation.stages[0].id], calls: first.investigation.usage.calls });
    // A run that cannot be resumed carries the reason and the next step as sentences, for the result screen to show.
    const refusedResume = reportOf(second.result.runId).resume;
    assert.equal(refusedResume.available, false);
    assert.equal(refusedResume.code, "RESUME_RUN_COMPLETE");
    assert.equal(typeof refusedResume.message, "string");
    assert.ok(refusedResume.message.includes(second.result.runId), refusedResume.message);
    assert.ok(typeof refusedResume.fix === "string" && refusedResume.fix.length > 0, String(refusedResume.fix));
    const start = semanticRunRoutes().find((r) => r.method === "POST" && r.path === "/api/semantic/runs");
    assert.throws(() => start.handler({ body: { resume: "sem_20200101T000000Z_00000000" }, server }), (e) => e.code === "RESUME_RUN_NOT_FOUND" && e.status === 404);
    assert.throws(() => start.handler({ body: { resume: second.result.runId }, server }), (e) => e.code === "RESUME_RUN_COMPLETE" && e.status === 409);
    assert.throws(() => start.handler({ body: { resume: first.result.runId, rigor: "deep" }, server }), (e) => e.code === "RESUME_WITH_CHOICES");
    // The rebuilt plan is checked before a child starts: kept choices that no longer plan (here a Quality run that is
    // gone) are refused with their blockers, instead of answering with a run ID that would never come to exist.
    const requestFile = path.join(first.result.runDir, "request.json");
    const keptRequest = fs.readFileSync(requestFile, "utf8");
    fs.writeFileSync(requestFile, JSON.stringify({ ...JSON.parse(keptRequest), quality: "run_20200101T000000Z_00000000" }));
    try {
      assert.throws(
        () => start.handler({ body: { resume: first.result.runId }, server }),
        (e) => e.code === "SEMANTIC_NOT_READY" && e.status === 422 && Array.isArray(e.details?.blockers) && e.details.blockers.some((b) => b.code === "QUALITY_RUN_NOT_FOUND"),
      );
    } finally {
      fs.writeFileSync(requestFile, keptRequest);
    }

    // The command: --resume comes alone, names a run that can be resumed, and the new run decides whether the
    // completed stages still apply. Here the recorded method is not the one that ran, so nothing is sent.
    const { spawnSync } = await import("node:child_process");
    const cli = (...args) => {
      const r = spawnSync(process.execPath, [path.join(ROOT, "jgates", "dist", "cli", "main.js"), "semantic", "run", "--cwd", ws.dir, "--json", "--no-interactive", ...args], { encoding: "utf8", env: ws.env, input: "", timeout: 120_000 });
      let doc = null;
      try {
        doc = JSON.parse(r.stdout);
      } catch {
        doc = null;
      }
      return { code: r.status, doc, text: `${r.stdout}${r.stderr}` };
    };
    assert.equal(cli("--resume", first.result.runId, "--method", "general-review").doc?.code, "RESUME_WITH_CHOICES");
    assert.equal(cli("--resume", "sem_20200101T000000Z_00000000").doc?.code, "RESUME_RUN_NOT_FOUND");
    assert.equal(cli("--resume", second.result.runId).doc?.code, "RESUME_RUN_COMPLETE");
    const refused = cli("--resume", first.result.runId);
    assert.equal(refused.doc?.semanticRun?.outcome?.code, "RESUME_NOT_APPLICABLE", refused.text.slice(0, 600));
    assert.match(refused.doc.semanticRun.outcome.reason, /cannot be resumed, because this changed since it ran: the method/);
    assert.equal(refused.doc.complete, false);
    assert.equal(calls(), 2, "the refused resume started no process");

    // A file of the scope changed: the completed stage no longer applies, and nothing is sent.
    fs.writeFileSync(path.join(ws.dir, "src", "app.js"), "exports.find = () => null;\n");
    const { setLocale, getLocale } = await load("i18n/index.js");
    const before = getLocale();
    setLocale("en");
    try {
      const third = await runInvestigation(ws, { scope, agentCli, request, resume: first.result.runId });
      assert.equal(third.outcome.state, "blocked");
      assert.equal(third.outcome.code, "RESUME_NOT_APPLICABLE");
      assert.match(third.outcome.reason, /cannot be resumed, because this changed since it ran: .*(scope|content of the files)/);
      assert.equal(calls(), 2, "no process started");
    } finally {
      setLocale(before);
    }
    await assert.rejects(runInvestigation(ws, { scope, agentCli, request, resume: "sem_20200101T000000Z_00000000" }), /sem_20200101T000000Z_00000000/);
  } finally {
    ws.cleanup();
  }
});

test("agent CLI wrapper: on Windows a bare command is found on PATH, and an npm shim starts as the script it runs", () => {
  const os = process.platform === "win32" ? "win32" : "win32-simulated";
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TEMP ?? process.env.TMPDIR ?? "/tmp"), "jgates-agent-start-"));
  try {
    // An npm shim as `npm install -g @openai/codex` writes it: codex.cmd beside the package's script.
    const script = path.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, "process.stdout.write('codex-cli 9.9.9\\n');\n");
    fs.writeFileSync(path.join(dir, "codex.cmd"), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
    fs.writeFileSync(path.join(dir, "codex"), "#!/bin/sh\n");
    fs.writeFileSync(path.join(dir, "native.exe"), "");
    fs.writeFileSync(path.join(dir, "plain.cmd"), "@echo off\r\n");
    const env = { Path: dir, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
    assert.equal(exec.agentCliStart("codex", env, "win32"), script, `the shim's script, which the runner starts with Node (${os})`);
    assert.equal(exec.agentCliStart("native", env, "win32"), path.join(dir, "native.exe"));
    assert.equal(exec.agentCliStart("plain", env, "win32"), path.join(dir, "plain.cmd"), "a .cmd that is not an npm shim is named by its path");
    // Not on PATH, a path, a name with an extension and any other system: used as given.
    assert.equal(exec.agentCliStart("absent", env, "win32"), "absent");
    assert.equal(exec.agentCliStart(path.join(dir, "codex"), env, "win32"), path.join(dir, "codex"));
    assert.equal(exec.agentCliStart("codex.exe", env, "win32"), "codex.exe");
    assert.equal(exec.agentCliStart("codex", { PATH: dir }, "linux"), "codex");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a final answer that is not valid JSON gets one repair request; the repaired answer is validated like any other", async () => {
  const ws = setupWorkspace("jg-exec-repair", { "src/app.js": "exports.answer = () => 42;\n" });
  try {
    const read = { toolCalls: [{ name: "read_file", arguments: { path: "src/app.js" } }, { name: "read_file", arguments: { path: "jgates.yml" } }], usage: usage(10, 5) };
    const valid = JSON.stringify({ summary: "Clean.", examined: ["src/app.js", "jgates.yml"] });
    // The model leaves the object open, as a real one did on a long answer; asked once, it returns the same answer as
    // valid JSON.
    const { script, requests } = recordingScript({ hunt: [read, { text: valid.slice(0, -1), usage: usage(10, 5) }], "hunt:repair": [{ text: valid, usage: usage(10, 5) }] });
    const r = await runInvestigation(ws, { script });
    assert.equal(r.outcome.state, "completed", JSON.stringify(r.outcome.reason));
    const context = r.investigation.stages[0].contexts[0];
    assert.equal(context.artifact.valid, true);
    assert.ok(context.notes.some((n) => /not valid JSON; asked once to return it as valid JSON, the model did/.test(n)), JSON.stringify(context.notes));
    assert.equal(r.investigation.usage.calls, 3, "the repair is one more call, inside the budget");
    const repair = requests[requests.length - 1];
    const sent = JSON.stringify(repair.messages);
    assert.match(sent, /was not valid JSON/);
    assert.match(sent, /What the JSON parser reported/);
    assert.ok(sent.includes("Clean."), "the rejected answer goes back to the model");

    // A complete object followed by stray closing characters (what a real answer ended with) is read as it is: no
    // repair call is spent, and the context's notes say what was dropped.
    const stray = recordingScript({ hunt: [read, { text: `${valid}"}`, usage: usage(10, 5) }], "hunt:repair": [{ text: "never asked", usage: usage(10, 5) }] });
    const tolerated = await runInvestigation(ws, { script: stray.script });
    assert.equal(tolerated.outcome.state, "completed", JSON.stringify(tolerated.outcome.reason));
    assert.equal(tolerated.investigation.usage.calls, 2, "no repair request");
    assert.equal(stray.requests.some((q) => q.contextLabel === "hunt:repair"), false);
    const strayContext = tolerated.investigation.stages[0].contexts[0];
    assert.equal(strayContext.artifact.valid, true);
    assert.deepEqual(strayContext.notes, ['the final answer was one complete JSON object followed by 2 stray closing character(s) ("\\"}"); they were dropped and the object was read']);
    // The repaired answer may carry the same slip (the real repair did): it is read the same way.
    const twice = recordingScript({ hunt: [read, { text: "not json at all", usage: usage(10, 5) }], "hunt:repair": [{ text: `${valid}]}`, usage: usage(10, 5) }] });
    const repairedStray = await runInvestigation(ws, { script: twice.script });
    assert.equal(repairedStray.outcome.state, "completed", JSON.stringify(repairedStray.outcome.reason));
    assert.ok(repairedStray.investigation.stages[0].contexts[0].notes.some((n) => /2 stray closing character\(s\) \("\]}"\)/.test(n)), JSON.stringify(repairedStray.investigation.stages[0].contexts[0].notes));

    // A repair that gives no valid JSON either leaves the artifact invalid, as before: nothing is accepted.
    const again = recordingScript({ hunt: [read, { text: "not json at all", usage: usage(10, 5) }], "hunt:repair": [{ text: "still not json", usage: usage(10, 5) }] });
    const failed = await runInvestigation(ws, { script: again.script });
    assert.equal(failed.outcome.state, "invalid");
    assert.equal(failed.result.decision, "invalid");
    assert.ok(failed.investigation.stages[0].contexts[0].notes.some((n) => /one repair request did not give valid JSON/.test(n)));

    // A repeated key written with an escape is refused and gets the same one repair turn; the repaired answer counts.
    const repeated = `{"summary":"Clean.","examined":["src/app.js"],"ex\\u0061mined":["src/app.js","jgates.yml"]}`;
    const dup = recordingScript({ hunt: [read, { text: repeated, usage: usage(10, 5) }], "hunt:repair": [{ text: valid, usage: usage(10, 5) }] });
    const dupRun = await runInvestigation(ws, { script: dup.script });
    assert.equal(dupRun.outcome.state, "completed", JSON.stringify(dupRun.outcome.reason));
    assert.equal(dupRun.investigation.usage.calls, 3, "one repair call");
    assert.equal(dupRun.investigation.stages[0].contexts[0].artifact.valid, true);
    const dupSent = JSON.stringify(dup.requests[dup.requests.length - 1].messages);
    assert.match(dupSent, /failed validation \(duplicate-key\)/);
    assert.match(dupSent, /repeats the key .{1,6}examined/);
    // Repeated again after the repair, the answer stays invalid with its code.
    const dupAgain = recordingScript({ hunt: [read, { text: repeated, usage: usage(10, 5) }], "hunt:repair": [{ text: repeated, usage: usage(10, 5) }] });
    const dupFailed = await runInvestigation(ws, { script: dupAgain.script });
    assert.equal(dupFailed.outcome.state, "invalid");
    assert.equal(dupFailed.investigation.stages[0].contexts[0].artifact.code, "duplicate-key");
  } finally {
    ws.cleanup();
  }
});

test("a targeted method is complete when its own work is done; the files it did not open are outside what it examines", async () => {
  const ws = setupWorkspace("jg-exec-focus", { "src/app.js": "exports.answer = () => 42;\n", "docs/guide.md": "# Guide\n" });
  try {
    const turns = () => recordingScript({ hunt: [{ toolCalls: [{ name: "read_file", arguments: { path: "src/app.js" } }], usage: usage(10, 5) }, { text: JSON.stringify({ summary: "Clean.", examined: ["src/app.js"] }), usage: usage(10, 5) }] }).script;
    // The whole-scope method identifies the subject with no declared read evidence.
    const { setLocale, getLocale } = await load("i18n/index.js");
    const before = getLocale();
    setLocale("en");
    try {
      const whole = await runInvestigation(ws, { script: turns() });
      assert.equal(whole.investigation.complete, false);
      assert.equal(whole.result.decision, "incomplete");
      assert.match(whole.outcome.reason, /The review finished, but no artifact declared \d+ files? of the scope as read \(.*docs\/guide\.md.*\), so it is not complete\./);
      assert.match(whole.result.summary, /Semantic run incomplete \(it finished without examining everything it had to\)/);
      assert.ok(whole.investigation.coverage.gaps.some((g) => g.code === "NOT_EXAMINED" && g.path === "docs/guide.md"));

      // The same module declared as targeted: the same answer is complete, and the unread file is outside its focus.
      const { INVESTIGATION_MODULE } = exec;
      const { executeSemanticRun, buildSemanticPlan } = await load("core/semantic/index.js");
      const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, scope: null });
      const result = await executeSemanticRun({ workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test", plan, cancelPollMs: 50, investigation: { module: { ...INVESTIGATION_MODULE, focus: "the code of the application" }, deps: { script: turns() } } });
      const investigation = result.semanticRun.outcome.investigation;
      assert.equal(investigation.complete, true, JSON.stringify(result.semanticRun.outcome.reason));
      assert.equal(investigation.coverage.focus, "the code of the application");
      assert.ok(investigation.coverage.gaps.some((g) => g.code === "OUT_OF_METHOD_FOCUS" && g.path === "docs/guide.md"), JSON.stringify(investigation.coverage.gaps));
      assert.ok(!investigation.coverage.gaps.some((g) => g.code === "NOT_EXAMINED"));
      assert.equal(result.decision, "passed");
    } finally {
      setLocale(before);
    }
  } finally {
    ws.cleanup();
  }
});

test("a coverage stage has fresh contexts read what the method must read and nobody read; a focus rule says what that is", async () => {
  const ws = setupWorkspace("jg-exec-coverage", { "src/app.js": "exports.answer = () => 42;\n", "src/util.js": "exports.twice = (n) => n * 2;\n", "docs/guide.md": "# Guide\n" });
  try {
    const { INVESTIGATION_MODULE } = exec;
    const { executeSemanticRun, buildSemanticPlan } = await load("core/semantic/index.js");
    const [hunt, validate] = INVESTIGATION_MODULE.stages;
    // The built-in module with a pass between its two stages, and a focus that leaves the documentation out.
    const module = { ...INVESTIGATION_MODULE, focus: "the code and the settings", inFocus: ({ path: p }) => !p.endsWith(".md"), stages: [hunt, { ...hunt, id: "cover", label: "Coverage pass", contexts: "coverage", reportsCandidates: false }, validate] };
    const asked = (request) => {
      const lines = request.messages[0].text.split("\n");
      const out = [];
      for (const l of lines.slice(lines.findIndex((x) => x.startsWith("Files to read (")) + 1)) {
        const m = /^ {2}- (.+)$/.exec(l);
        if (!m) break;
        out.push(m[1]);
      }
      return out;
    };
    const { script, requests } = recordingScript({
      hunt: [{ toolCalls: [{ name: "read_file", arguments: { path: "src/app.js" } }], usage: usage(10, 5) }, { text: JSON.stringify({ summary: "Clean.", examined: ["src/app.js"] }), usage: usage(10, 5) }],
      cover: [(request) => ({ toolCalls: asked(request).map((p) => ({ name: "read_file", arguments: { path: p } })), usage: usage(10, 5) }), (request) => ({ text: JSON.stringify({ summary: "Read.", examined: asked(request) }), usage: usage(10, 5) })],
    });
    const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, scope: null });
    const result = await executeSemanticRun({ workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test", plan, cancelPollMs: 50, investigation: { module, deps: { script } } });
    const investigation = result.semanticRun.outcome.investigation;
    assert.equal(investigation.complete, true, JSON.stringify(result.semanticRun.outcome.reason));
    assert.equal(result.decision, "passed");
    const cover = investigation.stages[1];
    assert.deepEqual([cover.id, cover.state, cover.contexts.map((c) => c.label)], ["cover", "completed", ["cover:1"]]);
    const first = requests.find((q) => q.contextLabel === "cover:1");
    assert.equal(first.messages.length, 1, "a fresh context");
    assert.deepEqual(asked(first).sort(), ["jgates.yml", "src/util.js"], "only what nobody read, and nothing outside the focus");
    assert.equal(first.messages[0].text.includes("Subjects to examine"), false, "the pass is not sent over the whole scope again");
    assert.deepEqual([...investigation.coverage.pass.read].sort(), ["jgates.yml", "src/util.js"]);
    assert.deepEqual(investigation.coverage.gaps.filter((g) => g.path).map((g) => [g.code, g.path]), [["OUT_OF_METHOD_FOCUS", "docs/guide.md"]]);
  } finally {
    ws.cleanup();
  }
});

test("invalid artifacts leave the work invalid and incomplete; providers without tools and missing scripts are unavailable", async () => {
  const ws = setupWorkspace("jg-exec-invalid", { "src/app.js": "exports.answer = () => 42;\n" });
  try {
    const { script } = recordingScript({ hunt: [{ toolCalls: [{ name: "read_file", arguments: { path: "src/app.js" } }], usage: usage(10, 5) }, { text: "Looks great, ship it!", usage: usage(10, 5) }] });
    const r = await runInvestigation(ws, { script });
    assert.equal(r.outcome.state, "invalid");
    assert.equal(r.result.decision, "invalid");
    assert.equal(r.result.complete, false);
    assert.equal(r.investigation.stages[0].contexts[0].artifact.code, "malformed-output");
    assert.equal(r.outcome.conclusion.status, "INVALID");

    // A JSON script file named by SEMANTIC_GATE_MOCK_TOOL_SCRIPT drives the mock provider of the package.
    const scriptFile = path.join(ws.root, "script.json");
    fs.writeFileSync(scriptFile, JSON.stringify({ contexts: { hunt: [{ toolCalls: [{ name: "read_file", arguments: { path: "src/app.js" } }, { name: "read_file", arguments: { path: "jgates.yml" } }], usage: usage(20, 5) }, { text: JSON.stringify({ summary: "Clean.", examined: ["src/app.js", "jgates.yml"] }), usage: usage(30, 5) }] } }));
    const fromFile = await runInvestigation({ ...ws, env: { ...ws.env, SEMANTIC_GATE_MOCK_TOOL_SCRIPT: scriptFile } }, {});
    assert.equal(fromFile.outcome.state, "completed", JSON.stringify(fromFile.outcome.reason));
    assert.equal(fromFile.investigation.usage.tokens.total, 60);

    // The mock provider without a script sends nothing and is never favorable.
    const noScript = await runInvestigation(ws, {});
    assert.equal(noScript.outcome.state, "unavailable");
    assert.match(noScript.outcome.reason, /tool script/);
    assert.notEqual(noScript.result.decision, "passed");
  } finally {
    ws.cleanup();
  }
});

test("applicability: a provider without a tool-enabled backend makes every method unavailable, after the method's own missing input", () => {
  const input = { scope: { toExamine: [] }, readFile: () => null };
  const backendAlone = exec.decideApplicability(exec.INVESTIGATION_MODULE, input, null);
  assert.equal(backendAlone.applicable, false);
  assert.deepEqual(backendAlone.unmet.map((item) => [item.kind, item.code]), [["backend", "NO_TOOL_BACKEND"]]);
  assert.equal(backendAlone.unmet[0].missing, "tool-enabled backend");
  // The general review gets no other treatment: no method runs without tools.
  const general = exec.decideApplicability({ ...exec.investigationModuleFor(["general-review"]), applicability: undefined }, input, null);
  assert.deepEqual(general.unmet.map((item) => item.code), ["NO_TOOL_BACKEND"]);
  // A method that also misses its own input says that first.
  const needsInput = { ...exec.INVESTIGATION_MODULE, applicability: () => ({ applicable: false, code: "METHOD_INPUT_MISSING", missing: "an input", reason: "The method needs an input." }) };
  const both = exec.decideApplicability(needsInput, input, null);
  assert.deepEqual(both.unmet.map((item) => [item.kind, item.code]), [["method-input", "METHOD_INPUT_MISSING"], ["backend", "NO_TOOL_BACKEND"]]);
  assert.equal(exec.decideApplicability(exec.INVESTIGATION_MODULE, input, "provider-tools").applicable, true);
});

test("modules: the run service picks the module registered for the plan's method", () => {
  const review = exec.investigationModuleFor(["general-review"]);
  assert.equal(review.id, "general-review", "the general review runs as a module, like every other method");
  assert.equal(exec.investigationModuleFor(["investigation"]).id, "investigation");
  const custom = { ...exec.INVESTIGATION_MODULE, id: "custom-test", stages: exec.INVESTIGATION_MODULE.stages.slice(0, 1) };
  exec.registerInvestigationModule("custom-method-test", custom);
  assert.equal(exec.investigationModuleFor(["unregistered-method", "custom-method-test"]).id, "custom-test");
  assert.ok(exec.registeredInvestigationModules().some((m) => m.methodId === "custom-method-test"));
});
