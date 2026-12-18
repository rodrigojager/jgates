import { expect, test } from "@playwright/test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createFixture, openApp, startServer } from "./support";

// A repository the git guard refuses (its core.worktree names another directory) is a blocker on top of the Overview,
// with its reason and its next step in the person's language, never git's raw English line and never a button that
// would run git on it.

/** The git of the machine, by absolute path: the fixture's PATH is empty on purpose. */
function machineGit(): string | null {
  const r = spawnSync(process.platform === "win32" ? "where" : "which", ["git"], { encoding: "utf8" });
  const first = (r.stdout ?? "").split(/\r?\n/).find((l) => l.trim() !== "");
  return r.status === 0 && first ? first.trim() : null;
}

const GIT = machineGit();

const TEXTS = {
  "pt-BR": { title: "O JGates não roda o git neste repositório", reason: "O JGates não roda o git no repositório em", fix: "Como resolver: Se não foi você que definiu o core.worktree, remova-o" },
  en: { title: "JGates runs no git on this repository", reason: "JGates runs no git on the repository at", fix: "How to fix: If you did not set core.worktree on purpose, remove it" },
} as const;

for (const language of ["pt-BR", "en"] as const) {
  test(`a repository the git guard refuses is a blocker with its reason and next step (${language})`, async ({ page }) => {
    test.skip(!GIT, "git is not installed");
    const fixture = createFixture();
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
      const git = (...args: string[]) => {
        const r = spawnSync(GIT!, args, { cwd: fixture.dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
        if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
      };
      git("init", "-q");
      git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "fixture");
      const elsewhere = fs.mkdtempSync(path.join(fixture.home, "elsewhere-"));
      git("config", "core.worktree", elsewhere.split(path.sep).join("/"));
      fixture.env.JGATES_GIT = GIT!;
      fs.writeFileSync(path.join(fixture.home, "preferences.json"), JSON.stringify({ schemaVersion: 1, language, theme: "system" }));
      server = await startServer(fixture);
      const base = await openApp(page, server);
      await page.goto(`${base}#/overview`);
      const row = page.locator('[data-prerequisite="git"][data-kind="git-refused"]');
      await expect(row).toBeVisible({ timeout: 60_000 });
      await expect(row).toContainText(TEXTS[language].title);
      await expect(row).toContainText(TEXTS[language].reason);
      await expect(row).toContainText(TEXTS[language].fix);
      await expect(row).toContainText("git config --unset core.worktree");
      await expect(row).not.toContainText("GIT_FOREIGN_WORKTREE");
      await expect(row.getByRole("button")).toHaveCount(0);
    } finally {
      await server?.stop();
      fixture.cleanup();
    }
  });
}
