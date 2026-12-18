// A dependent series on the queue screen and in the final report (A36): a chain base → A → B → C reviewed by two
// methods gives four slices (three steps and the whole), so eight reviews. One defect is seen in the middle step only,
// one from the first step on (it is in every slice), and one only in the whole. The queue reads one row per slice with
// its cells inside; the report counts each defect once with the first slice it was seen in, words the three
// observations as observations (first seen in, seen only in the whole, not seen at the tip), never as causes, and each
// with the state of the slice it rests on. With the last slice cancelled the slice keeps its state and no phase card
// reads done; a queue without a series reads as before. The runs are written by hand, as the reviews would record them.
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
const { createReportText, sliceRows, slicePhaseCounts, DATA_BEGIN, DATA_END } = await load("core/semantic/report-text.js");
const { SEMANTIC_MASCOTS, countSemanticPhases } = await load("core/semantic-mascots/index.js");

const I18N = path.resolve(here, "..", "src", "i18n");
const catalog = (area, locale) => JSON.parse(fs.readFileSync(path.join(I18N, `${area}.${locale}.json`), "utf8"));
/** The words of the report as the terminal reads them. */
function words(locale = "en") {
  const merged = catalog("semantic-report", locale);
  const fill = (text, params = {}) =>
    text
      .replace(/\{(\w+), plural, one \{([^}]*)\} other \{([^}]*)\}\}/g, (_, name, one, other) => (Number(params[name]) === 1 ? one : other).replace(/#/g, String(params[name])))
      .replace(/\{(\w+)\}/g, (whole, name) => (name in params ? String(params[name]) : whole));
  return createReportText({ t: (key, params) => (key in merged ? fill(merged[key], params) : key), tOr: (key, fallback) => (key in merged ? merged[key] : fallback) });
}

const temps = [];
test.after(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jg-series-report-"));
  temps.push(root);
  const dir = path.join(root, "ws");
  const home = path.join(root, "home");
  fs.mkdirSync(dir);
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(dir, "app.js"), "exports.answer = () => 42;\n");
  return { dir, home, wsId: workspaceId(dir) };
}

// ---- the chain ------------------------------------------------------------------------------------------------------

const C = { base: "0".repeat(40), a: "a".repeat(40), b: "b".repeat(40), c: "c".repeat(40) };
const SLICES = [
  { index: 0, label: "series-base → feat-a", base: C.base, target: C.a, kind: "step" },
  { index: 1, label: "feat-a → feat-b", base: C.a, target: C.b, kind: "step" },
  { index: 2, label: "feat-b → feat-c", base: C.b, target: C.c, kind: "step" },
  { index: 3, label: "series-base → feat-c", base: C.base, target: C.c, kind: "whole" },
];
const SERIES = { base: C.base, commits: [{ ref: "feat-a", commit: C.a }, { ref: "feat-b", commit: C.b }, { ref: "feat-c", commit: C.c }] };
const METHODS = ["general-review", "security-audit"];

/** The three defects, each with its root-cause key (what links its occurrences across slices and methods). */
const DEFECTS = {
  // Present from the first step on: every slice sees it.
  inherited: { key: "rc-inherited", category: "correctness", title: "Answer ignores its input", path: "app.js", line: 1, severity: "important", slices: [0, 1, 2, 3] },
  // Present in the middle step only: introduced and gone again before the tip.
  transient: { key: "rc-transient", category: "correctness", title: "Doubling overflows", path: "b.js", line: 1, severity: "blocking", slices: [1] },
  // Present only in the whole: no step shows it on its own.
  combined: { key: "rc-combined", category: "integration", title: "Answer and doubling disagree", path: "b.js", line: 1, severity: "important", slices: [3] },
};

const runId = (n) => `sem_20261216T12${String(n).padStart(2, "0")}00Z_${String(n).padStart(8, "0")}`;

