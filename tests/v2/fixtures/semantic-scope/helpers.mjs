// Shared setup of the scope cases (V2-24..V2-27): a temporary Git repository holding a copy of ./app, a temporary
// JGATES_HOME, the jgates CLI, and an optional scripted provider: the mock of the semantic-gate package, whose
// reviewer reads the files of a plan, examines every dimension of the general review and, when asked, leaves one
// finding that needs validation (no test spends model tokens).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, "..", "..", "..", "..");
export const MAIN = path.join(ROOT, "jgates", "dist", "cli", "main.js");
export const APP = path.join(here, "app");
export const load = (rel) => import(pathToFileURL(path.join(ROOT, "jgates", "dist", rel)).href);

const DIMENSIONS = ["functional-correctness", "tests", "maintainability", "architecture", "performance-reliability", "security"];

const GIT_ENV = { GIT_AUTHOR_NAME: "Scope Test", GIT_AUTHOR_EMAIL: "scope@example.invalid", GIT_COMMITTER_NAME: "Scope Test", GIT_COMMITTER_EMAIL: "scope@example.invalid" };

export function setupRepo(prefix, { provider = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-ws-`));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-home-`));
  const aux = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-aux-`));
  fs.cpSync(APP, dir, { recursive: true });
  const script = path.join(aux, "reviewer-script.json");
  if (provider) {
    fs.writeFileSync(script, JSON.stringify({ contexts: {} }));
    fs.writeFileSync(path.join(dir, "jgates.yml"), ["extensions:", "  semantic-gate:", "    provider: mock", "    model: fake-model", "    maxCalls: 20", ""].join("\n"));
  }
  const env = { ...process.env, ...GIT_ENV, JGATES_HOME: home, NO_COLOR: "1", JGATES_LOCALE: "en", ...(provider ? { SEMANTIC_GATE_MOCK_TOOL_SCRIPT: script } : {}) };
  const git = (...args) => {
    const r = spawnSync("git", ["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8", env });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  const head = () => git("rev-parse", "HEAD");
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [MAIN, ...args, "--cwd", dir], { encoding: "utf8", env, input: "", timeout: 180_000 });
    let doc = null;
    try {
      doc = JSON.parse(r.stdout);
    } catch {
      doc = null;
    }
    return { code: r.status, out: r.stdout, err: r.stderr, doc };
  };
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  /**
   * Scripts the reviewer of the next run from its plan: it reads the subjects to examine and the allowed context,
   * plans and examines every dimension over the subjects, and reports no candidate. `needsValidation` (a subject path)
   * adds one candidate there that its challenge leaves as needs-validation.
   */
  const reviewer = (planDoc, { needsValidation = null } = {}) => {
    const resolution = planDoc.scope.resolution;
    const subjects = resolution.subjects.filter((s) => s.disposition === "examine" && s.change !== "removed").map((s) => s.path);
    const context = resolution.context.map((c) => c.path);
    const read = (paths) => ({ toolCalls: paths.map((p) => ({ name: "read_file", arguments: { path: p } })) });
    const answer = (value) => ({ text: JSON.stringify(value), usage: { inputTokens: 100, outputTokens: 50 } });
    const hypothesis = (id) => `${id}: nothing suspicious in the fixture`;
    const candidates = needsValidation ? [{ title: "The user lookup may need a tenant check", path: needsValidation, line: 1, severity: "suggestion", category: "security", rationale: "The lookup does not compare the tenant.", hypothesis: hypothesis("security") }] : [];
    fs.writeFileSync(
      script,
      JSON.stringify({
        contexts: {
          "evidence-planning": [read([...subjects, ...context]), answer({ summary: "Routes, their guard and helpers.", dimensions: DIMENSIONS.map((id) => ({ id, files: subjects, hypotheses: [hypothesis(id)] })) })],
          hunting: [read([...subjects, ...context]), answer({ summary: "Every dimension examined.", dimensions: DIMENSIONS.map((id) => ({ id, state: "examined", reviewed_paths: subjects, checks: [`checked ${id}`] })), candidates, gaps: [] })],
          challenge: [read(needsValidation ? [needsValidation] : []), answer({ candidateId: "C1", confirmation: "needs-validation", reason: "Whether the caller checks the tenant cannot be told from this file.", evidence: needsValidation ? [{ path: needsValidation, line: 1, note: "the lookup" }] : [] })],
        },
      }),
    );
    return { subjects, context };
  };
  /** Everything a run sent to the provider: the transcripts of its contexts (system text, briefs and tool answers). */
  const sent = (runDoc) => (runDoc.semanticRun.outcome.investigation?.artifacts?.contexts ?? []).map((file) => fs.readFileSync(path.join(runDoc.runDir, file), "utf8")).join("\n");
  const cleanup = () => {
    for (const d of [dir, home, aux]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  return { dir, home, env, git, head, cli, write, reviewer, sent, cleanup };
}

/** The plan document of `jgates semantic plan ... --json`, asserting it answered. */
export function plan(p, ...args) {
  const r = p.cli("semantic", "plan", ...args, "--json");
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(r.doc?.plan, r.out + r.err);
  return r.doc.plan;
}

export const ids = (xs) => xs.map((x) => x.id ?? x.path).sort();
export const codes = (entry) => (entry?.reasons ?? []).map((r) => r.code);
