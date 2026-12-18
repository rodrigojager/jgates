// The evidence basis of each finding (core/semantic-evidence/sections/basis, E1): a scripted review gives a blocking
// finding that is only a suspicion and a suggestion that an attempt reproduced; each keeps its own severity, recorded
// status and basis in the JSON, the text and the copy for the agent, in English and Portuguese, and a second attempt
// that says the same adds nothing. Hand-written records cover the rest of the mapping: a repeated confirmation by the
// same context adds nothing, a fresh one is an independent confirmation, a confirmed record of the security audit is
// traced code plus independent confirmation and never a reproduction, a disputed one is inconclusive, a proven
// regression and a patch check with behavioral evidence name what supports them.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { recordingScript, runInvestigation, setupWorkspace } from "../../tests/v2/fixtures/semantic-executor/helpers.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(here, "..", "dist");
const MAIN = path.join(DIST, "cli", "main.js");
const load = (rel) => import(pathToFileURL(path.join(DIST, rel)).href);

const semantic = await load("core/semantic/index.js");
const { workspaceId } = await load("core/ids/index.js");
const { reviewEvidence } = await load("core/semantic-evidence/build.js");
const { EVIDENCE_SECTIONS } = await load("core/semantic-evidence/registry.js");
const { createReportText, DATA_BEGIN, DATA_END } = await load("core/semantic/report-text.js");
const { INVESTIGATION_RECORD } = await load("core/semantic-executor/index.js");
const { appendAttempt } = await load("core/regressions/observations.js");
const { PROPOSALS_FILE } = await load("core/regressions/proposals.js");
const evidenceRoutes = (await load("server/routes/semantic-evidence.js")).routes;
const route = (routes, method, routePath) => routes.find((r) => r.method === method && r.path === routePath);

const I18N = path.resolve(here, "..", "src", "i18n");
const catalog = (area, locale) => JSON.parse(fs.readFileSync(path.join(I18N, `${area}.${locale}.json`), "utf8"));
/** The words of the report as the terminal merges them: the report and every evidence area. */
function words(locale = "en") {
  const areas = fs.readdirSync(I18N).filter((f) => f.endsWith(`.${locale}.json`)).map((f) => f.slice(0, -`.${locale}.json`.length)).filter((a) => a === "semantic-report" || a === "run-options" || a.startsWith("evidence-"));
  const merged = Object.assign({}, ...areas.map((a) => catalog(a, locale)));
  const fill = (text, params = {}) =>
    text
      .replace(/\{(\w+), plural, one \{([^}]*)\} other \{([^}]*)\}\}/g, (_, name, one, other) => (Number(params[name]) === 1 ? one : other).replace(/#/g, String(params[name])))
      .replace(/\{(\w+)\}/g, (whole, name) => (name in params ? String(params[name]) : whole));
  return createReportText({ t: (key, params) => (key in merged ? fill(merged[key], params) : key), tOr: (key, fallback) => (key in merged ? merged[key] : fallback), sections: EVIDENCE_SECTIONS });
}

const dataBlock = (text) => {
  const lines = text.split("\n");
  const begin = lines.indexOf(DATA_BEGIN);
  const end = lines.indexOf(DATA_END);
  assert.ok(begin >= 0 && end > begin, "the copy has one data block");
  return lines.slice(begin + 1, end).join("\n");
};
/** The one line of a text that names a ref. */
const lineOf = (text, ref) => {
  const hits = text.split("\n").filter((l) => l.includes(`(${ref})`) && l.startsWith("- "));
  assert.equal(hits.length, 1, `one line names ${ref}:\n${text}`);
  return hits[0];
};

// ---- the proposal and its attempts ----------------------------------------------------------------------------------

const ASSERTION = "the total applies the discount once";
const CONTROL = "the total of an empty cart is zero";
const FAILURE = "27 !== 30";
const CONTENT = "import test from 'node:test';\ntest('the total applies the discount once', () => {});\n";
const DIGEST = crypto.createHash("sha256").update(CONTENT).digest("hex");

const passed = (name) => ({ name, status: "passed", failure: null });
const failed = (name, message) => ({ name, status: "failed", failure: { message, kind: "assertion" } });

