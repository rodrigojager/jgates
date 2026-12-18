// The cause groups of a review (core/semantic-evidence/sections/groups and group-preferences, S4): four occurrences of
// three methods form one group, a provisional one because the fourth is tied only by keywords and a nearby line. The
// reader separates that one, reads the choice back, and undoes it; every original reference stays, a waived member
// stays waived, both counts are shown, and no record of a run changes. A run and the queue that starts with it have the
// same id and keep separate choices; a late answer with an old revision is refused; a corrupt preference file falls back
// to the computed groups; the detailed copy for the agent lists each group with its members' requirements.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(here, "..", "dist");
const load = (rel) => import(pathToFileURL(path.join(DIST, rel)).href);

const semantic = await load("core/semantic/index.js");
const { workspaceId } = await load("core/ids/index.js");
const { reviewEvidence } = await load("core/semantic-evidence/build.js");
const { groupPreferenceFile } = await load("core/semantic-evidence/group-preferences.js");
const { EVIDENCE_SECTIONS } = await load("core/semantic-evidence/registry.js");
const { createReportText, DATA_BEGIN, DATA_END } = await load("core/semantic/report-text.js");
const { MUTATING_ROUTES } = await load("server/policy-mode.js");
const groupRoutes = (await load("server/routes/semantic-groups.js")).routes;
const route = (method) => groupRoutes.find((r) => r.method === method && r.path === "/api/semantic/reports/:kind/:id/groups");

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

// ---- the review: three methods, one queue ---------------------------------------------------------------------------

const RUN_A = "sem_20261216T120000Z_a1a1a1a1";
const RUN_B = "sem_20261216T120100Z_b2b2b2b2";
const RUN_C = "sem_20261216T120200Z_c3c3c3c3";
const A1 = `${RUN_A}/C1`;
const A2 = `${RUN_A}/C2`;
const B1 = `${RUN_B}/C1`;
const C1 = `${RUN_C}/C1`;
const C2 = `${RUN_C}/C2`;

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jg-semev-groups-"));
  const dir = path.join(root, "ws");
  const home = path.join(root, "home");
  fs.mkdirSync(dir);
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(dir, "app.js"), "exports.find = (db, id) => db.query('SELECT * FROM t WHERE id = ' + id);\n");
  const wsId = workspaceId(dir);
  const server = { home, workspace: { id: wsId, path: dir, name: "groups" }, policyMode: false, log: () => undefined };
  return { root, dir, home, wsId, server, cleanup: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) };
}

/** A settled run written by hand: its stored findings (a waiver among them) and the candidates of its investigation. */
function writeRun(ws, runId, method, candidates, waived = []) {
  const dir = path.join(semantic.semanticRunsDir(ws.home, ws.wsId), runId);
  fs.mkdirSync(dir, { recursive: true });
  const conclusion = candidates.map((c) => ({ candidateId: c.id, severity: c.severity, confirmation: c.status, category: c.category, message: `${c.title}: -`, path: c.path, line: c.line }));
  const findings = candidates.map((c) => ({
    stageId: "semantic-review",
    tool: "semantic-gate",
    ruleId: `semantic/${c.category}`,
    category: c.category,
    severity: c.severity,
    normalizedSeverity: c.severity,
    message: c.title,
    location: { path: c.path, line: c.line },
    blocking: false,
    waived: waived.includes(c.id),
    candidateId: c.id,
  }));
  const result = {
    partial: false,
    decision: "failed",
    complete: true,
    startedAt: "2026-12-16T12:00:00.000Z",
    finishedAt: "2026-12-16T12:05:00.000Z",
    findings,
    semanticRun: { methods: [method], outcome: { state: "completed", calls: 2, conclusion: { findings: conclusion }, investigation: { module: { id: method }, candidates } } },
  };
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
  fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify({ rigor: "standard", scope: { resolution: { mode: "full" } } }));
  return dir;
}

const candidate = (id, extra) => ({ id, path: "app.js", line: 1, severity: "important", category: "security", rationale: "-", reportedBy: { stage: "hunt", context: "hunt" }, limitations: [], ...extra });

