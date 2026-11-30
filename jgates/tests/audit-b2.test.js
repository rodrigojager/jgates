import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const seq = await import("../dist/core/sequence/index.js");
const { resolveSemanticScope } = await import("../dist/core/semantic-scope/index.js");
const { computeDecision } = await import("../dist/core/contract/index.js");
const { newSequenceId } = await import("../dist/core/gates/index.js");
const { executeRun } = await import("../dist/core/run/index.js");
const { setLocale } = await import("../dist/i18n/index.js");

setLocale("en");

const scratch = fileURLToPath(new URL("../../../_work/00-tmp/", import.meta.url));
const coreFile = "src/core/a.js";
const extraFile = "src/extra/b.js";
const selected = (...subjects) => ({ mode: "selected", subjects });
const file = (value) => ({ kind: "path", value });
const subsystem = (value) => ({ kind: "subsystem", value });
const incremental = (base, target) => ({ mode: "incremental", base, target });

function repository(t, { diverge = false } = {}) {
  const root = fs.mkdtempSync(path.join(scratch, "jgates-audit-b2-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const workspacePath = path.join(root, "project");
  const home = path.join(root, "home");
  fs.mkdirSync(workspacePath);
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Sequence Test",
    GIT_AUTHOR_EMAIL: "sequence@example.invalid",
    GIT_COMMITTER_NAME: "Sequence Test",
    GIT_COMMITTER_EMAIL: "sequence@example.invalid",
    JGATES_HOME: home,
    JGATES_LOCALE: "en",
  };
  const git = (...args) => {
    const result = spawnSync("git", ["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], {
      cwd: workspacePath,
      encoding: "utf8",
      env,
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result.stdout.trim();
  };
  const write = (relative, contents) => {
    const target = path.join(workspacePath, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  };
  git("init", "-q");
  write("jgates.yml", [
    "schemaVersion: 1",
    "extends: [.jgates/architecture.yml]",
    "extensions:",
    "  semantic-gate:",
    "    provider: mock",
    "    model: scripted-model",
    "",
  ].join("\n"));
  write(".jgates/architecture.yml", [
    "schemaVersion: 1",
    "architecture:",
    "  layers:",
    '    - { id: core, paths: ["src/core/**"] }',
    '    - { id: extras, paths: ["src/extra/**"] }',
    "  rules:",
    "    - { id: no-cycles, kind: no-cycles }",
    "",
  ].join("\n"));
  write(coreFile, "export const core = 1;\n");
  write(extraFile, "export const extra = 1;\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  write(coreFile, "export const core = 2;\n");
  git("commit", "-qam", "core change");
  const middle = git("rev-parse", "HEAD");
  if (diverge) git("checkout", "-qb", "alternate-tip", base);
  write(extraFile, "export const extra = 2;\n");
  git("commit", "-qam", "extra change");
  const tip = git("rev-parse", "HEAD");
  return { workspacePath, home, env, git, write, base, middle, tip };
}

function qualityScope(kind, paths, base = null, head = null) {
  return { requested: kind, effective: kind, paths, base, head, note: null };
}

async function archiveQuality(repo, scope) {
  return executeRun({
    workspacePath: repo.workspacePath,
    home: repo.home,
    env: repo.env,
    version: "test",
    adapter: "lint",
    options: {},
    cache: false,
    waivers: [],
    // Record the declared coverage without running its tools. The run still takes its own source identity.
    runFiles: { "plan.json": JSON.stringify({ scope, groups: { willRun: [], notApplicableOrDisabled: [] } }) },
    execute: async () => ({
      stages: [{ id: "lint", state: "completed", blockingViolations: 0 }],
      requirements: [{ id: "lint", required: true }],
      disabled: [],
      findings: [],
      logs: [],
      outputs: [],
    }),
  });
}

function resolve(repo, request) {
  return resolveSemanticScope({ workspacePath: repo.workspacePath, home: repo.home, env: repo.env, request });
}

function assertSubjects(repo, request, paths) {
  const resolution = resolve(repo, request);
  assert.deepEqual(resolution.blockers, []);
  assert.deepEqual(resolution.subjects.map((subject) => subject.path).sort(), paths);
}

async function advance(repo, quality, scope) {
  const sequenceId = newSequenceId();
  const workspace = { id: quality.workspace.id, path: repo.workspacePath };
  const record = {
    schemaVersion: 1,
    sequenceId,
    createdAt: new Date().toISOString(),
    selectedGates: ["quality", "semantic"],
    runs: [{ gate: "quality", runId: quality.runId }],
    advancement: { condition: "quality-approved" },
    status: "awaiting-advancement",
  };
  const dir = seq.sequenceDir(repo.home, workspace.id, sequenceId);
  // Seed a waiting sequence so that the public advance entry point exercises transition directly.
  seq.writeSequence(dir, record, {
    schemaVersion: 1,
    sequenceId,
    workspace,
    selection: { policy: { qualityCoverage: "declared-scope" } },
    request: { semantic: { purpose: "general-review", rigor: null, scope }, manualAdvance: true, reuseQuality: false },
    plans: { quality: null, semantic: null },
    quality: null,
    assessment: null,
    semantic: null,
    coverage: null,
    preflight: [],
    timeline: [],
  });
  const reviewedHashes = [];
  const run = await seq.advanceSequence({
    sequenceId,
    workspacePath: repo.workspacePath,
    home: repo.home,
    env: repo.env,
    version: "test",
    semantic: {
      review: async ({ plan }) => {
        reviewedHashes.push(plan.scope.resolution.scopeHash);
        return {
          requested: true,
          state: "unavailable",
          separateFromDecision: true,
          provider: plan.settings.provider,
          model: plan.settings.model,
          scope: plan.settings.scope,
          limits: plan.settings.limits,
          cost: { reported: false, perCall: null, total: null },
          calls: 0,
          reason: "The test records only the scope passed to the reviewer.",
        };
      },
    },
  });
  return { run, assessment: run.details.assessment, reviewedHashes };
}

function assertApproved(assessment) {
  assert.equal(assessment.code, "QUALITY_APPROVED");
  assert.equal(assessment.approved, true);
  assert.equal(assessment.status, "advance");
  assert.equal(assessment.freshness.state, "current");
  assert.match(assessment.message, /Semantic may start/);
}

function assertStopped(outcome, code) {
  assert.equal(outcome.run.record.reason?.code, code);
  assert.equal(outcome.run.record.status, "stopped");
  assert.deepEqual(outcome.run.record.runs.map((run) => run.gate), ["quality"]);
  assert.deepEqual(outcome.reviewedHashes, []);
}

function assertUncovered(outcome, paths) {
  assertStopped(outcome, "QUALITY_SCOPE_MISMATCH");
  assert.equal(outcome.assessment.approved, false);
  assert.equal(outcome.assessment.scope.coversSemantic, false);
  assert.deepEqual(outcome.assessment.scope.uncoveredSubjects, paths);
  for (const subject of paths) assert.ok(outcome.assessment.message.includes(subject));
}

test("97: subsystem equals its expanded paths", async (t) => {
  const repo = repository(t);
  const quality = await archiveQuality(repo, qualityScope("paths", ["src/core"]));
  const bySubsystem = selected(subsystem("extras"));
  const byPath = selected(file(extraFile));
  assertSubjects(repo, bySubsystem, [extraFile]);
  assertSubjects(repo, byPath, [extraFile]);
  assertUncovered(await advance(repo, quality, byPath), [extraFile]);
  assertUncovered(await advance(repo, quality, bySubsystem), [extraFile]);
});

test("97: mixed selection", async (t) => {
  const repo = repository(t);
  const quality = await archiveQuality(repo, qualityScope("paths", ["src/core"]));
  const scope = selected(file(coreFile), subsystem("extras"));
  assertSubjects(repo, scope, [coreFile, extraFile]);
  assertUncovered(await advance(repo, quality, scope), [extraFile]);
});

test("97: subsystem inside Quality", async (t) => {
  const repo = repository(t);
  const quality = await archiveQuality(repo, qualityScope("paths", ["src/core"]));
  const scope = selected(subsystem("core"));
  assertSubjects(repo, scope, [coreFile]);
  const { assessment } = await advance(repo, quality, scope);
  assertApproved(assessment);
  assert.equal(assessment.scope.coversSemantic, true);
  assert.deepEqual(assessment.scope.uncoveredSubjects, []);
});

test("97: unknown subsystem", async (t) => {
  const repo = repository(t);
  const quality = await archiveQuality(repo, qualityScope("full", []));
  const scope = selected(subsystem("missing-layer"));
  assert.deepEqual(resolve(repo, scope).blockers.map((blocker) => blocker.code), ["SCOPE_SUBSYSTEM_UNKNOWN"]);
  const outcome = await advance(repo, quality, scope);
  assertStopped(outcome, "SEMANTIC_SCOPE_INVALID");
  assert.match(outcome.run.record.reason.message, /missing-layer/);
});

test("97: scope hash", async (t) => {
  const repo = repository(t);
  const quality = await archiveQuality(repo, qualityScope("paths", ["src/core"]));
  const scope = selected(subsystem("core"));
  const { run, assessment, reviewedHashes } = await advance(repo, quality, scope);
  assertApproved(assessment);
  assert.equal(reviewedHashes.length, 1);
  const [executedHash] = reviewedHashes;
  assert.equal(executedHash, resolve(repo, scope).scopeHash);
  const saved = seq.readSequence(repo.home, quality.workspace.id, run.sequenceId).details;
  assert.equal(saved.assessment.scope.semanticScopeHash, executedHash);
  assert.equal(saved.semantic.scopeHash, executedHash);
  assert.equal(saved.coverage.semantic.subjects, 1);
});

function assertRevisionMismatch(outcome, coveredFiles, commits) {
  assertStopped(outcome, "QUALITY_REVISION_MISMATCH");
  const { assessment } = outcome;
  assert.equal(assessment.approved, false);
  assert.equal(assessment.freshness.state, "current");
  assert.equal(assessment.scope.coversSemantic, false);
  assert.equal(assessment.scope.revisionMatches, false);
  assert.deepEqual(assessment.scope.paths, coveredFiles);
  const reason = assessment.reasons.find(({ code }) => code === "QUALITY_REVISION_MISMATCH");
  assert.ok(reason?.details);
  const details = JSON.stringify(reason.details);
  for (const commit of commits) {
    assert.ok(details.includes(commit), details);
    assert.ok(reason.message.includes(commit.slice(0, 7)), reason.message);
  }
}

test("98: same base and target", async (t) => {
  const repo = repository(t);
  repo.git("checkout", "-q", "--detach", repo.middle);
  const quality = await archiveQuality(repo, qualityScope("changed", [coreFile], repo.base, repo.middle));
  const scope = incremental(repo.base, repo.middle);
  assertSubjects(repo, scope, [coreFile]);
  const { assessment } = await advance(repo, quality, scope);
  assertApproved(assessment);
  assert.equal(assessment.scope.coversSemantic, true);
  assert.deepEqual(assessment.scope.paths, [coreFile]);
  assert.deepEqual(assessment.scope.uncoveredSubjects, []);
});

test("98: wider target", async (t) => {
  const repo = repository(t);
  repo.git("checkout", "-q", "--detach", repo.middle);
  const quality = await archiveQuality(repo, qualityScope("changed", [coreFile], repo.base, repo.middle));
  const scope = incremental(repo.base, repo.tip);
  assertSubjects(repo, scope, [coreFile, extraFile]);
  const outcome = await advance(repo, quality, scope);
  assertRevisionMismatch(outcome, [coreFile], [repo.base, repo.middle, repo.tip]);
  assert.deepEqual(outcome.assessment.scope.revision, { base: repo.base, target: repo.middle, localChanges: false });
});

test("98: different branch tip", async (t) => {
  const repo = repository(t, { diverge: true });
  repo.git("checkout", "-q", "--detach", repo.middle);
  const quality = await archiveQuality(repo, qualityScope("changed", [coreFile], repo.base, repo.middle));
  const scope = incremental(repo.base, "alternate-tip");
  assertSubjects(repo, scope, [extraFile]);
  assertRevisionMismatch(await advance(repo, quality, scope), [coreFile], [repo.base, repo.middle, repo.tip]);
});

test("98: two refs of one commit", async (t) => {
  const repo = repository(t);
  repo.git("tag", "semantic-base", repo.base);
  repo.git("branch", "semantic-target", repo.tip);
  const quality = await archiveQuality(repo, qualityScope("changed", [coreFile, extraFile], repo.base, repo.tip));
  const scope = incremental("semantic-base", "semantic-target");
  assertSubjects(repo, scope, [coreFile, extraFile]);
  const { assessment } = await advance(repo, quality, scope);
  assertApproved(assessment);
  assert.equal(assessment.scope.coversSemantic, true);
  assert.deepEqual(assessment.scope.paths, [coreFile, extraFile]);
  assert.deepEqual(assessment.scope.uncoveredSubjects, []);
});

test("98: the same commits with different working-tree inputs", async (t) => {
  const repo = repository(t);
  repo.write(extraFile, "export const extra = 3;\n");
  const quality = await archiveQuality(repo, qualityScope("changed", [coreFile, extraFile], repo.base, repo.tip));
  const scope = incremental(repo.base, repo.tip);
  assertSubjects(repo, scope, [coreFile, extraFile]);
  assert.deepEqual(resolve(repo, scope).target.overlay, []);
  const outcome = await advance(repo, quality, scope);
  assertRevisionMismatch(outcome, [coreFile, extraFile], [repo.base, repo.tip]);
  assert.deepEqual(outcome.assessment.scope.revision, { base: repo.base, target: repo.tip, localChanges: true });
});

const lint = { id: "lint", state: "completed" };
const extraError = { id: "extra-check", requirementId: "extra", state: "error", reason: "Tool could not read its input." };
const lintRequirement = { id: "lint", required: true };
const extraRequirement = { id: "extra", required: false };

function qualityResult(requirements, stages) {
  return {
    schemaVersion: 1,
    runId: "run_20260101T000000Z_00000001",
    requirements,
    stages,
    ...computeDecision({ resolved: true, requirements, stages }),
  };
}

function assessArchive(result) {
  const source = {
    schemaVersion: 1,
    id: `sha256:${"a".repeat(64)}`,
    basis: "git-working-tree",
    repository: { id: `sha256:${"1".repeat(64)}`, idBasis: "root-commits", root: "/repo", prefix: "" },
    commit: "c".repeat(40),
    dirty: false,
    dirtyContentHash: null,
    dirtyPaths: 0,
    inputsHash: `sha256:${"2".repeat(64)}`,
    traceable: true,
  };
  return seq.assessQualityPrerequisite({
    quality: {
      runId: result.runId,
      result,
      identity: { source },
      identityRecorded: true,
      planScope: qualityScope("full", []),
      analyzed: { commit: source.commit, localChanges: false },
    },
    current: source,
    policy: "declared-scope",
    semanticScope: null,
  });
}

function assertOptionalWarning(result, assessment) {
  assert.equal(result.decision, "passed");
  assert.equal(result.complete, true);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.warnings, [{ stageId: extraError.id, state: "error" }]);
  assertApproved(assessment);
  assert.equal(assessment.quality.decision, "passed");
  assert.equal(assessment.quality.complete, true);
  assert.equal(assessment.quality.exitCode, 0);
  assert.equal(assessment.quality.warnings, 1);
  assert.deepEqual(assessment.quality.problemStages, []);
}

test("99: optional-only error", () => {
  const result = qualityResult([extraRequirement], [extraError]);
  const assessment = assessArchive(result);
  assertOptionalWarning(result, assessment);
  assert.equal(assessment.quality.requirementMetadata, "recorded");
});

test("99: mixed run with optional error", () => {
  const result = qualityResult([lintRequirement, extraRequirement], [lint, extraError]);
  assertOptionalWarning(result, assessArchive(result));
});

test("99: required error", () => {
  const result = qualityResult([{ ...extraRequirement, required: true }], [extraError]);
  assert.equal(result.decision, "incomplete");
  assert.equal(result.complete, false);
  assert.equal(result.exitCode, 2);
  const assessment = assessArchive(result);
  assert.equal(assessment.approved, false);
  assert.equal(assessment.status, "stopped");
  assert.equal(assessment.code, "QUALITY_ERROR");
  assert.equal(assessment.quality.exitCode, 2);
  assert.equal(assessment.quality.warnings, 0);
  assert.deepEqual(assessment.quality.problemStages, [{ id: extraError.id, state: "error", reason: extraError.reason }]);
  assert.ok(assessment.message.includes(extraError.id));
});

test("99: legacy archive without requirements", () => {
  const { requirements: _requirements, ...legacy } = qualityResult([extraRequirement], [extraError]);
  const assessment = assessArchive(legacy);
  assert.equal(assessment.approved, false);
  assert.equal(assessment.status, "stopped");
  assert.equal(assessment.code, "QUALITY_ERROR_REQUIREMENTS_UNKNOWN");
  assert.equal(assessment.quality.requirementMetadata, "missing");
  assert.equal(assessment.quality.warnings, 1);
  assert.deepEqual(assessment.quality.problemStages, [{ id: extraError.id, state: "error", reason: extraError.reason }]);
  assert.ok(assessment.message.includes(extraError.id));
  assert.match(assessment.message, /requirement/i);
});

test("99: an unlisted stage in an archive with recorded requirements is conservative", () => {
  const result = qualityResult([lintRequirement], [lint, extraError]);
  assert.equal(result.decision, "passed");
  const assessment = assessArchive(result);
  assert.equal(assessment.approved, false);
  assert.equal(assessment.status, "stopped");
  assert.equal(assessment.code, "QUALITY_ERROR");
  assert.equal(assessment.quality.requirementMetadata, "recorded");
  assert.deepEqual(assessment.quality.problemStages, [{ id: extraError.id, state: "error", reason: extraError.reason }]);
});
