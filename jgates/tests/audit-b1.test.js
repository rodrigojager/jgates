import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildGatePlan } from "../dist/core/sequence/index.js";
import { withLocale } from "../dist/i18n/index.js";

const cli = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));
const bothGates = ["quality", "semantic"];

function repository(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-b1-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspacePath = path.join(root, "project");
  const home = path.join(root, "home");
  fs.mkdirSync(workspacePath);
  const env = { ...process.env, JGATES_HOME: home, JGATES_LOCALE: "en" };
  const git = (...args) => execFileSync("git", args, { cwd: workspacePath, env, encoding: "utf8" }).trim();
  const write = (file, contents) => fs.writeFileSync(path.join(workspacePath, file), contents);
  const commit = (message) => {
    git("add", "--all");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };

  git("init", "-q");
  git("config", "user.email", "audit@example.invalid");
  git("config", "user.name", "JGates Audit");
  git("config", "commit.gpgsign", "false");
  git("config", "core.hooksPath", path.join(root, "no-hooks"));
  write("jgates.yml", "schemaVersion: 1\n");
  write("stable.js", "export const stable = 1;\n");
  commit("Base");
  write("tag-only.js", "export const atTag = 1;\n");
  const tagged = commit("Tagged snapshot");
  git("tag", "v1");
  git("rm", "tag-only.js");
  write("head-only.js", "export const atHead = 1;\n");
  const head = commit("Current snapshot");

  const plan = (quality, gates = bothGates) =>
    buildGatePlan({ workspacePath, home, env, version: "0.0.0", gates, quality });
  return { workspacePath, env, write, git, tagged, head, plan };
}

function resolutionOf(plan) {
  assert.ok(plan.semantic, "expected a Semantic plan");
  return plan.semantic.scope.resolution;
}

function subjectPaths(resolution) {
  return resolution.subjects.map(({ path }) => path).sort();
}

function assertTaggedTarget(plan, resolution, tagged) {
  assert.ok(plan.quality, "expected a Quality plan");
  assert.equal(plan.quality.scope.head, tagged);
  assert.equal(resolution.spec.resolved.target.commit, plan.quality.scope.head);
  assert.equal(resolution.spec.resolved.target.ref, tagged);
  assert.deepEqual(resolution.target, { kind: "commit", commit: tagged, overlay: [] });
  assert.deepEqual(resolution.spec.resolved.dirtyInputs, []);
  assert.deepEqual(resolution.blockers, []);
  assert.deepEqual(plan.target.head, { ref: "v1", commit: tagged });
  assert.equal(plan.target.workingTree, "not-included");
  assert.equal(plan.quality.selection.request.head, "v1");
}

test("05: full at a tag shares the commit and all tagged files", (t) => {
  const repo = repository(t);
  const plan = repo.plan({ scope: "full", head: "v1" });
  const resolution = resolutionOf(plan);
  assertTaggedTarget(plan, resolution, repo.tagged);
  assert.equal(resolution.mode, "full");
  assert.equal(plan.target.scope, "full");
  assert.deepEqual(subjectPaths(resolution), repo.git("ls-tree", "-r", "--name-only", plan.quality.scope.head).split(/\r?\n/).sort());
});

test("05: paths at a tag include a selected file absent from HEAD", (t) => {
  const repo = repository(t);
  const paths = ["stable.js", "tag-only.js"];
  const plan = repo.plan({ scope: "paths", paths, head: "v1" });
  const resolution = resolutionOf(plan);
  assertTaggedTarget(plan, resolution, repo.tagged);
  assert.equal(resolution.mode, "selected");
  assert.deepEqual(plan.target.paths, paths);
  assert.deepEqual(plan.quality.scope.paths, paths);
  assert.deepEqual(subjectPaths(resolution), plan.quality.scope.paths);
});

