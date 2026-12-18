// The repair brief of each finding (core/semantic-evidence/sections/brief, E2). A scripted general review of a search
// screen that shows the result of a stale request A arriving after the newer request B runs through the real plan, hunt
// and challenge: the detailed copy for the agent names the current owner of the result, both orders of arrival, the two
// independent requests and the criterion that closes the issue, each field equal to what the review recorded, inside
// the data markers and after the four rules of the copy, which stay as they are. A hand-written record of a method that
// records no guarantee, no controls and no cause shows each of them as unknown: the brief invents nothing.
//
// Every model answer is scripted (no tokens): this proves what the copy contains and that it matches the records. It
// does not prove that an agent can repair the code from it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..");
const DIST = path.resolve(here, "..", "dist");
const MAIN = path.join(DIST, "cli", "main.js");
const helpers = await import(pathToFileURL(path.join(ROOT, "tests", "v2", "fixtures", "semantic-executor", "helpers.mjs")).href);
const { load, setupWorkspace } = helpers;
const semantic = await load("core/semantic/index.js");
const { workspaceId } = await load("core/ids/index.js");
const { reviewEvidence } = await load("core/semantic-evidence/build.js");
const { EVIDENCE_SECTIONS } = await load("core/semantic-evidence/registry.js");
const { createReportText, DATA_BEGIN, DATA_END } = await load("core/semantic/report-text.js");

const DIMENSIONS = ["functional-correctness", "tests", "maintainability", "architecture", "performance-reliability", "security"];

// Line 6 renders whatever answer arrives last, whichever request it belongs to.
const SEARCH = [
  "/** Shows the result of the latest search: a newer query owns the screen. */",
  "let latest = 0;",
  "exports.search = async (api, query, view) => {",
  "  const ticket = ++latest;",
  "  const result = await api.fetch(query);",
  "  view.render(result);",
  "  return ticket;",
  "};",
  "",
].join("\n");
const FILES = { "src/search.js": SEARCH };
// Every subject, with the jgates.yml the workspace commits: a subject nobody reads goes to the coverage pass.
const ALL = [...Object.keys(FILES), "jgates.yml"];

const OWNER = "the newest request (B) owns the shown result";
const GUARANTEE = {
  key: "latest-result",
  actor: OWNER,
  trigger: "two searches A then B are sent before either answers",
  prior_state: "A is pending and B was sent after it",
  transition: "only the answer of B is rendered once B was sent",
  outcome: "the screen shows B's result whichever order the answers arrive in, and A's late answer changes nothing",
  forbidden: "the answer of A replaces the result of B",
  source: "inference",
  counterexample: "send A, send B, let B answer first and A answer second: the screen ends on A",
  refuted_by: "a run where A's answer arrives after B's and is rendered",
};
const CONTROLS = {
  failing: {
    trigger: "the answer of stale request A arrives after the answer of newer request B",
    expected: "B's result stays on the screen",
    actual: { text: "view.render(result) runs for A and replaces B's result", kind: "observed" },
  },
  valid_neighbour: { case: "A answers before B: A is rendered, then B replaces it", holds: true, evidence: [{ path: "src/search.js", line: 6 }] },
  boundary: { case: "B answers before A: B is rendered and stays", holds: false },
  unaffected: { operation: "two independent requests on separate screens each show their own result", holds: true },
  recovery: { after: "a third search C is sent", possible: true },
  missing: [],
};
const CANDIDATES = [
  { title: "A stale answer replaces the newest result", path: "src/search.js", line: 6, severity: "important", category: "functional-correctness", rationale: "render runs for every answer without checking the ticket.", hypothesis: "", guarantee_key: "latest-result" },
];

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