/** A settled run written by hand: its conclusion's findings (each naming its candidate) and its investigation. */
function writeRun(ws, id, method, decision, defects) {
  const dir = path.join(semantic.semanticRunsDir(ws.home, ws.wsId), id);
  fs.mkdirSync(dir, { recursive: true });
  // Each method words a defect its own way: only the root-cause key ties them.
  const candidates = defects.map((d, i) => ({ id: `C${i + 1}`, status: "confirmed", severity: d.severity, category: d.category, title: `${d.title} (${method})`, path: d.path, line: d.line, details: { root_cause_key: d.key } }));
  const conclusion = candidates.map((c) => ({ candidateId: c.id, severity: c.severity, confirmation: "confirmed", category: c.category, message: `${c.title}: -`, path: c.path, line: c.line }));
  const cancelled = decision === "cancelled";
  const result = {
    partial: false,
    decision,
    complete: !cancelled,
    startedAt: "2026-12-16T12:00:00.000Z",
    finishedAt: "2026-12-16T12:05:00.000Z",
    findings: [],
    semanticRun: { methods: [method], outcome: { state: cancelled ? "cancelled" : "completed", ...(cancelled ? { reason: "cancelled" } : {}), calls: 2, durationMs: 60000, conclusion: { findings: conclusion }, investigation: { module: { id: method }, candidates } } },
  };
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
  fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify({ rigor: "standard", scope: { resolution: { mode: "incremental" } } }));
}

/**
 * The series: four slices of two methods. `lastSlice`: "done" (both reviews of the whole ran), or "cancelled" (the
 * first was cancelled before it saw anything and the second never ran).
 */
function series(ws, lastSlice = "done") {
  const cells = [];
  let n = 0;
  for (const slice of SLICES) {
    for (const method of METHODS) {
      const id = runId(n++);
      cells.push({ slice, method, runId: id });
      const seen = Object.values(DEFECTS).filter((d) => d.slices.includes(slice.index));
      if (slice.kind === "whole" && lastSlice === "cancelled") {
        if (method === METHODS[0]) writeRun(ws, id, method, "cancelled", []);
        continue;
      }
      writeRun(ws, id, method, seen.length > 0 ? "failed" : "passed", seen);
    }
  }
  const selection = {
    schemaVersion: 1,
    selectionId: cells[0].runId,
    createdAt: "2026-12-16T12:00:00.000Z",
    series: SERIES,
    cells,
    methods: cells.map((c) => ({ method: c.method, runId: c.runId })),
    finishedAt: "2026-12-16T12:30:00.000Z",
    ...(lastSlice === "cancelled" ? { stopped: "cancelled" } : {}),
  };
  semantic.writeSelection(ws.home, ws.wsId, selection);
  return semantic.findSelection(ws.home, ws.wsId, selection.selectionId);
}

/** The mascots snapshot of one review: every phase done when it completed, none when it was cancelled. */
const snapshotOf = (state) => ({ mascots: SEMANTIC_MASCOTS.map((mascot) => ({ mascot, state: state === "cancelled" ? "cancelled" : "done" })) });

/** The phase cards of a series as the report screen counts them: each slice over the reviews of it that ran. */
function phaseCards(report) {
  const ran = new Set(["passed", "failed", "incomplete", "invalid", "cancelled"]);
  return slicePhaseCounts(sliceRows(report).map((row) => ({ state: row.state, phases: countSemanticPhases(row.reviews.filter((r) => r.runId && ran.has(r.state)).map((r) => snapshotOf(r.state))) })));
}

const findingOf = (report, defect) => {
  const found = report.findings.filter((f) => f.category === defect.category && f.locations.some((l) => l.path === defect.path) && f.title.startsWith(defect.title));
  assert.equal(found.length, 1, `${defect.title} is one finding`);
  return found[0];
};

// ---- the tests ------------------------------------------------------------------------------------------------------

