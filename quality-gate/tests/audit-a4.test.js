"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const {
  matchesPattern,
  parseArgs,
  resolveScopeFiles,
  runDockerWrapper
} = require("../bin/quality-gate.js");

function makeTarget(t) {
  const workspaceTemp = path.resolve(__dirname, "../../../_work/00-tmp");
  const tempRoot = fs.existsSync(workspaceTemp) ? workspaceTemp : os.tmpdir();
  const target = fs.mkdtempSync(path.join(tempRoot, "quality-audit-a4-"));
  t.after(() => fs.rmSync(target, { recursive: true, force: true }));
  return fs.realpathSync(target);
}

function writeFile(target, relativePath, content) {
  const absolute = path.join(target, relativePath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
}

function git(target, ...args) {
  const result = spawnSync("git", args, { cwd: target, encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result;
}

function initRepo(target) {
  git(target, "init", "--template=");
  git(target, "config", "user.name", "Quality Audit");
  git(target, "config", "user.email", "quality-audit@example.invalid");
  git(target, "config", "commit.gpgsign", "false");
  git(target, "config", "core.autocrlf", "false");
  git(target, "config", "core.quotePath", "true");
  git(target, "config", "core.excludesFile", ".git/empty-global-ignore");
  git(target, "config", "core.hooksPath", ".git/no-hooks");
}

function commit(target, message) {
  git(target, "commit", "-m", message);
  return git(target, "rev-parse", "HEAD").stdout.trim();
}

function reportPath(target, name) {
  return path.join(target, ".quality", "reports", name);
}

function readScope(target) {
  return JSON.parse(fs.readFileSync(reportPath(target, "quality-scope.json"), "utf8"));
}

function readReport(target) {
  return JSON.parse(fs.readFileSync(reportPath(target, "quality-report.json"), "utf8"));
}

function runQuality(target, args, onRun, hooks, env = {}) {
  return runDockerWrapper([target, "--no-start-docker", "--no-build", ...args], env, (command, dockerArgs) => {
    assert.equal(command, "docker");
    assert.ok(onRun, "Scope must finish before any runtime call");
    if (dockerArgs[0] === "version") {
      return { status: 0, stdout: "28.1.1\n", stderr: "" };
    }
    assert.equal(dockerArgs[0], "run");
    const workspaceMount = dockerArgs.find((arg, index) => (
      dockerArgs[index - 1] === "-v" && arg.endsWith(":/workspace")
    ));
    assert.ok(workspaceMount, "Docker must receive a workspace mount");
    return { status: onRun(workspaceMount.slice(0, -":/workspace".length)) };
  }, undefined, hooks);
}

function assertNoExaminedFiles(scope) {
  assert.deepEqual(scope.selectedFiles, []);
  assert.equal(scope.selectedFileCount, 0);
  assert.equal(scope.analyzedFileCount, 0);
}

function assertOperationalError(target, status, code, ...diagnosticParts) {
  assert.equal(status, 3);
  const scope = readScope(target);
  assert.equal(scope.resolution.status, "error");
  assert.equal(scope.resolution.code, code);
  assertNoExaminedFiles(scope);

  const report = readReport(target);
  assert.equal(report.status, "ERROR");
  assert.equal(report.exitCode, 3);
  assert.equal(report.score.value, null);
  assert.equal(report.error.code, code);
  assert.equal(report.metrics.totals.files, 0);
  const markdown = fs.readFileSync(reportPath(target, "quality-report.md"), "utf8");
  assert.ok(markdown.includes("Status: ERROR"));
  assert.ok(markdown.includes(code));
  for (const part of diagnosticParts) {
    assert.ok(report.error.message.includes(part), report.error.message);
    assert.ok(markdown.includes(part), markdown);
  }
}

for (const { label, prepare, requested, code, diagnostic } of [
  {
    label: "a missing target",
    prepare() {},
    requested: "misspelled",
    code: "SCOPE_TARGET_MISSING",
    diagnostic: ["misspelled"]
  },
  {
    label: "an empty target folder",
    prepare(target) {
      fs.mkdirSync(path.join(target, "empty"));
    },
    requested: "empty",
    code: "SCOPE_TARGET_EMPTY",
    diagnostic: ["empty"]
  },
  {
    label: "a fully excluded target",
    prepare(target) {
      writeFile(target, "ignored.js", "// ignored\n");
      writeFile(target, ".quality-gate.ignore", "/ignored.js\n");
    },
    requested: "ignored.js",
    code: "SCOPE_TARGET_EXCLUDED",
    diagnostic: ["ignored.js", ".quality-gate.ignore", "/ignored.js"]
  }
]) {
  test(`02: paths scope reports ${label} as an operational error`, (t) => {
    const target = makeTarget(t);
    prepare(target);
    const status = runQuality(target, ["--scope", "paths", "--path", requested]);
    assertOperationalError(target, status, code, ...diagnostic);
  });
}

test("02: full scope reports an empty project as an operational error", (t) => {
  const target = makeTarget(t);
  const status = runQuality(target, ["--scope", "full"]);
  assertOperationalError(target, status, "SCOPE_TARGET_EMPTY");
});

test("02: full scope reports a fully excluded project and names the excluding rule", (t) => {
  const target = makeTarget(t);
  writeFile(target, "ignored.js", "// ignored\n");
  const status = runQuality(target, ["--scope", "full", "--exclude", "/ignored.js"]);
  assertOperationalError(target, status, "SCOPE_TARGET_EXCLUDED", "--exclude", "/ignored.js");
});

function assertApprovedEmpty(target, status, reason) {
  assert.equal(status, 0);
  const scope = readScope(target);
  assert.equal(scope.resolution.status, "available");
  assert.equal(scope.resolution.emptyReason, reason);
  assertNoExaminedFiles(scope);
  const report = readReport(target);
  assert.equal(report.status, "APPROVED");
  assert.equal(report.exitCode, 0);
  assert.equal(report.metrics.totals.files, 0);
  assert.equal(report.scope.resolution.emptyReason, reason);
  assert.ok(report.summary.reasons.some((message) => message.includes(reason)), report.summary.reasons.join("\n"));
  return scope;
}

test("02: an unchanged range approves with an unchanged reason and zero examined files", (t) => {
  const target = makeTarget(t);
  initRepo(target);
  writeFile(target, "source.js", "// committed\n");
  git(target, "add", "source.js");
  commit(target, "Initial source");

  const status = runQuality(target, ["--scope", "changed", "--base", "HEAD", "--head", "HEAD"]);
  assertApprovedEmpty(target, status, "unchanged");
});

test("02: a range with every changed file excluded approves with a fully-excluded reason", (t) => {
  const target = makeTarget(t);
  initRepo(target);
  git(target, "commit", "--allow-empty", "-m", "Empty base");
  writeFile(target, "ignored.js", "// changed\n");
  git(target, "add", "ignored.js");
  commit(target, "Add ignored source");

  const status = runQuality(target, [
    "--scope", "changed", "--base", "HEAD^", "--head", "HEAD", "--exclude", "/ignored.js"
  ]);
  const scope = assertApprovedEmpty(target, status, "fully-excluded");
  assert.equal(scope.ignoredCount, 1);
  assert.deepEqual(scope.resolution.omitted, [
    { path: "ignored.js", source: "--exclude", pattern: "/ignored.js" }
  ]);
});

test("02: a normal explicit path still runs in a non-Git target", (t) => {
  const target = makeTarget(t);
  writeFile(target, "src/source.js", "// selected\n");
  writeFile(target, "other.js", "// outside scope\n");
  const status = runQuality(target, ["--scope", "paths", "--path", "src"], (workspace) => {
    assert.equal(fs.readFileSync(path.join(workspace, "src/source.js"), "utf8"), "// selected\n");
    assert.equal(fs.existsSync(path.join(workspace, "other.js")), false);
    return 0;
  });
  assert.equal(status, 0);
  const scope = readScope(target);
  assert.deepEqual(scope.selectedFiles, ["src/source.js"]);
  assert.equal(scope.selectedFileCount, 1);
  assert.equal(scope.analyzedFileCount, 1);
});

test("04: a range projects head bytes and support files and measures only the committed diff", (t) => {
  const target = makeTarget(t);
  initRepo(target);
  const supportAtHead = {
    ".gitignore": "ignored-only-at-head.js\n",
    ".quality-gate-policy.json": '{"threshold":80}\n',
    "package.json": '{"name":"audit-head"}\n'
  };
  for (const [file, contents] of Object.entries(supportAtHead)) writeFile(target, file, contents);
  writeFile(target, "edited.js", "// base\n");
  git(target, "add", ".");
  const baseSha = commit(target, "Base");

  const sourceAtHead = {
    "deleted-locally.js": "// still exists at head\n",
    "edited.js": "// base\n// head addition\n"
  };
  for (const [file, contents] of Object.entries(sourceAtHead)) writeFile(target, file, contents);
  git(target, "add", ".");
  const headSha = commit(target, "Head");

  writeFile(target, "edited.js", "// local replacement\n// local extra line\n");
  fs.unlinkSync(path.join(target, "deleted-locally.js"));
  writeFile(target, "untracked.js", "// local only\n");
  writeFile(target, ".gitignore", "deleted-locally.js\n");
  writeFile(target, ".quality-gate-policy.json", '{"threshold":1}\n');
  writeFile(target, "package.json", '{"name":"audit-worktree"}\n');

  const status = runQuality(target, ["--scope", "changed", "--base", "HEAD^", "--head", "HEAD"], (workspace) => {
    const scope = readScope(target);
    assert.notEqual(workspace, target);
    for (const [file, contents] of Object.entries({ ...sourceAtHead, ...supportAtHead })) {
      assert.deepEqual(fs.readFileSync(path.join(workspace, file)), Buffer.from(contents), file);
    }
    assert.equal(fs.existsSync(path.join(workspace, "untracked.js")), false);
    assert.deepEqual(scope.selectedFiles, Object.keys(sourceAtHead).sort());
    assert.deepEqual(scope.supportFiles, Object.keys(supportAtHead).sort());
    assert.equal(scope.sourceCommit, headSha);
    assert.equal(scope.mergeBase, baseSha);
    assert.equal(scope.resolution.baseSha, baseSha);
    assert.equal(scope.resolution.headSha, headSha);
    assert.equal(scope.base, "HEAD^");
    assert.equal(scope.head, "HEAD");
    assert.equal(scope.analyzedFileCount, 2);
    assert.equal(scope.diff.fileCount, 2);
    assert.equal(scope.diff.additions, 2);
    assert.equal(scope.diff.deletions, 0);
    assert.deepEqual(Object.keys(scope.diff.files).sort(), Object.keys(sourceAtHead).sort());
    return 0;
  });
  assert.equal(status, 0);
});

test("04: revision runs disclose which explicitly supplied evidence came from the working tree", (t) => {
  const target = makeTarget(t);
  initRepo(target);
  git(target, "commit", "--allow-empty", "-m", "Empty base");
  writeFile(target, "source.js", "// changed\n");
  writeFile(target, "tracked-coverage.json", '{"covered":12}\n');
  git(target, "add", ".");
  commit(target, "Add source and coverage");
  writeFile(target, "tracked-coverage.json", '{"covered":0}\n');
  writeFile(target, "local-test-report.json", '{"tests":1}\n');
  const args = [
    "--scope", "changed", "--base", "HEAD^", "--head", "HEAD",
    "--coverage-report", "tracked-coverage.json", "--test-report", "local-test-report.json"
  ];

  const status = runQuality(target, args, (workspace) => {
    const scope = readScope(target);
    assert.deepEqual(scope.resolution.worktreeInputs, ["local-test-report.json"]);
    assert.deepEqual(scope.selectedFiles, ["source.js", "tracked-coverage.json"]);
    assert.ok(scope.supportFiles.includes("local-test-report.json"));
    assert.equal(fs.readFileSync(path.join(workspace, "tracked-coverage.json"), "utf8"), '{"covered":12}\n');
    assert.equal(fs.readFileSync(path.join(workspace, "local-test-report.json"), "utf8"), '{"tests":1}\n');
    assert.equal(scope.diff.fileCount, 2);
    assert.equal(Object.hasOwn(scope.diff.files, "local-test-report.json"), false);
    return 0;
  });
  assert.equal(status, 0);
});

test("21: Git names with accents and significant spaces reach the projection exactly", (t) => {
  const target = makeTarget(t);
  initRepo(target);
  git(target, "commit", "--allow-empty", "-m", "Empty base");
  const sources = {
    " leading.js": "// leading space\n",
    "café.js": "// accented name\n",
    "dir with space/a b.js": "// embedded spaces\n"
  };
  for (const [file, contents] of Object.entries(sources)) writeFile(target, file, contents);
  git(target, "add", "café.js", "dir with space/a b.js");
  const blob = git(target, "hash-object", "-w", "--", " leading.js").stdout.trim();
  git(target, "update-index", "--add", "--cacheinfo", `100644,${blob}, leading.js`);
  commit(target, "Track exact names");
  const gitPaths = git(target, "ls-tree", "-r", "-z", "--name-only", "HEAD").stdout.split("\0").filter(Boolean).sort();
  assert.deepEqual(gitPaths, Object.keys(sources).sort());

  const status = runQuality(target, ["--scope", "changed", "--base", "HEAD^", "--head", "HEAD"], (workspace) => {
    const scope = readScope(target);
    assert.deepEqual(scope.selectedFiles, gitPaths);
    assert.equal(scope.selectedFileCount, 3);
    assert.equal(scope.analyzedFileCount, 3);
    assert.deepEqual(Object.keys(scope.diff.files).sort(), gitPaths);
    assert.equal(scope.diff.additions, 3);
    for (const file of gitPaths) {
      assert.equal(fs.readFileSync(path.join(workspace, file), "utf8"), sources[file], file);
    }
    return 0;
  });
  assert.equal(status, 0);
});

const patternCases = [
  ["foo", "/foo", true],
  ["nested/foo", "/foo", false],
  ["a.ts", "**/*.ts", true],
  ["nested/a.ts", "**/*.ts", true],
  ["a/b", "a/**/b", true],
  ["a/deep/nested/b", "a/**/b", true],
  ["nested/dir/file.js", "dir/", true],
  ["dir", "dir/", false],
  ["nested/dir", "dir/", false],
  ["nested/foo", "foo", true],
  ["nested/a/b", "a/b", false],
  ["x/sub/file.js", "x/**", true],
  ["x", "x/**", false],
  ["a/nested/test.js", "a/*.js", false],
  ["a/b", "a?b", false],
  ["a/part2.js", "a/part[12].js", true],
  ["a/part3.js", "a/part[12].js", false]
];

for (const [file, pattern, expected] of patternCases) {
  test(`22: ${JSON.stringify(pattern)} ${expected ? "matches" : "does not match"} ${JSON.stringify(file)}`, () => {
    assert.equal(matchesPattern(file, pattern), expected);
  });
}

test("22: the scope applies anchored, recursive, directory-only and bracket patterns", (t) => {
  const target = makeTarget(t);
  const kept = ["nested/foo", "nested/cache", "part3.js"];
  const excluded = ["foo", "a.ts", "nested/a.ts", "a/b", "a/deep/b", "cache/file.js", "part2.js"];
  for (const file of [...kept, ...excluded]) writeFile(target, file, "// fixture\n");
  writeFile(target, ".jgates.ignore", "/foo\n**/*.ts\na/**/b\ncache/\npart[12].js\n");

  const scope = resolveScopeFiles(target, parseArgs([target, "--scope", "full"], {}));
  assert.deepEqual(scope.selectedFiles, [".jgates.ignore", ...kept].sort());
  assert.equal(scope.ignoredCount, excluded.length);
});

test("22: later ignore rules can restore a file or exclude it again", (t) => {
  const target = makeTarget(t);
  writeFile(target, "kept.js", "// selected\n");
  writeFile(target, "excluded-again.js", "// ignored\n");
  writeFile(target, ".jgates.ignore", "*.js\n!kept.js\n!excluded-again.js\n/excluded-again.js\n");
  const scope = resolveScopeFiles(target, parseArgs([target, "--scope", "full"], {}));
  assert.ok(scope.selectedFiles.includes("kept.js"));
  assert.ok(!scope.selectedFiles.includes("excluded-again.js"));
});

test("22: hard exclusions still win over explicit inclusions", (t) => {
  const target = makeTarget(t);
  initRepo(target);
  writeFile(target, ".git/private.js", "// excluded metadata\n");
  writeFile(target, ".quality/private.js", "// excluded output\n");
  writeFile(target, "keep.js", "// selected\n");
  const scope = resolveScopeFiles(target, parseArgs([
    target, "--scope", "paths", "--path", "keep.js", "--path", ".git/private.js", "--path", ".quality/private.js",
    "--include", ".git/private.js", "--include", ".quality/private.js"
  ], {}));
  assert.deepEqual(scope.selectedFiles, ["keep.js"]);
});

for (const scopeName of ["changed", "full", "paths"]) {
  test(`22: --include restores an ignored lockfile and runs it in ${scopeName} scope`, (t) => {
    const target = makeTarget(t);
    initRepo(target);
    writeFile(target, ".gitignore", "package-lock.json\n");
    git(target, "add", ".gitignore");
    commit(target, "Ignore lockfile");
    writeFile(target, "package-lock.json", "{}\n");
    const args = ["--scope", scopeName, "--exclude", "package-lock.json", "--include", "package-lock.json"];
    if (scopeName === "paths") args.push("--path", "package-lock.json");

    const status = runQuality(target, args, (workspace) => {
      const scope = readScope(target);
      const expected = scopeName === "full" ? [".gitignore", "package-lock.json"] : ["package-lock.json"];
      assert.deepEqual(scope.selectedFiles, expected);
      assert.equal(scope.analyzedFileCount, expected.length);
      assert.equal(fs.readFileSync(path.join(workspace, "package-lock.json"), "utf8"), "{}\n");
      return 0;
    });
    assert.equal(status, 0);
    assert.ok(readScope(target).selectedFiles.includes("package-lock.json"));
  });
}

test("22: a partially accepted path request records the omitted path and the winning rule", (t) => {
  const target = makeTarget(t);
  writeFile(target, "kept.js", "// selected\n");
  writeFile(target, "ignored.js", "// omitted\n");
  writeFile(target, ".quality-gate.ignore", "/ignored.js\n");
  const args = ["--scope", "paths", "--path", "kept.js", "--path", "ignored.js"];

  const status = runQuality(target, args, (workspace) => {
    const scope = readScope(target);
    assert.deepEqual(scope.selectedFiles, ["kept.js"]);
    assert.equal(scope.ignoredCount, 1);
    assert.deepEqual(scope.resolution.omitted, [
      { path: "ignored.js", source: ".quality-gate.ignore", pattern: "/ignored.js" }
    ]);
    const requested = scope.resolution.requested;
    const kept = requested.find((entry) => entry.path === "kept.js");
    const ignored = requested.find((entry) => entry.path === "ignored.js");
    assert.deepEqual([kept.state, kept.listed, kept.selected], ["selected", 1, 1]);
    assert.deepEqual([ignored.state, ignored.listed, ignored.selected], ["fully-excluded", 1, 0]);
    assert.ok(ignored.excludedBy);
    assert.equal(fs.readFileSync(path.join(workspace, "kept.js"), "utf8"), "// selected\n");
    assert.equal(fs.existsSync(path.join(workspace, "ignored.js")), false);
    return 0;
  });
  assert.equal(status, 0);
});

function scopesPath(target) {
  return path.join(target, ".quality", "scopes");
}

function projectionFolders(target) {
  const root = scopesPath(target);
  return fs.existsSync(root) ? fs.readdirSync(root).sort() : [];
}

const samplePathArgs = ["--scope", "paths", "--path", "sample.js"];

function makeProjectionTarget(t) {
  const target = makeTarget(t);
  writeFile(target, "sample.js", "// selected\n");
  return target;
}

for (const [outcome, runnerStatus] of [["success", 0], ["failure", 7]]) {
  test(`28: the wrapper removes the run projection after ${outcome}`, (t) => {
    const target = makeProjectionTarget(t);
    let projection;
    const status = runQuality(target, samplePathArgs, (workspace) => {
      projection = path.dirname(workspace);
      assert.equal(path.dirname(projection), scopesPath(target));
      assert.ok(fs.existsSync(path.join(workspace, "sample.js")));
      return runnerStatus;
    });
    assert.equal(status, runnerStatus);
    assert.ok(projection, "The stub sidecar must have received a projection");
    assert.deepEqual(projectionFolders(target), []);
    assert.equal(fs.existsSync(reportPath(target, "quality-scope.json")), true);
  });
}

test("28: an invalid range leaves no run projection", (t) => {
  const target = makeProjectionTarget(t);
  initRepo(target);
  git(target, "add", "sample.js");
  commit(target, "Initial source");
  const status = runQuality(target, [
    "--scope", "changed", "--base", "unknown-audit-base", "--head", "HEAD"
  ]);
  assertOperationalError(target, status, "GIT_SCOPE_RESOLUTION_FAILED");
  assert.deepEqual(projectionFolders(target), []);
});

test("28: SIGINT disposes of the projection before requesting exit 130", (t) => {
  const target = makeProjectionTarget(t);
  const exits = [];
  const hooks = {
    exit(status) {
      exits.push({ status, remaining: projectionFolders(target) });
    }
  };

  const status = runQuality(target, samplePathArgs, (workspace) => {
    assert.ok(fs.existsSync(path.join(workspace, "sample.js")));
    process.emit("SIGINT");
    return 130;
  }, hooks);

  assert.equal(status, 130);
  assert.deepEqual(exits, [{ status: 130, remaining: [] }]);
  assert.deepEqual(projectionFolders(target), []);
});

for (const [option, args, env] of [
  ["--keep-scope", ["--keep-scope"], {}],
  ["QUALITY_GATE_KEEP_SCOPE=1", [], { QUALITY_GATE_KEEP_SCOPE: "1" }]
]) {
  test(`28: ${option} retains and announces the run projection`, (t) => {
    const target = makeProjectionTarget(t);
    const stderr = t.mock.method(process.stderr, "write", () => true);
    let workspace;
    const status = runQuality(target, [...samplePathArgs, ...args], (mountedWorkspace) => {
      workspace = mountedWorkspace;
      return 0;
    }, undefined, env);

    assert.equal(status, 0);
    assert.ok(workspace, "The stub sidecar must have received a projection");
    const projection = readScope(target).resolution.projection;
    assert.equal(projection.kept, true);
    assert.ok([workspace, path.dirname(workspace)].includes(projection.path), projection.path);
    assert.equal(fs.readFileSync(path.join(workspace, "sample.js"), "utf8"), "// selected\n");
    const diagnostic = stderr.mock.calls.map((call) => String(call.arguments[0])).join("");
    assert.ok(diagnostic.includes(projection.path), diagnostic);
  });
}

test("28: a run sweeps a dead owner's projection and preserves a live owner's projection", (t) => {
  const target = makeProjectionTarget(t);
  const deadPid = git(target, "--version").pid;
  assert.ok(deadPid > 0);
  const startedAt = new Date().toISOString();
  for (const [name, pid] of [["quality-1-dead", deadPid], ["quality-2-abcd", process.pid]]) {
    writeFile(target, `.quality/scopes/${name}/owner.json`, JSON.stringify({ pid, startedAt }));
    writeFile(target, `.quality/scopes/${name}/workspace/old.js`, "// prior run\n");
  }

  const status = runQuality(target, samplePathArgs, (workspace) => {
    assert.equal(fs.existsSync(path.join(scopesPath(target), "quality-1-dead")), false);
    assert.equal(fs.existsSync(path.join(scopesPath(target), "quality-2-abcd/workspace/old.js")), true);
    assert.ok(fs.existsSync(path.join(workspace, "sample.js")));
    return 0;
  });
  assert.equal(status, 0);
  assert.deepEqual(projectionFolders(target), ["quality-2-abcd"]);
});

test("28: a sweep removes stale legacy projections and preserves fresh or unrelated folders", (t) => {
  const target = makeProjectionTarget(t);
  const now = Date.now();
  const old = new Date(now - 48 * 60 * 60 * 1000);
  const freshName = `quality-${now}-abcd`;
  for (const name of [`quality-${old.getTime()}-abcd`, freshName, "unrelated"]) {
    writeFile(target, `.quality/scopes/${name}/workspace/old.js`, "// prior output\n");
    if (name !== freshName) {
      fs.utimesSync(path.join(scopesPath(target), name), old, old);
    }
  }

  const status = runQuality(target, samplePathArgs, () => 0);
  assert.equal(status, 0);
  assert.deepEqual(projectionFolders(target), [freshName, "unrelated"]);
});

function makeNegatedIgnoreRepo(t) {
  const target = makeTarget(t);
  initRepo(target);
  writeFile(target, ".gitignore", "*.log\n!keep.log\n");
  writeFile(target, "a.js", "// committed a\n");
  writeFile(target, "b.js", "// committed b\n");
  writeFile(target, "keep.log", "kept log\n");
  git(target, "add", ".");
  commit(target, "Base with a negated ignore rule");
  return target;
}

function resolveIn(target, ...args) {
  return resolveScopeFiles(target, parseArgs([target, ...args], {}));
}

test("R1: changed scope does not add an unchanged file re-included by a negated .gitignore line", (t) => {
  const target = makeNegatedIgnoreRepo(t);
  writeFile(target, "a.js", "// edited a\n");
  const scope = resolveIn(target, "--scope", "changed");
  assert.deepEqual(scope.selectedFiles, ["a.js"]);
});

test("R1: changed scope does not add an unchanged tracked file named by --include", (t) => {
  const target = makeNegatedIgnoreRepo(t);
  writeFile(target, "a.js", "// edited a\n");
  const scope = resolveIn(target, "--scope", "changed", "--include", "b.js");
  assert.deepEqual(scope.selectedFiles, ["a.js"]);
});

test("R1: an empty range with a negated .gitignore line approves as unchanged", (t) => {
  const target = makeNegatedIgnoreRepo(t);
  const scope = resolveIn(target, "--scope", "changed", "--base", "HEAD", "--head", "HEAD");
  assert.deepEqual(scope.selectedFiles, []);
  assert.equal(scope.emptyReason, "unchanged");
  assert.equal(scope.resolution.emptyReason, "unchanged");
});

test("R1: changed scope still restores an explicitly included Git-ignored lockfile and a changed excluded file", (t) => {
  const target = makeNegatedIgnoreRepo(t);
  writeFile(target, ".gitignore", "*.log\n!keep.log\npackage-lock.json\n");
  git(target, "add", ".gitignore");
  commit(target, "Ignore lockfile");
  writeFile(target, "package-lock.json", "{}\n");
  writeFile(target, "a.js", "// edited a\n");
  const scope = resolveIn(target, "--scope", "changed", "--exclude", "a.js", "--include", "a.js",
    "--include", "package-lock.json", "--include", "b.js");
  assert.deepEqual(scope.selectedFiles, ["a.js", "package-lock.json"]);

  writeFile(target, "b.js", "// edited b\n");
  git(target, "add", "b.js");
  commit(target, "Edit b");
  const range = resolveIn(target, "--scope", "changed", "--base", "HEAD^", "--head", "HEAD",
    "--exclude", "b.js", "--include", "b.js", "--include", "keep.log");
  assert.deepEqual(range.selectedFiles, ["b.js"]);
});

test("R1: a changed scope with only a head compares that head with its parent", (t) => {
  const target = makeTarget(t);
  initRepo(target);
  const shas = [];
  for (const name of ["one.js", "two.js", "three.js"]) {
    writeFile(target, name, `// ${name}\n`);
    git(target, "add", name);
    shas.push(commit(target, `Add ${name}`));
  }
  const scope = resolveIn(target, "--scope", "changed", "--head", "HEAD~1");
  assert.deepEqual(scope.selectedFiles, ["two.js"]);
  assert.equal(scope.resolution.baseSha, shas[0]);
  assert.equal(scope.resolution.headSha, shas[1]);
  assert.equal(scope.mergeBase, shas[0]);
  assert.equal(scope.diff.fileCount, 1);
  assert.deepEqual(Object.keys(scope.diff.files), ["two.js"]);

  assert.throws(() => resolveIn(target, "--scope", "changed", "--head", shas[0]),
    (error) => error.code === "GIT_SCOPE_RESOLUTION_FAILED" && error.exitCode === 3);
});

test("R1: a UTF-8 byte order mark does not swallow the first ignore rule", (t) => {
  const target = makeTarget(t);
  writeFile(target, "kept.js", "// selected\n");
  writeFile(target, "first.js", "// ignored by the first rule\n");
  writeFile(target, "second.js", "// ignored by the second rule\n");
  writeFile(target, ".jgates.ignore", "﻿first.js\nsecond.js\n");
  const scope = resolveIn(target, "--scope", "full");
  assert.deepEqual(scope.selectedFiles, [".jgates.ignore", "kept.js"]);
  assert.equal(scope.ignoredCount, 2);
});
