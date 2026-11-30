import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { defaultConfig } from "../dist/config.js";
import { collectGitReviewContext } from "../dist/context.js";
import { SemanticGateError } from "../dist/errors.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const auditTemp = fileURLToPath(new URL("../../../_work/00-tmp/", import.meta.url));

function repository(t) {
  const scratch = fs.mkdtempSync(path.join(fs.existsSync(auditTemp) ? auditTemp : os.tmpdir(), "semantic-a1-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const repo = path.join(scratch, "repo");
  fs.mkdirSync(repo);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^SEMANTIC_GATE_/i.test(key)));
  env.SEMANTIC_GATE_HOME = path.join(scratch, "home");

  function git(args, input) {
    const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", input });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `git ${args.join(" ")}\n${result.stderr}`);
    return result.stdout;
  }

  git(["init", "--template="]);
  git(["config", "user.email", "test@example.invalid"]);
  git(["config", "user.name", "Test User"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["config", "color.ui", "false"]);
  git(["config", "core.autocrlf", "false"]);
  git(["config", "core.quotePath", "true"]);
  const excludes = path.join(scratch, "empty-excludes");
  fs.writeFileSync(excludes, "");
  git(["config", "core.excludesFile", excludes]);

  function write(file, content) {
    const absolute = path.join(repo, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content, "utf8");
  }

  function commit(message) {
    git(["add", "--all"]);
    git(["commit", "-m", message]);
    return git(["rev-parse", "HEAD"]).trim();
  }

  function context(options = {}) {
    return collectGitReviewContext(repo, { ...defaultConfig, ...options });
  }

  function cli(args, { reviewExpected = false } = {}) {
    const result = spawnSync(process.execPath, [
      CLI, "run", "--cwd", repo, "--objective-stdin", "--provider", "mock",
      "--json", "--no-write-reports", ...args,
    ], {
      cwd: repo,
      encoding: "utf8",
      input: "Review the selected source.\n",
      // A review where none is expected would produce an invalid result instead of an empty approval.
      env: reviewExpected ? env : { ...env, SEMANTIC_GATE_MOCK_RESPONSE: "unexpected provider call" },
    });
    assert.ifError(result.error);
    return result;
  }

  return { repo, git, write, commit, context, cli };
}

function trackedFile(t) {
  const repo = repository(t);
  repo.write("src/app.js", "export const value = 1;\n");
  return { ...repo, base: repo.commit("Initial source") };
}

async function expectScopeError(pending, diagnostic, checkDetails) {
  await assert.rejects(pending, (error) => {
    assert.ok(error instanceof SemanticGateError);
    assert.equal(error.kind, "context");
    assert.match(`${error.message}\n${JSON.stringify(error.details) ?? ""}`, diagnostic);
    checkDetails?.(error.details);
    return true;
  });
}

function expectCliScopeError(result, diagnostic) {
  assert.equal(result.status, 3, `${result.stderr}\n${result.stdout}`);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /semantic-gate context error:/);
  assert.match(result.stderr, diagnostic);
}

function approvedResult(result) {
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.status, "APPROVED");
  assert.equal(payload.score, 100);
  return payload;
}

function reviewedPaths(context) {
  return context.changedFiles.filter((file) => file.content !== undefined).map((file) => file.path).sort();
}

for (const option of ["base", "head"]) {
  test(`01: an unresolved ${option} is a context error before review`, async (t) => {
    const repo = trackedFile(t);
    const missing = `missing-a1-${option}`;
    const refs = { base: repo.base, head: "HEAD", [option]: missing };
    const diagnostic = new RegExp(missing);
    expectCliScopeError(repo.cli(["--base", refs.base, "--head", refs.head]), diagnostic);
    await expectScopeError(repo.context(refs), diagnostic, (details) => {
      assert.match(details.command, /^git .*rev-parse /);
      assert.match(details.command, diagnostic);
      assert.ok(Number.isInteger(details.exitCode) && details.exitCode !== 0);
      assert.ok(details.stderr.trim());
    });
  });
}

test("01: identical valid refs approve an empty comparison with an unchanged reason", async (t) => {
  const repo = trackedFile(t);
  const context = await repo.context({ base: repo.base, head: "HEAD" });
  assert.deepEqual(context.changedFiles, []);
  const result = approvedResult(repo.cli(["--base", repo.base, "--head", "HEAD"]));
  assert.equal(result.scopeReport.emptyReason, "unchanged");
  assert.equal(result.scopeReport.listedCount, 0);
  assert.equal(result.scopeReport.excludedCount, 0);
});

