import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildRepository, normalize, writeMarker } from "./fixtures/hostile-git.mjs";

// G1 of PLAN-git.md through the product's entry points: the hostile repository of tests/fixtures/hostile-git.mjs (a
// marker program for every driver git starts by itself) and a clean twin built with the same commits go through every
// entry point that reads a repository: the CLI status, a Quality plan and run with each changed scope (working tree,
// against a base, a pinned commit) with a native text check (file-size), the baseline comparison, the Semantic scope
// preview in full, selected and incremental modes, the differential review's host facts, the PII check in each of its
// scopes, the regressions list, and the panel: the workspace opened by `jgates ui`, every parameterless GET route it
// serves and the branch and commit picker. No marker program runs, and each answer equals the clean twin's.
// git-guard.test.js covers the helper functions one by one; quality-gate/tests/git-guard.test.js the legacy gate.

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", "dist");
const MAIN = path.join(dist, "cli", "main.js");
const repoRoot = path.resolve(here, "..", "..");
const PYTHON = path.join(repoRoot, ".venv", process.platform === "win32" ? "Scripts" : "bin", process.platform === "win32" ? "python.exe" : "python");
const gitApi = await import(pathToFileURL(path.join(dist, "core", "snapshot", "git.js")).href);
const { Router } = await import(pathToFileURL(path.join(dist, "server", "router.js")).href);
const GIT = gitApi.resolveGit(process.env);
const skip = GIT ? false : "git is not installed";

const dirs = [];
test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});
const tmp = (prefix) => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
};

/** A JGates project in the first commit: the minimal profile plus one native text check. */
const PROJECT_FILES = {
  "src/app.js": "export const answer = 42;\n",
  "jgates.yml": "schemaVersion: 1\nextends: [.jgates/tools.yml]\nselection:\n  profile: builtin:minimal\n  gates: [quality]\n",
  ".jgates/tools.yml": "schemaVersion: 1\ntools:\n  file-size:\n    adapter: file-size\n    capabilities: [file-size]\n    maxLines: 20\n",
};

/** The clean and the hostile fixture; normalize() replaces each one's folder, so their answers compare. */
function fixtures() {
  const cleanBase = tmp("jgates-guard-ep-clean-");
  const hostileBase = tmp("jgates-guard-ep-hostl-");
  const marker = writeMarker(hostileBase);
  return {
    clean: { ...buildRepository(GIT, cleanBase, null, PROJECT_FILES), home: path.join(cleanBase, "home") },
    hostile: { ...buildRepository(GIT, hostileBase, marker, PROJECT_FILES), home: path.join(hostileBase, "home") },
    marker,
  };
}

function envOf(fixture) {
  const env = { ...process.env, JGATES_HOME: fixture.home, JGATES_LOCALE: "en", NO_COLOR: "1", JGATES_NO_CACHE: "1" };
  if (fs.existsSync(PYTHON)) env.JGATES_PYTHON = PYTHON;
  return env;
}

function cli(fixture, args) {
  const r = spawnSync(process.execPath, [MAIN, ...args, "--cwd", fixture.repo, "--json"], { cwd: fixture.repo, env: envOf(fixture), encoding: "utf8", windowsHide: true, timeout: 300_000 });
  let json = null;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    assert.fail(`jgates ${args.join(" ")} printed no JSON (exit ${r.status}): ${r.stdout.slice(0, 400)} ${r.stderr.slice(0, 400)}`);
  }
  return { exit: r.status, json };
}

/** A run's id and times differ between two fixtures; what the comparison says about the runs does not. */
const withoutIds = (value) =>
  JSON.parse(
    JSON.stringify(value)
      .replace(/run_\d{8}T\d{6}Z_[0-9a-f]{8}/g, "<run>")
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<time>"),
  );
const pick = (value, keys) => Object.fromEntries(keys.map((k) => [k, value?.[k] ?? null]));

