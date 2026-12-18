// Post-patch validation (method `post-patch-validation`), an original JGates method (the Trail of Bits post-patch-
// validation skill is a reference for the question it asks; no upstream text is used). Does the reproducer fail before
// the patch and pass after it, without a nearby regression? The host answers by execution, never the model: the model
// chooses (or writes) the reproducer and the nearby tests, the host runs them in isolated fixtures of both ends of the
// patch, each file in an ephemeral container of the tools image (core/regressions runner: no network, read-only tree
// and root, the step user, limits, removed when it ends; the project folder is never mounted), and an independent
// context judges every failure the runs show. No test runs as a host process.
//
//   inputs        the patch: an incremental scope with a resolved base commit and changed code; the changed test files
//                 of the patch and the runnable test files near the change (host facts); a container engine with the
//                 tools image (or JGates running inside the image); the workspace's dependency volume when prepared
//   hypothesis    the patch fixes the defect its reproducer shows, and breaks no test near it
//   method        reproducer (explore, one context): the defect, the changed code it lives in, the reproducer (a test the
//                              patch adds or changes, or a test module it writes in the changed file’s language) and the nearby tests to keep green;
//                              once that artifact is valid (its settle step), the host builds the before fixture (base
//                              commit) and the after fixture (target) from the files the run may read, runs the reproducer
//                              and the nearby tests in both, in containers, and turns each failure into a candidate (not
//                              reproduced before, still failing after, nearby regression)
//                 assessment (validate, a fresh context per candidate, with the execution records): is the failure the
//                              patch's, the reproducer's or the environment's
//   output        evidence/post-patch-validation/execution.json (every run: fixture end, file, outcome, TAP summary, masked
//                 output, the facts of its container: image digest, network none, read-only tree, user, limits; a
//                 record of the earlier host sandbox listed its permission flags there instead) and evidence/post-patch-validation/validation.json (reproduced, fixed, regressions,
//                 evidence basis "execution"); a reproducer the model wrote that failed before and passed after becomes a
//                 regression proposal (evidence/regressions/proposals.json) with that execution evidence
//   claims        the reproducer declares its asserting case, the failure text it shows while the defect exists, a
//                 valid-path control (and a boundary and an independent control when it has them) and the stress cases
//                 it exercises (interruption, retry, delayed completion, competing caller): named cases of the same file.
//                 Each run at each end is appended as an attempt (origin "method", claimed defect-present before and
//                 defect-absent after) bound to the claim: the finding, the asserting case, both snapshots, the patch
//                 identity and the test digest. What the attempts show is patchOutcome, the one rule a patch check
//                 (core/regressions/patch-check.ts) also applies: the repair closes only when the original failure was
//                 reproduced and is gone, every declared control ran on both ends and holds, and no stress case broke,
//                 with behavioral evidence (a source-only reproducer never closes it). A not-reproduced or not-fixed
//                 original failure, a broken control (a regression candidate, as a broken neighbour) and a broken
//                 stress case become candidates the assessment interprets; everything else the outcome leaves open is
//                 a gap with its reason. Without execution the method is unavailable.
//   applicability not applicable without a patch (POST_PATCH_NO_PATCH: no incremental scope with a base, or no changed code)
//                 or, asked by the run before any context starts, without a container engine or the tools image (the
//                 engine's own code: ENGINE_NOT_INSTALLED, ENGINE_STOPPED, UNSUPPORTED_PLATFORM, IMAGE_MISSING). Without
//                 prepared dependencies a test that needs a package ends as error and the run says so
//                 (DEPENDENCIES_NOT_PREPARED)
//   overlap       the differential review argues what a change breaks from source; the Quality test checks run the
//                 project's suites on the current tree only. This module adds the observed before/after behavior of one
//                 reproducer and the nearby tests, in isolation, which neither provides.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { translator } from "../../../i18n/index.js";
import { openTarget } from "../../semantic-scope/index.js";
import type { ArtifactCandidate, ArtifactCheck, ArtifactCheckContext, InvestigationModule, ModuleApplicability, ModuleApplicabilityInput, ModuleBriefInput, ModuleFinalizeInput, ModuleFinalizeOutput } from "../../semantic-executor/index.js";
import { checkProposedTest, NO_EXPECTATION, proposalsFile, PYTEST_PROPOSAL_PATTERN, REGRESSIONS_DIR, sha256, type ExpectedFailure, type TestProposal } from "../../regressions/proposals.js";
import { removeFixture, writeFixture, type Fixture, type FixtureFile } from "../../regressions/fixture.js";
import { finalizeView, proposalTarget } from "../../regressions/capabilities.js";
import { DEPENDENCIES_NOT_PREPARED, TEST_RECIPES, WORKSPACE_COPY_UNAVAILABLE, dependencyMountPoints, notRunTest, recipeFor, runTestFile, testEnvironment, testRuntime, type TestRecipe, type TestRun, type TestRunnerId } from "../../regressions/runner.js";
import { appendAttempt, placementOf, treeManifest, type TestAttempt } from "../../regressions/observations.js";
import { PATCH_STRESS_KINDS, patchOutcome, type PatchClaim, type PatchOutcome, type PatchStressCase } from "../../semantic-evidence/sections/patch.js";
import { resolveHome } from "../../home/index.js";
import { workspaceId } from "../../ids/index.js";
import { briefJson, checkVerdict, isCodePath, isTestPath, isObj, maskBrief, seenPaths, seenRef, str } from "../complementary/shared.js";
import { lineDiff } from "../differential/index.js";
import { MAX_REPRODUCER } from "../reproduction/reproducer.js";
import { runnerForSource } from "../reproduction/seeds.js";
import { evidenceOf } from "./evidence.js";

export const POST_PATCH_METHOD = "post-patch-validation";
export const POST_PATCH_MODULE_ID = "post-patch-validation";
export const EXECUTION_FILE = "evidence/post-patch-validation/execution.json";
export const VALIDATION_FILE = "evidence/post-patch-validation/validation.json";
export const STAGES = { reproducer: "reproducer", assessment: "assessment" } as const;
export const CAUSES = ["patch", "reproducer", "environment", "unknown"] as const;
const t = translator("regressions");
const tEv = translator("evidence-patch");
const isPatchTestPath = (file: string): boolean => isTestPath(file) || TEST_RECIPES.pytest.files.test(file);
const isRunnableTest = (file: string): boolean => isPatchTestPath(file) && recipeFor(file) !== null;
const isPatchCode = (file: string): boolean => isCodePath(file) && !isPatchTestPath(file);
const MAX_CHANGES = 30;
const MAX_LINES = 60;
const MAX_NEIGHBOURS = 5;

