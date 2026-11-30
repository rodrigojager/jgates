import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { remoteCommit } from "../dist/core/update/index.js";
import { routes } from "../dist/server/routes/update.js";

const main = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));

function git(cwd, ...args) {
  const result = spawnSync("git", ["-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false", ...args], { cwd, encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-h3-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "repository");
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "user.name", "Test");
  git(dir, "commit", "-q", "--allow-empty", "-m", "first");
  const first = git(dir, "rev-parse", "HEAD");
  git(dir, "commit", "-q", "--allow-empty", "-m", "second");
  const tip = git(dir, "rev-parse", "HEAD");
  const repository = pathToFileURL(dir).href;

  const prefix = path.join(root, "installation");
  const pkg = path.join(prefix, "node_modules", "jgates");
  const dist = path.join(pkg, "jgates", "dist");
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(prefix, "package.json"), JSON.stringify({ dependencies: { jgates: `git+${repository}` } }));
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "jgates", version: "9.9.1" }));
  fs.writeFileSync(path.join(dist, "build-info.json"), JSON.stringify({ commit: tip, dirty: false }));
  const env = { JGATES_UPDATE_PACKAGE_DIR: pkg, JGATES_UPDATE_REPOSITORY: repository };

  return {
    dir, env, first, tip, repository,
    check(...args) {
      const result = spawnSync(process.execPath, [main, "update", "--check", ...args], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, ...env, JGATES_HOME: path.join(root, "home") },
      });
      assert.ifError(result.error);
      return result;
    },
    command(commit) {
      return ["npm", "install", "--prefix", prefix, `git+${repository}#${commit}`, "--no-audit", "--no-fund"];
    },
  };
}

function jsonCheck(repo, ...args) {
  const result = repo.check("--json", ...args);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.installation.commit, repo.tip);
  assert.equal(report.applied, null);
  return report;
}

test("144: default check selects the branch tip despite a same-named older annotated tag", (t) => {
  const repo = fixture(t);
  git(repo.dir, "tag", "-a", "main", repo.first, "-m", "older");

  const report = jsonCheck(repo);
  assert.equal(report.state, "up-to-date");
  assert.equal(report.latest, repo.tip);
  assert.equal(report.ref, "main");
  assert.equal(report.resolvedRef, "refs/heads/main");
  assert.equal(report.refKind, "branch");
  assert.deepEqual(report.command, repo.command(repo.tip));
});

test("144: a qualified branch selects its namespace despite a same-named annotated tag", (t) => {
  const repo = fixture(t);
  git(repo.dir, "tag", "-a", "main", repo.first, "-m", "older");

  const report = jsonCheck(repo, "--ref", "refs/heads/main");
  assert.equal(report.state, "up-to-date");
  assert.equal(report.latest, repo.tip);
  assert.equal(report.ref, "refs/heads/main");
  assert.equal(report.resolvedRef, "refs/heads/main");
  assert.equal(report.refKind, "branch");
});

test("144: a qualified tag selects its peeled commit and pins the proposed install to it", (t) => {
  const repo = fixture(t);
  git(repo.dir, "tag", "-a", "main", repo.first, "-m", "older");

  const report = jsonCheck(repo, "--ref", "refs/tags/main");
  assert.equal(report.state, "available");
  assert.equal(report.latest, repo.first);
  assert.equal(report.ref, "refs/tags/main");
  assert.equal(report.resolvedRef, "refs/tags/main");
  assert.equal(report.refKind, "tag");
  assert.deepEqual(report.command, repo.command(repo.first));
});

test("144: a lightweight tag collision still selects the branch tip", (t) => {
  const repo = fixture(t);
  git(repo.dir, "tag", "main", repo.first);

  const report = jsonCheck(repo);
  assert.equal(report.state, "up-to-date");
  assert.equal(report.latest, repo.tip);
});

test("144: a branch without a same-named tag is still up to date at its tip", (t) => {
  const repo = fixture(t);

  const report = jsonCheck(repo);
  assert.equal(report.state, "up-to-date");
  assert.equal(report.latest, repo.tip);
});

test("144: a missing ref still reports REF_NOT_FOUND and exits 3", (t) => {
  const repo = fixture(t);
  const result = repo.check("--json", "--locale", "en", "--ref", "missing");

  assert.equal(result.status, 3, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.code, "REF_NOT_FOUND");
  assert.equal(report.message, "The repository has no branch or tag named missing.");
});

test("144: remoteCommit still peels a bare annotated release tag", (t) => {
  const repo = fixture(t);
  git(repo.dir, "tag", "-a", "v9.9.1", repo.tip, "-m", "release");

  assert.equal(remoteCommit(repo.repository, "v9.9.1"), repo.tip);
});

test("144: remoteCommit still uses a bare lightweight tag when the branch is absent", (t) => {
  const repo = fixture(t);
  git(repo.dir, "tag", "v9.9.0", repo.first);

  assert.equal(remoteCommit(repo.repository, "v9.9.0"), repo.first);
});

test("144: text output shows the qualified branch and selected commit in both locales", (t) => {
  const repo = fixture(t);
  git(repo.dir, "tag", "-a", "main", repo.first, "-m", "older");
  const short = repo.tip.slice(0, 12);

  for (const [locale, target, state] of [
    ["en", `Newest on refs/heads/main: commit ${short}`, "You are up to date."],
    ["pt-BR", `Mais novo em refs/heads/main: commit ${short}`, "Você está na versão mais nova."],
  ]) {
    const result = repo.check("--locale", locale);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const lines = result.stdout.split(/\r?\n/);
    assert.ok(lines.includes(target), result.stdout);
    assert.ok(lines.includes(state), result.stdout);
  }
});

test("144: the update check API reports the qualified branch and pins the same commit", async (t) => {
  const repo = fixture(t);
  git(repo.dir, "tag", "-a", "main", repo.first, "-m", "older");
  for (const [key, value] of Object.entries(repo.env)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  const route = routes.find(({ method, path }) => method === "POST" && path === "/api/update/check");

  const response = await route.handler({ body: {} });
  assert.equal(response.status, 200);
  const report = response.json;
  assert.equal(report.state, "up-to-date");
  assert.equal(report.latest, repo.tip);
  assert.equal(report.ref, "main");
  assert.equal(report.resolvedRef, "refs/heads/main");
  assert.equal(report.refKind, "branch");
  assert.deepEqual(report.command, repo.command(repo.tip));
});
