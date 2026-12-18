// V2-20: a generated regression is adopted into Quality. Property reasoning (run from the CLI with the scripted mock
// provider) proposes a property test for a violated pagination bound; the proposal stays out of the project, its Quality
// plan and JGates' shipped packs. It is validated in a container of the tools image (the fake engine replays the
// recorded container run), previewed, and adopted only by the explicit `jgates regressions incorporate <run>/<id>
// --approve --token <token>`, which runs the test again in a container and applies exactly the previewed change set.
// The approved files are committed in this scratch repository only, and the project is cloned into a new folder with a
// fresh data folder: no review store, no model. There, Quality runs the adopted check with no provider call, passing on
// the corrected code and failing on the reintroduced fault, under the existing tests mascot. The manifest route links the
// check to its review and proposal, and the proposal to its last Quality run, where the review is in the store, and
// shows the check with no link, and no error, on the fresh clone.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { PAGINATE_BAD, PAGINATE_GOOD, PROPERTY_TEST, PROPERTY_TEST_NAME, ROOT, TOOLS_IMAGE_ID, cliFor, containerEnv, load, propertyScript, readJson, replayedTests, semanticRuns, setupWorkspace, testContainers, treeHash } from "./fixtures/complementary-b/helpers.mjs";

const SHIPPED = [path.join(ROOT, "jgates", "packs"), path.join(ROOT, "jgates", "src", "builtin", "templates")];
const ADOPTED_FILES = [`.jgates/regressions/${PROPERTY_TEST_NAME}`, ".jgates/regressions/run.mjs", ".jgates/regressions/evidence.schema.json", ".jgates/regressions/manifest.json", ".jgates/templates/jgates-regressions.yml", "jgates.yml"];

