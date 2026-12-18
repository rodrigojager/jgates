import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

// The proposal inventory (core/semantic-evidence/sections/proposals, the Fit phase): built from the runs' proposals
// files, never by walking findings, so an approved review's preventive proposal is listed; each proposal is grouped by
// the status of the finding its method recorded, counted once; two runs with the same local id each open their own
// source through GET /api/semantic/proposals/:run/:id; a reproduction's proposal is listed under the earlier review's
// finding; an absent, an unreadable, an invalid and a changed proposals file are each reported as what they are, and
// list no item. `jgates regressions list` and `show` print the same projection.

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(here, "..", "dist");
const MAIN = path.join(DIST, "cli", "main.js");
const load = (rel) => import(pathToFileURL(path.join(DIST, rel)).href);

const semantic = await load("core/semantic/index.js");
const { workspaceId } = await load("core/ids/index.js");
const { reviewEvidence } = await load("core/semantic-evidence/build.js");
const { proposalInventory, PROPOSALS_SECTION } = await load("core/semantic-evidence/sections/proposals.js");
const { EVIDENCE_SECTIONS } = await load("core/semantic-evidence/registry.js");
const { PROPOSALS_FILE, readRunProposals, findProposal } = await load("core/regressions/proposals.js");
const proposalRoutes = (await load("server/routes/semantic-proposals.js")).routes;
const evidenceRoutes = (await load("server/routes/semantic-evidence.js")).routes;
const route = (routes, method, routePath) => routes.find((r) => r.method === method && r.path === routePath);
const getProposal = route(proposalRoutes, "GET", "/api/semantic/proposals/:run/:id");
const getRunEvidence = route(evidenceRoutes, "GET", "/api/semantic/runs/:id/evidence");
const getSelectionEvidence = route(evidenceRoutes, "GET", "/api/semantic/selections/:id/evidence");

const temps = [];
test.after(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const tmp = (prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
};
const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");

function workspace() {
  const dir = tmp("jg-semprop-ws-");
  const home = tmp("jg-semprop-home-");
  fs.writeFileSync(path.join(dir, "stock.js"), "exports.sum = (a, b) => a - b;\n");
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: dir }).status, 0);
  const wsId = workspaceId(dir);
  const server = { home, workspace: { id: wsId, path: dir, name: "inventory" }, policyMode: false, log: () => undefined };
  return { dir, home, wsId, server };
}

let clock = 0;
/** A run id one second after the previous one, so the runs sort in the order they are written. */
const runId = () => {
  clock += 1;
  const at = new Date(Date.UTC(2026, 11, 16, 10, 0, clock));
  const stamp = at.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return `sem_${stamp}_${crypto.randomBytes(4).toString("hex")}`;
};

/** A settled run written by hand: its decision, findings and the candidates of its investigation. */
function writeRun(ws, id, { methods = ["property-reasoning"], decision = "failed", candidates = [] } = {}) {
  const dir = path.join(semantic.semanticRunsDir(ws.home, ws.wsId), id);
  fs.mkdirSync(path.join(dir, "evidence"), { recursive: true });
  const investigation = { candidates, artifacts: { record: "evidence/investigation.json", contexts: [] } };
  const result = {
    partial: false,
    decision,
    complete: true,
    startedAt: "2026-12-16T10:00:00.000Z",
    finishedAt: "2026-12-16T10:05:00.000Z",
    semanticRun: { methods, outcome: { state: "completed", calls: 2, conclusion: { findings: [] }, investigation } },
  };
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
  fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify({ rigor: "standard", scope: { resolution: { mode: "full" } } }));
  fs.writeFileSync(path.join(dir, "evidence", "investigation.json"), JSON.stringify(investigation));
  return dir;
}

const candidate = (id, status, title = `Candidate ${id}`) => ({ id, status, title, path: "stock.js", line: 1, severity: "important", category: "correctness" });