function reviewer() {
  return (request) => {
    const brief = request.messages[0].text;
    const [stage, id] = request.contextLabel.split(":");
    const turn = request.messages.filter((m) => m.role === "assistant").length;
    if (stage === "evidence-planning") {
      if (turn === 0) return read(ALL);
      const subjects = listed(brief, "Subjects to examine");
      return answer({ summary: "One search screen.", files_read: ALL, dimensions: DIMENSIONS.map((d) => ({ id: d, files: subjects.length > 0 ? subjects : ALL, hypotheses: [`${d}: test it`] })), behavior: { guarantee: { guarantees: [GUARANTEE] } } });
    }
    if (stage === "hunting") {
      if (turn === 0) return read(ALL);
      return answer({ summary: "Read the screen.", dimensions: DIMENSIONS.map((d) => ({ id: d, state: "examined", reviewed_paths: ALL, checks: [`checked ${d}`] })), candidates: CANDIDATES, gaps: [] });
    }
    if (stage === "challenge") {
      if (turn === 0) return read(ALL);
      return answer({
        candidateId: id,
        confirmation: "confirmed",
        reason: "search renders every answer without comparing its ticket with the latest one.",
        evidence: [{ path: "src/search.js", line: 6, note: "render without a ticket check" }],
        behavior: { controls: CONTROLS, guarantee: { guarantee_key: "latest-result", outcome: "violated", reason: "A's late answer is rendered." } },
      });
    }
    return { text: "" };
  };
}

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
  const t = (key, params) => (key in merged ? fill(merged[key], params) : key);
  const tOr = (key, fallback) => (key in merged ? merged[key] : fallback);
  return { merged, t, tOr, text: createReportText({ t, tOr, sections: EVIDENCE_SECTIONS }) };
}
const parts = (text) => {
  const lines = text.split("\n");
  const begin = lines.indexOf(DATA_BEGIN);
  const end = lines.indexOf(DATA_END);
  assert.ok(begin >= 0 && end > begin, "the copy has one data block");
  return { before: lines.slice(0, begin).join("\n"), data: lines.slice(begin + 1, end).join("\n"), after: lines.slice(end + 1).join("\n") };
};
const plainText = { t: (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key), tOr: (key, fallback) => fallback, data: (s) => `«${s}»` };

test("the brief is a Folio section that opens no phase card of its own", () => {
  const section = EVIDENCE_SECTIONS.find((s) => s.id === "brief");
  assert.ok(section);
  assert.equal(section.phase, "folio");
  assert.equal(section.primary, undefined, "the Folio card opens the hand-over block");
  for (const locale of ["en", "pt-BR"]) {
    const keys = Object.keys(catalog("evidence-brief", locale));
    assert.deepEqual(keys.sort(), Object.keys(catalog("evidence-brief", "en")).sort(), `${locale} words every key`);
  }
});