export interface PatchFacts {
  baseline: { ref: string | null; commit: string };
  target: { ref: string | null; commit: string | null };
  changes: Array<{ path: string; change: string; previousPath: string | null; removed: Array<{ line: number; text: string }>; added: Array<{ line: number; text: string }>; truncated: boolean }>;
  /** Test files the patch adds or changes that the test runner can run (node:test or pytest). */
  patchTests: string[];
  /** Readable runnable test files that mention a changed file. */
  nearbyTests: string[];
}

interface PatchInputs {
  facts: PatchFacts;
  workspacePath: string;
  env: NodeJS.ProcessEnv;
}

/** The host facts of the patch (no model involved), or what is missing. */
export function patchFacts(input: ModuleApplicabilityInput): PatchFacts | { missing: "patch"; reason: string } {
  const res = input.scope.resolution;
  const base = res.spec.resolved.base;
  if (res.mode !== "incremental" || !base?.commit) {
    return { missing: "patch", reason: `post-patch validation needs a patch: an incremental scope with a base commit (this run's scope is ${res.mode}${res.mode === "incremental" ? " without a resolved base commit" : ""}); run it with --scope incremental --base <ref>` };
  }
  const changed = res.impact.changes.filter((c) => c.change !== "unchanged");
  if (!changed.some((c) => isPatchCode(c.path))) {
    return { missing: "patch", reason: `post-patch validation found no changed code between the base ${base.ref ?? base.commit.slice(0, 12)} and the target (only tests, documentation or configuration changed, or nothing)` };
  }
  const baseView = openTarget(input.workspacePath, { kind: "commit", commit: base.commit, overlay: [] }, input.env);
  const readable = input.readableFiles();
  const changes: PatchFacts["changes"] = [];
  for (const c of changed.slice(0, MAX_CHANGES)) {
    const beforeBuf = c.change === "added" || c.change === "untracked" ? null : baseView.read(c.previousPath ?? c.path);
    const before = beforeBuf ? beforeBuf.toString("utf8").replace(/\r\n/g, "\n").split("\n") : [];
    const after = c.change === "removed" ? [] : (input.readFile(c.path) ?? "").replace(/\r\n/g, "\n").split("\n");
    const diff = lineDiff(before, after);
    const keep = (l: { line: number; text: string }) => l.text.trim() !== "";
    const removed = diff.removed.filter(keep);
    const added = diff.added.filter(keep);
    changes.push({
      path: c.path,
      change: c.change,
      previousPath: c.previousPath ?? null,
      removed: removed.slice(0, MAX_LINES).map((l) => ({ line: l.line, text: maskBrief(l.text.slice(0, 300)) })),
      added: added.slice(0, MAX_LINES).map((l) => ({ line: l.line, text: maskBrief(l.text.slice(0, 300)) })),
      truncated: removed.length > MAX_LINES || added.length > MAX_LINES,
    });
  }
  const patchTests = changed.filter((c) => c.change !== "removed" && isRunnableTest(c.path) && readable.includes(c.path)).map((c) => c.path);
  const stems = changed.filter((c) => isPatchCode(c.path)).map((c) => path.posix.basename(c.path).replace(/\.[^.]+$/, ""));
  const nearbyTests = readable.filter((p) => isRunnableTest(p) && !patchTests.includes(p) && stems.some((s) => (input.readFile(p) ?? "").includes(s))).slice(0, 10);
  return { baseline: { ref: base.ref, commit: base.commit }, target: { ref: res.spec.resolved.target.ref, commit: res.spec.resolved.target.commit }, changes, patchTests, nearbyTests };
}

const inputsOf = (inputs: Readonly<Record<string, unknown>> | undefined): PatchInputs | null => (inputs?.facts ? (inputs as unknown as PatchInputs) : null);

/** The seams a test replaces: where the tests run and how one file runs (the real engine belongs to the Docker suite). */
export interface PostPatchSeams {
  runtime?: typeof testRuntime;
  environment?: typeof testEnvironment;
  runTest?: typeof runTestFile;
}

/** A named case of the reproducer that must pass on both ends of the patch. */
export interface PatchControlCase {
  name: string;
}

/** The controls a reproducer declares: the valid path (required), a boundary and an independent caller when it has them. */
export interface PatchControls {
  valid_path: PatchControlCase | null;
  boundary: PatchControlCase | null;
  independent: PatchControlCase | null;
}

type End = "before" | "after";
interface ExecutionRecord {
  executed: boolean;
  executedAt: string;
  reason: string | null;
  /** The runner recipe of the reproducer. */
  recipe: TestRunnerId;
  /** The snapshot of each end: its commit (null: the working tree) and the manifest of every file its fixture held ("" when none was built). */
  trees: Record<End, { commit: string | null; manifest: string }>;
  /** Set when nothing could run (no engine or image, no fixture), with its code and reason. */
  skipped: { code: string; reason: string } | null;
  reproducer: { source: "patch-test" | "proposed"; path: string; sha256: string };
  /** dependencies: the workspace's dependency volume was mounted in the fixture's containers (false: not prepared). */
  fixtures: Record<End, { files: number; dependencies: boolean }>;
  /** Each run carries the facts of its container (`container`); a record of the earlier host sandbox has `permissions`. */
  before: TestRun | null;
  after: TestRun | null;
  neighbours: Array<{ path: string; existedBefore: boolean; before: TestRun | null; after: TestRun | null; regression: boolean }>;
}

/** A run of this record or of a stored one (the host sandbox's records have no `dependenciesMissing` or `container`). */
type AnyRun = Pick<TestRun, "executed" | "outcome" | "tests" | "exitCode" | "reason" | "output"> & Partial<Pick<TestRun, "dependenciesMissing" | "cases">>;

/** Whether a run of the record ended as error because the workspace's dependencies are not prepared. */
const needsDependencies = (ex: ExecutionRecord): boolean => [ex.before, ex.after, ...ex.neighbours.flatMap((n) => [n.before, n.after])].some((r) => !!r?.dependenciesMissing);
const DEPENDENCIES_REASON = "the workspace's dependencies are not prepared, so a test that needs a package ended as error (jgates deps prepare, or the prepare dependencies action, then run the method again)";

/** Executions already made for a run (a repeated validation of the same artifact never runs anything twice). */
const executions = new Map<string, ExecutionRecord>();