test("01: different valid refs list and review the changed source", async (t) => {
  const repo = trackedFile(t);
  repo.write("src/app.js", "export const value = 2;\n");
  const head = repo.commit("Change source");
  const context = await repo.context({ base: repo.base, head });
  assert.deepEqual(reviewedPaths(context), ["src/app.js"]);
  const result = approvedResult(repo.cli(["--base", repo.base, "--head", head], { reviewExpected: true }));
  assert.equal(result.scoreAppliesTo, "changed-files");
  assert.match(result.approvalNotes, /Mock provider approved/);
});

test("02: a missing requested path is a scope error naming the path", async (t) => {
  const repo = trackedFile(t);
  const diagnostic = /(?=.*typo-target)(?=.*(?:missing|not found|does not exist))/is;
  expectCliScopeError(repo.cli(["--scope", "paths", "--path", "typo-target"]), diagnostic);
  await expectScopeError(repo.context({ scope: "paths", paths: ["typo-target"] }), diagnostic);
});

test("02: an existing empty directory is a scope error naming the empty directory", async (t) => {
  const repo = trackedFile(t);
  fs.mkdirSync(path.join(repo.repo, "vacant"));
  const diagnostic = /(?=.*vacant)(?=.*(?:empty|no files))/is;
  expectCliScopeError(repo.cli(["--scope", "paths", "--path", "vacant"]), diagnostic);
  await expectScopeError(repo.context({ scope: "paths", paths: ["vacant"] }), diagnostic);
});

test("02: a fully excluded requested directory is a scope error naming its rule", async (t) => {
  const repo = trackedFile(t);
  repo.write(".semantic-gate.ignore", "src/\n");
  const diagnostic = /(?=.*(?:excluded|ignored))(?=.*\.semantic-gate\.ignore)(?=.*src\/)/is;
  expectCliScopeError(repo.cli(["--scope", "paths", "--path", "src"]), diagnostic);
  await expectScopeError(repo.context({ scope: "paths", paths: ["src"] }), diagnostic);
});

test("02: an unchanged comparison reports zero examined files and explains its approval", (t) => {
  const repo = trackedFile(t);
  const result = approvedResult(repo.cli(["--base", repo.base, "--head", "HEAD"]));
  assert.equal(result.scopeReport.emptyReason, "unchanged");
  assert.equal(result.scopeReport.listedCount, 0);
  assert.deepEqual(result.findings, []);
  const diagnostic = /unchanged|identical|no (?:changes|changed files|files changed|differences)/i;
  assert.match(result.changesReviewed, diagnostic);
  assert.match(result.approvalNotes, diagnostic);
  assert.match(result.contextWarnings.join("\n"), diagnostic);
});

test("02: a normal requested directory selects and reviews its tracked file", async (t) => {
  const repo = trackedFile(t);
  const context = await repo.context({ scope: "paths", paths: ["src"] });
  assert.deepEqual(reviewedPaths(context), ["src/app.js"]);
  const result = approvedResult(repo.cli(["--scope", "paths", "--path", "src"], { reviewExpected: true }));
  assert.equal(result.scoreAppliesTo, "selected-paths");
  assert.match(result.approvalNotes, /Mock provider approved/);
});

test("02: a valid changed scope with only excluded changes approves with their rule", (t) => {
  const repo = repository(t);
  repo.write(".semantic-gate.ignore", "generated.js\n");
  repo.write("generated.js", "export const value = 1;\n");
  const base = repo.commit("Initial source and ignore rule");
  repo.write("generated.js", "export const value = 2;\n");
  const head = repo.commit("Change excluded source");
  const result = approvedResult(repo.cli(["--base", base, "--head", head]));
  assert.equal(result.scopeReport.emptyReason, "fully-excluded");
  assert.equal(result.scopeReport.listedCount, 1);
  assert.equal(result.scopeReport.excludedCount, 1);
  assert.deepEqual(result.scopeReport.omitted, [
    { path: "generated.js", source: ".semantic-gate.ignore", pattern: "generated.js" },
  ]);
  assert.match(result.changesReviewed, /excluded|ignored/i);
  assert.match(result.approvalNotes, /excluded|ignored/i);
  assert.ok(result.contextWarnings.includes("Skipped path: generated.js (ignored by .semantic-gate.ignore: generated.js)"));
});

