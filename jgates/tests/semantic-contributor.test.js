import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { load } from "../../tests/v2/fixtures/semantic-executor/helpers.mjs";

// Contributor (core/semantic-contributor, the run option `assessment`): a one-line change in a large file of a scratch
// repository with no JGates configuration, reviewed with the provider of a scratch preferences folder. The review
// decides exactly as the ordinary review of a configured copy (same decision, same exit code); its contribution block
// lists the finding of the changed file as related and the finding of another file as not yet attributed; the tree,
// the untracked files and the configuration are unchanged. A request without a base is refused with
// CONTRIBUTOR_NEEDS_BASE, and one without preferences with CONTRIBUTOR_NEEDS_PROVIDER. The model is scripted (mock).

const { buildSemanticPlan, executeSemanticRun } = await load("core/semantic/index.js");
const { reviewEvidence } = await load("core/semantic-evidence/build.js");
const { workspaceId } = await load("core/ids/index.js");
const { RUN_OPTIONS, resolveRunOptions } = await load("core/semantic/run-options.js");
const { contributorSettings, readContributorPreference, setContributorPreference, ContributorSettingsError } = await load("core/semantic-contributor/settings.js");
const { setLocale } = await load("i18n/index.js");

setLocale("en");

const GIT_ENV = { GIT_AUTHOR_NAME: "Contributor Test", GIT_AUTHOR_EMAIL: "contributor@example.invalid", GIT_COMMITTER_NAME: "Contributor Test", GIT_COMMITTER_EMAIL: "contributor@example.invalid" };
const BIG_LINES = 600;
const CHANGED_LINE = 300;

/** A large file whose one line the contribution corrects; it requires the other file, so the review reads both. */
function bigFile(fixed) {
  const lines = ['const other = require("./other");', ""];
  for (let i = lines.length + 1; i <= BIG_LINES; i += 1) {
    if (i === CHANGED_LINE) lines.push(fixed ? "exports.limit = (n) => Math.min(n, 100);" : "exports.limit = (n) => Math.min(n, 10);");
    else lines.push(`exports.f${i} = (x) => other.scale(x) + ${i};`);
  }
  return `${lines.join("\n")}\n`;
}