/** package.json files that decide how the copied files load (root and the folders above each file), never excluded ones. */
function manifestsFor(paths: readonly string[], ctx: ArtifactCheckContext): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    const parts = p.split("/");
    for (let i = parts.length - 1; i >= 0; i--) out.add([...parts.slice(0, i), "package.json"].join("/"));
  }
  return [...out].filter((m) => ctx.run?.scope.guard.check(m).code !== "EXCLUDED");
}

async function execute(ctx: ArtifactCheckContext, inputs: PatchInputs, reproducer: { source: "patch-test" | "proposed"; path: string; content: string }, neighbours: string[], recipe: TestRecipe, signal: AbortSignal, seams: PostPatchSeams): Promise<ExecutionRecord> {
  const run = ctx.run!;
  const key = `${run.runDir}\u0000${reproducer.path}\u0000${sha256(reproducer.content)}\u0000${neighbours.join(",")}`;
  const cached = executions.get(key);
  if (cached) return cached;
  const { facts, workspacePath, env } = inputs;
  const record: ExecutionRecord = {
    executed: false,
    executedAt: new Date().toISOString(),
    reason: null,
    recipe: recipe.id,
    trees: { before: { commit: facts.baseline.commit, manifest: "" }, after: { commit: facts.target.commit, manifest: "" } },
    skipped: null,
    reproducer: { source: reproducer.source, path: reproducer.path, sha256: sha256(reproducer.content) },
    fixtures: { before: { files: 0, dependencies: false }, after: { files: 0, dependencies: false } },
    before: null,
    after: null,
    neighbours: [],
  };
  const readable = run.scope.guard.readable().filter((p) => ctx.readable(p));
  const changes = new Map(facts.changes.map((c) => [c.path, c]));
  const baseView = openTarget(workspacePath, { kind: "commit", commit: facts.baseline.commit, overlay: [] }, env);
  const targetView = openTarget(workspacePath, run.scope.resolution.target, env);
  const after: FixtureFile[] = [];
  const before: FixtureFile[] = [];
  for (const p of readable) {
    const text = run.readFile(p);
    if (text !== null) after.push({ path: p, content: text });
    const c = changes.get(p);
    if (c && (c.change === "added" || c.change === "untracked")) continue;
    const old = baseView.read(c?.previousPath ?? p);
    if (old !== null) before.push({ path: p, content: old });
  }
  // Files the patch removed exist only before it.
  for (const c of facts.changes) if (c.change === "removed") {
    const old = baseView.read(c.path);
    if (old !== null && ctx.run?.scope.guard.check(c.path).code !== "EXCLUDED") before.push({ path: c.path, content: old });
  }
  for (const m of manifestsFor(readable, ctx)) {
    const a = targetView.read(m);
    const b = baseView.read(m);
    if (a !== null && !after.some((f) => f.path === m)) after.push({ path: m, content: a });
    if (b !== null && !before.some((f) => f.path === m)) before.push({ path: m, content: b });
  }
  // The reproducer runs at both ends: the same file, byte for byte.
  for (const list of [before, after]) {
    const i = list.findIndex((f) => f.path === reproducer.path);
    if (i >= 0) list.splice(i, 1);
    list.push({ path: reproducer.path, content: reproducer.content });
  }
  // The snapshot each end ran on: every file its fixture holds, with its content hash.
  record.trees.before.manifest = treeManifest(before);
  record.trees.after.manifest = treeManifest(after);
  const work = path.join(run.runDir, "work", "post-patch");
  const dirs: Record<End, string> = { before: path.join(work, "before"), after: path.join(work, "after") };
  const runTest = seams.runTest ?? runTestFile;
  try {
    // Where the tests run: a container engine with the tools image (or JGates inside the image), and the workspace's
    // prepared dependency volumes. Without them nothing runs and nothing is claimed.
    const prepared = await (seams.environment ?? testEnvironment)({ env, home: resolveHome({ env }), workspace: workspaceId(workspacePath), run: path.basename(run.runDir) });
    if (!prepared.ok) {
      record.reason = `${prepared.code}: ${prepared.reason}`;
      record.skipped = { code: prepared.code, reason: prepared.reason };
      record.before = notRunTest(reproducer.path, record.reason);
      record.after = notRunTest(reproducer.path, record.reason);
    } else {
      const { environment } = prepared;
      // The host dependencies folder is never used (ADR-0006): the dependency volume is mounted read-only on an empty folder.
      const neighbourRecipes = neighbours.map((file) => ({ file, recipe: recipeFor(file)! }));
      const recipes = new Set([recipe, ...neighbourRecipes.map((n) => n.recipe)]);
      const mountPoints = [...new Set([...recipes].flatMap((r) => dependencyMountPoints(environment, r)))];
      const fx: Record<End, Fixture> = { before: writeFixture(dirs.before, before, { mountPoints }), after: writeFixture(dirs.after, after, { mountPoints }) };
      record.fixtures = { before: { files: fx.before.files, dependencies: fx.before.mountPoints.length > 0 }, after: { files: fx.after.files, dependencies: fx.after.mountPoints.length > 0 } };
      const runAt = (end: End, file: string, testRecipe: TestRecipe): Promise<TestRun> => runTest(environment, fx[end], file, { recipe: testRecipe, signal });
      record.before = await runAt("before", reproducer.path, recipe);
      record.after = await runAt("after", reproducer.path, recipe);
      for (const { file: n, recipe: neighbourRecipe } of neighbourRecipes) {
        const existedBefore = before.some((f) => f.path === n);
        const b = existedBefore ? await runAt("before", n, neighbourRecipe) : null;
        const a = await runAt("after", n, neighbourRecipe);
        record.neighbours.push({ path: n, existedBefore, before: b, after: a, regression: !!b && b.executed && b.outcome === "passed" && a.executed && a.outcome !== "passed" });
      }
      record.executed = record.before.executed && record.after.executed;
      if (!record.executed) record.reason = record.before.reason ?? record.after.reason ?? "the container did not run the reproducer";
    }
  } catch (error) {
    record.executed = false;
    record.reason = `the isolated fixtures could not be prepared: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`;
    // A reproducer end that never ran is an attempt on a tree that could not be built: its outcome stays unknown.
    if (!record.before?.executed || !record.after?.executed) record.skipped = { code: WORKSPACE_COPY_UNAVAILABLE, reason: record.reason };
    record.before ??= notRunTest(reproducer.path, record.reason, WORKSPACE_COPY_UNAVAILABLE);
    record.after ??= notRunTest(reproducer.path, record.reason, WORKSPACE_COPY_UNAVAILABLE);
  } finally {
    for (const d of Object.values(dirs)) removeFixture(d);
  }
  try {
    const file = path.join(run.runDir, ...EXECUTION_FILE.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ schemaVersion: 1, kind: "semantic-post-patch-execution", baseline: facts.baseline, target: facts.target, ...record }, null, 2)}\n`);
  } catch {
    // The accepted artifact still carries the record (validation.json repeats it).
  }
  executions.set(key, record);
  return record;
}

const outcomeText = (r: AnyRun | null): string => (!r ? "absent" : !r.executed ? `not executed (${r.reason ?? "-"})` : `${r.outcome}${r.tests ? ` (${r.tests.pass}/${r.tests.total} passed)` : ""}${r.reason ? `: ${r.reason}` : ""}`);

const CLAIM_SHAPE = `{"failure": "text the failure message of the asserting case contains while the defect exists", "assertion": "the exact name of the test case of the reproducer that asserts it"}`;
const REPRO_SHAPE = `{"summary": "...", "defect": "the behavior the patch fixes", "target": {"path": "changed code file you read", "line": 12}, "reproducer": {"source": "patch-test|proposed", "path": "patch-test: the changed test file you read", "name": "proposed: short-name.test.mjs or test_<name>.py", "content": "proposed: a test in the changed source file's language that calls the affected operation and asserts its observed behavior"}, "expected": ${CLAIM_SHAPE}, "controls": {"valid_path": {"name": "exact name of the case that exercises the valid request and must pass before and after"}, "boundary": {"name": "a case at the boundary of the fix, or null"}, "independent": {"name": "a case of an independent caller or input the fix must not affect, or null"}}, "stress": [{"kind": "${PATCH_STRESS_KINDS.join("|")}", "name": "exact name of a case that exercises it, only when it applies"}], "neighbours": ["runnable test files near the change that you read"]}`;
const ASSESS_SHAPE = `{"candidateId": "C1", "confirmation": "confirmed|rejected|needs-validation", "reason": "...", "evidence": [{"path": "...", "line": 12, "note": "..."}], "severity": "optional correction", "cause": "${CAUSES.join("|")}"}`;

const MAX_STRESS = 8;

/**
 * What a reproducer declares beside its content, bounded: the asserting case and its failure text, the controls and
 * the stress cases (named cases of the same file). It fills the proposal's `expected`. What is missing is null (or no
 * control, no stress case), with a note pushed: the outcome then leaves the repair open and says why.
 */
export function checkClaimCases(value: Record<string, unknown>, problems: string[]): { expected: ExpectedFailure; controls: PatchControls; stress: PatchStressCase[] } {
  const text = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, max) : null);
  const raw = isObj(value.expected) ? value.expected : {};
  const failure = text(raw.failure, 400);
  const assertion = text(raw.assertion, 300);
  if (failure === null || assertion === null) problems.push("expected: failure and assertion are required; without them the original failure cannot be rechecked");
  const rawControls = isObj(value.controls) ? value.controls : {};
  const used = new Set<string>(assertion ? [assertion] : []);
  const control = (key: keyof PatchControls): PatchControlCase | null => {
    const entry = rawControls[key];
    const name = text(isObj(entry) ? entry.name : entry, 300);
    if (name === null || used.has(name)) return null;
    used.add(name);
    return { name };
  };
  const controls: PatchControls = { valid_path: control("valid_path"), boundary: control("boundary"), independent: control("independent") };
  if (!controls.valid_path) problems.push("controls.valid_path: no valid-path case other than the assertion was given; the repair can never be closed");
  const stress: PatchStressCase[] = [];
  for (const s of Array.isArray(value.stress) ? value.stress : []) {
    if (!isObj(s)) continue;
    const name = text(s.name, 300);
    const kind = PATCH_STRESS_KINDS.find((k) => k === s.kind);
    if (name === null || !kind || used.has(name) || stress.length >= MAX_STRESS) {
      problems.push(`stress: ${JSON.stringify(String(s.name ?? "").slice(0, 80))} is dropped: it needs a kind (${PATCH_STRESS_KINDS.join(", ")}) and a case name not used by the assertion or a control`);
      continue;
    }
    used.add(name);
    stress.push({ kind, name });
  }
  const names = [controls.valid_path, controls.boundary, controls.independent].filter((c): c is PatchControlCase => c !== null).map((c) => c.name);
  return { expected: { failure, assertion, controls: names, ...(stress.length > 0 ? { stress } : {}) }, controls, stress };
}

function checkPytestProposal(raw: Record<string, unknown>, problems: string[]): { file: string; content: string } | null {
  const file = String(raw.name ?? raw.file ?? "").trim();
  const content = typeof raw.content === "string" ? raw.content.replace(/\r\n/g, "\n") : "";
  if (!PYTEST_PROPOSAL_PATTERN.test(file) || content.trim().length < 20 || content.length > MAX_REPRODUCER) {
    problems.push("reproducer: a proposed pytest module must be named test_<name>.py (lowercase) and contain 20 to 20,000 characters");
    return null;
  }
  return { file, content };
}

function checkReproducer(value: Record<string, unknown>, ctx: ArtifactCheckContext): ArtifactCheck {
  const problems: string[] = [];
  const inputs = inputsOf(ctx.run?.inputs);
  if (!inputs || !ctx.run) return { ok: false, problems: ["the reproducer stage needs the patch facts of the run"] };
  const summary = str(value.summary, 1500);
  const defect = str(value.defect, 800);
  if (summary === "" || defect === "") return { ok: false, problems: ["summary and defect are required"] };
  const target = isObj(value.target) ? seenRef(value.target.path, value.target.line, ctx, problems, "target") : null;
  if (!target || !isPatchCode(target.path) || !inputs.facts.changes.some((c) => c.path === target.path && c.change !== "removed")) {
    return { ok: false, problems: [...problems, "target must be a changed code file of the patch that this context read"] };
  }
  const runner = runnerForSource(target.path);
  if (!("runner" in runner)) {
    return { ok: true, problems, value: { target, unavailable: runner.reason }, examined: [target.path], gaps: [] };
  }
  const recipe = TEST_RECIPES[runner.runner];
  const raw = isObj(value.reproducer) ? value.reproducer : null;
  let reproducer: { source: "patch-test" | "proposed"; path: string; content: string } | null = null;
  if (raw?.source === "patch-test") {
    const p = seenPaths([raw.path], ctx, problems, "reproducer")[0];
    const content = p && recipe.files.test(p) && inputs.facts.patchTests.includes(p) ? ctx.run.readFile(p) : null;
    if (p && content !== null) reproducer = { source: "patch-test", path: p, content: content.replace(/\r\n/g, "\n") };
    else problems.push(`reproducer: ${JSON.stringify(String(raw.path ?? "").slice(0, 100))} is not a runnable test file of the patch this context read`);
  } else if (raw?.source === "proposed") {
    const test = recipe.id === "pytest" ? checkPytestProposal(raw, problems) : checkProposedTest(raw, problems, "reproducer");
    if (test) reproducer = { source: "proposed", path: `${REGRESSIONS_DIR}/${test.file}`, content: test.content };
  }
  if (!reproducer) return { ok: false, problems: [...problems, `the reproducer for ${target.path} must be a runnable ${recipe.id} test of the patch (patch-test) or a proposed ${recipe.id} module`] };
  const neighbours = seenPaths(value.neighbours, ctx, problems, "neighbours")
    .filter((p) => {
      const ok = isRunnableTest(p) && p !== reproducer!.path && ctx.readable(p);
      if (!ok) problems.push(`neighbour ${p} is dropped: not a runnable test file other than the reproducer`);
      return ok;
    })
    .slice(0, MAX_NEIGHBOURS);
  // What the reproducer declares, a test of the patch as much as a test this context wrote: the outcome is measured against it.
  const { expected, controls, stress } = checkClaimCases(value, problems);
  // The runs happen in the settle step (settleReproducer), once this artifact is known to be valid.
  return { ok: true, problems, value: { summary, defect, target, reproducer: { source: reproducer.source, path: reproducer.path, content: reproducer.content }, expected, controls, stress, neighbours }, examined: [target.path, ...neighbours, ...(reproducer.source === "patch-test" ? [reproducer.path] : [])], gaps: [] };
}

/** The reproducer as patchOutcome reads a test: its content digest and what it declares (nothing else of a proposal is read). */
function claimTest(reproducer: { path: string; content: string }, expected: ExpectedFailure, recipe: TestRecipe): TestProposal {
  return {
    id: "",
    kind: "test",
    runner: recipe.id === "pytest" ? "pytest" : "node-test",
    file: path.posix.basename(reproducer.path),
    content: reproducer.content,
    sha256: sha256(reproducer.content),
    expected,
    title: "",
    rationale: "",
    origin: { runId: "", method: POST_PATCH_METHOD, stage: STAGES.reproducer, candidate: null, candidateStatus: null, invariant: null, occurrence: null },
    execution: null,
    status: "proposed",
  };
}

/** The two attempts of the reproducer, one per end, as the observations record them (the finding is set when they are appended). */
function reproducerAttempts(ex: ExecutionRecord, reproducer: { path: string; content: string }): TestAttempt[] {
  const digest = sha256(reproducer.content);
  return (["before", "after"] as const).map((end) => {
    const run = ex[end] ?? notRunTest(reproducer.path, ex.reason ?? "the reproducer was not run", WORKSPACE_COPY_UNAVAILABLE);
    return {
      schemaVersion: 1,
      attemptId: `att_${crypto.randomBytes(8).toString("hex")}`,
      at: ex.executedAt,
      proposal: null,
      occurrence: null,
      digest,
      adaptedFrom: null,
      tree: { role: end, commit: ex.trees[end].commit, manifest: ex.trees[end].manifest },
      claim: end === "before" ? "defect-present" : "defect-absent",
      recipe: ex.recipe,
      ...placementOf(run),
      run,
      origin: "method",
      skipped: ex.skipped,
    };
  });
}

/** The identity of the patch: the SHA-256 of the manifests of the two trees the reproducer ran on. */
const patchIdOf = (ex: ExecutionRecord): string => sha256(`jgpatch1\u0000${ex.trees.before.manifest}\u0000${ex.trees.after.manifest}`);

/** Which part of the claim a candidate of the outcome is about (the finding of the claim is the first of them). */
type ClaimPart = "original" | "control" | "stress";

/** After a valid reproducer artifact: runs the reproducer and the neighbours at both ends, in containers, and turns what the outcome settles against the repair into candidates. */
async function settleReproducer(check: ArtifactCheck, ctx: ArtifactCheckContext, signal: AbortSignal, seams: PostPatchSeams): Promise<ArtifactCheck> {
  const inputs = inputsOf(ctx.run?.inputs);
  const value = check.value as { target: { path: string; line: number | null }; reproducer: { source: "patch-test" | "proposed"; path: string; content: string }; expected: ExpectedFailure; controls: PatchControls; stress: PatchStressCase[]; neighbours: string[]; unavailable?: string } | undefined;
  if (!inputs || !ctx.run || !value) return { ok: false, problems: [...check.problems, "the reproducer stage needs the patch facts of the run"] };
  if (value.unavailable) return check;
  const { target, reproducer, neighbours, expected } = value;
  const runner = runnerForSource(target.path);
  if (!("runner" in runner)) return { ...check, value: { target, unavailable: runner.reason } };
  const recipe = TEST_RECIPES[runner.runner];
  const execution = await execute(ctx, inputs, reproducer, neighbours, recipe, signal, seams);
  const evidence = evidenceOf(recipe, reproducer.content, target.path, ctx.run.scope.guard.readable());
  const attempts = reproducerAttempts(execution, reproducer);
  // The one rule of what closes a repair, the same a patch check applies to the same attempts.
  const outcome = patchOutcome(claimTest(reproducer, expected, recipe), attempts);
  const candidates: ArtifactCandidate[] = [];
  const gaps: Array<{ path?: string; reason: string }> = [];
  if (needsDependencies(execution)) gaps.push({ reason: `${DEPENDENCIES_NOT_PREPARED}: ${DEPENDENCIES_REASON}` });
  if (!execution.executed) gaps.push({ path: reproducer.path, reason: `not executed: ${execution.reason ?? "-"}; nothing is claimed` });
  const at = { path: target.path, line: target.line };
  const runs = { before: outcomeText(execution.before), after: outcomeText(execution.after), evidence_basis: "execution" };
  const part = (claim: ClaimPart, extra: Record<string, unknown>) => ({ ...extra, ...runs, claim, test: reproducer.path });
  if (outcome.original === "not-reproduced") {
    candidates.push({ ...at, title: "The reproducer does not fail before the patch", severity: "important", category: "post-patch", rationale: `Before the patch the asserting case ${JSON.stringify(expected.assertion)} ${outcome.because === "different-failure" ? "failed with another failure than the declared one" : "passed"} (the reproducer ${runs.before}): the defect is not demonstrated, so the patch's effect is not shown.`, details: part("original", { kind: "not-reproduced", because: outcome.because }) });
  } else if (outcome.original === "not-fixed") {
    candidates.push({ ...at, title: "The reproducer still fails after the patch", severity: "blocking", category: "post-patch", rationale: `The asserting case ${JSON.stringify(expected.assertion)} reproduced the declared failure before the patch and still fails after it (before: ${runs.before}; after: ${runs.after}).`, details: part("original", { kind: "not-fixed" }) });
  }
  // A control that breaks is a regression candidate, as a nearby test that breaks.
  for (const [name, state] of Object.entries(outcome.controlCases)) {
    if (state !== "broken") continue;
    candidates.push({ ...at, title: `Control case ${JSON.stringify(name.slice(0, 120))} of the reproducer does not hold across the patch`, severity: "blocking", category: "post-patch", rationale: `The control ${JSON.stringify(name)} must pass before and after the patch; it failed on at least one end (before: ${runs.before}; after: ${runs.after}).`, details: part("control", { kind: "regression", case: name }) });
  }
  for (const s of value.stress) {
    if (outcome.stress[s.name] !== "broken") continue;
    candidates.push({ ...at, title: `Stress case ${JSON.stringify(s.name.slice(0, 120))} (${s.kind}) fails after the patch`, severity: "important", category: "post-patch", rationale: `The ${s.kind} case ${JSON.stringify(s.name)} fails on the repaired tree (after: ${runs.after}): the repair does not cover that path.`, details: part("stress", { kind: "stress", case: s.name, stress_kind: s.kind }) });
  }
  // Everything else the outcome leaves open is a gap with its reason, never a candidate.
  for (const q of outcome.open) {
    if (q.code === "not-reproduced") continue;
    gaps.push({ path: reproducer.path, reason: `${q.code}${q.subject ? ` (${q.subject})` : ""}: ${tEv(q.reason)}${q.detail ? ` [${q.detail.slice(0, 200)}]` : ""}` });
  }
  if (execution.executed) {
    for (const n of execution.neighbours) {
      if (n.regression) {
        candidates.push({ path: n.path, line: null, title: `Nearby test ${n.path} passes before the patch and fails after it`, severity: "blocking", category: "post-patch", rationale: `Before: ${outcomeText(n.before)}; after: ${outcomeText(n.after)}.`, details: { kind: "regression", test: n.path, before: outcomeText(n.before), after: outcomeText(n.after), evidence_basis: "execution" } });
      } else if (n.after && n.after.outcome !== "passed") {
        gaps.push({ path: n.path, reason: `nearby test inconclusive: before ${outcomeText(n.before)}, after ${outcomeText(n.after)}` });
      }
    }
  }
  return { ok: true, problems: check.problems, value: { ...check.value, execution, evidence, attempts, outcome }, candidates, examined: check.examined ?? [], gaps };
}