test("02: a full scan with every file excluded fails scope resolution", async (t) => {
  const repo = trackedFile(t);
  const diagnostic = /(?=.*(?:excluded|ignored))(?=.*--exclude)(?=.*src\/)/is;
  expectCliScopeError(repo.cli(["--scope", "full", "--exclude", "src/"]), diagnostic);
  await expectScopeError(repo.context({ scope: "full", excludes: ["src/"] }), diagnostic);
});

test("04: a range reviews the pinned head's content, diffs and ignore rules despite work-tree changes", async (t) => {
  const repo = trackedFile(t);
  const ignoreRules = {
    ".gitignore": "git-ignored.js",
    ".jgates.ignore": "shared-ignored.js",
    ".semantic-gate.ignore": "semantic-ignored.js",
  };
  const committed = { "src/app.js": "export const value = 2;\n", "added.js": "export const added = true;\n" };
  for (const [file, content] of Object.entries(committed)) repo.write(file, content);
  for (const [source, file] of Object.entries(ignoreRules)) {
    repo.write(source, `${file}\n`);
    repo.write(file, "export const ignored = true;\n");
  }
  // These tracked paths are part of the comparison even when the head's rules exclude them.
  repo.git(["add", "-f", "git-ignored.js"]);
  const head = repo.commit("Head source and ignore rules");
  repo.write("src/app.js", "export const value = 999;\n");
  fs.unlinkSync(path.join(repo.repo, "added.js"));
  repo.write("worktree-only.js", "export const local = true;\n");
  for (const ignoreFile of Object.keys(ignoreRules)) repo.write(ignoreFile, "src/app.js\n");

  const context = await repo.context({ base: repo.base });
  const expected = { ...committed };
  for (const [source, pattern] of Object.entries(ignoreRules)) expected[source] = `${pattern}\n`;
  assert.deepEqual(reviewedPaths(context), Object.keys(expected).sort());
  assert.deepEqual(context.changedFiles.map((file) => file.path).sort(), Object.keys(expected).sort());
  for (const file of context.changedFiles) {
    assert.equal(file.content, expected[file.path], file.path);
    assert.equal(file.diff, repo.git(["diff", "--no-color", `${repo.base}...${head}`, "--", file.path]), file.path);
    assert.deepEqual(file.changeKinds, ["range"]);
  }
  assert.deepEqual(context.revision, {
    baseRef: repo.base, headRef: "HEAD", baseSha: repo.base, headSha: head, mergeBase: repo.base,
  });
  for (const [source, pattern] of Object.entries(ignoreRules)) {
    assert.ok(context.scopeReport.omitted.some((entry) =>
      entry.path === pattern && entry.source === source && entry.pattern === pattern));
  }
});

test("04: work-tree mode retains staged and unstaged changes", async (t) => {
  const repo = trackedFile(t);
  repo.write("src/app.js", "export const value = 2;\n");
  repo.git(["add", "src/app.js"]);
  repo.write("src/app.js", "export const value = 3;\n");
  const context = await repo.context();
  assert.deepEqual(reviewedPaths(context), ["src/app.js"]);
  const [file] = context.changedFiles;
  assert.match(file.stagedDiff, /^\+export const value = 2;$/m);
  assert.match(file.diff, /^\+export const value = 3;$/m);
  assert.equal(file.content, "export const value = 3;\n");
  assert.deepEqual([...file.changeKinds].sort(), ["staged", "unstaged"]);
});

for (const name of ["café.js", "dir with space/a b.js"]) {
  test(`21: full scope reads the exact tracked path ${name}`, async (t) => {
    const repo = repository(t);
    const content = "export const selected = true;\n";
    repo.write(name, content);
    repo.commit("Track the exact path");
    const gitPaths = repo.git(["ls-files", "-z", "--cached"]).split("\0").filter(Boolean);
    assert.deepEqual(gitPaths, [name]);
    const context = await repo.context({ scope: "full", includeUntracked: false });
    assert.deepEqual(context.changedFiles.map((file) => file.path), gitPaths);
    assert.equal(context.changedFiles[0].content, content);
  });
}