function review(ws) {
  // A1 and B1 name one root-cause key; A1 and A2 name CWE-89 at nearby lines; C1 says "SQL injection" at a nearby line.
  const dirs = [
    writeRun(
      ws,
      RUN_A,
      "general-review",
      [
        candidate("C1", { status: "confirmed", title: "Query built from the id", details: { root_cause_key: "rc-find-sql", cwe: "CWE-89", root_cause: "The id is concatenated into the SQL text." } }),
        candidate("C2", { status: "needs-validation", line: 2, severity: "suggestion", title: "Unparameterized query", details: { cwe: "CWE-89" } }),
      ],
      ["C2"],
    ),
    writeRun(ws, RUN_B, "security-audit", [candidate("C1", { status: "confirmed", severity: "blocking", title: "Injection in find", details: { root_cause_key: "rc-find-sql" } })]),
    writeRun(ws, RUN_C, "variant-analysis", [
      candidate("C1", { status: "open", line: 3, title: "SQL injection risk in lookup" }),
      candidate("C2", { status: "open", path: "other.js", line: 40, title: "Verbose error page" }),
    ]),
  ];
  semantic.writeSelection(ws.home, ws.wsId, {
    schemaVersion: 1,
    selectionId: RUN_A,
    createdAt: "2026-12-16T12:00:00.000Z",
    methods: [
      { method: "general-review", runId: RUN_A },
      { method: "security-audit", runId: RUN_B },
      { method: "variant-analysis", runId: RUN_C },
    ],
    finishedAt: "2026-12-16T12:10:00.000Z",
  });
  return dirs;
}

const snapshot = (dirs) => dirs.map((d) => fs.readFileSync(path.join(d, "result.json"), "utf8"));
const get = (ws, kind, id) => route("GET").handler({ params: { kind, id }, query: {}, server: ws.server }).json;
const put = (ws, kind, id, body) => route("PUT").handler({ params: { kind, id }, query: {}, body, server: ws.server }).json;

test("four occurrences of three methods: group, separate one, read it back, undo it; every link and waiver stays", () => {
  const ws = workspace();
  try {
    const dirs = review(ws);
    const records = snapshot(dirs);

    // The computed group: four occurrences of three methods, provisional because C1 is tied only by keywords and a line.
    const first = get(ws, "selection", RUN_A);
    assert.equal(first.revision, 0);
    const g = first.groups;
    assert.equal(g.preference.state, "absent");
    assert.deepEqual(g.counts, { groups: 1, occurrences: 5 });
    assert.equal(g.groups.length, 1);
    const group = g.groups[0];
    assert.deepEqual(group.members, [A1, A2, B1, C1]);
    assert.deepEqual([...new Set(group.members.map((r) => g.members[r].method))].sort(), ["general-review", "security-audit", "variant-analysis"]);
    assert.equal(group.provisional, true, "the keyword-only member makes the group a possible association");
    assert.equal(group.explanation, "The id is concatenated into the SQL text.");
    const kinds = group.signals.map((s) => s.kind);
    for (const k of ["explicit-key", "cwe", "keywords", "location"]) assert.ok(kinds.includes(k), `signal ${k}: ${JSON.stringify(group.signals)}`);
    assert.ok(group.signals.some((s) => s.kind === "explicit-key" && s.detail === "rc-find-sql"));
    assert.ok(group.conflicts.includes("severity") && group.conflicts.includes("waiver"), JSON.stringify(group.conflicts));
    assert.deepEqual(g.ungrouped, [C2]);
    // Every member keeps what is its own.
    assert.deepEqual([g.members[A1].runId, g.members[A1].candidateId, g.members[A1].severity, g.members[A1].recordedStatus, g.members[A1].waived], [RUN_A, "C1", "important", "confirmed", false]);
    assert.deepEqual([g.members[A2].severity, g.members[A2].recordedStatus, g.members[A2].waived], ["suggestion", "needs-validation", true]);
    assert.deepEqual([g.members[B1].method, g.members[B1].severity], ["security-audit", "blocking"]);
    assert.ok(Array.isArray(g.members[A1].proof) && g.members[A1].proof.length > 0);
    // The evidence of the review shows the same section, its fact and a row per member.
    const evidence = reviewEvidence(ws.home, ws.wsId, { kind: "selection", id: RUN_A });
    assert.deepEqual(evidence.unavailable, []);
    assert.deepEqual(evidence.sections.groups.counts, { groups: 1, occurrences: 5 });
    assert.deepEqual(evidence.phases.verdict.find((f) => f.key === "semev_groups_fact"), { mascot: "verdict", key: "semev_groups_fact", count: 1, of: 5 });
    assert.deepEqual(evidence.byOccurrence.groups[C1], { group: "G1", provisional: true, siblings: [A1, A2, B1] });
    assert.equal(evidence.byOccurrence.groups[C2], undefined);

    // Separate the falsely grouped C1, and read it back.
    const separated = put(ws, "selection", RUN_A, { revision: 0, separated: [{ ref: C1, from: [A1, A2, B1] }] });
    assert.equal(separated.revision, 1);
    const read = get(ws, "selection", RUN_A);
    assert.equal(read.revision, 1);
    assert.equal(read.groups.preference.state, "ok");
    assert.deepEqual(read.groups.groups.map((x) => x.members), [[A1, A2, B1]]);
    assert.equal(read.groups.groups[0].provisional, false, "a key and a named CWE tie the rest firmly");
    assert.deepEqual(read.groups.ungrouped, [C1, C2]);
    assert.deepEqual(read.groups.separated, [{ ref: C1, from: [A1, A2, B1], applies: true }]);
    assert.deepEqual(read.groups.counts, { groups: 1, occurrences: 5 });
    assert.equal(read.groups.members[A2].waived, true, "a waived member stays waived");
    const rows = reviewEvidence(ws.home, ws.wsId, { kind: "selection", id: RUN_A }).byOccurrence.groups;
    assert.deepEqual(rows[C1], { group: null, separatedFrom: [A1, A2, B1] });
    // The choice is stored outside the checkout, in the data folder.
    const file = groupPreferenceFile(ws.home, ws.wsId, { kind: "selection", id: RUN_A });
    assert.ok(file.startsWith(ws.home) && !file.startsWith(ws.dir) && fs.existsSync(file), file);
    assert.equal(fs.existsSync(path.join(ws.dir, "evidence")), false);
    for (const d of dirs) assert.equal(fs.existsSync(path.join(d, "evidence", "correlation.json")), false, "nothing writes the correlation artifact");

    // A late answer that read revision 0 cannot undo the newer choice.
    assert.throws(() => put(ws, "selection", RUN_A, { revision: 0, separated: [] }), (e) => e.status === 409 && e.code === "GROUPS_REVISION_STALE" && e.details.revision === 1);
    // A separation that names no occurrence of the report is refused.
    assert.throws(() => put(ws, "selection", RUN_A, { revision: 1, separated: [{ ref: C1, from: [A1] }, { ref: "sem_20261216T130000Z_dddddddd/C9", from: [A1] }] }), (e) => e.status === 400 && e.code === "GROUPS_MEMBER_UNKNOWN");

    // Undo: the computed group is back, with every original reference.
    const undone = put(ws, "selection", RUN_A, { revision: 1, separated: [] });
    assert.equal(undone.revision, 2);
    assert.deepEqual(undone.groups.groups.map((x) => x.members), [[A1, A2, B1, C1]]);
    assert.deepEqual(undone.groups.separated, []);
    assert.deepEqual(Object.keys(undone.groups.members).sort(), [A1, A2, B1, C1, C2].sort());
    for (const ref of [A1, A2, B1, C1, C2]) {
      const m = undone.groups.members[ref];
      assert.equal(`${m.runId}/${m.candidateId}`, ref, "the original link of every member");
      assert.ok(semantic.readSemanticRun(ws.home, ws.wsId, m.runId), `the review of ${ref} still opens`);
    }
    assert.equal(undone.groups.members[A2].waived, true);

    // Nothing of a run changed: its result, its findings, its waivers and its verdict.
    assert.deepEqual(snapshot(dirs), records);
  } finally {
    ws.cleanup();
  }
});