test("a series of three changes and two methods shows four slice rows on the queue, each with its two cells", () => {
  const ws = workspace();
  const selection = series(ws);
  const view = semantic.selectionView(ws.home, ws.wsId, selection, false);
  assert.equal(view.entries.length, 8);
  assert.equal(view.rows.length, 4, "one row per slice");
  assert.deepEqual(view.rows.map((r) => r.slice.index), [0, 1, 2, 3]);
  assert.deepEqual(view.rows.map((r) => r.slice.kind), ["step", "step", "step", "whole"]);
  for (const row of view.rows) {
    assert.deepEqual(row.cells.map((c) => c.method), METHODS, "each slice holds one cell per method");
    assert.ok(row.cells.every((c) => c.slice.index === row.slice.index));
  }
  // The inherited defect is in every slice, so every slice asks for changes.
  assert.deepEqual(view.rows.map((r) => r.state), ["failed", "failed", "failed", "failed"]);
});

test("the report counts each defect once with the first slice it was seen in, and words the three observations as observations", () => {
  const ws = workspace();
  const report = semantic.selectionFinalReport(ws.home, ws.wsId, series(ws), false);
  assert.ok(report.series, "the report of a series carries its observations");
  assert.deepEqual(report.series.slices.map((s) => s.index), [0, 1, 2, 3]);
  assert.equal(report.reviews.length, 8);
  // The reviews are grouped by slice, each carrying its slice.
  assert.deepEqual(report.reviews.map((r) => r.slice.index), [0, 0, 1, 1, 2, 2, 3, 3]);

  // Twelve records (the inherited defect 4 slices × 2 methods, the transient and the combined 1 × 2 each), three findings.
  assert.equal(report.records, 2 * 4 + 2 + 2);
  assert.equal(report.findings.length, 3, "each defect is counted once, across slices and methods");
  const inherited = findingOf(report, DEFECTS.inherited);
  const transient = findingOf(report, DEFECTS.transient);
  const combined = findingOf(report, DEFECTS.combined);
  assert.equal(inherited.records, 8);
  assert.equal(inherited.refs.length, 8, "every occurrence stays listed under the one finding");
  assert.equal(report.series.firstSeenAt[inherited.key], 0);
  assert.equal(report.series.firstSeenAt[transient.key], 1);
  assert.equal(report.series.firstSeenAt[combined.key], 3);

  // Seen only in the whole: the combined defect's two occurrences of the whole slice.
  assert.deepEqual([...report.series.wholeOnly].sort(), [...combined.refs].sort());
  // Not seen at the tip: the transient defect, by its first occurrence; the inherited one is at the tip.
  assert.equal(report.series.absentAtTip.length, 1);
  assert.ok(transient.refs.includes(report.series.absentAtTip[0]));

  const w = words("en");
  const text = w.plainText(report);
  const notes = (f) => w.seriesNotes(report, f);
  assert.deepEqual(notes(inherited), ["First seen in series-base → feat-a (step): changes needed, 2 of 2 reviews complete."]);
  assert.deepEqual(notes(transient), ["First seen in feat-a → feat-b (step): changes needed, 2 of 2 reviews complete.", "Not seen at the tip: series-base → feat-c (whole series): changes needed, 2 of 2 reviews complete."]);
  assert.deepEqual(notes(combined), ["First seen in series-base → feat-c (whole series): changes needed, 2 of 2 reviews complete.", "Seen only in the whole series: series-base → feat-c (whole series): changes needed, 2 of 2 reviews complete."]);
  // Observations, never causes.
  for (const word of [/introduc/i, /interaction/i, /\bfixed\b/i]) assert.doesNotMatch(text, word);
  assert.match(text, /Slices of the series:/);
  for (const slice of SLICES) assert.ok(text.includes(slice.label), `the text lists ${slice.label}`);

  // The copy for the agent keeps the slices (typed references) inside the data markers.
  // The markers are their own lines (the instructions name them too, so the first mention is not the data block).
  const agent = w.agentText(report).split("\n");
  const begin = agent.indexOf(DATA_BEGIN);
  const end = agent.indexOf(DATA_END);
  const heading = agent.findIndex((l) => l.includes("Slices of the series"));
  assert.ok(begin >= 0 && heading > begin && heading < end);
  // Portuguese has the same words.
  assert.match(words("pt-BR").plainText(report), /Visto primeiro em/);

  // Every phase completed in every slice: each card reads done, counted over four slices.
  const cards = phaseCards(report);
  assert.equal(cards.length, 6);
  assert.ok(cards.every((c) => c.state === "done" && c.done === 4 && c.total === 4));
});