test("21: range scope preserves a Git path with leading whitespace", async (t) => {
  const repo = trackedFile(t);
  const file = " leading.js";
  const content = "export const leading = true;\n";
  repo.write(file, content);
  const blob = repo.git(["hash-object", "-w", "--stdin"], content).trim();
  repo.git(["update-index", "--add", "--cacheinfo", "100644", blob, file]);
  repo.git(["commit", "-m", "Track leading whitespace"]);
  const head = repo.git(["rev-parse", "HEAD"]).trim();
  const gitPaths = repo.git(["ls-tree", "-r", "-z", "--name-only", head]).split("\0");
  assert.ok(gitPaths.includes(file));
  const context = await repo.context({ base: repo.base, head });
  assert.deepEqual(context.changedFiles.map((entry) => entry.path), [file]);
  assert.equal(context.changedFiles[0].content, content);
  assert.match(context.changedFiles[0].diff, /^\+export const leading = true;$/m);
});

const patternCases = [
  { rule: "/foo", ignored: ["foo"], kept: ["nested/foo"] },
  { rule: "**/*.ts", ignored: ["a.ts", "nested/a.ts"], kept: ["nested/a.js"] },
  { rule: "a/**/b", ignored: ["a/b", "a/sub/b"], kept: ["nested/a/b"] },
  { rule: "dir/", ignored: ["nested/dir/file.js"], kept: ["dir", "nested/other.js"] },
  { rule: "*.js\n!keep.js", ignored: ["hide.js"], kept: ["nested/keep.js"] },
];

for (const { rule, ignored, kept } of patternCases) {
  test(`22: ignore rules ${JSON.stringify(rule)} select and read the expected paths`, async (t) => {
    const repo = repository(t);
    for (const file of [...ignored, ...kept]) repo.write(file, "export const selected = true;\n");
    repo.commit("Track pattern candidates");
    repo.write(".git/info/exclude", "/.semantic-gate.ignore\n");
    repo.write(".semantic-gate.ignore", `${rule}\n`);
    const context = await repo.context({ scope: "full", includeUntracked: false });
    assert.deepEqual(context.changedFiles.map((file) => file.path).sort(), [...kept].sort());
    assert.deepEqual(reviewedPaths(context), [...kept].sort());
  });
}

test("22: an explicit lockfile include wins over fixed, file and CLI exclusions", async (t) => {
  const repo = trackedFile(t);
  repo.write("package-lock.json", "{}\n");
  repo.commit("Track lockfile");
  repo.write(".git/info/exclude", "/.semantic-gate.ignore\n");
  repo.write(".semantic-gate.ignore", "package-lock.json\n");
  const options = { scope: "full", includeUntracked: false, excludes: ["*.json"] };
  assert.deepEqual(reviewedPaths(await repo.context(options)), ["src/app.js"]);
  const included = await repo.context({ ...options, includes: ["package-lock.json"] });
  assert.deepEqual(reviewedPaths(included), ["package-lock.json", "src/app.js"]);
});

test("22: --include restores an ignored untracked file only when untracked files are enabled", async (t) => {
  const repo = trackedFile(t);
  repo.write(".gitignore", "local.js\n");
  repo.commit("Ignore local file");
  repo.write("local.js", "export const local = true;\n");
  const args = ["--scope", "paths", "--path", "local.js", "--include", "local.js", "--include-untracked"];
  const included = await repo.context({ scope: "paths", paths: ["local.js"], includes: ["local.js"], includeUntracked: true });
  assert.deepEqual(reviewedPaths(included), ["local.js"]);
  assert.match(approvedResult(repo.cli(args, { reviewExpected: true })).approvalNotes, /Mock provider approved/);
  const tracked = await repo.context({ scope: "full", includes: ["local.js"], includeUntracked: false });
  assert.deepEqual(reviewedPaths(tracked), [".gitignore", "src/app.js"]);
});

test("22: an omitted requested path records the excluding source and pattern", async (t) => {
  const repo = trackedFile(t);
  repo.write("src/generated.js", "export const generated = true;\n");
  repo.commit("Track generated source");
  repo.write(".semantic-gate.ignore", "generated.js\n");
  const context = await repo.context({ scope: "paths", paths: ["src/app.js", "src/generated.js"] });
  assert.deepEqual(reviewedPaths(context), ["src/app.js"]);
  const { requested, listedCount, excludedCount, omitted } = context.scopeReport;
  assert.equal(listedCount, 2);
  assert.equal(excludedCount, 1);
  const rule = { source: ".semantic-gate.ignore", pattern: "generated.js" };
  assert.deepEqual(requested.find((entry) => entry.path === "src/app.js"),
    { path: "src/app.js", state: "selected", listed: 1, selected: 1 });
  assert.deepEqual(requested.find((entry) => entry.path === "src/generated.js"),
    { path: "src/generated.js", state: "fully-excluded", listed: 1, selected: 0, excludedBy: rule });
  assert.deepEqual(omitted, [{ path: "src/generated.js", ...rule }]);
  assert.ok(context.warnings.includes("Skipped path: src/generated.js (ignored by .semantic-gate.ignore: generated.js)"));
});

