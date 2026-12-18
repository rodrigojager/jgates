import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildRepository as buildFixture, fwd, plainGit } from "./fixtures/hostile-git.mjs";

// A refusal of the git guard that a person can act on (GIT_FOREIGN_WORKTREE, GIT_TOO_OLD, GIT_GUARD_UNREADABLE) reaches
// them as a blocker with its reason and its next step, in English and in Portuguese, never as git's raw English line:
// gitProblem (core/snapshot/git.ts) gives it a code and both sentences, and the places that show the other repository
// blockers carry it: the refs of a Quality plan, the semantic scope, the prerequisites list and the approval of a run.

const here = path.dirname(fileURLToPath(import.meta.url));
const load = (rel) => import(pathToFileURL(path.join(here, "..", "dist", ...rel.split("/"))).href);
const gitApi = await load("core/snapshot/git.js");
const guardApi = await load("core/snapshot/git-guard.js");
const { withLocale } = await load("i18n/index.js");
const { resolvePlanRefs } = await load("core/plan/index.js");
const { resolveSemanticScope } = await load("core/semantic-scope/resolve.js");
const { listPrerequisites } = await load("core/prerequisites/index.js");
const { prepareAnalysis, verifyInputs, describeAnalysis } = await load("core/run/analysis.js");

const GIT = gitApi.resolveGit(process.env);
const skip = GIT ? false : "git is not installed";
const tmp = (prefix) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

/** gitProblem in each language. */
const inBoth = (stderr, dir) => ({
  en: withLocale("en", () => gitApi.gitProblem(stderr, dir)),
  pt: withLocale("pt-BR", () => gitApi.gitProblem(stderr, dir)),
});

/** A repository whose core.worktree names another directory: the guard refuses every git call in it. */
function foreignRepository() {
  guardApi.forgetGuardReads();
  const base = tmp("jgates-refusal-foreign-");
  const fixture = buildFixture(GIT, base, null);
  const elsewhere = path.join(base, "elsewhere");
  fs.mkdirSync(elsewhere);
  plainGit(GIT, fixture.repo, ["config", "core.worktree", fwd(elsewhere)]);
  return { base, repo: fixture.repo, elsewhere };
}

test("GIT_FOREIGN_WORKTREE is a blocker with the setting, both folders and the way to remove it, in both languages", { skip }, () => {
  const { repo, elsewhere } = foreignRepository();
  const refused = gitApi.runGit(GIT, ["status", "--porcelain"], repo, process.env);
  assert.equal(refused.status, null);
  const { en, pt } = inBoth(refused.stderr, repo);
  for (const problem of [en, pt]) {
    assert.equal(problem?.code, "GIT_FOREIGN_WORKTREE");
    assert.ok(problem.message.includes(repo), problem.message);
    assert.ok(problem.message.includes(elsewhere), problem.message);
    assert.match(problem.message, /core\.worktree/);
    assert.match(problem.fix ?? "", /git config --unset core\.worktree/);
  }
  assert.match(en.message, /^JGates runs no git on the repository at /);
  assert.match(en.fix, /^If you did not set core\.worktree on purpose, remove it/);
  assert.match(pt.message, /^O JGates não roda o git no repositório em /);
  assert.match(pt.fix, /^Se não foi você que definiu o core\.worktree, remova-o/);
  assert.doesNotMatch(pt.message, /names another directory|runs no git/, "no English reason in the Portuguese text");
});

test("GIT_GUARD_UNREADABLE is a blocker with git's reason and the command that shows the broken line, in both languages", { skip }, () => {
  guardApi.forgetGuardReads();
  const base = tmp("jgates-refusal-unreadable-");
  const { repo } = buildFixture(GIT, base, null);
  fs.appendFileSync(path.join(repo, ".git", "config"), "\n[core\n\tbroken\n");
  const refused = gitApi.runGit(GIT, ["status", "--porcelain"], repo, process.env);
  assert.equal(refused.status, null);
  const { en, pt } = inBoth(refused.stderr, repo);
  for (const problem of [en, pt]) {
    assert.equal(problem?.code, "GIT_GUARD_UNREADABLE");
    assert.match(problem.fix ?? "", /git config --list/);
    assert.ok(problem.fix.includes(repo), problem.fix);
  }
  assert.match(en.message, /^JGates runs no git on this repository because it cannot tell which programs the repository names: the repository configuration could not be read: /);
  assert.match(en.fix, /^In .+, run git config --list: git names the file and the line it cannot read\./);
  assert.match(pt.message, /^O JGates não roda o git neste repositório porque não consegue saber quais programas o repositório nomeia: não foi possível ler a configuração do repositório: /);
  assert.match(pt.fix, /^Em .+, rode git config --list: o git informa o arquivo e a linha que não consegue ler\./);

  // A list the guard cut is told in the person's language too.
  const cut = inBoth("fatal: GIT_GUARD_UNREADABLE: the repository configuration was read only in part\n", repo);
  assert.match(cut.en.message, /: the repository configuration was read only in part\.$/);
  assert.match(cut.pt.message, /: a configuração do repositório foi lida só em parte\.$/);
});