/** One proposed test as a method writes it. */
function testProposal(id, { method = "property-reasoning", occurrence = null, invariant = null, file = `p-${id.toLowerCase()}.test.mjs`, content, execution = null, runIdOf }) {
  const body = content ?? `import test from "node:test";\ntest("${id}", () => {});\n`;
  return {
    id,
    kind: "test",
    runner: "node-test",
    file,
    content: body,
    sha256: sha(body),
    title: `Proposal ${id}`,
    rationale: `Why ${id}`,
    origin: { runId: runIdOf, method, stage: "invariants", candidate: occurrence ? occurrence.split("/")[1] : null, candidateStatus: null, invariant, occurrence },
    execution,
    status: "proposed",
  };
}

/** Writes the proposals file of a run and lists its digest in the run's investigation record, as the executor does. */
function writeProposals(dir, proposals, { list = true } = {}) {
  const id = path.basename(dir);
  const text = `${JSON.stringify({ schemaVersion: 1, kind: "semantic-regression-proposals", runId: id, method: proposals[0]?.origin.method ?? "property-reasoning", note: "-", proposals }, null, 2)}\n`;
  const file = path.join(dir, ...PROPOSALS_FILE.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  if (list) listDigest(dir, sha(text));
  return file;
}

function listDigest(dir, digest) {
  const resultFile = path.join(dir, "result.json");
  const result = JSON.parse(fs.readFileSync(resultFile, "utf8"));
  const record = result.semanticRun.outcome.investigation;
  record.artifacts.module = [{ path: PROPOSALS_FILE, sha256: digest }];
  fs.writeFileSync(resultFile, JSON.stringify(result));
  fs.writeFileSync(path.join(dir, "evidence", "investigation.json"), JSON.stringify(record));
}

const runEvidence = (ws, id) => getRunEvidence.handler({ params: { id }, query: {}, server: ws.server }).json.evidence;
const inspect = (ws, run, id, query = {}) => getProposal.handler({ params: { run, id }, query, server: ws.server }).json.proposal;
const refusal = (fn) => {
  try {
    fn();
  } catch (error) {
    return { status: error.status, code: error.code, message: error.message };
  }
  assert.fail("expected a refusal");
};
const cli = (ws, ...args) => spawnSync(process.execPath, [MAIN, "regressions", ...args, "--cwd", ws.dir], { encoding: "utf8", env: { ...process.env, JGATES_HOME: ws.home, JGATES_LOCALE: "en", NO_COLOR: "1" } });

test("the section is registered under Fit as its primary section", () => {
  assert.ok(EVIDENCE_SECTIONS.includes(PROPOSALS_SECTION));
  assert.equal(PROPOSALS_SECTION.id, "proposals");
  assert.equal(PROPOSALS_SECTION.phase, "fit");
  assert.equal(PROPOSALS_SECTION.primary, true);
  assert.equal(EVIDENCE_SECTIONS.filter((s) => s.phase === "fit" && s.primary).length, 1);
});

test("an approved review with only a preventive proposal exposes it", () => {
  const ws = workspace();
  const id = runId();
  const dir = writeRun(ws, id, { decision: "passed", candidates: [] });
  writeProposals(dir, [testProposal("P1", { invariant: "I1", runIdOf: id })]);

  const evidence = runEvidence(ws, id);
  const inventory = evidence.sections.proposals;
  assert.ok(inventory, "an approved review still lists its proposal");
  assert.equal(inventory.total, 1);
  assert.deepEqual(inventory.groups.preventive, [`${id}/P1`]);
  assert.deepEqual(inventory.unlinked, []);
  assert.deepEqual(inventory.files, [{ runId: id, state: "ok" }]);
  const item = inventory.items[0];
  assert.deepEqual(Object.keys(item).sort(), ["because", "digest", "file", "invariant", "kind", "labels", "method", "occurrence", "purpose", "ref", "runId", "runner", "scenario", "stage", "target", "title"].sort());
  assert.equal(item.scenario, null, "a test carries no scenario");
  assert.deepEqual(item.labels, ["generated"], "no attempt of it is recorded");
  assert.equal(item.occurrence, null);
  assert.equal(item.invariant, "I1");
  assert.ok(!JSON.stringify(inventory).includes('test("P1"'), "the inventory carries no body");
  assert.deepEqual(evidence.phases.fit.filter((f) => f.key.startsWith("semev_proposals_")), [
    { mascot: "fit", key: "semev_proposals_recorded", count: 1 },
    { mascot: "fit", key: "semev_proposals_executed", count: 0, of: 1 },
    { mascot: "fit", key: "semev_proposals_proven", count: 0, of: 1 },
  ]);
});

test("a review with one proposal in each group counts five once, from the proposals file", () => {
  const ws = workspace();
  const id = runId();
  const dir = writeRun(ws, id, {
    candidates: [candidate("C1", "confirmed"), candidate("C2", "needs-validation"), candidate("C3", "open"), candidate("C4", "rejected")],
  });
  writeProposals(dir, [
    testProposal("P1", { occurrence: `${id}/C1`, runIdOf: id, execution: { executedAt: "2026-12-16T10:04:00.000Z", outcome: "failed" } }),
    testProposal("P2", { occurrence: `${id}/C2`, runIdOf: id }),
    testProposal("P3", { occurrence: `${id}/C3`, runIdOf: id }),
    testProposal("P4", { occurrence: `${id}/C4`, runIdOf: id }),
    testProposal("P5", { invariant: "I9", runIdOf: id }),
  ]);
  const inventory = runEvidence(ws, id).sections.proposals;
  assert.equal(inventory.total, 5);
  assert.equal(inventory.items.length, 5);
  assert.equal(inventory.executed, 1);
  assert.deepEqual(inventory.groups, {
    confirmed: [`${id}/P1`],
    needsValidation: [`${id}/P2`],
    unresolved: [`${id}/P3`],
    dismissed: [`${id}/P4`],
    preventive: [`${id}/P5`],
  });
  assert.deepEqual(inventory.unlinked, []);
  const all = Object.values(inventory.groups).flat();
  assert.equal(new Set(all).size, all.length, "each proposal is in one group");

  // The same projection in the terminal.
  const listed = cli(ws, "list", "--json");
  assert.equal(listed.status, 0, listed.stderr);
  const doc = JSON.parse(listed.stdout);
  assert.deepEqual(doc.inventory.groups, inventory.groups);
  assert.equal(doc.inventory.total, 5);
  const text = cli(ws, "list");
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /5 proposals recorded, 1 with execution evidence/);
  for (const n of [1, 2, 3, 4, 5]) assert.ok(text.stdout.includes(`${id}/P${n}`), text.stdout);
  const shown = cli(ws, "show", `${id}/P2`);
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /Group: About a finding that needs validation/);
  assert.match(shown.stdout, new RegExp(`About: ${id}/C2`));
  const shownJson = JSON.parse(cli(ws, "show", `${id}/P2`, "--json").stdout);
  assert.deepEqual(shownJson.item, inventory.items.find((i) => i.ref === `${id}/P2`));
  assert.equal(shownJson.group, "needsValidation");
});