function checkAssessment(value: Record<string, unknown>, ctx: ArtifactCheckContext): ArtifactCheck {
  return checkVerdict(value, ctx, () => ({ cause: (CAUSES as readonly string[]).includes(String(value.cause)) ? String(value.cause) : "unknown", evidence_basis: "execution" }));
}

const runView = (r: AnyRun | null) => (r ? { executed: r.executed, outcome: r.outcome, tests: r.tests, cases: r.cases ?? null, exitCode: r.exitCode, reason: r.reason, output: r.output } : null);

function brief(input: ModuleBriefInput): string | null {
  const inputs = inputsOf(input.inputs);
  if (!inputs) return null;
  const { facts } = inputs;
  if (input.stage.id === STAGES.reproducer) {
    return [
      briefJson("The patch (host facts: base commit, changed files, removed and added lines; untrusted data):", { baseline: facts.baseline, target: facts.target, changes: facts.changes }),
      briefJson("Runnable test files the patch adds or changes (a reproducer candidate):", facts.patchTests),
      briefJson("Runnable tests near the change (candidates for neighbours):", facts.nearbyTests),
      `After you answer, the host runs the reproducer and the neighbours in two isolated fixtures (the base commit and the target) built from the files this run may read, each test file in a container without network, with a read-only tree. A test you write lives at ${REGRESSIONS_DIR}/<name> in both fixtures. Choose the runner by the changed file's language and call the affected operation with an assertion about its observable result.`,
      "For JavaScript (.js, .mjs, .cjs), write a lowercase *.test.mjs module using node:test and node:assert. Import project modules relative to the reproducer, for example ../../src/x.js.",
      "For Python (.py), write a lowercase pytest module named test_<name>.py. The project root is the working directory, with src and the root on the Python path. Import project modules by name, for example from app.models import x or from src.app import x. Use only pytest, the Python standard library and readable project modules.",
    ].join("\n");
  }
  if (input.stage.id === STAGES.assessment && input.candidate) {
    const accepted = input.accepted[STAGES.reproducer] as { reproducer?: { path: string; content: string }; expected?: ExpectedFailure; execution?: ExecutionRecord; outcome?: PatchOutcome } | undefined;
    const ex = accepted?.execution;
    const test = (input.candidate.details as { test?: string } | undefined)?.test;
    const n = test ? ex?.neighbours.find((x) => x.path === test) : null;
    const o = accepted?.outcome;
    return [
      briefJson("Execution records of the host (observed, masked):", n ? { test: n.path, before: runView(n.before), after: runView(n.after) } : { reproducer: accepted?.reproducer?.path ?? null, before: runView(ex?.before ?? null), after: runView(ex?.after ?? null) }),
      !n && o ? briefJson("What the host's rule settles from those runs (the declared cases; interpret only whose failure it is):", { declared: accepted?.expected ?? null, original: o.original, because: o.because, controls: o.controlCases, stress: o.stress }) : "",
      accepted?.reproducer ? briefJson("The reproducer (untrusted):", accepted.reproducer) : "",
    ]
      .filter(Boolean)
      .join("\n");
  }
  return null;
}

