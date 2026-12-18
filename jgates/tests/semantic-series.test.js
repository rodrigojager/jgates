import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

// A dependent series (base → A → B → C): the references resolve to commits once, before anything runs; every slice is
// its own review of its two commits with its share of the budget; a refused series starts nothing; a branch tip that
// moves later changes nothing of a started series; and the user's branches, index and working tree stay as they were.
// The provider is the scripted mock answering with no artifact, so every review ends quickly and spends no tokens.

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(here, "..", "dist");
const MAIN = path.join(DIST, "cli", "main.js");
const load = (rel) => import(pathToFileURL(path.join(DIST, rel)).href);

const temps = [];
test.after(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const tmp = (prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
};

async function until(check, ms, what) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

function git(dir, ...args) {
  const r = spawnSync("git", ["-c", "user.name=JGates Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** Everything of the repository a series must never change: refs, HEAD, the staged entries and the working tree status. */
function repositoryState(dir) {
  return {
    refs: git(dir, "for-each-ref", "--format=%(refname) %(objectname)"),
    head: git(dir, "rev-parse", "HEAD"),
    branch: git(dir, "symbolic-ref", "HEAD"),
    staged: git(dir, "ls-files", "-s"),
    status: git(dir, "status", "--porcelain=v1", "--untracked-files=all"),
  };
}

/**
 * A local chain of three changes on a base: series-base (c0) → feat-a (c1) → feat-b (c2) → feat-c (c3), HEAD on c3,
 * a clean working tree, and one unrelated commit (no common history) under the branch "unrelated".
 */
function chain() {
  const dir = tmp("jg-series-ws-");
  const home = tmp("jg-series-home-");
  const aux = tmp("jg-series-aux-");
  const script = path.join(aux, "reviewer-script.json");
  fs.writeFileSync(script, JSON.stringify({ contexts: { "*": [{ text: "Looks great, ship it!" }] } }));
  git(dir, "init", "-q");
  fs.writeFileSync(path.join(dir, "jgates.yml"), ["extensions:", "  semantic-gate:", "    provider: mock", "    model: fake-model", "    timeoutSeconds: 90", ""].join("\n"));
  fs.writeFileSync(path.join(dir, "app.js"), "exports.answer = () => 42;\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "branch", "series-base");
  fs.writeFileSync(path.join(dir, "app.js"), "exports.answer = (x) => (x ? 41 : 42);\n");
  git(dir, "commit", "-q", "-am", "change A");
  git(dir, "branch", "feat-a");
  fs.writeFileSync(path.join(dir, "b.js"), "exports.twice = (n) => n * 2;\n");
  git(dir, "add", "b.js");
  git(dir, "commit", "-q", "-m", "change B");
  git(dir, "branch", "feat-b");
  fs.writeFileSync(path.join(dir, "b.js"), "exports.twice = (n) => n + n;\n");
  git(dir, "commit", "-q", "-am", "change C");
  git(dir, "branch", "feat-c");
  const commits = { base: git(dir, "rev-parse", "series-base"), a: git(dir, "rev-parse", "feat-a"), b: git(dir, "rev-parse", "feat-b"), c: git(dir, "rev-parse", "feat-c") };
  // No parent: a history that shares nothing with the chain, made without touching the working tree.
  git(dir, "branch", "unrelated", git(dir, "commit-tree", git(dir, "rev-parse", "HEAD^{tree}"), "-m", "unrelated"));
  const env = { ...process.env, JGATES_HOME: home, NO_COLOR: "1", SEMANTIC_GATE_MOCK_TOOL_SCRIPT: script };
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [MAIN, ...args], { encoding: "utf8", env, input: "", timeout: 300_000 });
    let doc = null;
    try {
      doc = JSON.parse(r.stdout);
    } catch {
      doc = null;
    }
    return { code: r.status, out: r.stdout, err: r.stderr, doc };
  };
  return { dir, home, env, script, cli, commits };
}

const runDirs = (p, wsId) => {
  try {
    return fs.readdirSync(path.join(p.home, "workspaces", wsId, "semantic-runs"));
  } catch {
    return [];
  }
};
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const SERIES = ["--base", "series-base", "--series", "feat-a", "--series", "feat-b", "--series", "feat-c"];

test("a series resolves each reference once and gives its step slices and one whole slice; one reference gives one slice", async () => {
  const p = chain();
  const { resolveSeries } = await load("core/semantic-scope/series.js");
  const { gitContext } = await load("core/snapshot/index.js");
  const g = { context: gitContext(p.dir), dir: p.dir, env: process.env };
  const { base, a, b, c } = p.commits;
  const three = resolveSeries(g, "series-base", ["feat-a", "feat-b", "feat-c"]);
  assert.deepEqual(three.problems, []);
  assert.deepEqual(three.commits, [{ ref: "feat-a", commit: a }, { ref: "feat-b", commit: b }, { ref: "feat-c", commit: c }]);
  assert.deepEqual(three.slices.map((s) => [s.index, s.kind, s.label, s.base, s.target]), [
    [0, "step", "series-base → feat-a", base, a],
    [1, "step", "feat-a → feat-b", a, b],
    [2, "step", "feat-b → feat-c", b, c],
    [3, "whole", "series-base → feat-c", base, c],
  ]);
  const one = resolveSeries(g, "series-base", ["feat-c"]);
  assert.deepEqual(one.slices.map((s) => [s.kind, s.base, s.target]), [["step", base, c]]);
  // Refused before anything runs: unknown, repeated (by name or by commit) and unrelated references give no slice.
  const codes = (refs) => {
    const r = resolveSeries(g, "series-base", refs);
    assert.deepEqual(r.slices, []);
    return r.problems.map((x) => x.code);
  };
  assert.deepEqual(codes(["feat-a", "no-such-branch"]), ["SERIES_REF_UNRESOLVED"]);
  assert.deepEqual(codes(["feat-a", "feat-a"]), ["SERIES_REF_REPEATED"]);
  assert.deepEqual(codes(["feat-a", a]), ["SERIES_REF_REPEATED"]);
  assert.deepEqual(codes(["feat-a", "unrelated"]), ["SERIES_NOT_ANCESTOR"]);
  assert.deepEqual(codes(["feat-b", "feat-a"]), ["SERIES_NOT_ANCESTOR"]);
  // Uncommitted work is left out and said so; the series still runs.
  fs.writeFileSync(path.join(p.dir, "scratch.txt"), "not committed\n");
  const dirty = resolveSeries(g, "series-base", ["feat-a", "feat-b", "feat-c"]);
  assert.deepEqual(dirty.problems.map((x) => x.code), ["SERIES_DIRTY_EXCLUDED"]);
  assert.equal(dirty.slices.length, 4);
  const plan = p.cli("semantic", "plan", "--cwd", p.dir, "--json", "--method", "general-review", ...SERIES);
  assert.equal(plan.code, 0, plan.out + plan.err);
  assert.equal(plan.doc.plan.ready, true, JSON.stringify(plan.doc.plan.blockers));
  assert.ok(plan.doc.plan.scope.resolution.warnings.some((w) => w.code === "SERIES_DIRTY_EXCLUDED"));
  // The whole-series resolution compares the base with the last commit and reads nothing uncommitted.
  assert.deepEqual(plan.doc.plan.scope.resolution.target.overlay, []);
  assert.equal(plan.doc.plan.scope.resolution.spec.resolved.target.commit, c);
  assert.ok(!plan.doc.plan.scope.resolution.subjects.some((s) => s.path === "scratch.txt"));
  fs.rmSync(path.join(p.dir, "scratch.txt"));
});

test("the cells of a series: one per slice and method, each with the budget of one review divided by the slices", async () => {
  const p = chain();
  const one = p.cli("semantic", "plan", "--cwd", p.dir, "--json", "--method", "general-review", ...SERIES);
  assert.equal(one.code, 0, one.out + one.err);
  assert.equal(one.doc.queue.slices, 4);
  assert.deepEqual(one.doc.queue.cells.map((cell) => [cell.slice.index, cell.method]), [[0, "general-review"], [1, "general-review"], [2, "general-review"], [3, "general-review"]]);
  // standard rigor: 24 calls for one review, 6 for each of four slices.
  assert.deepEqual(one.doc.queue.share, { maxCalls: 6, maxTokens: null });
  assert.deepEqual(one.doc.queue.series.commits.map((x) => x.commit), [p.commits.a, p.commits.b, p.commits.c]);
  const two = p.cli("semantic", "plan", "--cwd", p.dir, "--json", "--method", "general-review,security-audit", "--budget-calls", "10", "--budget-tokens", "9", ...SERIES);
  assert.equal(two.code, 0, two.out + two.err);
  assert.deepEqual(two.doc.queue.cells.map((cell) => `${cell.slice.index}:${cell.method}`), ["0:general-review", "0:security-audit", "1:general-review", "1:security-audit", "2:general-review", "2:security-audit", "3:general-review", "3:security-audit"]);
  // Rounded down, at least one: 10 calls over 4 slices is 2 each; 9 tokens is 2 each.
  assert.deepEqual(two.doc.queue.share, { maxCalls: 2, maxTokens: 2 });
  const tiny = p.cli("semantic", "plan", "--cwd", p.dir, "--json", "--method", "general-review", "--budget-calls", "1", ...SERIES);
  assert.deepEqual(tiny.doc.queue.share.maxCalls, 1);
  // A queue without a series is one cell per method, with the whole budget each, and no queue field in the plan.
  const plain = p.cli("semantic", "plan", "--cwd", p.dir, "--json", "--method", "general-review,security-audit", "--base", "series-base");
  assert.equal(plain.doc.queue, undefined);
  const semantic = await load("core/semantic/index.js");
  const queue = semantic.queuePlanOf(plain.doc.plan);
  assert.deepEqual([queue.cells.map((cell) => [cell.slice, cell.method]), queue.share, queue.series], [[[null, "general-review"], [null, "security-audit"]], null, null]);
  // The preview of the screen gives the same cells and share.
  const { routes } = await load("server/routes/semantic-scope.js");
  const { workspaceId } = await load("core/ids/index.js");
  const server = { home: p.home, workspace: { id: workspaceId(p.dir), path: p.dir, name: "series" }, log: () => undefined };
  const preview = routes.find((r) => r.method === "POST" && r.path === "/api/semantic/scope/preview");
  const shown = await preview.handler({ body: { methods: ["general-review", "security-audit"], scope: { mode: "incremental", base: "series-base", series: ["feat-a", "feat-b", "feat-c"] } }, server });
  assert.equal(shown.json.queue.cells.length, 8);
  assert.deepEqual(shown.json.queue.share, { maxCalls: 6, maxTokens: null });
  assert.deepEqual(shown.json.resolution.series.slices.map((s) => s.kind), ["step", "step", "step", "whole"]);
});

test("a run of a series reviews each slice's own commits, records them, and a moved tip or a rerun changes nothing", async () => {
  const p = chain();
  const semantic = await load("core/semantic/index.js");
  const { workspaceId } = await load("core/ids/index.js");
  const wsId = workspaceId(p.dir);
  const before = repositoryState(p.dir);
  const run = p.cli("semantic", "run", "--cwd", p.dir, "--json", "--method", "general-review", ...SERIES);
  assert.ok(run.doc, run.out + run.err);
  assert.equal(run.doc.runs.length, 4, run.out + run.err);
  assert.deepEqual(run.doc.notStarted, []);
  const { base, a, b, c } = p.commits;
  const pairs = [[base, a], [a, b], [b, c], [base, c]];
  run.doc.runs.forEach((result, index) => {
    const [from, to] = pairs[index];
    const plan = readJson(path.join(result.runDir, "plan.json"));
    assert.deepEqual([plan.scope.resolution.spec.resolved.base.commit, plan.scope.resolution.spec.resolved.target.commit], [from, to], `slice ${index}`);
    assert.equal(plan.scope.resolution.series, undefined, "a cell is an ordinary comparison of its two commits");
    assert.equal(plan.budget.maxCalls, 6);
    const request = readJson(path.join(result.runDir, "request.json"));
    assert.deepEqual([request.scope.base, request.scope.target, request.scope.dirty, request.scope.series], [from, to, "none", undefined]);
  });
  // The queue records the series commits and every cell's slice, and each cell's run.
  const selection = semantic.findSelection(p.home, wsId, run.doc.runs[2].runId);
  assert.equal(selection.selectionId, run.doc.runs[0].runId);
  assert.deepEqual(selection.series, { base, commits: [{ ref: "feat-a", commit: a }, { ref: "feat-b", commit: b }, { ref: "feat-c", commit: c }] });
  assert.deepEqual(selection.cells.map((cell) => [cell.runId, cell.slice.base, cell.slice.target, cell.slice.kind]), run.doc.runs.map((r, i) => [r.runId, ...pairs[i], i === 3 ? "whole" : "step"]));
  const view = semantic.selectionView(p.home, wsId, selection, false);
  assert.deepEqual(view.entries.map((e) => e.slice.index), [0, 1, 2, 3]);
  assert.deepEqual(view.series, selection.series);
  // Nothing of the user's repository changed.
  assert.deepEqual(repositoryState(p.dir), before);

  // The tip of feat-c moves (a new commit on it, without touching the working tree): the started series keeps c.
  const moved = git(p.dir, "commit-tree", git(p.dir, "rev-parse", `${c}^{tree}`), "-p", c, "-m", "moved");
  git(p.dir, "branch", "-f", "feat-c", moved);
  const kept = semantic.findSelection(p.home, wsId, run.doc.runs[0].runId);
  assert.deepEqual(kept.series.commits.map((x) => x.commit), [a, b, c]);
  assert.equal(kept.cells[3].slice.target, c);
  // A rerun of the whole slice from its recorded request reviews the recorded commits, not the moved tip.
  const recorded = readJson(path.join(run.doc.runs[3].runDir, "request.json"));
  const rerun = semantic.buildSemanticPlan({ workspacePath: p.dir, home: p.home, scope: recorded.scope, methods: [recorded.method], ...(recorded.budget ? { budget: recorded.budget } : {}) });
  assert.equal(rerun.ready, true, JSON.stringify(rerun.blockers));
  assert.deepEqual([rerun.scope.resolution.spec.resolved.base.commit, rerun.scope.resolution.spec.resolved.target.commit], [base, c]);
  // A new plan of the same names resolves the tip as it is now.
  const fresh = p.cli("semantic", "plan", "--cwd", p.dir, "--json", "--method", "general-review", ...SERIES);
  assert.equal(fresh.doc.queue.series.commits[2].commit, moved);
});

test("a single reference with one method is one review, not a queue; a refused series starts nothing", async () => {
  const p = chain();
  const semantic = await load("core/semantic/index.js");
  const { workspaceId } = await load("core/ids/index.js");
  const wsId = workspaceId(p.dir);
  const single = p.cli("semantic", "run", "--cwd", p.dir, "--json", "--method", "general-review", "--base", "series-base", "--series", "feat-a");
  assert.ok(single.doc, single.out + single.err);
  assert.equal(single.doc.runs, undefined, "one cell is one run's result");
  assert.match(single.doc.runId, /^sem_/);
  assert.equal(semantic.findSelection(p.home, wsId, single.doc.runId), null);
  const plan = readJson(path.join(single.doc.runDir, "plan.json"));
  assert.deepEqual([plan.scope.resolution.spec.resolved.base.commit, plan.scope.resolution.spec.resolved.target.commit], [p.commits.base, p.commits.a]);
  // The budget of one review over one slice is the whole budget.
  assert.equal(plan.budget.maxCalls, 24);

  const before = runDirs(p, wsId);
  const state = repositoryState(p.dir);
  for (const [refs, code] of [
    [["feat-a", "feat-a"], "SERIES_REF_REPEATED"],
    [["feat-a", p.commits.a], "SERIES_REF_REPEATED"],
    [["feat-a", "unrelated"], "SERIES_NOT_ANCESTOR"],
    [["feat-a", "no-such-branch"], "SERIES_REF_UNRESOLVED"],
  ]) {
    const refused = p.cli("semantic", "run", "--cwd", p.dir, "--json", "--method", "general-review", "--base", "series-base", ...refs.flatMap((r) => ["--series", r]));
    assert.equal(refused.code, 3, refused.out + refused.err);
    assert.equal(refused.doc.code, code);
  }
  // A series with a target, or outside the incremental scope, is refused too.
  assert.equal(p.cli("semantic", "run", "--cwd", p.dir, "--json", "--base", "series-base", "--series", "feat-a", "--target", "feat-b").doc.code, "SERIES_WITH_TARGET");
  assert.equal(p.cli("semantic", "run", "--cwd", p.dir, "--json", "--scope", "full", "--base", "series-base", "--series", "feat-a").doc.code, "SERIES_REQUIRES_INCREMENTAL");
  assert.deepEqual(runDirs(p, wsId), before, "no run was created");
  assert.deepEqual(repositoryState(p.dir), state);
});

test("a queue matches only the cells and commits it was written for; a cancelled queue leaves the cells not started as not run", async () => {
  const p = chain();
  const semantic = await load("core/semantic/index.js");
  const { workspaceId } = await load("core/ids/index.js");
  const wsId = workspaceId(p.dir);
  const { a, b, base } = p.commits;
  const slices = [
    { index: 0, label: "series-base → feat-a", base, target: a, kind: "step" },
    { index: 1, label: "feat-a → feat-b", base: a, target: b, kind: "step" },
    { index: 2, label: "series-base → feat-b", base, target: b, kind: "whole" },
  ];
  const series = { base, commits: [{ ref: "feat-a", commit: a }, { ref: "feat-b", commit: b }] };
  const cells = slices.map((slice) => ({ slice, method: "general-review" }));
  const written = semantic.newSelection(cells, undefined, new Date(), series);
  semantic.writeSelection(p.home, wsId, written);
  assert.equal(written.cells.length, 3);
  assert.equal(new Set(written.cells.map((cell) => cell.runId)).size, 3);
  // The process that runs it finds it by the same cells and commits (labels as the child names them do not matter).
  const sameByCommits = semantic.openSelection(p.home, wsId, cells.map((cell) => ({ ...cell, slice: { ...cell.slice, label: "x" } })), written.selectionId, { base, commits: series.commits.map((x) => ({ ref: x.commit, commit: x.commit })) });
  assert.deepEqual(sameByCommits.cells.map((cell) => cell.runId), written.cells.map((cell) => cell.runId));
  // Other commits, or the same methods without a series, are another queue.
  const otherSeries = semantic.openSelection(p.home, wsId, cells, written.selectionId, { base, commits: [{ ref: "feat-a", commit: a }, { ref: "feat-c", commit: p.commits.c }] });
  assert.notEqual(otherSeries.cells[1].runId, written.cells[1].runId);
  const noSeries = semantic.openSelection(p.home, wsId, ["general-review", "general-review", "general-review"], written.selectionId);
  assert.notEqual(noSeries.cells[1].runId, written.cells[1].runId);
  // Cancelled before its last comparisons: what never started is not run, each with its slice.
  semantic.writeSelection(p.home, wsId, { ...written, finishedAt: new Date().toISOString(), stopped: "cancelled" });
  const view = semantic.selectionView(p.home, wsId, semantic.findSelection(p.home, wsId, written.cells[2].runId), true);
  assert.deepEqual([view.live, view.stopped, ...view.entries.map((e) => `${e.slice.kind}:${e.state}`)], [false, "cancelled", "step:not-run", "step:not-run", "whole:not-run"]);
});

test("the local server starts a series of one method as a queue and its child runs the commits resolved at the start", async () => {
  const p = chain();
  const semantic = await load("core/semantic/index.js");
  const { routes } = await load("server/routes/semantic-runs.js");
  const { workspaceId } = await load("core/ids/index.js");
  const wsId = workspaceId(p.dir);
  const server = { home: p.home, workspace: { id: wsId, path: p.dir, name: "series" }, log: () => undefined };
  const start = routes.find((r) => r.method === "POST" && r.path === "/api/semantic/runs");
  const saved = { home: process.env.JGATES_HOME, script: process.env.SEMANTIC_GATE_MOCK_TOOL_SCRIPT };
  process.env.JGATES_HOME = p.home;
  process.env.SEMANTIC_GATE_MOCK_TOOL_SCRIPT = p.script;
  const before = repositoryState(p.dir);
  try {
    const started = await start.handler({ body: { methods: ["general-review"], scope: { mode: "incremental", base: "series-base", series: ["feat-a", "feat-b"] } }, server });
    assert.equal(started.status, 202);
    // Three cells of one method: a queue, written before the answer.
    assert.equal(started.json.selection, started.json.run.runId);
    const queued = semantic.findSelection(p.home, wsId, started.json.run.runId);
    assert.equal(queued.cells.length, 3);
    // The tip moves right after the start: the child still runs the commits resolved by the server.
    const moved = git(p.dir, "commit-tree", git(p.dir, "rev-parse", `${p.commits.b}^{tree}`), "-p", p.commits.b, "-m", "moved");
    git(p.dir, "branch", "-f", "feat-b", moved);
    const finished = await until(() => semantic.findSelection(p.home, wsId, started.json.run.runId)?.finishedAt, 240_000, "the queue to end");
    assert.ok(finished);
    const { base, a, b } = p.commits;
    const pairs = [[base, a], [a, b], [base, b]];
    for (const [index, cell] of queued.cells.entries()) {
      const run = semantic.readSemanticRun(p.home, wsId, cell.runId);
      assert.ok(run, `cell ${index} ran (the child accepted the plan answered by the server)`);
      const plan = readJson(path.join(run.dir, "plan.json"));
      assert.deepEqual([plan.scope.resolution.spec.resolved.base.commit, plan.scope.resolution.spec.resolved.target.commit], pairs[index]);
    }
    git(p.dir, "branch", "-f", "feat-b", b);
    assert.deepEqual(repositoryState(p.dir), before);
  } finally {
    if (saved.home === undefined) delete process.env.JGATES_HOME;
    else process.env.JGATES_HOME = saved.home;
    if (saved.script === undefined) delete process.env.SEMANTIC_GATE_MOCK_TOOL_SCRIPT;
    else process.env.SEMANTIC_GATE_MOCK_TOOL_SCRIPT = saved.script;
  }
});