test("two runs with the same local id each open their own source, and a changed digest is refused", () => {
  const ws = workspace();
  const a = runId();
  const b = runId();
  writeProposals(writeRun(ws, a), [testProposal("P1", { invariant: "I1", runIdOf: a, content: 'import test from "node:test";\ntest("first run", () => {});\n' })]);
  writeProposals(writeRun(ws, b), [testProposal("P1", { invariant: "I1", runIdOf: b, content: 'import test from "node:test";\ntest("second run", () => {});\n' })]);
  semantic.writeSelection(ws.home, ws.wsId, { schemaVersion: 1, selectionId: a, createdAt: "2026-12-16T10:00:00.000Z", methods: [{ method: "property-reasoning", runId: a }, { method: "property-reasoning", runId: b }] });

  const inventory = getSelectionEvidence.handler({ params: { id: a }, query: {}, server: ws.server }).json.evidence.sections.proposals;
  assert.equal(inventory.total, 2);
  assert.deepEqual(inventory.items.map((i) => i.ref), [`${a}/P1`, `${b}/P1`]);
  const [first, second] = inventory.items;
  const one = inspect(ws, a, "P1", { digest: first.digest });
  const two = inspect(ws, b, "P1", { digest: second.digest });
  assert.match(one.body, /first run/);
  assert.match(two.body, /second run/);
  assert.equal(one.item.ref, `${a}/P1`);
  assert.equal(two.item.ref, `${b}/P1`);
  assert.equal(one.group, "preventive");

  // The digest the screen listed is checked again: another run's digest is not this proposal.
  assert.equal(refusal(() => inspect(ws, a, "P1", { digest: second.digest })).code, "PROPOSAL_CHANGED");
  assert.equal(refusal(() => inspect(ws, a, "P7")).code, "PROPOSAL_NOT_FOUND");
  assert.equal(refusal(() => inspect(ws, "sem_20261216T235959Z_00000000", "P1")).code, "RUN_NOT_FOUND");
});