function testRun(cases) {
  const fail = cases.filter((c) => c.status === "failed").length;
  const pass = cases.filter((c) => c.status === "passed").length;
  return {
    executed: true,
    outcome: fail > 0 ? "failed" : "passed",
    code: null,
    exitCode: fail > 0 ? 1 : 0,
    timedOut: false,
    durationMs: 10,
    tests: { total: cases.length, pass, fail, cancelled: 0 },
    cases,
    file: ".jgates/regressions/discount.test.mjs",
    output: "",
    reason: null,
    dependenciesMissing: false,
    missingPackage: null,
    collected: cases.length,
    container: { mode: "container", image: "sha256:tools", name: "jgates-test-x", network: "none", readOnlyTree: true, readOnlyRoot: true, user: "1000:1000", limits: { memoryMb: 1024, cpus: 1, pids: 256, tmpfsMb: 64, timeoutSeconds: 60 }, dependencies: [] },
  };
}

/** One attempt of P1 of a run: a reproduction on a tree claimed defect-present, or a pass on one claimed defect-absent. */
function attemptOf(runId, occurrence, kind) {
  const present = kind === "reproduced";
  return {
    at: "2026-12-16T10:10:00.000Z",
    proposal: `${runId}/P1`,
    occurrence,
    digest: DIGEST,
    adaptedFrom: null,
    tree: { role: present ? "before" : "after", commit: null, manifest: present ? "m-base" : "m-head" },
    claim: present ? "defect-present" : "defect-absent",
    recipe: "node:test",
    image: "sha256:tools",
    placement: "container",
    dependencies: "none",
    run: testRun(present ? [failed(ASSERTION, `Expected values to be strictly equal:\n\n${FAILURE}`), passed(CONTROL)] : [passed(ASSERTION), passed(CONTROL)]),
    origin: "request",
    skipped: null,
  };
}

