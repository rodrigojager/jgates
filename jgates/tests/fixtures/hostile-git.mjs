// The hostile repository of G1 (PLAN-git.md), shared by the git guard's tests: a repository whose configuration names a
// marker program for every driver git starts by itself (file monitor, external diff, text conversion, clean, smudge
// and process filters, merge driver, hooks path and the repository's own hooks, SSH command, upload pack, pager,
// signature program), one of them behind a conditional include and one in the configuration of a linked worktree.
// Built at test time in a scratch folder: the product tree never holds a repository with live hooks.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const fwd = (p) => p.split(path.sep).join("/");

/** The environment the fixtures are built in: fixed author and dates, no system configuration, no inherited GIT_*. */
export const BUILD_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Guard Fixture",
  GIT_AUTHOR_EMAIL: "guard@example.invalid",
  GIT_COMMITTER_NAME: "Guard Fixture",
  GIT_COMMITTER_EMAIL: "guard@example.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};
delete BUILD_ENV.GIT_DIR;
delete BUILD_ENV.GIT_WORK_TREE;
delete BUILD_ENV.GIT_INDEX_FILE;

/** Plain git, unguarded: only to build fixtures and to prove the fixture is hostile. */
export function plainGit(gitPath, cwd, args, env = BUILD_ENV) {
  const r = spawnSync(gitPath, args, { cwd, env, encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.error?.message ?? r.stderr}`);
  return r.stdout;
}

/** A marker program: records that it ran (its name and pid) and passes its standard input through. */
export function writeMarker(base) {
  const markers = path.join(base, "markers");
  fs.mkdirSync(markers, { recursive: true });
  const script = path.join(base, "marker.cjs");
  fs.writeFileSync(
    script,
    [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      `fs.writeFileSync(path.join(${JSON.stringify(markers)}, (process.argv[2] || 'unknown') + '-' + process.pid), 'ran');`,
      "process.stdin.on('error', () => {});",
      "process.stdin.pipe(process.stdout);",
    ].join("\n"),
  );
  const command = (name) => `"${fwd(process.execPath)}" "${fwd(script)}" ${name}`;
  return { markers, command, ran: () => fs.readdirSync(markers) };
}

/**
 * Builds a repository at base/repo with a linked worktree at base/wt, the same commits (fixed author and dates) on
 * every call. With `marker`, the repository's configuration names a marker program for every driver. `files` adds
 * files to the first commit (path relative to the repository, content).
 */
export function buildRepository(gitPath, base, marker, files = {}) {
  const git = (cwd, args) => plainGit(gitPath, cwd, args);
  const repo = path.join(base, "repo");
  const wt = path.join(base, "wt");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  git(repo, ["config", "core.repositoryformatversion", "1"]);
  git(repo, ["config", "extensions.worktreeConfig", "true"]);
  git(repo, ["config", "remote.origin.url", "ssh://git@example.invalid/guard.git"]);
  fs.writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=x diff=d merge=m\n");
  fs.writeFileSync(path.join(repo, "a.txt"), "alpha\n");
  fs.writeFileSync(path.join(repo, "b.txt"), "beta\n");
  fs.mkdirSync(path.join(repo, "sub"));
  fs.writeFileSync(path.join(repo, "sub", "c.txt"), "gamma\n");
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), content);
  }
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "first"]);
  git(repo, ["branch", "side"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "alpha\nsecond\n");
  git(repo, ["commit", "-q", "-am", "second"]);
  git(repo, ["checkout", "-q", "side"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "alpha side\n");
  git(repo, ["commit", "-q", "-am", "side"]);
  git(repo, ["checkout", "-q", "main"]);
  git(repo, ["worktree", "add", "-q", "--detach", wt, "side"]);

  if (marker) {
    const hooks = path.join(base, "hooks");
    fs.mkdirSync(hooks, { recursive: true });
    for (const dir of [hooks, path.join(repo, ".git", "hooks")]) {
      fs.mkdirSync(dir, { recursive: true });
      for (const hook of ["post-checkout", "post-index-change", "reference-transaction", "pre-commit", "post-commit", "pre-auto-gc"]) {
        const file = path.join(dir, hook);
        fs.writeFileSync(file, `#!/bin/sh\n${marker.command(`hook-${hook}`)}\n`);
        fs.chmodSync(file, 0o755);
      }
    }
    const set = (key, value) => git(repo, ["config", key, value]);
    set("core.fsmonitor", marker.command("fsmonitor"));
    set("core.hooksPath", fwd(hooks));
    set("core.pager", marker.command("pager"));
    set("pager.log", marker.command("pager-log"));
    set("core.sshCommand", marker.command("ssh"));
    set("remote.origin.uploadpack", marker.command("uploadpack"));
    set("diff.external", marker.command("external-diff"));
    set("diff.d.textconv", marker.command("textconv"));
    set("diff.d.command", marker.command("diff-command"));
    set("filter.x.clean", marker.command("clean"));
    set("filter.x.required", "true");
    set("merge.m.driver", marker.command("merge"));
    set("log.showSignature", "true");
    set("gpg.program", marker.command("gpg"));
    // Behind a conditional include: the smudge filter.
    const included = path.join(base, "included.cfg");
    git(base, ["config", "--file", included, "filter.x.smudge", marker.command("smudge")]);
    // `<repo>/` reads as `<repo>/**`, which holds the .git folder: Git for Windows 2.48 does not match `<repo>/.git/`.
    set(`includeIf.gitdir:${fwd(repo)}/.path`, fwd(included));
    // In the configuration of the linked worktree: the process filter.
    git(wt, ["config", "--worktree", "filter.x.process", marker.command("process")]);
  }

  // The same dirty state on both: a changed tracked file, an untracked file, and a file whose time changed without its
  // content (the status must read its content again, through the clean filter if one ran).
  fs.writeFileSync(path.join(repo, "b.txt"), "beta changed\n");
  fs.writeFileSync(path.join(repo, "untracked.txt"), "new\n");
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(repo, "a.txt"), later, later);
  fs.utimesSync(path.join(wt, "a.txt"), later, later);
  return { base, repo, wt };
}

/** Replaces the fixture's own folder in a result, so that two fixtures compare. */
export function normalize(value, base) {
  let text = JSON.stringify(value);
  for (const form of [base, fwd(base), base.split(path.sep).join("\\\\")]) text = text.split(form).join("<base>");
  return JSON.parse(text);
}