test("05: comparison without head includes tracked edits and untracked files", (t) => {
  const repo = repository(t);
  repo.write("stable.js", "export const stable = 2;\n");
  repo.write("local-only.js", "export const local = 1;\n");
  const plan = repo.plan({ scope: "changed", base: "v1" });
  const resolution = resolutionOf(plan);
  assert.equal(plan.quality.scope.base, repo.tagged);
  assert.equal(plan.quality.scope.head, null);
  assert.equal(resolution.mode, "incremental");
  assert.equal(resolution.spec.resolved.base.commit, plan.quality.scope.base);
  assert.equal(resolution.spec.resolved.target.commit, repo.head);
  assert.deepEqual(
    resolution.spec.resolved.dirtyInputs.map(({ path, change }) => [path, change]).sort(),
    [["local-only.js", "untracked"], ["stable.js", "modified"]],
  );
  assert.deepEqual(subjectPaths(resolution), ["head-only.js", "local-only.js", "stable.js", "tag-only.js"]);
  assert.deepEqual(resolution.blockers, []);
  assert.deepEqual(plan.target.base, { ref: "v1", commit: repo.tagged });
  assert.equal(plan.target.head, null);
  assert.equal(plan.target.workingTree, "included");
});

test("05: clean full with no head still resolves the working tree", (t) => {
  const repo = repository(t);
  const plan = repo.plan({ scope: "full" });
  const resolution = resolutionOf(plan);
  assert.equal(plan.quality.scope.head, null);
  assert.equal(resolution.mode, "full");
  assert.deepEqual(resolution.target, { kind: "working-tree", commit: repo.head, overlay: [] });
  assert.deepEqual(resolution.spec.resolved.dirtyInputs, []);
  assert.deepEqual(subjectPaths(resolution), repo.git("ls-files").split(/\r?\n/).sort());
  assert.deepEqual(resolution.blockers, []);
});

const invalidRequests = [
  {
    name: "path without scope",
    quality: { paths: ["stable.js"] },
    code: "PATHS_NOT_ALLOWED",
    message: "--path only applies with --scope paths (the requested scope is full).",
    fix: "Use --scope paths together with --path, or remove --path.",
  },
  {
    name: "unknown scope",
    quality: { scope: "everything" },
    code: "BAD_SCOPE",
    message: "Invalid scope: everything. Accepted values: changed, full, paths.",
    fix: "Use --scope with one of these values: changed, full, paths.",
  },
];

for (const { name, quality, code, message, fix } of invalidRequests) {
  for (const gates of [["semantic"], bothGates]) {
    test(`06: ${name} blocks ${gates.join(" and ")} before either plan is built`, (t) => {
      const repo = repository(t);
      const plan = withLocale("en", () => repo.plan(quality, gates));
      assert.equal(plan.semantic, null);
      assert.equal(plan.quality, null);
      assert.equal(plan.ready, false);
      assert.equal(plan.target, null);
      assert.deepEqual(plan.blockers, gates.map((gate) => ({
        gate, code, message, details: { error: { code, message, fix } },
      })));
    });
  }
}

test("06: head alone selects a full scope at the resolved commit", (t) => {
  const repo = repository(t);
  const plan = repo.plan({ head: "v1" });
  const resolution = resolutionOf(plan);
  assertTaggedTarget(plan, resolution, repo.tagged);
  assert.equal(plan.target.scope, "full");
  assert.equal(resolution.mode, "full");
});

test("06: valid path scope still selects exactly that subject", (t) => {
  const repo = repository(t);
  const plan = repo.plan({ scope: "paths", paths: ["stable.js"] });
  const resolution = resolutionOf(plan);
  assert.deepEqual(plan.quality.scope.paths, ["stable.js"]);
  assert.equal(resolution.mode, "selected");
  assert.deepEqual(subjectPaths(resolution), ["stable.js"]);
  assert.deepEqual(resolution.blockers, []);
});

test("06: dry-run text shows the effective tag target before the individual plans", (t) => {
  const repo = repository(t);
  const stdout = execFileSync(process.execPath, [cli, "run", "--gates", "both", "--head", "v1", "--dry-run"], {
    cwd: repo.workspacePath,
    env: repo.env,
    encoding: "utf8",
  });
  const lines = stdout.split(/\r?\n/);
  const index = lines.findIndex((line) => /^\s*(?:effective )?target\b/i.test(line));
  assert.ok(index >= 0, stdout);
  assert.match(lines[index], new RegExp(`\\bv1\\b|${repo.tagged.slice(0, 7)}`));
  for (const gate of bothGates) {
    assert.ok(lines.findIndex((line) => line.trimStart().startsWith(`${gate}:`)) > index, stdout);
  }
});