test("the body is returned with its control characters escaped", () => {
  const ws = workspace();
  const id = runId();
  writeProposals(writeRun(ws, id), [testProposal("P1", { invariant: "I1", runIdOf: id, content: 'import test from "node:test";\n// \u001b[31mred\u001b[0m\ttab\ntest("x", () => {});\n' })]);
  const body = inspect(ws, id, "P1").body;
  assert.ok(!body.includes("\u001b"), body);
  assert.ok(body.includes("\\u001b[31mred"), body);
  assert.ok(body.includes("\ttab\n"), "line feeds and tabs stay");
});

test("a reproduction's proposal is listed under the earlier review's finding, not the reproduction's own candidate", () => {
  const ws = workspace();
  const earlier = runId();
  writeRun(ws, earlier, { methods: ["general-review"], candidates: [candidate("C1", "needs-validation", "Negative stock")] });
  const reproduction = runId();
  const dir = writeRun(ws, reproduction, { methods: ["confirm-by-reproduction"], candidates: [candidate("C1", "confirmed", "Reproducer of Negative stock")] });
  writeProposals(dir, [
    testProposal("P1", { method: "confirm-by-reproduction", occurrence: `${earlier}/C1`, runIdOf: reproduction, file: "stock-negative.test.mjs", execution: { executedAt: "2026-12-16T10:06:00.000Z", outcome: "failed", finding: { runId: earlier, candidateId: "C1" } } }),
    // A finding that is not a review of this project is never guessed: the proposal is unlinked, with its reason.
    testProposal("P2", { method: "confirm-by-reproduction", occurrence: "sem_20261216T000000Z_deadbeef/C1", runIdOf: reproduction, file: "stock-other.test.mjs" }),
  ]);
  const inventory = runEvidence(ws, reproduction).sections.proposals;
  const item = inventory.items.find((i) => i.ref === `${reproduction}/P1`);
  assert.equal(item.occurrence, `${earlier}/C1`);
  assert.deepEqual(inventory.groups.needsValidation, [`${reproduction}/P1`], "grouped by the earlier review's finding as it stands");
  assert.deepEqual(inventory.groups.confirmed, [], "never by the reproduction run's own candidate");
  assert.deepEqual(inventory.unlinked, [{ ref: `${reproduction}/P2`, reason: "occurrence-not-found" }]);
  assert.equal(inventory.executed, 1);
  const detail = inspect(ws, reproduction, "P1");
  assert.equal(detail.occurrence.ref, `${earlier}/C1`);
  assert.equal(detail.occurrence.title, "Negative stock");
});

