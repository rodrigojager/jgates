import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { createFixture, openApp, startServer } from "./support";

const workspace = {
  id: "ws_2222222222222222", name: "Moved project", path: "/former/project", exists: false,
  current: false, runs: 0, marked: 0, reviews: 1, markedReviews: 1, bytes: 512, engine: { bytes: 0, volumes: [] },
};

async function openStorage(page: Page, locale: "en" | "pt-BR", engine: "ready" | "unavailable") {
  const fixture = createFixture();
  fixture.env.JGATES_CONTAINER_RUNTIME = path.join(fixture.dir, "no-container-engine");
  fs.writeFileSync(path.join(fixture.home, "preferences.json"), JSON.stringify({ schemaVersion: 1, theme: "system", language: locale }));
  const server = await startServer(fixture);
  const dispose = async () => {
    await server.stop();
    fixture.cleanup();
  };
  try {
    await page.addInitScript((language) => localStorage.setItem("jgates.language", language), locale);
    await page.route((url) => url.pathname === "/api/storage", (route) => route.fulfill({ json: {
      home: fixture.home, totalBytes: 1024, workspaces: [workspace],
      categories: {
        engine: { state: engine }, tools: [{ version: "1.0.0", bytes: 130, images: [{ name: "jgates-tools:1.0.0", pinned: false }] }],
        extensions: { bytes: 0 }, data: { bytes: 0 }, toolchains: { bytes: 0 }, caches: { bytes: 0 },
      },
      retention: { maxAgeDays: 7, maxWorkspaceBytes: 1024, maxTotalBytes: 2048, fromEnvironment: ["JGATES_RETENTION_DAYS"], wouldRemoveRuns: 1, wouldFreeBytes: 512 },
      images: { available: true, items: [] },
    } }));
    await openApp(page, server);
    await page.evaluate(() => { window.location.hash = "#/preferences/storage"; });
    return dispose;
  } catch (error) {
    await dispose();
    throw error;
  }
}

const cleanupItem = (resource: string, name: string, sizeBytes = 0) => ({
  key: `${resource}:${name}`, resource, name, sizeBytes, action: "remove", why: "scope", inUse: null,
});

test("tools and zero-volume workspace rows open scoped cleanup previews", async ({ page }) => {
  const dispose = await openStorage(page, "en", "ready");
  try {
    const requests: unknown[] = [];
    await page.route((url) => url.pathname === "/api/storage/cleanup", (route) => {
      const body = route.request().postDataJSON();
      requests.push(body);
      const item = body.scope?.workspace ? cleanupItem("container", "exited-job") : cleanupItem("image", "jgates-tools:1.0.0", 30);
      return route.fulfill({ json: { engine: { state: "ready" }, items: [item], totals: { remove: 1, skipped: 0, removeBytes: item.sizeBytes } } });
    });
    await page.locator('tr[data-category="tools-1.0.0"]').getByRole("button", { name: /^Remove / }).click();
    await expect(page.getByRole("dialog")).toContainText("Remove tools version 1.0.0");
    await expect(page.getByTestId("cleanup-list")).toContainText("jgates-tools:1.0.0");
    await page.keyboard.press("Escape");
    await page.getByRole("row", { name: /Moved project/ }).getByRole("button", { name: /^Clean / }).click();
    await expect(page.getByTestId("cleanup-list")).toContainText("exited-job");
    expect(requests).toEqual([
      { mode: "clean", dryRun: true, scope: { toolsVersion: "1.0.0" } },
      { mode: "clean", dryRun: true, scope: { workspace: workspace.id } },
    ]);
  } finally {
    await dispose();
  }
});