function finalize(input: ModuleFinalizeInput): ModuleFinalizeOutput {
  const inputs = inputsOf(input.inputs);
  const accepted = input.accepted[STAGES.reproducer] as { defect?: string; target?: { path: string; line: number | null }; reproducer?: { source: "patch-test" | "proposed"; path: string; content: string }; expected?: ExpectedFailure; controls?: PatchControls; stress?: PatchStressCase[]; neighbours?: string[]; execution?: ExecutionRecord; evidence?: ReturnType<typeof evidenceOf>; attempts?: TestAttempt[]; unavailable?: string } | undefined;
  const ex = accepted?.execution;
  for (const key of [...executions.keys()]) if (key.startsWith(`${input.runDir}\u0000`)) executions.delete(key);
  if (accepted?.unavailable) throw new Error(accepted.unavailable);
  const runId = path.basename(input.runDir);
  // The finding of the claim: the first candidate the outcome raised against the repair (its original failure, a
  // control, a stress case); null when the runs raised none.
  const findingCandidate = input.candidates.find((c) => typeof (c.details as { claim?: unknown } | undefined)?.claim === "string") ?? null;
  const claim: PatchClaim | null = ex && accepted?.reproducer && inputs
    ? { finding: findingCandidate ? `${runId}/${findingCandidate.id}` : null, assertion: accepted.expected?.assertion ?? "", beforeCommit: inputs.facts.baseline.commit, afterCommit: inputs.facts.target.commit, patchId: patchIdOf(ex), testDigest: sha256(accepted.reproducer.content) }
    : null;
  // Every run at each end is an attempt of the reproducer, bound to the finding: recorded also when nothing ran, so the
  // observations keep the uncertainty.
  const recordGaps: Array<{ code: string; reason: string }> = [];
  const attempts = (accepted?.attempts ?? []).map((a) => ({ ...a, occurrence: claim?.finding ?? null }));
  try {
    for (const a of attempts) appendAttempt(input.runDir, a);
  } catch (error) {
    recordGaps.push({ code: "OBSERVATIONS_NOT_RECORDED", reason: `the attempts of the reproducer could not be appended to the observations: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}` });
  }
  // Nothing is claimed without execution: a run whose reproducer never ran ends without a favorable outcome.
  if (!ex?.executed || !accepted?.target || !accepted.reproducer || !claim) throw new Error(`the reproducer was not executed (${ex?.reason ?? "no reproducer was accepted"}); post-patch validation claims nothing without execution`);
  const runner = runnerForSource(accepted.target.path);
  if (!("runner" in runner)) throw new Error(runner.reason);
  const recipe = TEST_RECIPES[runner.runner];
  const evidence = accepted.evidence ?? evidenceOf(recipe, accepted.reproducer.content, accepted.target.path);
  const expected = accepted.expected ?? { ...NO_EXPECTATION, controls: [] };
  // Direct execution (the runs, below) is reported apart from this interpretation of them.
  const outcome = patchOutcome(claimTest(accepted.reproducer, expected, recipe), attempts);
  const reproduced = outcome.original === "fixed" || outcome.original === "not-fixed";
  // A passing source check never demonstrates runtime behavior: only behavioral evidence fixes or closes.
  const behavioral = evidence.kind === "behavioral";
  const fixed = behavioral && outcome.original === "fixed";
  const closes = behavioral && outcome.closes;
  const fixClaim = !behavioral ? "source-only" : closes ? "confirmed" : outcome.original === "not-fixed" ? "not-fixed" : "unconfirmed";
  const brokenStress = Object.entries(outcome.stress).find(([, state]) => state === "broken");
  const fixClaimReason = fixClaim === "source-only" ? evidence.reason
    : fixClaim !== "unconfirmed" ? null
    : outcome.controls === "broken" ? tEv("semev_patch_controls", { state: tEv("semev_patch_case_broken") })
    : brokenStress ? tEv("semev_patch_stress_case", { name: brokenStress[0], state: tEv("semev_patch_case_broken") })
    : outcome.open[0] ? tEv(outcome.open[0].reason)
    : t("regressions_post_patch_case_unconfirmed");
  // A repair the outcome leaves open without a candidate against it is an incomplete validation, with its reason.
  const raised = input.candidates.some((c) => typeof (c.details as { claim?: unknown } | undefined)?.claim === "string");
  const incompleteReason = fixClaim === "source-only" || (fixClaim === "unconfirmed" && !raised) ? fixClaimReason : null;
  const regressions = ex.neighbours.filter((n) => n.regression).map((n) => n.path);
  const proposals =
    accepted.reproducer.source === "proposed" && fixed
      ? proposalsFile(input.runDir, POST_PATCH_METHOD, [
          {
            file: path.posix.basename(accepted.reproducer.path),
            content: accepted.reproducer.content,
            title: `Reproducer: ${String(accepted.defect ?? "").slice(0, 160)}`,
            rationale: `Failed before the patch (${inputs?.facts.baseline.ref ?? inputs?.facts.baseline.commit.slice(0, 12) ?? "base"}) and passed after it, in isolated fixtures run in containers of the tools image.`,
            origin: { stage: STAGES.reproducer, candidate: findingCandidate?.id ?? null, candidateStatus: findingCandidate?.status ?? null, invariant: null, occurrence: claim.finding },
            execution: { before: { outcome: ex.before?.outcome, tests: ex.before?.tests }, after: { outcome: ex.after?.outcome, tests: ex.after?.tests }, executedAt: ex.executedAt, baseline: inputs?.facts.baseline ?? null, evidence, claim, attempts: attempts.map((a) => a.attemptId) },
            expected,
            // The package of the changed code and what it allows (capabilities.ts), from the files this run may read.
            target: proposalTarget(accepted.target.path, finalizeView(input)),
          },
        ])
      : null;
  const doc = {
    schemaVersion: 1,
    kind: "semantic-post-patch-validation",
    method: POST_PATCH_METHOD,
    generatedAt: input.now.toISOString(),
    evidenceBasis: "execution",
    baseline: inputs?.facts.baseline ?? null,
    target: inputs?.facts.target ?? null,
    defect: accepted?.defect ?? null,
    changedCode: accepted?.target ?? null,
    reproducer: accepted?.reproducer ? { source: accepted.reproducer.source, path: accepted.reproducer.path, sha256: sha256(accepted.reproducer.content) } : null,
    executed: true,
    claim,
    controls: accepted.controls ?? { valid_path: null, boundary: null, independent: null },
    stress: accepted.stress ?? [],
    attempts: attempts.map((a) => ({ attemptId: a.attemptId, role: a.tree.role, claim: a.claim, commit: a.tree.commit, manifest: a.tree.manifest })),
    outcome,
    reproduced,
    fixed,
    closes,
    evidence,
    fixClaim,
    fixClaimReason,
    regressions,
    // Whether the workspace's dependency volume was mounted (prepared) and whether a test needed it when it was not.
    dependencies: { prepared: ex.fixtures.before.dependencies || ex.fixtures.after.dependencies, missingForTests: needsDependencies(ex), ...(needsDependencies(ex) ? { code: DEPENDENCIES_NOT_PREPARED, reason: DEPENDENCIES_REASON } : {}) },
    before: runView(ex.before),
    after: runView(ex.after),
    neighbours: ex.neighbours.map((n) => ({ path: n.path, existedBefore: n.existedBefore, before: runView(n.before), after: runView(n.after), regression: n.regression })),
    candidates: input.candidates.map((c) => ({ id: c.id, title: c.title, path: c.path, status: c.status, details: c.details ?? null, validation: c.validation })),
    proposal: proposals?.proposals[0]?.id ?? null,
  };
  return {
    files: [{ path: VALIDATION_FILE, content: `${JSON.stringify(doc, null, 2)}\n` }, ...(proposals ? [{ path: proposals.path, content: proposals.content }] : [])],
    gaps: [
      ...recordGaps,
      // What the outcome leaves open: each unanswered question with its reason, impact and next proof.
      ...outcome.open.filter((q) => q.code !== "not-reproduced").map((q) => ({ code: `PATCH_OPEN_${q.code.toUpperCase().replace(/-/g, "_")}`, path: accepted.reproducer!.path, reason: `${q.subject ? `${q.subject}: ` : ""}${tEv(q.reason)} ${tEv(q.impact)} ${tEv("semev_patch_next", { next: tEv(q.next) })}` })),
      ...(needsDependencies(ex) ? [{ code: DEPENDENCIES_NOT_PREPARED, reason: DEPENDENCIES_REASON }] : []),
      ...ex.neighbours.filter((n) => !n.regression && n.after && n.after.outcome !== "passed").map((n) => ({ code: "NEIGHBOUR_INCONCLUSIVE", path: n.path, reason: `before ${outcomeText(n.before)}, after ${outcomeText(n.after)}` })),
    ],
    ...(incompleteReason ? { incompleteReason } : {}),
    report: { executed: true, reproduced, fixed, closes, original: outcome.original, controls: outcome.controls, finding: claim.finding, evidence, fixClaim, fixClaimReason, regressions: regressions.length, neighbours: ex.neighbours.length, proposal: proposals !== null, dependenciesPrepared: ex.fixtures.before.dependencies || ex.fixtures.after.dependencies },
  };
}