test("a cancelled last slice keeps its state, no phase card reads done, and the observations rest on that state", () => {
  const ws = workspace();
  const selection = series(ws, "cancelled");
  const view = semantic.selectionView(ws.home, ws.wsId, selection, false);
  assert.equal(view.rows.length, 4);
  assert.deepEqual(view.rows[3].cells.map((c) => c.state), ["cancelled", "not-run"]);
  assert.equal(view.rows[3].state, "cancelled", "the slice keeps the cancel");

  const report = semantic.selectionFinalReport(ws.home, ws.wsId, selection, false);
  const rows = sliceRows(report);
  assert.deepEqual(rows.map((r) => r.state), ["failed", "failed", "failed", "cancelled"]);
  assert.equal(rows[3].complete, 0);
  assert.equal(rows[3].applicable, 2);
  // A clean tip erases nothing: the failed middle step stays, and both defects of the steps are still counted once.
  assert.equal(report.findings.length, 2);
  const transient = findingOf(report, DEFECTS.transient);
  assert.equal(report.series.firstSeenAt[transient.key], 1);
  // The whole saw nothing because it was cancelled: what it did not see is said with its state beside it.
  const w = words("en");
  assert.ok(w.seriesNotes(report, transient).includes("Not seen at the tip: series-base → feat-c (whole series): cancelled, 0 of 2 reviews complete."));
  assert.deepEqual(report.series.wholeOnly, []);

  const cards = phaseCards(report);
  assert.equal(cards.length, 6);
  for (const card of cards) {
    assert.notEqual(card.state, "done", `${card.mascot} is not done over a series with a cancelled slice`);
    assert.equal(card.total, 4, "the cancelled slice is counted");
    assert.equal(card.done, 3);
  }
});

test("a queue without a series reads as before: no series, no slice on its reviews, one row per review", () => {
  const ws = workspace();
  const ids = [runId(50), runId(51)];
  writeRun(ws, ids[0], "general-review", "failed", [DEFECTS.inherited]);
  writeRun(ws, ids[1], "security-audit", "passed", []);
  const selection = {
    schemaVersion: 1,
    selectionId: ids[0],
    createdAt: "2026-12-16T12:00:00.000Z",
    methods: [
      { method: "general-review", runId: ids[0] },
      { method: "security-audit", runId: ids[1] },
    ],
    finishedAt: "2026-12-16T12:10:00.000Z",
  };
  semantic.writeSelection(ws.home, ws.wsId, selection);
  const read = semantic.findSelection(ws.home, ws.wsId, ids[0]);
  const view = semantic.selectionView(ws.home, ws.wsId, read, false);
  assert.equal(view.series, null);
  assert.equal(view.rows.length, 2);
  assert.ok(view.rows.every((r) => r.slice === null && r.cells.length === 1));
  assert.deepEqual(view.rows.map((r) => r.state), view.entries.map((e) => e.state));

  const report = semantic.selectionFinalReport(ws.home, ws.wsId, read, false);
  assert.equal("series" in report, false);
  assert.ok(report.reviews.every((r) => !("slice" in r)));
  // Findings are put together by category and title, as before.
  assert.equal(report.findings.length, 1);
  assert.equal(report.findings[0].key, `${DEFECTS.inherited.category}|${DEFECTS.inherited.title.toLowerCase()} (general-review)`);
  const w = words("en");
  assert.deepEqual(w.seriesNotes(report, report.findings[0]), []);
  const text = w.plainText(report);
  assert.doesNotMatch(text, /Slices of the series|First seen in|Not seen at the tip|Seen only in the whole/);
  assert.deepEqual(sliceRows(report), []);
});