/** What each entry point answers that must not depend on the repository's drivers (ids, times and folders left out). */
const VIEWS = {
  status: (j) => pick(j, ["status"]),
  plan: (j) => ({ ...pick(j, ["status", "approvable", "reduced"]), scope: j.plan?.scope ?? null, invocations: (j.plan?.invocations ?? []).map((i) => i.id ?? i.instance ?? i), blockers: j.plan?.blockers ?? null }),
  run: (j) => ({
    ...pick(j, ["decision", "complete", "reduced", "exitCode", "findings", "blockingViolations", "unsatisfied"]),
    stages: (j.stages ?? []).map((s) => pick(s, ["id", "state", "reason", "findings", "blockingViolations"])),
    againstBase: j.againstBase ? { base: j.againstBase.base, tree: j.againstBase.tree, newFindings: j.againstBase.newFindings, preExisting: j.againstBase.preExisting } : null,
    workspaceChanges: j.workspaceChanges ?? null,
  }),
  semanticPlan: (j) => {
    const r = j.plan?.scope?.resolution ?? {};
    return {
      status: j.status,
      scope: pick(r, ["scopeHash", "mode", "spec", "target", "subjects", "impact", "exclusions", "completion", "workingTreeMatchesTarget", "absent", "blockers", "warnings"]),
      methods: (j.plan?.methods ?? []).map((m) => pick(m, ["id", "available", "applicability"])),
    };
  },
  pii: (j) => pick(j, ["status", "decision", "exitCode", "scope", "counts", "files", "detectors", "skipped", "refused"]),
  regressions: (j) => ({ status: j.status, inventory: j.inventory ?? null }),
  baseline: (j) => ({ status: j.status, comparison: withoutIds(Object.fromEntries(Object.entries(j).filter(([k]) => !["schemaVersion", "tool", "version", "workspace", "status"].includes(k)))) }),
};

/** The CLI entry points, in order; a step may use what an earlier one answered (the run ids of the baseline). */
const STEPS = [
  { name: "status", view: "status", args: () => ["status"] },
  { name: "plan changed (working tree)", view: "plan", args: () => ["plan", "--scope", "changed"] },
  { name: "plan changed against a base", view: "plan", args: () => ["plan", "--scope", "changed", "--base", "side"] },
  { name: "plan of a pinned commit", view: "plan", args: () => ["plan", "--scope", "full", "--head", "HEAD~1"] },
  { name: "run changed (working tree)", view: "run", args: () => ["run", "--scope", "changed", "--only", "tool:file-size"], keep: "first" },
  { name: "run changed against a base", view: "run", args: () => ["run", "--scope", "changed", "--base", "side", "--only", "tool:file-size"] },
  { name: "run of a pinned commit", view: "run", args: () => ["run", "--scope", "full", "--head", "HEAD~1", "--only", "tool:file-size"], keep: "second" },
  { name: "baseline set", view: "baseline", args: (kept) => ["baseline", "set", kept.first] },
  { name: "baseline compare", view: "baseline", args: (kept) => ["baseline", "compare", kept.second] },
  { name: "semantic scope full", view: "semanticPlan", args: () => ["semantic", "plan", "--scope", "full"] },
  { name: "semantic scope selected", view: "semanticPlan", args: () => ["semantic", "plan", "--scope", "selected", "--path", "src"] },
  { name: "semantic scope incremental", view: "semanticPlan", args: () => ["semantic", "plan", "--scope", "incremental", "--base", "side"] },
  { name: "semantic scope incremental with dirty files", view: "semanticPlan", args: () => ["semantic", "plan", "--scope", "incremental", "--base", "HEAD~1", "--dirty", "all"] },
  { name: "differential review", view: "semanticPlan", args: () => ["semantic", "plan", "--method", "differential-review", "--scope", "incremental", "--base", "side"] },
  { name: "pii check staged", view: "pii", args: () => ["pii", "check", "--staged"] },
  { name: "pii check changed", view: "pii", args: () => ["pii", "check", "--changed"] },
  { name: "pii check all", view: "pii", args: () => ["pii", "check", "--all"] },
  { name: "regressions list", view: "regressions", args: () => ["regressions", "list"] },
];

function runSteps(fixture) {
  const kept = {};
  const answers = {};
  for (const step of STEPS) {
    const { exit, json } = cli(fixture, step.args(kept));
    if (step.keep) kept[step.keep] = json.runId;
    answers[step.name] = normalize({ exit, view: VIEWS[step.view](json) }, fixture.base);
  }
  return answers;
}