/** Writes a proposals file with one test about `occurrence` and lists it in the run's investigation, as a module would. */
function writeProposal(dir, runId, occurrence) {
  const doc = {
    schemaVersion: 1,
    kind: "semantic-regression-proposals",
    runId,
    method: "confirm-by-reproduction",
    note: "-",
    proposals: [
      {
        id: "P1",
        kind: "test",
        runner: "node-test",
        file: "discount.test.mjs",
        content: CONTENT,
        sha256: DIGEST,
        title: "Discount applied once",
        rationale: "The reproducer of the finding.",
        origin: { runId, method: "confirm-by-reproduction", stage: "reproducer", candidate: occurrence.split("/")[1], candidateStatus: "confirmed", invariant: null, occurrence },
        execution: null,
        status: "proposed",
        expected: { failure: FAILURE, assertion: ASSERTION, controls: [CONTROL] },
      },
    ],
  };
  const content = `${JSON.stringify(doc, null, 2)}\n`;
  const file = path.join(dir, ...PROPOSALS_FILE.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  const listed = { path: PROPOSALS_FILE, sha256: crypto.createHash("sha256").update(content).digest("hex") };
  const list = (investigation) => {
    investigation.artifacts = { ...(investigation.artifacts ?? {}), module: [...(investigation.artifacts?.module ?? []).filter((a) => a.path !== PROPOSALS_FILE), listed] };
  };
  const resultFile = path.join(dir, "result.json");
  const stored = JSON.parse(fs.readFileSync(resultFile, "utf8"));
  list(stored.semanticRun.outcome.investigation);
  fs.writeFileSync(resultFile, JSON.stringify(stored));
  const recordFile = path.join(dir, INVESTIGATION_RECORD);
  if (fs.existsSync(recordFile)) {
    const record = JSON.parse(fs.readFileSync(recordFile, "utf8"));
    list(record);
    fs.writeFileSync(recordFile, JSON.stringify(record));
  }
}

// ---- the scripted review --------------------------------------------------------------------------------------------

test("a blocking suspicion and a reproduced suggestion keep their own severity, status and basis everywhere", async () => {
  const ws = setupWorkspace("semev-basis", { "src/app.js": ["exports.a = (q) => db.query('A' + q);", "exports.b = (total) => total * 0.9 * 0.9;", ""].join("\n") });
  try {
    const report = (line, title, severity) => ({ name: "report_candidate", arguments: { title, path: "src/app.js", line, severity, category: "security", rationale: `line ${line}` } });
    const { script } = recordingScript({
      hunt: [
        { toolCalls: [{ name: "read_file", arguments: { path: "src/app.js" } }, report(1, "SQL built from input", "blocking"), report(2, "Discount applied twice", "suggestion")] },
        { text: JSON.stringify({ summary: "Two findings.", examined: ["src/app.js"], gaps: [], candidates: [] }) },
      ],
      validate: [
        (request) =>
          request.contextLabel.endsWith("C1")
            ? { text: JSON.stringify({ candidateId: "C1", confirmation: "needs-validation", reason: "Whether the input is ever external is not shown.", evidence: [] }) }
            : { text: JSON.stringify({ candidateId: "C2", confirmation: "confirmed", reason: "The discount is applied twice.", evidence: [{ path: "src/app.js", line: 2 }] }) },
      ],
    });
    const { result, outcome } = await runInvestigation(ws, { script });
    assert.equal(outcome.conclusion.findings.length, 2, JSON.stringify(outcome.reason));
    const runId = result.runId;
    const wsId = workspaceId(ws.dir);
    const dir = path.join(semantic.semanticRunsDir(ws.home, wsId), runId);
    const blocking = `${runId}/C1`;
    const suggestion = `${runId}/C2`;
    const server = { home: ws.home, workspace: { id: wsId, path: ws.dir, name: "basis" }, policyMode: false, log: () => undefined };
    const evidenceOf = () => route(evidenceRoutes, "GET", "/api/semantic/runs/:id/evidence").handler({ params: { id: runId }, query: {}, server }).json.evidence;
    const before = semantic.runFinalReport(ws.home, wsId, runId);
    const findingsBefore = before.findings.map((f) => ({ severity: f.severity, confirmation: f.confirmation, refs: f.refs }));

    // Before any attempt: the suggestion is traced in the code, the blocking finding only a suspicion that says so.
    const first = evidenceOf();
    assert.deepEqual(first.byOccurrence.basis[blocking].map((b) => b.basis), ["suspicion"]);
    assert.deepEqual(first.byOccurrence.basis[suggestion].map((b) => b.basis), ["traced-code"]);
    assert.equal(first.byOccurrence.basis[suggestion][0].link, "src/app.js:2");
    assert.match(first.byOccurrence.basis[suggestion][0].by, /validate/);

    // A test about the suggestion, and an attempt that reproduced its own assertion.
    writeProposal(dir, runId, suggestion);
    const attemptId = appendAttempt(dir, attemptOf(runId, suggestion, "reproduced"));
    const evidence = evidenceOf();
    assert.deepEqual(evidence.unavailable, []);
    const basis = evidence.byOccurrence.basis;
    assert.deepEqual(basis[blocking].map((b) => b.basis), ["suspicion"]);
    assert.deepEqual(basis[suggestion].map((b) => b.basis), ["traced-code", "runtime-reproduction"]);
    const reproduction = basis[suggestion].find((b) => b.basis === "runtime-reproduction");
    assert.equal(reproduction.by, attemptId, "the attempt that reproduced it is named");
    assert.equal(reproduction.link, `${runId}/P1`);
    // Each keeps its own severity and recorded status in the JSON.
    const finding = (ref) => evidence.sections.basis.findings.find((f) => f.ref === ref);
    assert.deepEqual([finding(blocking).severity, finding(blocking).recordedStatus, finding(blocking).supported], ["blocking", "needs-validation", false]);
    assert.deepEqual([finding(suggestion).severity, finding(suggestion).recordedStatus, finding(suggestion).supported], ["suggestion", "confirmed", true]);
    const occurrence = (ref) => evidence.occurrences.find((o) => o.ref === ref);
    assert.deepEqual([occurrence(blocking).severity, occurrence(blocking).recordedStatus], ["blocking", "needs-validation"]);
    assert.deepEqual([occurrence(suggestion).severity, occurrence(suggestion).recordedStatus], ["suggestion", "confirmed"]);
    assert.deepEqual(evidence.phases.verdict.find((f) => f.key === "semev_basis_challenged"), { mascot: "verdict", key: "semev_basis_challenged", count: 1, of: 2 });
    // The basis changes nothing of the report: severity, confirmation and links are the review's own.
    const after = semantic.runFinalReport(ws.home, wsId, runId);
    assert.deepEqual(after.findings.map((f) => ({ severity: f.severity, confirmation: f.confirmation, refs: f.refs })), findingsBefore);
    assert.equal(after.decision ?? null, before.decision ?? null);

    // A second attempt that says the same adds no basis.
    appendAttempt(dir, attemptOf(runId, suggestion, "reproduced"));
    assert.deepEqual(evidenceOf().byOccurrence.basis, evidence.byOccurrence.basis);

    // The text, the Markdown and the copy for the agent: one line per finding, in both languages.
    const en = words("en");
    for (const text of [dataBlock(en.agentText(after, evidence, "concise")), dataBlock(en.agentText(after, evidence, "detailed")), en.markdownText(after, evidence, "detailed"), en.plainText(after, evidence)]) {
      assert.ok(text.includes("## Evidence basis of each finding"), text);
      assert.ok(text.includes("1 of 2 findings supported beyond a suspicion."), text);
      const b = lineOf(text, blocking);
      assert.ok(b.includes("SQL built from input") && b.includes("blocking, recorded as needs validation") && b.includes("Basis: Suspicion"), b);
      assert.ok(b.includes("Not proven: nothing checked the code or ran a test for it."), b);
      const s = lineOf(text, suggestion);
      assert.ok(s.includes("Discount applied twice") && s.includes("suggestion, recorded as confirmed"), s);
      assert.ok(s.includes("Traced in the code") && s.includes(`Reproduced at run time [${attemptId}]`), s);
      assert.ok(!s.includes("Not proven"), s);
    }
    const pt = words("pt-BR");
    const ptText = dataBlock(pt.agentText(after, evidence));
    assert.ok(ptText.includes("## Base de evidência de cada achado"), ptText);
    assert.ok(lineOf(ptText, blocking).includes("bloqueante, registrado como precisa de validação. Base: Suspeita"), ptText);
    assert.ok(lineOf(ptText, blocking).includes("Não comprovado"), ptText);
    assert.ok(lineOf(ptText, suggestion).includes(`Rastreado no código`) && lineOf(ptText, suggestion).includes(`Reproduzido em execução [${attemptId}]`), ptText);

    // The terminal says the same: the copy for the agent and the JSON, in both languages.
    const cli = (locale, ...args) => spawnSync(process.execPath, [MAIN, "semantic", "report", runId, "--cwd", ws.dir, ...args], { encoding: "utf8", env: { ...ws.env, JGATES_LOCALE: locale } });
    const agent = cli("en", "--agent-context");
    assert.equal(agent.status, 0, agent.stderr);
    assert.ok(lineOf(dataBlock(agent.stdout), blocking).includes("Basis: Suspicion"), agent.stdout);
    assert.ok(lineOf(dataBlock(agent.stdout), suggestion).includes(`Reproduced at run time [${attemptId}]`), agent.stdout);
    const agentPt = cli("pt-BR", "--agent-context");
    assert.equal(agentPt.status, 0, agentPt.stderr);
    assert.ok(lineOf(dataBlock(agentPt.stdout), blocking).includes("Não comprovado"), agentPt.stdout);
    const json = cli("en", "--format", "json");
    assert.equal(json.status, 0, json.stderr);
    const answer = JSON.parse(json.stdout);
    assert.deepEqual(answer.evidence.byOccurrence.basis[blocking].map((b) => b.basis), ["suspicion"]);
    assert.deepEqual(answer.evidence.byOccurrence.basis[suggestion].map((b) => b.basis), ["traced-code", "runtime-reproduction"]);
  } finally {
    ws.cleanup();
  }
});

// ---- the rest of the mapping, on hand-written records ---------------------------------------------------------------

function handWorkspace() {
  const ws = setupWorkspace("semev-basis-hand", { "app.js": "exports.find = (db, id) => db.query('SELECT * FROM t WHERE id = ' + id);\n" });
  return { ...ws, wsId: workspaceId(ws.dir) };
}

function writeRun(ws, runId, { methods, candidates, findings = [] }) {
  const dir = path.join(semantic.semanticRunsDir(ws.home, ws.wsId), runId);
  fs.mkdirSync(dir, { recursive: true });
  const result = {
    partial: false,
    decision: "failed",
    complete: true,
    startedAt: "2026-12-16T10:00:00.000Z",
    finishedAt: "2026-12-16T10:05:00.000Z",
    semanticRun: { methods, outcome: { state: "completed", calls: 2, conclusion: { findings }, investigation: { candidates } } },
  };
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
  fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify({ rigor: "standard", scope: { resolution: { mode: "full" } } }));
  return dir;
}