test("E2: the detailed brief of a stale result names the owner, both orders, the two independent requests and what closes it, as the review recorded them", async () => {
  const ws = setupWorkspace("semev-brief", FILES);
  try {
    const plan = semantic.buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, purpose: "general-review", rigor: "standard" });
    assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
    const result = await semantic.executeSemanticRun({ workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test", plan, cancelPollMs: 50, investigation: { deps: { script: reviewer() } } });
    const outcome = result.semanticRun.outcome;
    assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
    const runId = path.basename(result.runDir);
    const wsId = workspaceId(ws.dir);
    const [candidate] = outcome.investigation.candidates;
    assert.equal(candidate.status, "confirmed");
    assert.equal(candidate.details.guarantee_key, "latest-result");
    const ref = `${runId}/${candidate.id}`;

    // ---- the projection: every field is the review's own record ----------------------------------------------------
    const evidence = reviewEvidence(ws.home, wsId, { kind: "run", id: runId });
    assert.ok(evidence.sections.brief, JSON.stringify(evidence.unavailable));
    const brief = evidence.byOccurrence.brief[ref];
    const occurrence = evidence.occurrences.find((o) => o.ref === ref);
    assert.equal(brief.id, occurrence.matchKey, "the stable id is the finding's match key");
    assert.equal(brief.impact, "important");
    assert.equal(brief.method, "general-review");
    assert.equal(brief.location, "src/search.js:6");
    assert.equal(brief.guarantee, `${OWNER}: ${GUARANTEE.transition}`);
    assert.equal(brief.failureCondition, CONTROLS.failing.trigger);
    assert.equal(brief.expected, CONTROLS.failing.expected);
    assert.deepEqual(brief.observed, CONTROLS.failing.actual);
    assert.deepEqual(brief.basis, evidence.byOccurrence.basis[ref].map((b) => b.basis), "the evidence level is the basis of the finding");
    assert.equal(brief.nextVerification, GUARANTEE.counterexample);
    assert.ok(brief.detail.evidence.includes("src/search.js:6 (render without a ticket check)"), JSON.stringify(brief.detail.evidence));
    assert.deepEqual(brief.detail.cause, { text: "search renders every answer without comparing its ticket with the latest one.", certainty: "stated" });
    assert.deepEqual(brief.detail.variants, [], "the hunt swept no variant: none is invented");
    assert.deepEqual(brief.detail.tests, [], "the general review proposed no test: none is invented");
    assert.deepEqual(brief.detail.preserve, [CONTROLS.valid_neighbour.case, CONTROLS.boundary.case, CONTROLS.unaffected.operation]);
    assert.deepEqual(brief.detail.controls, [GUARANTEE.forbidden, GUARANTEE.refuted_by]);
    assert.equal(brief.detail.recovery, CONTROLS.recovery.after);
    assert.deepEqual(brief.detail.acceptance, [GUARANTEE.outcome]);
    assert.deepEqual(evidence.phases.folio.find((f) => f.key === "semev_brief_known"), { mascot: "folio", key: "semev_brief_known", count: 1, of: 1 });

    // ---- the section's words: concise and detailed --------------------------------------------------------------------
    const section = EVIDENCE_SECTIONS.find((s) => s.id === "brief");
    const concise = section.words(evidence.sections.brief, plainText, "concise").join("\n");
    const detailed = section.words(evidence.sections.brief, plainText, "detailed").join("\n");
    for (const key of ["semev_brief_guarantee", "semev_brief_failure", "semev_brief_expected", "semev_brief_observed", "semev_brief_basis", "semev_brief_next"]) {
      assert.ok(concise.includes(key), `concise has ${key}`);
      assert.ok(detailed.includes(key), `detailed has ${key}`);
    }
    for (const key of ["semev_brief_evidence", "semev_brief_cause_stated", "semev_brief_variants", "semev_brief_tests", "semev_brief_preserve", "semev_brief_controls", "semev_brief_recovery", "semev_brief_acceptance"]) {
      assert.ok(!concise.includes(key), `concise leaves out ${key}`);
      assert.ok(detailed.includes(key), `detailed has ${key}`);
    }

    // ---- the copy for the agent, detailed: the four rules first, the brief inside the data ---------------------------
    const report = semantic.runFinalReport(ws.home, wsId, runId);
    const en = words("en");
    const copy = parts(en.text.agentText(report, evidence, "detailed"));
    for (const n of [1, 2, 4]) assert.ok(copy.before.includes(en.merged[`semfin_agent_rule_${n}`]), `rule ${n} is unchanged`);
    assert.ok(copy.before.includes(en.merged.semfin_agent_rule_3.replace("{begin}", DATA_BEGIN).replace("{end}", DATA_END)), "rule 3 is unchanged");
    assert.ok(copy.data.includes("## Repair brief of each finding"), copy.data);
    // The owner, both orders, the two independent requests and the closing criterion, each where the reader looks.
    assert.ok(copy.data.includes(`Broken guarantee: ${OWNER}: ${GUARANTEE.transition}`), copy.data);
    assert.ok(copy.data.includes(`Fails when: ${CONTROLS.failing.trigger}`), "the stale order");
    assert.ok(copy.data.includes(CONTROLS.valid_neighbour.case) && copy.data.includes(CONTROLS.boundary.case), "both orders of arrival");
    assert.ok(copy.data.includes(CONTROLS.unaffected.operation), "the two independent requests");
    assert.ok(copy.data.includes(`Acceptance criteria: ${GUARANTEE.outcome}`), "the closing criterion");
    assert.ok(copy.data.includes(`Next verification: ${GUARANTEE.counterexample}`), "how to reproduce it");
    assert.ok(copy.data.includes("Likely cause, stated by the review: search renders every answer"), copy.data);
    assert.ok(copy.data.includes("Nearby variants: unknown") && copy.data.includes("Linked tests: unknown"), "what the review did not record is unknown");
    // Source excerpts and model text stay inside the data markers, apart from the instructions.
    for (const excerpt of [OWNER, CONTROLS.failing.trigger, CONTROLS.failing.actual.text, GUARANTEE.outcome]) {
      assert.ok(!copy.before.includes(excerpt) && !copy.after.includes(excerpt), `${excerpt} stays inside the data`);
    }
    // The concise copy keeps the concise fields only.
    const short = parts(en.text.agentText(report, evidence, "concise")).data;
    assert.ok(short.includes(`Expected: ${CONTROLS.failing.expected}`) && !short.includes("Behavior to preserve:"), short);
    // Portuguese words the same brief.
    const pt = parts(words("pt-BR").text.agentText(report, evidence, "detailed")).data;
    assert.ok(pt.includes("## Resumo de reparo de cada achado") && pt.includes(`Critérios de aceitação: ${GUARANTEE.outcome}`), pt);

    // ---- the terminal exports the same fields --------------------------------------------------------------------------
    const json = spawnSync(process.execPath, [MAIN, "semantic", "report", runId, "--cwd", ws.dir, "--format", "json"], { encoding: "utf8", env: { ...ws.env, JGATES_LOCALE: "en" } });
    assert.equal(json.status, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout).evidence.byOccurrence.brief[ref], brief, "the export carries the fields the review recorded");
  } finally {
    ws.cleanup();
  }
});