test("every CLI entry point answers the same on the hostile repository and runs none of its programs", { skip, timeout: 1_800_000 }, () => {
  const { clean, hostile, marker } = fixtures();
  const expected = runSteps(clean);
  const actual = runSteps(hostile);
  assert.deepEqual(marker.ran(), [], "no marker program ran");
  for (const step of STEPS) assert.deepEqual(actual[step.name], expected[step.name], `${step.name}: the same answer as on the clean repository`);
  // The run and the plan really read the repository: the changed scope has the changed files, the pinned commit its tree.
  assert.equal(expected["run changed against a base"].view.decision !== null, true);
  assert.notEqual(expected["semantic scope incremental"].view.scope.subjects, null);
});

// ---- the panel ----------------------------------------------------------------------------------------------------

function startUi(fixture) {
  const proc = spawn(process.execPath, [MAIN, "ui", "--cwd", fixture.repo, "--no-open", "--port", "0", "--json"], { env: envOf(fixture), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const ui = { proc, info: null, out: "", err: "" };
  proc.stdout.setEncoding("utf8");
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (d) => (ui.err += d));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`jgates ui did not start:\n${ui.out}\n${ui.err}`)), 60_000);
    proc.stdout.on("data", (d) => {
      ui.out += d;
      if (ui.info) return;
      try {
        ui.info = JSON.parse(ui.out);
        clearTimeout(timer);
        resolve(ui);
      } catch {
        // Not complete yet.
      }
    });
    proc.on("exit", (code) => {
      if (ui.info) return;
      clearTimeout(timer);
      reject(new Error(`jgates ui exited with ${code}:\n${ui.out}\n${ui.err}`));
    });
  });
}

async function stopUi(ui) {
  if (!ui || ui.proc.exitCode !== null || ui.proc.signalCode !== null) return;
  const exited = once(ui.proc, "exit");
  ui.proc.kill("SIGTERM");
  await exited;
}

function request(port, p, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "GET", path: p, agent: false, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

async function panelAnswers(fixture, paths) {
  const ui = await startUi(fixture);
  try {
    const html = fs.readFileSync(ui.info.launcher, "utf8");
    const href = /href="([^"]+)"/.exec(html)?.[1]?.replace(/&amp;/g, "&");
    assert.ok(href, "launcher has no bootstrap link");
    const url = new URL(href);
    const boot = await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port: ui.info.port, path: url.pathname + url.search, agent: false, headers: { Host: `127.0.0.1:${ui.info.port}` } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res));
      }).on("error", reject);
    });
    assert.equal(boot.statusCode, 200, "the workspace opens in the panel");
    const cookie = String(boot.headers["set-cookie"]?.[0] ?? "").split(";")[0];
    const answers = {};
    for (const p of paths) {
      const r = await request(ui.info.port, p, { Cookie: cookie });
      answers[p] = r;
    }
    return answers;
  } finally {
    await stopUi(ui);
  }
}

test("the panel opens the hostile repository, serves every read the same and runs none of its programs", { skip, timeout: 1_800_000 }, async () => {
  const { clean, hostile, marker } = fixtures();
  const router = await Router.load();
  // Every parameterless GET route of a session (what the screens read when the workspace opens), plus the branch and
  // commit picker (the git-ref value source).
  const paths = [
    ...router.routes.filter((r) => (r.auth ?? "session") === "session" && r.method === "GET" && !r.path.includes(":")).map((r) => r.path),
    "/api/pickers/git-ref",
  ];
  assert.ok(paths.includes("/api/workspace"), "the workspace route is among the reads");
  const expected = await panelAnswers(clean, paths);
  const actual = await panelAnswers(hostile, paths);
  assert.deepEqual(marker.ran(), [], "no marker program ran");
  for (const p of paths) assert.equal(actual[p].status, expected[p].status, `${p}: the same status as on the clean repository`);
  const refs = (answer) => normalize(answer.json, answer === actual["/api/pickers/git-ref"] ? hostile.base : clean.base);
  assert.equal(expected["/api/pickers/git-ref"].status, 200, expected["/api/pickers/git-ref"].text);
  assert.deepEqual(refs(actual["/api/pickers/git-ref"]), refs(expected["/api/pickers/git-ref"]), "the branch and commit picker lists the same refs");
  assert.ok(JSON.stringify(expected["/api/pickers/git-ref"].json).includes("side"), "the picker reads the repository's branches");
});