for (const scope of ["changed", "full", "paths"]) {
  for (const includeUntracked of [false, true]) {
    test(`23: ${scope} scope honors includeUntracked=${includeUntracked}`, async (t) => {
      const repo = trackedFile(t);
      repo.write("src/app.js", "export const value = 2;\n");
      repo.write("src/local.js", "export const local = true;\n");
      const context = await repo.context({ scope, includeUntracked, paths: scope === "paths" ? ["src"] : [] });
      const expected = includeUntracked ? ["src/app.js", "src/local.js"] : ["src/app.js"];
      assert.deepEqual(context.changedFiles.map((file) => file.path).sort(), expected);
      assert.deepEqual(reviewedPaths(context), expected);
    });
  }
}

for (const { label, content, reason, maxFileBytes } of [
  { label: "40,000 UTF-8 accented characters fit", content: "é".repeat(40_000) },
  { label: "50,000 accented characters fit at the boundary", content: "é".repeat(50_000) },
  { label: "50,000 ASCII characters fit at the boundary", content: "a".repeat(50_000) },
  { label: "50,001 characters exceed the character limit", content: "é".repeat(50_001), reason: "file exceeds maxFileChars (50001 > 50000)" },
  { label: "the byte guard identifies its own limit", content: "é".repeat(6), maxFileBytes: 10, reason: "file exceeds maxFileBytes (12 > 10)" },
]) {
  test(`24: ${label}`, async (t) => {
    const repo = repository(t);
    repo.write("source.txt", content);
    repo.commit("Track text at the configured limit");
    const options = { scope: "full", maxFileChars: 50_000 };
    if (maxFileBytes !== undefined) options.maxFileBytes = maxFileBytes;
    const context = await repo.context(options);
    assert.deepEqual(context.changedFiles.map((file) => file.path), ["source.txt"]);
    const [file] = context.changedFiles;
    if (reason) {
      assert.equal(file.skippedReason, reason);
      assert.equal(file.content, undefined);
      assert.ok(context.warnings.includes(`Skipped full content for source.txt: ${reason}`));
    } else {
      assert.equal(file.content, content);
      assert.equal(file.skippedReason, undefined);
    }
  });
}

test("R1: a changed scope with only a head compares that head with its parent", async (t) => {
  const repo = repository(t);
  const shas = [];
  for (const name of ["one.js", "two.js", "three.js"]) {
    repo.write(name, `export const name = ${JSON.stringify(name)};\n`);
    shas.push(repo.commit(`Add ${name}`));
  }
  const context = await repo.context({ head: shas[1] });
  assert.deepEqual(reviewedPaths(context), ["two.js"]);
  assert.equal(context.revision.baseSha, shas[0]);
  assert.equal(context.revision.headSha, shas[1]);

  const named = await repo.context({ head: "HEAD~1" });
  assert.deepEqual(reviewedPaths(named), ["two.js"]);
});

test("R1: a head-only comparison at the root commit is an unresolved base revision", async (t) => {
  const repo = trackedFile(t);
  await expectScopeError(repo.context({ head: repo.base }), /resolve base revision/, (details) => {
    assert.match(details.command, /rev-parse/);
    assert.ok(Number.isInteger(details.exitCode) && details.exitCode !== 0);
  });
  expectCliScopeError(repo.cli(["--head", repo.base]), /resolve base revision/);
});

test("R1: a requested path with a leading slash means the repository-relative path", async (t) => {
  const repo = trackedFile(t);
  for (const requested of ["/src", "./src"]) {
    const context = await repo.context({ scope: "paths", paths: [requested] });
    assert.deepEqual(reviewedPaths(context), ["src/app.js"], requested);
  }
});

test("R1: an absolute requested path inside the repository still resolves as written", async (t) => {
  const repo = trackedFile(t);
  const context = await repo.context({ scope: "paths", paths: [path.join(repo.repo, "src")] });
  assert.deepEqual(reviewedPaths(context), ["src/app.js"]);
});