test("a run report and the queue report with the same id keep separate preferences", () => {
  const ws = workspace();
  try {
    review(ws);
    // The run report holds only the general review's two occurrences: one firm group by CWE at nearby lines.
    const run = get(ws, "run", RUN_A);
    assert.deepEqual(run.groups.groups.map((x) => x.members), [[A1, A2]]);
    assert.equal(run.groups.groups[0].provisional, false);
    put(ws, "run", RUN_A, { revision: 0, separated: [{ ref: A2, from: [A1] }] });
    assert.deepEqual(get(ws, "run", RUN_A).groups.groups, []);
    // The queue that starts with the same run has its own file and none of that choice.
    const queue = get(ws, "selection", RUN_A);
    assert.equal(queue.revision, 0);
    assert.equal(queue.groups.preference.state, "absent");
    assert.deepEqual(queue.groups.groups.map((x) => x.members), [[A1, A2, B1, C1]]);
    // A queue addressed by any of its runs is the same report.
    assert.deepEqual(get(ws, "selection", RUN_B).report, { kind: "selection", id: RUN_A });
    assert.notEqual(groupPreferenceFile(ws.home, ws.wsId, { kind: "run", id: RUN_A }), groupPreferenceFile(ws.home, ws.wsId, { kind: "selection", id: RUN_A }));
    // An unknown report is not found.
    assert.throws(() => get(ws, "run", "sem_20261216T130000Z_dddddddd"), (e) => e.status === 404 && e.code === "REPORT_NOT_FOUND");
    // The write is classified for the governed lock: it writes the data folder only.
    assert.equal(MUTATING_ROUTES["PUT /api/semantic/reports/:kind/:id/groups"], "data-folder");
  } finally {
    ws.cleanup();
  }
});