const cited = [{ path: "app.js", line: 1, note: "the id reaches the query" }];
const candidate = (id, extra) => ({ id, title: `Finding ${id}`, path: "app.js", line: 1, severity: "important", category: "security", rationale: "-", reportedBy: { stage: "hunt", context: "hunt" }, limitations: [], ...extra });
const validation = (context, evidence = cited) => ({ stage: "validate", context, reason: "The id reaches the query.", evidence });
const verification = (context, outcome = "verified") => ({ stage: "verify", context, outcome, confirmation: outcome === "demoted" ? "needs-validation" : "confirmed", reason: "-", evidence: cited });

test("a repeated confirmation adds nothing; a fresh one confirms independently; a disputed one is inconclusive", () => {
  const ws = handWorkspace();
  try {
    const runId = "sem_20261216T110000Z_b0b0b001";
    writeRun(ws, runId, {
      methods: ["general-review"],
      candidates: [
        candidate("C1", { status: "confirmed", validation: validation("validate:C1"), verification: verification("validate:C1") }),
        candidate("C2", { status: "confirmed", validation: validation("validate:C2"), verification: verification("verify:C2") }),
        candidate("C3", { status: "unresolved", validation: validation("validate:C3"), verification: verification("verify:C3", "disputed") }),
        candidate("C4", { status: "rejected", validation: validation("validate:C4") }),
        candidate("C5", { status: "open" }),
      ],
    });
    const basis = reviewEvidence(ws.home, ws.wsId, { kind: "run", id: runId }).byOccurrence.basis;
    // The context that validated it says it again: no second basis.
    assert.deepEqual(basis[`${runId}/C1`].map((b) => b.basis), ["traced-code"]);
    assert.deepEqual(basis[`${runId}/C2`], [
      { basis: "traced-code", by: "validate (validate:C2)", link: "app.js:1" },
      { basis: "independent-confirmation", by: "verify (verify:C2)", link: "app.js:1" },
    ]);
    assert.deepEqual(basis[`${runId}/C3`].map((b) => b.basis), ["suspicion", "traced-code", "inconclusive"]);
    assert.equal(basis[`${runId}/C4`], undefined, "a rejected candidate is not a finding");
    assert.deepEqual(basis[`${runId}/C5`], [{ basis: "suspicion", by: "hunt (hunt)", link: "app.js:1" }]);
  } finally {
    ws.cleanup();
  }
});