test("offline retention keeps cleanup available and uninstall displays both final removal flags", async ({ page }) => {
  const dispose = await openStorage(page, "en", "unavailable");
  try {
    const requests: unknown[] = [];
    const run = { ...cleanupItem("run", "run_expired", 512), identity: "a".repeat(64) };
    const applied = { removed: 1, freedBytes: 512, homeRemoved: false, keyStoreRemoved: false, lines: [{ resource: "run", id: "run_expired", outcome: "removed" }] };
    await page.route((url) => url.pathname === "/api/storage/cleanup", (route) => {
      const body = route.request().postDataJSON();
      requests.push(body);
      const preview = { engine: { state: "unavailable" }, items: [run], totals: { remove: 1, skipped: 0, removeBytes: 512 } };
      if (body.mode === "uninstall") {
        return route.fulfill({ json: { ...preview, home: { path: "/data", sizeBytes: 512, removable: true }, keyStore: { path: "/keys", exists: true },
          ...(body.dryRun ? {} : { applied }),
        } });
      }
      return route.fulfill({ json: { ...preview, ...(body.dryRun ? {} : { applied }) } });
    });
    await expect(page.getByText(/Storage shows the current retention limits/)).toBeVisible();
    await expect(page.getByText("The active environment overrides are JGATES_RETENTION_DAYS.")).toBeVisible();
    await page.getByTestId("retention-clean").click();
    await expect(page.getByTestId("cleanup-list")).toContainText("run_expired");
    await page.getByTestId("cleanup-confirm").click();
    await expect(page.getByTestId("cleanup-result")).toContainText("1 item removed");
    await expect(page.getByTestId("cleanup-result").getByRole("listitem")).toHaveText(/Removed\s+run_expired/);
    expect(requests).toEqual([
      { mode: "clean", scope: { runs: true }, dryRun: true },
      { mode: "clean", scope: { runs: true }, dryRun: false, items: [run.key], runIdentities: { [run.key]: run.identity }, confirm: "clean" },
    ]);
    await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).last().click();
    await page.getByTestId("uninstall-open").click();
    await page.getByRole("checkbox", { name: "Also remove the saved API keys" }).check();
    await page.getByTestId("uninstall-word").fill("uninstall");
    await page.getByTestId("cleanup-confirm").click();
    const result = page.getByTestId("cleanup-result");
    await expect(result).toContainText("Data folder removal is incomplete.");
    await expect(result).toContainText("Saved API key removal is incomplete.");
    await expect(result).toContainText("preview what remains");
  } finally {
    await dispose();
  }
});

for (const locale of ["en", "pt-BR"] as const) {
  test(`workspace state and relink example use the active language (${locale})`, async ({ page }) => {
    const dispose = await openStorage(page, locale, "unavailable");
    try {
      await expect(page.getByRole("columnheader", { name: locale === "en" ? "State" : "Estado", exact: true })).toBeVisible();
      await page.getByRole("button", { name: locale === "en" ? "Relink to another path" : "Religar a outro caminho" }).click();
      await expect(page.getByPlaceholder(locale === "en" ? "/path/to/new/project" : "/caminho/novo/do/projeto")).toBeVisible();
    } finally {
      await dispose();
    }
  });
}

test("workspace deletion shows the review and its mark before sending the preview revision", async ({ page }) => {
  const dispose = await openStorage(page, "en", "unavailable");
  try {
    const revision = "a".repeat(64);
    const folders = ["/data/workspaces/current", "/data/workspaces/former"];
    const preview = {
      ...workspace, folders, revision, inUse: false, qualityRuns: [],
      aiReviews: [{ id: "review_saved", workspaceId: workspace.id, marked: true }],
    };
    const requests: unknown[] = [];
    await page.route((url) => url.pathname === "/api/storage/delete-artifacts", (route) => {
      const body = route.request().postDataJSON();
      requests.push(body);
      return route.fulfill({ json: body.dryRun ? { preview } : {
        preview, removedFolders: [folders[0]], freedBytes: 512, skipped: [{ path: folders[1], reason: "busy" }],
      } });
    });
    await page.getByRole("button", { name: /^Delete artifacts / }).click();
    await expect(page.getByTestId("delete-preview")).toContainText("0 runs from validation and 1 AI review");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("1 entry marked as a baseline or preserved");
    await expect(dialog.getByRole("list", { name: "AI reviews to delete" })).toContainText("review_saved");
    await expect(dialog).toContainText("saved AI review queues");
    await expect(dialog).toContainText(folders[1]);
    await dialog.getByRole("button", { name: "Delete permanently" }).click();
    const result = dialog.getByTestId("delete-result");
    await expect(result.getByRole("listitem").filter({ hasText: folders[0] })).toContainText("Removed");
    await expect(result.getByRole("listitem").filter({ hasText: folders[1] })).toContainText("Removal failed");
    await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
    await expect(dialog).toBeHidden();
    expect(requests).toEqual([
      { id: workspace.id, dryRun: true },
      { id: workspace.id, dryRun: false, confirm: workspace.id, revision },
    ]);
  } finally {
    await dispose();
  }
});