test("V2-20: a property test proposed by a Semantic method becomes a Quality regression only by explicit approval of its preview, and a fresh clone runs it with no provider call, passing on the fix and failing on the reintroduced fault", async () => {
  const { workspaceId } = await load("core/ids/index.js");
  const { projectMascots } = await load("core/mascots/index.js");
  const manifestRoute = (await load("server/routes/regressions.js")).routes.find((r) => r.method === "GET" && r.path === "/api/regressions/manifest");
  // A Quality-valid project (schemaVersion, a project profile that selects unit checks) whose semantic provider is the scripted mock.
  const profiles = ["schemaVersion: 1", "profiles:", "  reg:", "    label: Regressions", "    checks:", '      "capability:unit": { enabled: true }', '      "tool:quality-bridge": { enabled: false }', ""].join("\n");
  const ws = setupWorkspace("v2-20", { "src/paginate.js": PAGINATE_BAD, ".jgates/profiles.yml": profiles }, { extra: ["schemaVersion: 1", "selection:", "  profile: reg"] });
  const cli = cliFor(ws);
  const shippedBefore = SHIPPED.map(treeHash);
  const manifestOf = (home, dir) => manifestRoute.handler({ server: { home, workspace: { id: workspaceId(dir), path: dir, name: "v2-20" } } }).json.manifest;
  try {
    // 1. The Semantic run (property reasoning, selected explicitly) confirms the violated bound and proposes its test.
    const projectBefore = treeHash(ws.dir);
    const sem = cli(["semantic", "run", "--cwd", ws.dir, "--method", "property-reasoning", "--json"], { script: propertyScript(["src/paginate.js", "jgates.yml"]) });
    assert.ok(sem.doc, sem.out + sem.err);
    const outcome = sem.doc.semanticRun.outcome;
    assert.equal(outcome.investigation.module.id, "property-reasoning");
    assert.equal(outcome.investigation.candidates[0].status, "confirmed");
    assert.ok(outcome.calls > 0, "the proposal came from the model");
    assert.equal(treeHash(ws.dir), projectBefore, "the Semantic run wrote nothing in the project");

    // 2. The proposal exists only as review evidence: no Quality plan includes it.
    const listed = cli(["regressions", "list", "--cwd", ws.dir, "--json"]);
    assert.equal(listed.code, 0, listed.err);
    assert.equal(listed.doc.inventory.items.length, 1);
    const proposal = listed.doc.inventory.items[0];
    const ref = proposal.ref;
    assert.equal(ref, `${sem.doc.runId}/P1`);
    assert.equal(proposal.file, PROPERTY_TEST_NAME);
    assert.equal(listed.doc.adoption[ref], null);
    const planBefore = cli(["plan", "--cwd", ws.dir, "--json"]);
    assert.ok(planBefore.doc, planBefore.out + planBefore.err);
    const items = (doc) => [...doc.plan.groups.willRun, ...doc.plan.groups.notApplicableOrDisabled];
    assert.ok(!items(planBefore.doc).some((i) => String(i.tool ?? i.id).startsWith("regression-")), "no regression check before adoption");

    // 3. Without the explicit approval nothing is executed or written.
    const refused = cli(["regressions", "incorporate", ref, "--cwd", ws.dir, "--json"]);
    assert.equal(refused.code, 3);
    assert.equal(refused.doc.error.code, "APPROVAL_REQUIRED");
    assert.equal(treeHash(ws.dir), projectBefore);

    // 4. A validation in a container of the tools image (it fails on the bad source: it shows the defect), then the
    // preview of the Quality adoption with its warning. Neither writes in the project.
    const validated = cli(["regressions", "validate", ref, "--cwd", ws.dir, "--json"], { env: containerEnv(ws) });
    assert.equal(validated.code, 0, validated.out + validated.err);
    assert.equal(validated.doc.validation.run.outcome, "failed");
    const preview = cli(["regressions", "incorporate", ref, "--preview", "--cwd", ws.dir, "--json"]);
    assert.equal(preview.code, 0, preview.out + preview.err);
    assert.deepEqual(preview.doc.preview.changeSet.changes.map((c) => c.path), ADOPTED_FILES);
    assert.ok(preview.doc.preview.warnings.some((w) => w.code === "TARGET_FAILS"), "a test that still fails carries its warning");
    assert.equal(treeHash(ws.dir), projectBefore, "validating and previewing wrote nothing in the project");

    // 5. The approval of that preview: a fresh validation in a container reaches the same verdict, then exactly the
    // previewed files, jgates.yml last. The test never runs on the host and the project folder is never mounted.
    const incorporated = cli(["regressions", "incorporate", ref, "--approve", "--token", preview.doc.preview.token, "--cwd", ws.dir, "--json"], { env: containerEnv(ws) });
    assert.equal(incorporated.code, 0, incorporated.out + incorporated.err);
    const reg = incorporated.doc.incorporated;
    assert.deepEqual(incorporated.doc.files, ADOPTED_FILES);
    assert.equal(incorporated.doc.diff, preview.doc.preview.diff);
    assert.equal(incorporated.doc.validation.run.outcome, "failed");
    assert.equal(incorporated.doc.validation.runtime.mode, "container");
    assert.equal(incorporated.doc.validation.run.container.image, TOOLS_IMAGE_ID);
    assert.deepEqual(replayedTests(ws).map((r) => r.recording), ["paginate-bound-too-large", "paginate-bound-too-large"]);
    for (const container of testContainers(ws)) {
      assert.equal(container.network, "none");
      assert.deepEqual(container.command, ["node", "--test-reporter=tap", `.jgates/regressions/${PROPERTY_TEST_NAME}`]);
      assert.ok(container.mounts.every((m) => !String(m.src).startsWith(ws.dir)), "the project folder is never mounted");
    }
    assert.equal(fs.readFileSync(path.join(ws.dir, ".jgates", "regressions", PROPERTY_TEST_NAME), "utf8"), PROPERTY_TEST);
    assert.equal(fs.existsSync(path.join(ws.dir, ".jgates", "regressions", ".adoption-journal.json")), false);
    const manifest = readJson(path.join(ws.dir, ".jgates", "regressions", "manifest.json"));
    assert.deepEqual(manifest.regressions[0].origin, { runId: sem.doc.runId, method: "property-reasoning", stage: "invariants", candidate: "C1", candidateStatus: "confirmed", invariant: "I1", occurrence: `${sem.doc.runId}/C1`, proposal: "P1" });
    assert.equal(manifest.regressions[0].approval.explicit, true);
    assert.equal(manifest.regressions[0].validation.container.network, "none");
    const again = cli(["regressions", "incorporate", ref, "--approve", "--cwd", ws.dir, "--json"], { env: containerEnv(ws) });
    assert.equal(again.doc.error.code, "ALREADY_INCORPORATED");
    const planAfter = cli(["plan", "--cwd", ws.dir, "--json"]);
    const item = items(planAfter.doc).find((i) => i.tool === reg.tool);
    assert.ok(item, JSON.stringify(items(planAfter.doc).map((i) => i.id)));
    assert.equal(item.adapter, "generic-command");
    assert.ok(item.limitations.some((l) => l.includes(sem.doc.runId) && /without any model call/.test(l)), "the plan shows its provenance");
    // The check sits under the existing tests mascot; the other five domains read the same as before the adoption.
    const before = projectMascots({ plan: planBefore.doc.plan }).domains;
    const after = projectMascots({ plan: planAfter.doc.plan }).domains;
    assert.deepEqual(after.map((d) => d.domain), before.map((d) => d.domain), "adoption adds no domain");
    assert.ok(after.find((d) => d.domain === "tests").checks.some((c) => c.id === `${reg.tool}#unit`));
    assert.deepEqual(after.filter((d) => d.domain !== "tests"), before.filter((d) => d.domain !== "tests"));

    // 6. A Quality run where the review is in the store: the check links to its review and proposal, and the proposal
    // to that run.
    const noModel = { SEMANTIC_GATE_MOCK_TOOL_SCRIPT: path.join(ws.root, "no-script-any-call-fails.json") };
    const here = cli(["run", "--cwd", ws.dir, "--only", `tool:${reg.tool}`, "--no-interactive", "--json"], { env: noModel });
    assert.ok(here.doc, here.out + here.err);
    assert.equal(here.doc.decision, "failed", "the bad source still holds the defect");
    const linked = manifestOf(ws.home, ws.dir);
    assert.equal(linked.state, "ok");
    assert.deepEqual([linked.regressions[0].ref, linked.regressions[0].reviewAvailable], [ref, true]);
    assert.deepEqual(linked.regressions[0].lastRun && [linked.regressions[0].lastRun.runId, linked.regressions[0].lastRun.state], [here.doc.runId, "failed"]);

    // 7. The approved files are versioned in this scratch repository only, and the project is cloned with a fresh data
    // folder: no review store, no model.
    ws.git("add", "-A");
    ws.git("commit", "-q", "-m", "adopt the generated regression");
    const clone = path.join(ws.root, "clone");
    const cloned = spawnSync("git", ["clone", "-q", ws.dir, clone], { encoding: "utf8", env: ws.env });
    assert.equal(cloned.status, 0, cloned.stderr);
    const freshHome = path.join(ws.root, "fresh-home");
    fs.mkdirSync(freshHome);
    const fresh = { ...noModel, JGATES_HOME: freshHome };
    const semanticBefore = semanticRuns(freshHome);
    const runClone = () => cli(["run", "--cwd", clone, "--only", `tool:${reg.tool}`, "--no-interactive", "--json"], { env: fresh });

    fs.writeFileSync(path.join(clone, "src", "paginate.js"), PAGINATE_GOOD);
    const good = runClone();
    assert.equal(good.code, 0, good.out + good.err);
    assert.equal(good.doc.decision, "passed");
    const goodEvidence = readJson(path.join(good.doc.runDir, "outputs", "generic-command", reg.tool, "evidence.json"));
    assert.deepEqual([goodEvidence.ok, goodEvidence.modelCalls, goodEvidence.tests.fail, goodEvidence.sha256Matches], [true, 0, 0, true]);

    fs.writeFileSync(path.join(clone, "src", "paginate.js"), PAGINATE_BAD);
    const bad = runClone();
    assert.ok(bad.doc, bad.out + bad.err);
    assert.equal(bad.code, 1, bad.out + bad.err);
    assert.equal(bad.doc.decision, "failed");
    const badStage = bad.doc.stages.find((s) => s.id === `${reg.tool}#unit`);
    assert.equal(badStage.state, "completed");
    assert.equal(badStage.blockingViolations, 1);
    const badEvidence = readJson(path.join(bad.doc.runDir, "outputs", "generic-command", reg.tool, "evidence.json"));
    assert.deepEqual([badEvidence.ok, badEvidence.modelCalls, badEvidence.sha256Matches], [false, 0, true]);
    assert.ok(badEvidence.tests.fail > 0);
    assert.equal(badEvidence.provenance.runId, sem.doc.runId);
    for (const doc of [good.doc, bad.doc]) assert.ok(!doc.semantic || doc.semantic.requested !== true, "the Quality run requested no model review");
    assert.deepEqual(semanticRuns(freshHome), semanticBefore, "no Semantic run, no provider call during the Quality runs");
    // The check in the clone's tests mascot, as in the original.
    const clonePlan = cli(["plan", "--cwd", clone, "--json"], { env: fresh });
    assert.ok(projectMascots({ plan: clonePlan.doc.plan, result: bad.doc }).domains.find((d) => d.domain === "tests").checks.some((c) => c.id === `${reg.tool}#unit`));

    // 8. On the clone the check is listed with its last run and no link to a review that is not in its store.
    const unlinked = manifestOf(freshHome, clone);
    assert.equal(unlinked.state, "ok");
    assert.deepEqual([unlinked.regressions[0].ref, unlinked.regressions[0].reviewAvailable], [ref, false]);
    assert.deepEqual(unlinked.regressions[0].lastRun && [unlinked.regressions[0].lastRun.runId, unlinked.regressions[0].lastRun.state], [bad.doc.runId, "failed"]);

    // 9. Shipped packs and built-in templates never receive a proposal.
    assert.deepEqual(SHIPPED.map(treeHash), shippedBefore);
  } finally {
    ws.cleanup();
  }
});