test("a corrupt preference file falls back to the computed groups; a separation whose member is gone stops applying", () => {
  const ws = workspace();
  try {
    review(ws);
    const report = { kind: "selection", id: RUN_A };
    const file = groupPreferenceFile(ws.home, ws.wsId, report);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ not json");
    const corrupt = get(ws, "selection", RUN_A);
    assert.equal(corrupt.groups.preference.state, "unreadable");
    assert.equal(corrupt.revision, 0);
    assert.deepEqual(corrupt.groups.groups.map((x) => x.members), [[A1, A2, B1, C1]]);
    assert.deepEqual(reviewEvidence(ws.home, ws.wsId, report).unavailable, []);
    // A file that names another report is not used either.
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, report: { kind: "run", id: RUN_A }, revision: 3, separated: [{ ref: C1, from: [A1] }] }));
    assert.equal(get(ws, "selection", RUN_A).groups.preference.state, "unreadable");
    // The next choice replaces it from revision 0.
    assert.equal(put(ws, "selection", RUN_A, { revision: 0, separated: [{ ref: C1, from: [A1, A2, B1] }] }).revision, 1);

    // A stored separation naming a member that is no longer in the review stops applying, with a notice, and may be undone.
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, report, revision: 4, separated: [{ ref: C1, from: [`${RUN_C}/C7`] }] }));
    const stale = get(ws, "selection", RUN_A);
    assert.deepEqual(stale.groups.separated, [{ ref: C1, from: [`${RUN_C}/C7`], applies: false }]);
    assert.deepEqual(stale.groups.groups.map((x) => x.members), [[A1, A2, B1, C1]]);
    const kept = put(ws, "selection", RUN_A, { revision: 4, separated: [{ ref: C1, from: [`${RUN_C}/C7`] }] });
    assert.equal(kept.revision, 5, "a stored separation that stopped applying may be kept as it is");
    assert.deepEqual(put(ws, "selection", RUN_A, { revision: 5, separated: [] }).groups.separated, []);
  } finally {
    ws.cleanup();
  }
});

test("the detailed copy for the agent lists each group with its members and their requirements, in both languages", () => {
  const ws = workspace();
  try {
    review(ws);
    put(ws, "selection", RUN_A, { revision: 0, separated: [{ ref: C1, from: [A1, A2, B1] }] });
    const selection = semantic.findSelection(ws.home, ws.wsId, RUN_A);
    const report = semantic.selectionFinalReport(ws.home, ws.wsId, selection, false);
    const evidence = reviewEvidence(ws.home, ws.wsId, { kind: "selection", id: RUN_A });
    const en = dataBlock(words("en").agentText(report, evidence, "detailed"));
    assert.ok(en.includes("## Findings that may share a cause"), en);
    assert.ok(en.includes("1 cause group over 5 occurrences; 2 not grouped."), en);
    const line = en.split("\n").find((l) => l.startsWith("- G1, shared cause"));
    assert.ok(line && line.includes(A1) && line.includes(A2) && line.includes(B1) && !line.includes(C1), en);
    assert.ok(en.includes(`${C1} is shown apart from ${A1}, ${A2}, ${B1}`), en);
    for (const ref of [A1, A2, B1]) assert.ok(en.split("\n").some((l) => l.trim().startsWith(`- ${ref} (`)), `${ref} listed with its own state:\n${en}`);
    assert.ok(en.split("\n").some((l) => l.includes(A2) && l.includes("Waived.")), en);
    assert.ok(en.split("\n").filter((l) => l.startsWith("    Acceptance:")).length === 3, en);
    assert.ok(en.includes(`Not grouped: ${C1}, ${C2}.`), en);
    // The concise copy names the group but not each member's requirements.
    const concise = dataBlock(words("en").agentText(report, evidence, "concise"));
    assert.ok(concise.includes("- G1, shared cause") && !concise.split("\n").some((l) => l.startsWith("    Acceptance:")), concise);
    const pt = dataBlock(words("pt-BR").agentText(report, evidence, "detailed"));
    assert.ok(pt.includes("## Achados que podem ter a mesma causa"), pt);
    assert.ok(pt.includes("- G1, causa comum"), pt);
    assert.ok(pt.split("\n").some((l) => l.includes(A2) && l.includes("Dispensado.")), pt);
  } finally {
    ws.cleanup();
  }
});