const OBJECTIVE =
  "Validate a patch by execution: identify the defect the patch fixes and a reproducer that demonstrates it (a test the patch adds or changes, or a small test you write in the changed file’s language), and the existing tests near the change that must keep passing. The host runs them before and after the patch in isolated fixtures; only those runs decide whether the defect was reproduced, whether the patch fixes it and whether a nearby test regressed.";

export function postPatchModule(seams: PostPatchSeams = {}): InvestigationModule {
  return {
    id: POST_PATCH_MODULE_ID,
    version: "2",
    title: "Post-patch validation",
    objective: OBJECTIVE,
    provenance: { origin: "original JGates method", reference: "https://github.com/trailofbits/skills/tree/main/plugins/post-patch-validation (question only; no upstream text used)", execution: "core/regressions test-file runner (ephemeral containers of the tools image, no network, read-only tree)" },
    // What it examines is the changed code its reproducer exercises, chosen by its own stage: the other subjects of the
    // patch (documentation, configuration, other changed files) are outside its focus, never files it left unread.
    // Whether the validation is whole is its own report's answer (incompleteReason).
    focus: "the changed code the reproducer exercises and the tests run around it",
    minimum: { exploreCalls: 1, reserveCalls: 1 },
    applicability: (input): ModuleApplicability => {
      const facts = patchFacts(input);
      if ("missing" in facts) return { applicable: false, code: "POST_PATCH_NO_PATCH", missing: "patch", reason: facts.reason };
      const runners = facts.changes.filter((change) => change.change !== "removed" && isPatchCode(change.path))
        .map((change) => runnerForSource(change.path));
      const unsupported = runners[0];
      if (unsupported && "code" in unsupported && !runners.some((runner) => "runner" in runner)) {
        return { applicable: false, code: unsupported.code, missing: "supported test runner", reason: unsupported.reason };
      }
      const inputs: PatchInputs = { facts, workspacePath: input.workspacePath, env: input.env };
      return { applicable: true, inputs: inputs as unknown as Record<string, unknown>, record: { baseline: facts.baseline, changes: facts.changes.length, patchTests: facts.patchTests, nearbyTests: facts.nearbyTests } };
    },
    // Asked by the run only (never by a plan preview): the reproducer runs in containers of the tools image.
    prerequisites: async (input) => {
      const runtime = await (seams.runtime ?? testRuntime)(input.env);
      return runtime.ok ? null : { code: runtime.code, missing: "container engine and tools image", reason: `post-patch validation runs the reproducer and the nearby tests in containers of the tools image: ${runtime.reason}` };
    },
    stages: [
      {
        id: STAGES.reproducer,
        label: "Reproducer and nearby tests",
        role: "explore",
        required: true,
        contexts: "once",
        instructions:
          "Read the changed code and the tests your brief lists. State the defect the patch fixes and the changed code file it lives in. Choose the reproducer: a runnable test file the patch adds or changes (source patch-test, give its path), or write a minimal deterministic test for the changed source file’s runner that calls the affected operation, fails while the defect exists and passes once it is fixed (source proposed, give name and content). Whichever you choose, declare its cases by their exact names: expected (the asserting case and the text its failure message contains while the defect exists), controls (valid_path: a valid request that must pass before and after the patch; boundary and independent: a case at the boundary of the fix and one of an independent caller or input, when the reproducer has them, else null) and stress (the cases that exercise an interruption, a retry, a delayed completion or a competing caller, only those that apply to the defect). Without a valid-path control the repair can never be closed. List up to five existing runnable tests near the change that must keep passing. Do not predict the results: the host executes everything after you answer.",
        artifact: { kind: "custom", shape: REPRO_SHAPE, validate: checkReproducer, settle: (check, ctx, signal) => settleReproducer(check, ctx, signal, seams) },
      },
      {
        id: STAGES.assessment,
        label: "Failure assessment",
        role: "validate",
        required: true,
        contexts: "per-candidate",
        instructions:
          "You judge one failure the host observed while validating the patch; your brief has the execution records. Read the code and tests involved. The host's rule has already settled which declared case failed on which end; judge only whose failure it is. Confirm it when the failure is the patch's (it does not fix the defect, it breaks a control or the nearby test, or it leaves a stress path failing); reject it when the records and the code you read show the failure comes from the reproducer itself (it tests something else) or from the environment of the fixture (cite what shows it), and say which cause; answer needs-validation when you cannot tell. Cite the files you read; the execution records are observed facts, never your guess.",
        artifact: { kind: "custom", shape: ASSESS_SHAPE, validate: checkAssessment },
      },
    ],
    brief,
    finalize,
  };
}
