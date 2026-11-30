import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { workspaceId } from "../dist/core/ids/index.js";
import { buildPlan } from "../dist/core/plan/index.js";
import { resolveSemanticScope } from "../dist/core/semantic-scope/index.js";
import { gitContext, materializeCommit, snapshotsDir } from "../dist/core/snapshot/index.js";
import { withLocale } from "../dist/i18n/index.js";

const CLI = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));
const WORKSPACE_TEMP = fileURLToPath(new URL("../../../_work/00-tmp/", import.meta.url));
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const ROOT_CONFIG = "jgates.yml";
const PROFILES = ".jgates/profiles.yml";
const CONFIG_WITH_EXTENDS = "schemaVersion: 1\nextends:\n  - .jgates/profiles.yml\n";
const VALID_CONFIG = CONFIG_WITH_EXTENDS + "selection:\n  profile: audit\n";
const VALID_PROFILES = "schemaVersion: 1\nprofiles:\n  audit:\n    extends: builtin:minimal\n";
const INVALID_PROFILES = "schemaVersion: 1\nprofiles: [unclosed\n";
const LAST_COMMIT = { scope: "changed", base: "HEAD~1", head: "HEAD" };

function repository(t) {
  const temp = fs.existsSync(WORKSPACE_TEMP) ? WORKSPACE_TEMP : os.tmpdir();
  const root = fs.mkdtempSync(path.join(temp, "jgates-audit-b3-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const dir = path.join(root, "project");
  const home = path.join(root, "home");
  const image = path.join(root, "image.json");
  fs.mkdirSync(dir);
  // The planner can read the image marker without probing a real engine.
  fs.writeFileSync(image, "{}");
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
    GIT_ATTR_NOSYSTEM: "1",
    JGATES_GIT: "git",
    JGATES_HOME: home,
    JGATES_IMAGE_JSON: image,
    JGATES_LOCALE: "en",
  };
  const git = (...args) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  git("init", "--quiet", "--object-format=sha1");
  git("config", "user.name", "JGates Audit");
  git("config", "user.email", "audit@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("config", "core.hooksPath", path.join(root, "no-hooks"));
  git("config", "core.autocrlf", "false");

  const write = (file, content) => {
    const dest = path.join(dir, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  };
  const commit = (message) => {
    git("add", "--all");
    git("commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const plan = (options = LAST_COMMIT, project = dir) =>
    withLocale("en", () => buildPlan(project, { home, env, compare: false, ...options }));
  const config = (action, ...options) => {
    const result = spawnSync(process.execPath, [CLI, "config", action, "--cwd", dir, ...options, "--json"], {
      cwd: dir,
      env,
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.ifError(result.error);
    assert.ok(result.stdout.trim(), result.stderr);
    return { status: result.status, doc: JSON.parse(result.stdout) };
  };
  return { root, dir, home, env, git, write, commit, plan, config };
}

function twoCommits(repo) {
  repo.write("app.js", "export const value = 1;\n");
  repo.write("stable.js", "export const stable = true;\n");
  const base = repo.commit("Root");
  repo.write("app.js", "export const value = 2;\n");
  const head = repo.commit("Second");
  return { base, head };
}

function writeValidConfig(repo, rootConfig = VALID_CONFIG) {
  repo.write(ROOT_CONFIG, rootConfig);
  repo.write(PROFILES, VALID_PROFILES);
}

function incremental(repo) {
  return resolveSemanticScope({
    workspacePath: repo.dir,
    home: repo.home,
    env: repo.env,
    request: { mode: "incremental", base: LAST_COMMIT.base, target: LAST_COMMIT.head },
  });
}

test("70: root commit plans Last commit against the empty tree", (t) => {
  const repo = repository(t);
  writeValidConfig(repo);
  repo.write("app.js", "export const value = 1;\n");
  const head = repo.commit("Root");

  const result = repo.plan();
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.plan.scope.requested, "changed");
  assert.equal(result.plan.scope.head, head);
  assert.equal(result.plan.scope.baseKind, "empty-tree");
  assert.equal(result.plan.scope.base, EMPTY_TREE);
  assert.equal(result.plan.selection.request.base, "HEAD~1");
});

test("70: root commit Semantic comparison lists every committed file as added", (t) => {
  const repo = repository(t);
  repo.write("app.js", "export const value = 1;\n");
  repo.write("stable.js", "export const stable = true;\n");
  const head = repo.commit("Root");
  repo.write("local.js", "export const local = true;\n");

  const scope = incremental(repo);
  assert.deepEqual(scope.blockers, []);
  assert.deepEqual(scope.warnings, []);
  assert.equal(scope.spec.resolved.base.ref, "HEAD~1");
  assert.equal(scope.spec.resolved.base.sourceId, null);
  assert.equal(scope.spec.resolved.target.commit, head);
  assert.deepEqual(scope.impact.changes.map(({ path, change }) => [path, change]), [
    ["app.js", "added"],
    ["stable.js", "added"],
  ]);
  assert.deepEqual(scope.subjects.map(({ path, reasons }) => [path, reasons[0].code]), [
    ["app.js", "ADDED"],
    ["stable.js", "ADDED"],
  ]);
});

test("70: second commit still compares with its real parent", (t) => {
  const repo = repository(t);
  writeValidConfig(repo);
  const { base, head } = twoCommits(repo);

  const result = repo.plan();
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.plan.scope.base, base);
  assert.equal(result.plan.scope.head, head);

  const scope = incremental(repo);
  assert.deepEqual(scope.blockers, []);
  assert.equal(scope.spec.resolved.base.commit, base);
  assert.ok(scope.spec.resolved.base.sourceId);
  assert.deepEqual(scope.impact.changes.map(({ path, change }) => [path, change]), [["app.js", "modified"]]);
});

test("70: a shallow clone reports its missing parent and suggests deepening the clone", (t) => {
  const repo = repository(t);
  writeValidConfig(repo);
  const { head } = twoCommits(repo);
  const shallow = path.join(repo.root, "shallow");
  repo.git("clone", "--quiet", "--depth", "1", pathToFileURL(repo.dir).href, shallow);
  assert.equal(gitContext(shallow, repo.env).head, head);

  const result = repo.plan(LAST_COMMIT, shallow);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "BASE_PARENT_NOT_FETCHED");
  assert.match(result.error.message, /parent|shallow/i);
  assert.match(result.error.fix, /git fetch --deepen=1\b/);
});

test("70: an unknown parent expression still reports REF_UNKNOWN", (t) => {
  const repo = repository(t);
  writeValidConfig(repo);
  repo.commit("Root");
  const ref = "missing-revision~1";

  const result = repo.plan({ ...LAST_COMMIT, base: ref });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "REF_UNKNOWN");
  assert.ok(result.error.message.includes(ref), result.error.message);
});

function assertSnapshotConfigError(result, head, diagnostic, file) {
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "CONFIG_INVALID");
  assert.ok(result.error.message.includes(head), result.error.message);
  assert.ok(result.error.message.includes(file), result.error.message);
  assert.ok(result.error.fix.includes("jgates config validate --revision " + head), result.error.fix);
  assert.ok(result.diagnostics.some((entry) => entry.code === diagnostic && entry.file === file),
    JSON.stringify(result.diagnostics));
}

test("73: configuration only in the working tree is identified in the plan error", (t) => {
  const repo = repository(t);
  const { head } = twoCommits(repo);
  writeValidConfig(repo);

  const result = repo.plan();
  assertSnapshotConfigError(result, head, "ROOT_MISSING", ROOT_CONFIG);
  assert.match(result.error.message, /missing|absent|not (?:in|present)/i);
  assert.match(result.error.message, /working tree/i);
});

test("73: configuration committed in the snapshot is used even with invalid working files", (t) => {
  const repo = repository(t);
  repo.write("app.js", "export const value = 1;\n");
  repo.commit("Before setup");
  writeValidConfig(repo);
  const head = repo.commit("Committed configuration");
  repo.write(PROFILES, INVALID_PROFILES);

  const result = repo.plan(LAST_COMMIT);
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.plan.scope.head, head);
  assert.equal(result.plan.profile.id, "audit");
  // Repository configuration is snapshot-relative. The plan also lists packaged adapter rules.
  assert.deepEqual(
    result.plan.inputs.configFiles
      .filter(({ file }) => !file.startsWith("builtin:") && !path.isAbsolute(file))
      .map(({ file }) => file)
      .sort(),
    [PROFILES, ROOT_CONFIG],
  );
});

test("73: invalid configuration in the snapshot names the revision and the fragment", (t) => {
  const repo = repository(t);
  writeValidConfig(repo, CONFIG_WITH_EXTENDS);
  repo.commit("Valid configuration");
  repo.write(PROFILES, INVALID_PROFILES);
  const head = repo.commit("Invalid configuration");
  repo.write(PROFILES, VALID_PROFILES);

  const result = repo.plan();
  assertSnapshotConfigError(result, head, "YAML_SYNTAX", PROFILES);
  assert.ok(result.error.message.includes(ROOT_CONFIG), result.error.message);
  assert.match(result.error.message, /snapshot|revision|commit/i);
});

function assertRevisionConfig(repo, head, expected) {
  const { status, doc } = repo.config("validate", "--revision", head);
  assert.deepEqual(doc.revision, { ref: head, commit: head }, JSON.stringify(doc));
  assert.equal(status, expected.valid ? 0 : 3);
  assert.equal(doc.status, expected.valid ? "OK" : "INVALID");
  assert.equal(doc.valid, expected.valid);
  assert.deepEqual(doc.files.map(({ file }) => file).sort(), expected.files);
  assert.deepEqual(doc.diagnostics.map(({ code, file }) => ({ code, file })), expected.diagnostics);
  const snapshots = snapshotsDir(repo.home, workspaceId(repo.dir));
  assert.deepEqual(fs.existsSync(snapshots) ? fs.readdirSync(snapshots) : [], []);
}

test("73: config validate --revision reports missing configuration despite a valid working tree", (t) => {
  const repo = repository(t);
  const { head } = twoCommits(repo);
  writeValidConfig(repo);

  assertRevisionConfig(repo, head, {
    valid: false,
    files: [],
    diagnostics: [{ code: "ROOT_MISSING", file: ROOT_CONFIG }],
  });
});

test("73: config validate --revision lists the valid configuration of an older commit", (t) => {
  const repo = repository(t);
  writeValidConfig(repo);
  const valid = repo.commit("Valid configuration");
  repo.write(PROFILES, INVALID_PROFILES);
  repo.commit("Invalid configuration at HEAD");

  assertRevisionConfig(repo, valid, { valid: true, files: [PROFILES, ROOT_CONFIG], diagnostics: [] });
});

test("73: config validate --revision locates the syntax error in the selected commit", (t) => {
  const repo = repository(t);
  writeValidConfig(repo, CONFIG_WITH_EXTENDS);
  repo.write(PROFILES, INVALID_PROFILES);
  const invalid = repo.commit("Invalid configuration");
  repo.write(PROFILES, VALID_PROFILES);
  repo.commit("Valid configuration at HEAD");

  assertRevisionConfig(repo, invalid, {
    valid: false,
    files: [PROFILES, ROOT_CONFIG],
    diagnostics: [{ code: "YAML_SYNTAX", file: PROFILES }],
  });
});

test("73: config validate without --revision still checks the working tree", (t) => {
  const repo = repository(t);
  twoCommits(repo);
  writeValidConfig(repo);

  const { status, doc } = repo.config("validate");
  assert.equal(status, 0);
  assert.equal(doc.valid, true);
  assert.deepEqual(doc.files.map(({ file }) => file).sort(), [PROFILES, ROOT_CONFIG]);
  assert.deepEqual(doc.diagnostics, []);
});

test("73: config resolve refuses the validate-only revision option", (t) => {
  const repo = repository(t);
  writeValidConfig(repo);
  const head = repo.commit("Valid configuration");

  const { status, doc } = repo.config("resolve", "--revision", head);
  assert.equal(status, 3);
  assert.equal(doc.code, "OPTION_NOT_SUPPORTED");
  assert.match(doc.message, /revision/);
});

function checkSnapshotBytes(repo, blob, expected) {
  repo.write(ROOT_CONFIG, blob);
  const head = repo.commit("Committed bytes");
  assert.equal(repo.git("rev-parse", "HEAD:" + ROOT_CONFIG), repo.git("hash-object", "--no-filters", ROOT_CONFIG));
  const context = gitContext(repo.dir, repo.env);
  assert.equal(context.head, head);

  for (const value of ["false", "true"]) {
    const dest = path.join(repo.root, "snapshot-" + value);
    const snapshot = materializeCommit(context, head, dest, {
      ...repo.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.autocrlf",
      GIT_CONFIG_VALUE_0: value,
    });
    assert.equal(snapshot.commit, head);
    assert.deepEqual(fs.readFileSync(path.join(dest, ROOT_CONFIG)), Buffer.from(expected), "core.autocrlf=" + value);
  }
  assert.deepEqual(fs.readFileSync(path.join(repo.dir, ROOT_CONFIG)), Buffer.from(blob));
}

test("75: an LF blob materializes as LF under both autocrlf settings", (t) => {
  const repo = repository(t);
  const lf = "schemaVersion: 1\n# LF\n";
  checkSnapshotBytes(repo, lf, lf);
});

test("75: a CRLF blob retains its exact CRLF bytes under both autocrlf settings", (t) => {
  const repo = repository(t);
  const crlf = "schemaVersion: 1\r\n# CRLF\r\n";
  checkSnapshotBytes(repo, crlf, crlf);
});

test("75: committed .gitattributes eol=crlf applies under both autocrlf settings", (t) => {
  const repo = repository(t);
  repo.write(".gitattributes", "jgates.yml text eol=crlf\n");
  checkSnapshotBytes(repo, "schemaVersion: 1\n# Stored as LF\n", "schemaVersion: 1\r\n# Stored as LF\r\n");
});

test("75: a caller's global attributes cannot turn a revision's LF into CRLF", (t) => {
  const repo = repository(t);
  const attributes = path.join(repo.root, "caller-attributes");
  fs.writeFileSync(attributes, "jgates.yml text eol=crlf\n");
  repo.git("config", "--global", "core.attributesFile", attributes);
  const lf = "schemaVersion: 1\n# No committed attributes\n";
  checkSnapshotBytes(repo, lf, lf);
});