/** A scratch repository (no jgates.yml, no .jgates) with the base commit and the one-line correction committed on top. */
function scratchRepo(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const dir = path.join(root, "repo");
  const home = path.join(root, "home");
  const prefs = path.join(root, "prefs");
  for (const d of [dir, home, prefs]) fs.mkdirSync(d);
  const env = { ...process.env, ...GIT_ENV, JGATES_HOME: home, SEMANTIC_GATE_HOME: prefs, NO_COLOR: "1", JGATES_LOCALE: "en" };
  delete env.JGATES_POLICY_DIR;
  delete env.JGATES_POLICY_SHA256;
  const git = (cwd, ...args) => {
    const r = spawnSync("git", ["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "big.js"), bigFile(false));
  fs.writeFileSync(path.join(dir, "src", "other.js"), "exports.scale = (x) => x * 1.1;\n");
  fs.writeFileSync(path.join(dir, "README.md"), "# someone else's project\n");
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  const base = git(dir, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(dir, "src", "big.js"), bigFile(true));
  git(dir, "commit", "-q", "-am", "fix the limit");
  return { root, dir, home, prefs, env, git, base };
}

/** What a review must leave as it was: the commit, its tree, the index, every untracked and ignored file, no configuration. */
function snapshot(repo, dir = repo.dir) {
  return {
    head: repo.git(dir, "rev-parse", "HEAD"),
    tree: repo.git(dir, "rev-parse", "HEAD^{tree}"),
    index: repo.git(dir, "ls-files", "-s"),
    status: repo.git(dir, "status", "--porcelain=v1", "--untracked-files=all", "--ignored"),
    config: ["jgates.yml", ".jgates"].filter((f) => fs.existsSync(path.join(dir, f))),
  };
}

const DIMENSIONS = ["functional-correctness", "tests", "maintainability", "architecture", "performance-reliability", "security"];
const READ = ["src/big.js", "src/other.js"];

/** The paths a brief lists under a heading (one "  - path" per line). */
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

/**
 * The scripted model, as a general review (the method that records the line facts of its change, which the attribution
 * of a finding reads): one finding in the changed line of the large file, one in the other file, each left to validate.
 */
function script() {
  const answer = (value) => ({ text: JSON.stringify(value), usage: { inputTokens: 100, outputTokens: 50 } });
  return (request) => {
    const brief = request.messages[0].text;
    const [stage, id] = request.contextLabel.split(":");
    const turn = request.messages.filter((m) => m.role === "assistant").length;
    const all = [...new Set([...listed(brief, "Subjects to examine"), ...READ])];
    if (turn === 0) return { toolCalls: all.map((p) => ({ name: "read_file", arguments: { path: p } })) };
    if (stage === "evidence-planning") return answer({ summary: "A large file and the helper it requires.", files_read: READ, dimensions: DIMENSIONS.map((d) => ({ id: d, files: READ, hypotheses: [`${d}: test it`] })) });
    if (stage === "hunting") {
      return answer({
        summary: "Two findings.",
        dimensions: DIMENSIONS.map((d) => ({ id: d, state: "examined", reviewed_paths: READ, checks: [`checked ${d}`] })),
        candidates: [
          { title: "The new limit is never checked against the caller's page size", path: "src/big.js", line: CHANGED_LINE, severity: "important", category: "functional-correctness", rationale: `The new limit is never checked against the caller's page size (line ${CHANGED_LINE})` },
          { title: "Scaling rounds away small values", path: "src/other.js", line: 1, severity: "important", category: "functional-correctness", rationale: "Scaling rounds away small values (line 1)" },
        ],
        gaps: [],
      });
    }
    if (stage === "challenge") return answer({ candidateId: id, confirmation: "needs-validation", reason: "Whether a caller depends on it is not shown.", evidence: [] });
    return answer({ summary: "Nothing more to read.", examined: [], candidates: [], unread: [] });
  };
}

const scope = (repo) => ({ mode: "incremental", base: repo.base });

async function review(repo, dir, { options = {} } = {}) {
  const plan = buildSemanticPlan({ workspacePath: dir, home: repo.home, env: repo.env, purpose: "general-review", scope: scope(repo), options });
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
  const result = await executeSemanticRun({ workspacePath: dir, home: repo.home, env: repo.env, version: "0.0.0-test", plan, cancelPollMs: 50, investigation: { deps: { script: script() } } });
  return { plan, result };
}

test("the assessment is one run option: ordinary at every rigor, never saved, Contributor needs a base", () => {
  const spec = RUN_OPTIONS.find((o) => o.id === "assessment");
  assert.deepEqual(spec, { id: "assessment", flag: "--assessment", values: ["ordinary", "contributor"], defaults: { quick: "ordinary", standard: "ordinary", deep: "ordinary" }, saved: false, requires: "incremental-base", strictness: { ordinary: 0, contributor: 0 } });
  const resolve = (overrides, scopeRequest) => resolveRunOptions({ overrides, project: {}, policy: null, rigor: "standard", scope: scopeRequest });
  assert.deepEqual(resolve({}, null).blockers, []);
  assert.deepEqual(resolve({ assessment: "contributor" }, { mode: "full" }).blockers.map((b) => b.code), ["CONTRIBUTOR_NEEDS_BASE"]);
  assert.deepEqual(resolve({ assessment: "contributor" }, { mode: "incremental", base: "abc123" }).blockers, []);
});

test("a contributor review of an unconfigured repository decides as the ordinary review of a configured copy and changes nothing", async (t) => {
  const repo = scratchRepo(t, "jg-contrib");
  // The provider set in the person's preferences (a scratch folder), through the same entry the screen and the CLI edit.
  setContributorPreference({ provider: "mock", model: "preferred-model", timeoutSeconds: 60 }, repo.env);
  assert.deepEqual(readContributorPreference(repo.env).preference, { provider: "mock", model: "preferred-model", reasoningEffort: null, timeoutSeconds: 60, maxCalls: null });
  assert.equal(contributorSettings(repo.env).state, "configured");
  assert.throws(() => setContributorPreference({ provider: "no-such-provider" }, repo.env), ContributorSettingsError, "a provider that is neither known nor a connection is refused before anything is written");

  // An ordinary review of the unconfigured repository is still refused as not configured.
  const ordinaryPlan = buildSemanticPlan({ workspacePath: repo.dir, home: repo.home, env: repo.env, scope: scope(repo) });
  assert.deepEqual(ordinaryPlan.blockers.map((b) => b.code), ["SEMANTIC_NOT_CONFIGURED"]);

  const before = snapshot(repo);
  const contributor = await review(repo, repo.dir, { options: { assessment: "contributor" } });
  assert.deepEqual([contributor.plan.settings.provider, contributor.plan.settings.model], ["mock", "preferred-model"], "the preferences' provider and model");
  assert.deepEqual(contributor.plan.effectiveOptions.find((o) => o.id === "assessment"), { id: "assessment", value: "contributor", origin: "request", locked: null, allowed: ["ordinary", "contributor"], notApplied: null });
  assert.deepEqual(snapshot(repo), before, "the tree, the index, the untracked files and the configuration are unchanged");

  // The same change in a configured copy, reviewed the ordinary way.
  const copy = path.join(repo.root, "configured");
  fs.cpSync(repo.dir, copy, { recursive: true });
  fs.writeFileSync(path.join(copy, "jgates.yml"), ["extensions:", "  semantic-gate:", "    provider: mock", "    model: scripted-model", "    timeoutSeconds: 60", ""].join("\n"));
  const ordinary = await review(repo, copy);
  assert.equal(contributor.result.decision, ordinary.result.decision);
  assert.equal(contributor.result.exitCode, ordinary.result.exitCode);
  assert.equal(contributor.result.semanticRun.outcome.conclusion.status, ordinary.result.semanticRun.outcome.conclusion.status);

  // A project with its own AI-review settings keeps them, also for a contributor review.
  const own = buildSemanticPlan({ workspacePath: copy, home: repo.home, env: repo.env, scope: scope(repo), options: { assessment: "contributor" } });
  assert.equal(own.ready, true, JSON.stringify(own.blockers));
  assert.equal(own.settings.model, "scripted-model");

  // The contribution block: the finding of the changed file is related, the other file's is not yet attributed.
  const evidence = reviewEvidence(repo.home, workspaceId(repo.dir), { kind: "run", id: contributor.result.runId });
  assert.deepEqual(evidence.unavailable, []);
  const block = evidence.sections.contribution;
  const refOf = (p) => evidence.occurrences.find((o) => o.path === p).ref;
  assert.equal(block.base.commit, repo.base);
  assert.equal(block.head.commit, repo.git(repo.dir, "rev-parse", "HEAD"));
  assert.equal(block.head.dirty, false);
  assert.deepEqual(block.related, [refOf("src/big.js")]);
  assert.deepEqual(block.unattributed, [refOf("src/other.js")]);
  assert.deepEqual(block.optional, []);
  assert.ok(block.notRun.some((n) => n.what === "project-checks"), "the work a standalone assessment did not run is named");
  assert.deepEqual(evidence.byOccurrence.contribution, { [refOf("src/big.js")]: "related", [refOf("src/other.js")]: "unattributed" });
  // An ordinary review has no contribution block.
  const plain = reviewEvidence(repo.home, workspaceId(copy), { kind: "run", id: ordinary.result.runId });
  assert.equal(Object.prototype.hasOwnProperty.call(plain.sections, "contribution"), false);

  assert.deepEqual(snapshot(repo), before, "nothing was written to the repository by the review or its evidence");
});

test("a contributor request without a base, or without preferences, is refused with its reason", (t) => {
  const repo = scratchRepo(t, "jg-contrib-refused");
  setContributorPreference({ provider: "mock" }, repo.env);
  const noBase = buildSemanticPlan({ workspacePath: repo.dir, home: repo.home, env: repo.env, scope: { mode: "full" }, options: { assessment: "contributor" } });
  assert.equal(noBase.ready, false);
  assert.ok(noBase.blockers.some((b) => b.code === "CONTRIBUTOR_NEEDS_BASE"), JSON.stringify(noBase.blockers));

  const empty = path.join(repo.root, "no-prefs");
  fs.mkdirSync(empty);
  const env = { ...repo.env, SEMANTIC_GATE_HOME: empty };
  const noPrefs = buildSemanticPlan({ workspacePath: repo.dir, home: repo.home, env, scope: scope(repo), options: { assessment: "contributor" } });
  assert.equal(noPrefs.ready, false);
  const blocker = noPrefs.blockers.find((b) => b.code === "CONTRIBUTOR_NEEDS_PROVIDER");
  assert.ok(blocker, JSON.stringify(noPrefs.blockers));
  assert.match(blocker.message, /Providers and keys/, "it names where the provider is set");
  assert.equal(fs.readdirSync(empty).length, 0, "nothing was written to the preferences either");
});

test("in a contributor review a policy cannot lower a run option, the reviewed repository's nor a governed one; a stricter value applies", (t) => {
  const repo = scratchRepo(t, "jg-contrib-policy");
  setContributorPreference({ provider: "mock" }, repo.env);
  const write = (dir, rule) => {
    fs.mkdirSync(path.join(dir, ".jgates"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".jgates", "policy.yml"), ["schemaVersion: 1", "semantic:", "  options:", "    validation:", `      require: "${rule}"`, ""].join("\n"));
  };
  const optionsOf = (env) => {
    const plan = buildSemanticPlan({ workspacePath: repo.dir, home: repo.home, env, rigor: "deep", scope: scope(repo), options: { assessment: "contributor" } });
    assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
    assert.equal(plan.effectiveOptions.find((o) => o.id === "assessment").value, "contributor");
    return plan.effectiveOptions.find((o) => o.id === "validation");
  };
  const lowered = /requires Off \(no optional test\) for Test validation, which is less strict than Generate and validate: accepted, not applied/;

  // The contributed repository's own policy asks to switch validation off on a deep review: not applied, named.
  write(repo.dir, "off");
  const local = optionsOf(repo.env);
  assert.deepEqual([local.value, local.origin, local.locked], ["validate", "default", null]);
  assert.match(local.notApplied, lowered);
  write(repo.dir, "compare");
  const raised = optionsOf(repo.env);
  assert.deepEqual([raised.value, raised.origin, raised.notApplied], ["compare", "policy", null]);

  // In a governed use the policy folder decides, with the same rule (and the person's preferences are never taken, so
  // the repository carries its own AI-review settings).
  fs.writeFileSync(path.join(repo.dir, "jgates.yml"), ["extensions:", "  semantic-gate:", "    provider: mock", "    model: scripted-model", "    timeoutSeconds: 60", ""].join("\n"));
  const policyDir = path.join(repo.root, "policy");
  const governed = { ...repo.env, JGATES_POLICY_DIR: policyDir };
  write(policyDir, "off");
  const governedLow = optionsOf(governed);
  assert.deepEqual([governedLow.value, governedLow.origin], ["validate", "default"]);
  assert.match(governedLow.notApplied, lowered);
  write(policyDir, "compare");
  write(repo.dir, "off");
  const governedHigh = optionsOf(governed);
  assert.deepEqual([governedHigh.value, governedHigh.origin, governedHigh.notApplied], ["compare", "policy", null]);
});
