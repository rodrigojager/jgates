import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Validator parity of the security audit with the upstream checks (CF4): each row that adds a rejection has an answer
// the earlier JGates accepted and this one refuses, with the reason it gives. Three kinds of refusal are told apart:
// a rejected answer (the stage's check refuses the model's artifact, which then gets its one repair turn), an
// inconsistent final ledger (the host's report says what does not hold) and an invalid prior carry (a unit of the
// baseline ledger is not carried into the new plan). The verdict row, already refused before, is checked by its message.
// Every model is the deterministic fake auditor: no test spends model tokens.

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..");
const auditor = await import(pathToFileURL(path.join(ROOT, "tests", "v2", "fixtures", "cloudflare", "auditor.mjs")).href);
const { FIXTURES, FINGERPRINT, fakeAuditor, load, runAudit, setupWorkspace } = auditor;
const cf = (await load("core/semantic-modules/index.js")).securityAudit;
const checks = await load("core/semantic-modules/cloudflare/checks.js");
const records = await load("core/semantic-modules/cloudflare/records.js");

const material = cf.loadVendored();
const ORDINARY = "ATTACK-CLASSES.md#Injection";
const COMPANION_CLASS = [...material.blocks.values()].find((b) => b.kind === "class").ref;
const REFS = { surface: "src/routes.js#GET /users", boundary: "src/db.js#bound parameters", subsystem: "src", attack_class: ORDINARY };
const CTX = { seen: new Set(), lines: () => null, readable: () => true };

const planUnit = (over = {}) => ({ canonical_refs: REFS, starting_paths: ["src/routes.js"], selected_companion_blocks: [], excluded_blocks: [], status: "planned", ...over });
const plan = (units) => checks.checkCoveragePlan(material)({ architecture: "One handler.", units }, CTX);