test("GIT_TOO_OLD is a blocker with the version and the git to install, in both languages", { skip }, () => {
  const base = tmp("jgates-refusal-old-");
  const { repo } = buildFixture(GIT, base, null);
  // The two reasons gitCapabilities (git-guard.ts) writes: a git that reported its version, and one that did not.
  const known = inBoth("fatal: GIT_TOO_OLD: git 2.30.1 lacks GIT_NO_LAZY_FETCH; JGates needs git 2.45 or later\n", repo);
  const unknown = inBoth("fatal: GIT_TOO_OLD: /usr/bin/git did not report a version JGates can check\n", repo);
  for (const problem of [known.en, known.pt, unknown.en, unknown.pt]) {
    assert.equal(problem?.code, "GIT_TOO_OLD");
    assert.match(problem.message, /2\.45/);
    assert.match(problem.fix ?? "", /2\.45/);
    assert.match(problem.fix, /JGATES_GIT/);
  }
  assert.match(known.en.message, /^Git 2\.30\.1 is too old for JGates: /);
  assert.match(known.pt.message, /^O Git 2\.30\.1 é antigo demais para o JGates: /);
  assert.match(unknown.en.message, /^The git JGates found did not report a version it can check: /);
  assert.match(unknown.pt.message, /^O git que o JGates encontrou não informou uma versão /);
  assert.match(known.en.fix, /^Install git 2\.45 or later/);
  assert.match(known.pt.fix, /^Instale o git 2\.45 ou posterior/);
});

test("a refusal outside a repository is no blocker, and any other git error stays GIT_ERROR", { skip }, () => {
  const plain = tmp("jgates-refusal-plain-");
  assert.equal(gitApi.gitProblem("fatal: GIT_TOO_OLD: git 2.30.1 lacks GIT_NO_LAZY_FETCH; JGates needs git 2.45 or later\n", plain), null);
  const { repo } = buildFixture(GIT, tmp("jgates-refusal-other-"), null);
  assert.equal(gitApi.gitProblem("fatal: index file corrupt\n", repo)?.code, "GIT_ERROR");
  assert.equal(guardApi.readGuardRefusal("GIT_GUARD_OVERRIDE: a caller may not set core.fsmonitor"), null, "a caller's mistake is no blocker of the person");
});

test("the refusal reaches the plan, the semantic scope, the prerequisites and the run's approval in the person's language", { skip }, () => {
  const { base, repo } = foreignRepository();
  const env = process.env;
  for (const [locale, opening] of [["en", /^JGates runs no git on the repository at /], ["pt-BR", /^O JGates não roda o git no repositório em /]]) {
    withLocale(locale, () => {
      guardApi.forgetGuardReads();
      const context = gitApi.gitContext(repo, env);
      assert.equal(context.repository, false);
      assert.equal(gitApi.guardRefusalOf(context)?.code, "GIT_FOREIGN_WORKTREE");

      // A Quality plan that compares revisions (the panel's validations review and `jgates plan`).
      const refs = resolvePlanRefs(repo, { scope: "changed", base: "HEAD~1", head: null, paths: [] }, env);
      assert.equal(refs.code, "GIT_FOREIGN_WORKTREE", locale);
      assert.match(refs.message, opening);
      assert.match(refs.fix, /git config --unset core\.worktree/);

      // The semantic scope: a blocker where Git is needed, a warning when the folder is read as it is.
      const home = path.join(base, `home-${locale}`);
      const incremental = resolveSemanticScope({ workspacePath: repo, home, env, request: { mode: "incremental", base: "HEAD~1" } });
      const blocker = incremental.blockers.find((b) => b.code === "GIT_FOREIGN_WORKTREE");
      assert.ok(blocker, JSON.stringify(incremental.blockers));
      assert.match(blocker.message, opening);
      assert.match(blocker.message, /git config --unset core\.worktree/);
      assert.ok(!incremental.blockers.some((b) => b.code === "SCOPE_REQUIRES_GIT"), "the refusal replaces the generic blocker");
      const targeted = resolveSemanticScope({ workspacePath: repo, home, env, request: { target: "HEAD" } });
      assert.ok(targeted.blockers.some((b) => b.code === "GIT_FOREIGN_WORKTREE"), JSON.stringify(targeted.blockers));

      // The prerequisites on top of the Overview and the Environment: essential, with the reason and the next step.
      const report = listPrerequisites(repo, { env, assessment: { items: [], recipes: new Map(), report: { runtimes: [], tools: [] } } });
      const item = report.items.find((i) => i.id === "git");
      assert.equal(item?.kind, "git-refused");
      assert.equal(item.classification, "essential");
      assert.equal(item.action, null);
      assert.match(item.message, opening);
      assert.match(item.fix, /git config --unset core\.worktree/);
      assert.equal(report.ready, false);

      // The approval line of a run (terminal, reports): the folder contents, with the reason and the next step.
      const prepared = prepareAnalysis({ workspacePath: repo, home, workspaceId: "refusal", runId: `run-${locale}`, env });
      const { analyzed } = describeAnalysis(prepared, { verified: verifyInputs(prepared), decision: "passed", version: "test", now: new Date(0) });
      assert.equal(analyzed.approval.code, "NO_COMMIT");
      assert.match(analyzed.approval.message, opening);
      assert.match(analyzed.approval.message, /git config --unset core\.worktree/);
    });
  }
});