test("a confirmed record of the security audit is traced code plus independent confirmation, never a reproduction", () => {
  const ws = handWorkspace();
  try {
    const runId = "sem_20261216T111000Z_b0b0b002";
    writeRun(ws, runId, {
      methods: ["security-audit"],
      candidates: [candidate("C1", { status: "confirmed", details: { evidence_basis: "source-argument" }, validation: validation("validate:C1", []), verification: verification("verify:C1") })],
    });
    const basis = reviewEvidence(ws.home, ws.wsId, { kind: "run", id: runId }).byOccurrence.basis[`${runId}/C1`];
    assert.deepEqual(basis.map((b) => b.basis), ["traced-code", "independent-confirmation"]);
    assert.ok(!basis.some((b) => b.basis === "runtime-reproduction"));
  } finally {
    ws.cleanup();
  }
});

test("a proven regression names its proposal; a patch check with behavioral evidence verifies what its test exercised", () => {
  const ws = handWorkspace();
  try {
    const proven = "sem_20261216T112000Z_b0b0b003";
    const dir = writeRun(ws, proven, { methods: ["general-review"], candidates: [candidate("C1", { status: "needs-validation", validation: validation("validate:C1") })] });
    writeProposal(dir, proven, `${proven}/C1`);
    appendAttempt(dir, attemptOf(proven, `${proven}/C1`, "reproduced"));
    appendAttempt(dir, attemptOf(proven, `${proven}/C1`, "fixed"));
    const basis = reviewEvidence(ws.home, ws.wsId, { kind: "run", id: proven }).byOccurrence.basis[`${proven}/C1`];
    assert.deepEqual(basis.map((b) => b.basis), ["traced-code", "runtime-reproduction", "regression-proven"]);
    assert.deepEqual(basis.find((b) => b.basis === "regression-proven"), { basis: "regression-proven", by: `${proven}/P1`, link: `${proven}/P1` });

    const patch = "sem_20261216T113000Z_b0b0b004";
    const patchDir = writeRun(ws, patch, {
      methods: ["post-patch-validation"],
      candidates: [
        candidate("C1", { status: "confirmed", severity: "blocking", details: { kind: "regression", test: "test/cart.test.mjs", evidence_basis: "execution" }, validation: validation("validate:C1", []) }),
        candidate("C2", { status: "needs-validation", validation: validation("validate:C2", []) }),
      ],
    });
    fs.mkdirSync(path.join(patchDir, "evidence", "post-patch-validation"), { recursive: true });
    fs.writeFileSync(path.join(patchDir, "evidence", "post-patch-validation", "validation.json"), JSON.stringify({ kind: "semantic-post-patch-validation", executed: true, evidence: { kind: "behavioral" }, reproducer: { path: "test/discount.test.mjs" } }));
    const patchBasis = reviewEvidence(ws.home, ws.wsId, { kind: "run", id: patch }).byOccurrence.basis;
    assert.deepEqual(patchBasis[`${patch}/C1`], [{ basis: "deterministic-verification", by: "post-patch-validation (test/cart.test.mjs)", link: `${patch}/evidence/post-patch-validation/validation.json` }]);
    // What the test did not exercise is not verified: the other record stays a suspicion.
    assert.deepEqual(patchBasis[`${patch}/C2`].map((b) => b.basis), ["suspicion"]);
  } finally {
    ws.cleanup();
  }
});
