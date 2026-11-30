import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createFixture, MAIN, openApp, reloadPage, startServer } from "./support";

const DIRTY = { runId: "run_20261127T224833Z_b4000001", commit: "cfe1b8440fb0" + "1".repeat(28), dirty: true };
const CLEAN = { runId: "run_20261127T224922Z_b4000002", commit: "8de07842a6b1" + "2".repeat(28), dirty: false };
const LOCAL_CHANGES = /local changes/i;
const WITHHELD = `The tree had local changes (3 files): the result applies to that state and does not approve the clean commit ${DIRTY.commit}.`;

async function withSavedRun(page: Page, record: typeof DIRTY, check: (base: string) => Promise<void>) {
  const fixture = createFixture();
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    const { workspaceId } = await import(pathToFileURL(path.resolve(path.dirname(MAIN), "../core/ids/index.js")).href);
    const workspace = { id: workspaceId(fixture.dir), path: fixture.dir, name: path.basename(fixture.dir) };
    const runDir = path.join(fixture.home, "workspaces", workspace.id, "runs", record.runId);
    const changes = { tracked: [], untracked: record.dirty ? [".jgates/policy.yml", ".jgates/profiles.yml", ".jgates/tools.yml"] : [], truncated: false };
    const startedAt = "2026-11-27T22:48:33.000Z";
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, "result.json"), JSON.stringify({
      schemaVersion: 1, runId: record.runId, workspace, runDir, tool: "jgates", version: "test", startedAt, finishedAt: startedAt,
      decision: "passed", complete: true, reduced: false, exitCode: 0,
      selection: { profile: "builtin:essential-quality", scope: "full", adapter: "dotnet-test", options: {}, overrides: [] },
      requirements: [], unsatisfied: [], stages: [], findings: [], disabled: [], blockingViolations: 0,
      workspaceChanges: { checked: true, added: [], modified: [], removed: [] },
      artifacts: { result: "result.json", logs: [], outputs: [] },
      provenance: { sourceCommit: record.commit },
      analyzed: {
        target: "working-tree", path: fixture.dir, dirty: record.dirty,
        git: { available: true, repository: true, head: record.commit, branch: "main", base: null, changes },
        snapshot: { kind: "in-place", commit: record.commit, notMaterialized: [] },
        approval: {
          commit: record.commit, approved: !record.dirty,
          code: record.dirty ? "DIRTY_WORKING_TREE" : "COMMIT_APPROVED",
          message: record.dirty ? WITHHELD : `The result applies to commit ${record.commit}.`,
        },
      },
    }));
    fs.writeFileSync(path.join(fixture.home, "preferences.json"), JSON.stringify({ schemaVersion: 1, theme: "system", language: "en" }));
    server = await startServer(fixture);
    await check(await openApp(page, server));
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

function historyRow(page: Page, runId: string) {
  return page.locator(`tr[data-run="${runId}"]`);
}

function commitSummary(page: Page) {
  return page.locator("dl.kv").filter({ has: page.getByText("Analyzed commit", { exact: true }) });
}

test("QA-41: result and history show local changes", async ({ page }) => {
  await withSavedRun(page, DIRTY, async (base) => {
    await page.goto(`${base}#/validations`);
    const row = historyRow(page, DIRTY.runId);
    await expect(row.getByTestId("history-decision")).toHaveText("Approved");
    await expect(row.getByText(DIRTY.commit.slice(0, 7), { exact: true })).toBeVisible();
    // Check both screens even when the baseline lacks the qualifier in History.
    await expect.soft(row.getByText(LOCAL_CHANGES)).toBeVisible();
    await row.getByRole("link", { name: /open/i }).click();
    await expect(page.getByTestId("result-banner-title")).toHaveText("Approved");
    await reloadPage(page);
    await expect(page.getByTestId("result-banner-title")).toHaveText("Approved");
    const summary = commitSummary(page);
    await expect(summary.getByText(DIRTY.commit.slice(0, 12), { exact: true })).toBeVisible();
    await expect(summary).toContainText(WITHHELD);
  });
});

test("QA-41: clean run shows no local-changes qualifier", async ({ page }) => {
  await withSavedRun(page, CLEAN, async (base) => {
    await page.goto(`${base}#/validations`);
    const row = historyRow(page, CLEAN.runId);
    await expect(row.getByTestId("history-decision")).toHaveText("Approved");
    await expect(row.getByText(CLEAN.commit.slice(0, 7), { exact: true })).toBeVisible();
    await expect(row.getByText(LOCAL_CHANGES)).toHaveCount(0);
    await row.getByRole("link", { name: /open/i }).click();
    await expect(page.getByTestId("result-banner-title")).toHaveText("Approved");
    const summary = commitSummary(page);
    await expect(summary.getByText(CLEAN.commit.slice(0, 12), { exact: true })).toBeVisible();
    await expect(summary).not.toContainText(LOCAL_CHANGES);
  });
});