test("a finding of a method that records no guarantee, no controls and no cause shows each of them as unknown", () => {
  const ws = setupWorkspace("semev-brief-unknown", { "app.js": "exports.total = (items) => items.reduce((n, i) => n + i.price, 0);\n" });
  try {
    const wsId = workspaceId(ws.dir);
    const runId = "sem_20261216T120000Z_b1e1f001";
    const dir = path.join(semantic.semanticRunsDir(ws.home, wsId), runId);
    fs.mkdirSync(dir, { recursive: true });
    const candidate = { id: "C1", title: "Total ignores the quantity", path: "app.js", line: 1, severity: "important", category: "functional-correctness", rationale: "-", reportedBy: { stage: "check", context: "check" }, status: "open", limitations: [] };
    const result = {
      partial: false,
      decision: "failed",
      complete: true,
      startedAt: "2026-12-16T12:00:00.000Z",
      finishedAt: "2026-12-16T12:01:00.000Z",
      semanticRun: { methods: ["post-patch-validation"], outcome: { state: "completed", calls: 0, conclusion: { findings: [] }, investigation: { candidates: [candidate] } } },
    };
    fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
    fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify({ rigor: "standard", scope: { resolution: { mode: "full" } } }));

    const evidence = reviewEvidence(ws.home, wsId, { kind: "run", id: runId });
    const brief = evidence.byOccurrence.brief[`${runId}/C1`];
    assert.ok(brief, JSON.stringify(evidence.unavailable));
    assert.equal(brief.location, "app.js:1");
    assert.equal(brief.guarantee, null);
    assert.equal(brief.failureCondition, null);
    assert.equal(brief.expected, null);
    assert.equal(brief.observed, null);
    assert.equal(brief.nextVerification, null);
    assert.equal(brief.detail.cause, null, "no cause is invented from the title or the rationale");
    assert.deepEqual(brief.detail.preserve, []);
    assert.deepEqual(brief.detail.controls, []);
    assert.equal(brief.detail.recovery, null);
    assert.deepEqual(brief.detail.acceptance, []);
    assert.deepEqual(brief.basis, ["suspicion"]);
    assert.deepEqual(evidence.phases.folio.find((f) => f.key === "semev_brief_known"), { mascot: "folio", key: "semev_brief_known", count: 0, of: 1 });

    const en = words("en");
    const data = EVIDENCE_SECTIONS.find((s) => s.id === "brief").words(evidence.sections.brief, { t: en.t, tOr: en.tOr, data: (s) => s }, "detailed").join("\n");
    for (const label of ["Broken guarantee", "Fails when", "Expected", "Observed", "Next verification", "Likely cause, uncertain", "Behavior to preserve", "Negative controls", "Recovery", "Acceptance criteria"]) {
      assert.ok(data.includes(`${label}: unknown`), `${label} reads unknown:\n${data}`);
    }
  } finally {
    ws.cleanup();
  }
});