test("rejected answer: a planned unit that excludes its own attack class (ordinary or companion class) refuses the plan", () => {
  // The same plan without the self-exclusion is accepted: the exclusion alone makes the difference.
  assert.equal(plan([planUnit()]).ok, true);
  const other = planUnit({ excluded_blocks: [{ block: "WEB-PROTOCOL-AND-AUTH.md#Ordinary CSRF", reason: "GET only" }] });
  assert.equal(plan([other]).ok, true, "excluding another block is still accepted");
  // The baseline kept an ordinary self-exclusion in the unit and silently dropped a companion one; both are refused now.
  const ordinary = plan([planUnit({ excluded_blocks: [{ block: ORDINARY, reason: "not relevant" }] })]);
  assert.equal(ordinary.ok, false);
  assert.ok(ordinary.problems.some((p) => /units\[0\]: excluded_blocks names the unit's own attack class ATTACK-CLASSES\.md#Injection/.test(p)), JSON.stringify(ordinary.problems));
  const companion = plan([planUnit({ canonical_refs: { ...REFS, attack_class: COMPANION_CLASS }, excluded_blocks: [{ block: COMPANION_CLASS, reason: "not relevant" }] })]);
  assert.equal(companion.ok, false);
  assert.ok(companion.problems.some((p) => /excluded_blocks names the unit's own attack class/.test(p)), JSON.stringify(companion.problems));
});

test("rejected answer: a critic's missing unit that excludes its own attack class refuses the critic's answer", () => {
  const accepted = { [checks.STAGE.plan]: plan([planUnit()]).value };
  const critic = (missing) => checks.checkCritic(material)({ summary: "s", missing_units: [missing], reassign_ids: [], resolved_prior_leads: [], stop: false }, { ...CTX, accepted });
  const missing = { ...planUnit({ canonical_refs: { ...REFS, surface: "src/routes.js#POST /users" } }), reason: "POST /users has no unit" };
  assert.equal(critic(missing).ok, true);
  const refused = critic({ ...missing, excluded_blocks: [{ block: ORDINARY, reason: "x" }] });
  assert.equal(refused.ok, false);
  assert.ok(refused.problems.some((p) => /missing_units\[0\]: excluded_blocks names the unit's own attack class/.test(p)), JSON.stringify(refused.problems));
});

test("inconsistent ledger: an ordinary block that is not the unit's class, a unit excluding its ordinary block, a fingerprint with no record", () => {
  const unit = plan([planUnit()]).value.units[0];
  const ordinary = (ref) => material.blocks.get(ref)?.kind === "ordinary";
  assert.deepEqual(cf.validateLedger([unit], { ordinary }), [], "the planned unit is consistent");
  const wrongBlock = cf.validateLedger([{ ...unit, ordinary_attack_class_block: "ATTACK-CLASSES.md#Access control" }]);
  assert.ok(wrongBlock.some((p) => /ordinary_attack_class_block differs from canonical_refs\.attack_class/.test(p)), JSON.stringify(wrongBlock));
  const cleared = cf.validateLedger([{ ...unit, ordinary_attack_class_block: null }], { ordinary });
  assert.ok(cleared.some((p) => /ordinary_attack_class_block is missing for the ordinary class/.test(p)), JSON.stringify(cleared));
  assert.deepEqual(cf.validateLedger([{ ...unit, ordinary_attack_class_block: null }]), [], "without the material the cleared block is not judged");
  const selfExcluded = cf.validateLedger([{ ...unit, excluded_blocks: [{ block: ORDINARY, reason: "x" }] }]);
  assert.ok(selfExcluded.some((p) => /the unit excludes its own ordinary block/.test(p)), JSON.stringify(selfExcluded));
  const check = { agent_id: "hunting", reviewed_paths: ["src/routes.js"], invariant: "i", method: "source", result: "r", artifact: null };
  const candidate = { ...unit, status: "candidate", state: "examined", agent_id: "hunting", reviewed_paths: ["src/routes.js"], local_checks: [check], result_fingerprints: [FINGERPRINT] };
  assert.deepEqual(cf.validateLedger([candidate], { records: new Set([FINGERPRINT]) }), []);
  const dangling = cf.validateLedger([candidate], { records: new Set() });
  assert.ok(dangling.some((p) => new RegExp(`result fingerprint ${FINGERPRINT} has no record`).test(p)), JSON.stringify(dangling));
});

test("inconsistent final ledger: a decided record that no unit links is an invalid evidence reference and the audit is incomplete", async () => {
  const ws = setupWorkspace("cf-unlinked", FIXTURES.vulnerable);
  try {
    // The critic reassigns the only candidate unit: its fingerprints are cleared, the record is still decided.
    const unitId = cf.coverageId(REFS);
    const critic = { summary: "The unit's evidence is thin; reassign it.", missing_units: [], reassign_ids: [unitId], resolved_prior_leads: [], stop: false };
    const r = await runAudit(ws, { script: fakeAuditor({ coverageId: cf.coverageId, critic }) });
    const findings = r.json("findings.json");
    assert.equal(findings.length, 1);
    assert.equal(r.json("coverage-ledger.json").some((u) => u.result_fingerprints.includes(FINGERPRINT)), false, "no unit links the record");
    const gaps = r.investigation.coverage.gaps.filter((g) => g.code === "EVIDENCE_REFERENCE_INVALID");
    assert.ok(gaps.some((g) => g.reason === `${FINGERPRINT}: the record is linked from no coverage unit`), JSON.stringify(r.investigation.coverage.gaps));
    const meta = r.json("run-metadata.json");
    assert.equal(meta.run_status, "incomplete");
    assert.equal(meta.incomplete_reason, "evidence_reference_invalid");
  } finally {
    ws.cleanup();
  }
});

test("invalid prior carry: a baseline unit whose ordinary block is not its class is not carried, and the plan says why", async () => {
  const ws = setupWorkspace("cf-carry", FIXTURES.vulnerable);
  try {
    const first = await runAudit(ws, { script: fakeAuditor({ coverageId: cf.coverageId }) });
    // A second covered unit in the baseline ledger, on another surface, with an ordinary block that is not its class.
    const ledgerFile = first.audit("coverage-ledger.json");
    const ledger = JSON.parse(fs.readFileSync(ledgerFile, "utf8"));
    const injection = ledger.find((u) => u.canonical_refs.attack_class === ORDINARY);
    const refs = { ...injection.canonical_refs, surface: "src/routes.js#GET /users/export" };
    const bad = { ...injection, canonical_refs: refs, coverage_id: cf.coverageId(refs), status: "covered", state: "examined", result_fingerprints: [], unresolved: [], ordinary_attack_class_block: "ATTACK-CLASSES.md#Access control" };
    fs.writeFileSync(ledgerFile, `${JSON.stringify([...ledger, bad].sort((a, b) => (a.coverage_id < b.coverage_id ? -1 : 1)), null, 2)}\n`);
    const second = await runAudit(ws, { scope: { mode: "full", baseline: first.result.runId }, script: fakeAuditor({ coverageId: cf.coverageId }) });
    const planStage = second.investigation.stages.find((s) => s.id === "coverage-planning");
    assert.equal(planStage.state, "completed", "the planner's answer itself is accepted");
    const problems = planStage.contexts[0].artifact.problems;
    assert.ok(problems.some((p) => p.includes(`prior unit ${bad.coverage_id}`) && /is not carried: .*ordinary_attack_class_block differs from canonical_refs\.attack_class/.test(p)), JSON.stringify(problems));
    const secondLedger = second.json("coverage-ledger.json");
    assert.equal(secondLedger.some((u) => u.coverage_id === bad.coverage_id), false, "the baseline carried it; it is not carried now");
    assert.equal(second.json("run-metadata.json").ledger_validation.ok, true);
  } finally {
    ws.cleanup();
  }
});

test("rejected answer: a record line above 2147483647 is refused where the file's line count is unknown", () => {
  const ctx = { seen: new Set(["src/routes.js"]), lines: () => null };
  const at = (line) => ({ fingerprint: "a:b", title: "t", description: "d", claimed_root_cause: "c", reason: "guard", trace: [{ kind: "sink", file: "src/routes.js", line, scope: "f", description: "x" }], evidence: [{ file: "src/routes.js", line: 5, description: "x" }] });
  assert.equal(records.MAX_LINE, 2147483647);
  assert.ok("record" in cf.checkRecord(at(2147483647), "rejected", ctx), "the bound itself is accepted");
  const over = cf.checkRecord(at(2147483648), "rejected", ctx);
  assert.ok(over.problems.some((p) => /trace\[0\]: src\/routes\.js:2147483648 points to no line of the file/.test(p)), JSON.stringify(over.problems));
  // Where the line count is known, it stays the bound, as before.
  assert.ok("problems" in cf.checkRecord(at(11), "rejected", { ...ctx, lines: () => 10 }));
});

test("verdict message: a replacement record without a known verdict names the allowed values", () => {
  const record = { fingerprint: "a:b", verdict: "confirmed", trace: [], evidence: [] };
  const candidate = { id: "C1", path: "src/routes.js", confirmation: "confirmed", details: { record } };
  const verify = checks.checkVerification();
  for (const verdict of [undefined, "maybe"]) {
    const r = verify({ decision: "replace", reason: "re-read", record: { verdict, fingerprint: "a:b" } }, { ...CTX, candidate });
    assert.equal(r.ok, false);
    assert.deepEqual(r.problems, ["a replacement record names its verdict branch: record.verdict must be one of confirmed, needs_validation, rejected"]);
  }
});