test("an absent, an unreadable, an invalid and a changed proposals file are each reported as what they are", () => {
  const ws = workspace();
  const absent = runId();
  const absentDir = writeRun(ws, absent);
  assert.deepEqual(readRunProposals(absentDir), { state: "absent", proposals: [] });
  assert.equal(runEvidence(ws, absent).sections.proposals, undefined, "a review without proposals has no inventory to show");

  const unreadable = runId();
  const unreadableDir = writeRun(ws, unreadable);
  fs.mkdirSync(path.join(unreadableDir, ...PROPOSALS_FILE.split("/")), { recursive: true });
  assert.equal(readRunProposals(unreadableDir).state, "unreadable");

  const invalid = runId();
  const invalidDir = writeRun(ws, invalid);
  const invalidFile = path.join(invalidDir, ...PROPOSALS_FILE.split("/"));
  fs.mkdirSync(path.dirname(invalidFile), { recursive: true });
  fs.writeFileSync(invalidFile, '{"kind":"something-else"}');
  listDigest(invalidDir, sha('{"kind":"something-else"}'));
  assert.equal(readRunProposals(invalidDir).state, "invalid");

  const changed = runId();
  const changedDir = writeRun(ws, changed);
  const changedFile = writeProposals(changedDir, [testProposal("P1", { invariant: "I1", runIdOf: changed })]);
  const doc = JSON.parse(fs.readFileSync(changedFile, "utf8"));
  doc.proposals[0].content = 'import test from "node:test";\ntest("tampered", () => {});\n';
  doc.proposals[0].sha256 = sha(doc.proposals[0].content);
  fs.writeFileSync(changedFile, JSON.stringify(doc));
  assert.equal(readRunProposals(changedDir).state, "changed");
  // A file the record does not list is not one the run wrote.
  const unlisted = runId();
  const unlistedDir = writeRun(ws, unlisted);
  writeProposals(unlistedDir, [testProposal("P1", { invariant: "I1", runIdOf: unlisted })], { list: false });
  assert.equal(readRunProposals(unlistedDir).state, "changed");

  for (const [id, state] of [[unreadable, "unreadable"], [invalid, "invalid"], [changed, "changed"]]) {
    const inventory = runEvidence(ws, id).sections.proposals;
    assert.deepEqual(inventory.files, [{ runId: id, state }]);
    assert.equal(inventory.total, 0, `${state}: no item is listed`);
    assert.deepEqual(inventory.items, []);
    const refused = refusal(() => inspect(ws, id, "P1"));
    assert.equal(refused.status, 409);
    assert.equal(refused.code, `PROPOSALS_${state.toUpperCase()}`);
  }
  // A changed proposal is still refused as changed by the commands that act on it.
  assert.equal(findProposal(ws.home, ws.wsId, `${changed}/P1`)?.tampered, true);

  const text = cli(ws, "list");
  assert.equal(text.status, 0, text.stderr);
  assert.ok(text.stdout.includes(`The proposals file of review ${changed} changed after the review recorded it`), text.stdout);
  assert.ok(text.stdout.includes(`The proposals of review ${unreadable} cannot be read`), text.stdout);
  assert.ok(text.stdout.includes(`The proposals file of review ${invalid} is not a proposals document`), text.stdout);
  assert.ok(!text.stdout.includes("tampered"), "the changed content is never listed");
});

test("the inventory reads only what its context gives", () => {
  const ctx = {
    runs: [{ runId: "sem_20261216T100000Z_aaaaaaaa" }],
    scrub: (s) => s.replace("secret", "[masked]"),
    occurrenceOf: () => null,
    proposalsOf: () => ({ state: "ok", proposals: [{ id: "P1", kind: "scenario", title: "A secret scenario", rationale: "-", origin: { runId: "sem_20261216T100000Z_aaaaaaaa", method: "general-review", stage: "hunt", candidate: null, candidateStatus: null, invariant: null, occurrence: null }, execution: null, status: "proposed" }] }),
  };
  const inventory = proposalInventory(ctx);
  assert.equal(inventory.items[0].kind, "scenario");
  assert.equal(inventory.items[0].runner, null);
  assert.equal(inventory.items[0].file, null);
  assert.equal(inventory.items[0].digest, null);
  assert.equal(inventory.items[0].title, "A [masked] scenario");
  assert.deepEqual(inventory.unlinked, [{ ref: "sem_20261216T100000Z_aaaaaaaa/P1", reason: "no-finding" }]);
});
