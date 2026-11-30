import { expect, test } from "@playwright/test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createFixture, MAIN, startServer } from "./support";

test("126: QA-25 missing workspace row points to Storage and shows the command for its identity", async ({ page }) => {
  const fixture = createFixture();
  try {
    const original = path.join(fixture.dir, "before-move");
    fs.mkdirSync(original);
    const registered = spawnSync(process.execPath, [MAIN, "workspaces", "add", original, "--json"], {
      env: fixture.env, encoding: "utf8",
    });
    expect(registered.status, registered.stderr).toBe(0);
    const id: string = JSON.parse(registered.stdout).workspace.id;
    fs.renameSync(original, path.join(fixture.dir, "after-move"));

    const server = await startServer(fixture);
    try {
      await page.goto(server.bootstrapUrl);
      await page.getByRole("button", { name: /Selecionar workspace/ }).click();
      const dialog = page.getByRole("dialog", { name: "Selecionar workspace" });
      const missing = dialog.locator(`[data-workspace="${id}"]`);
      const current = dialog.locator(`[data-workspace="${server.info.workspace.id}"]`);
      await expect(missing).toContainText("Pasta não encontrada");
      await expect(missing.getByRole("button", { name: "Abrir before-move" })).toBeDisabled();
      await expect(current.getByText("Pasta não encontrada")).toHaveCount(0);
      await expect(current.getByText(/jgates workspaces relink/)).toHaveCount(0);
      await expect(missing.getByRole("link")).toHaveAttribute("href", "#/preferences/storage");
      await expect(missing).toContainText(`jgates workspaces relink ${id} --cwd <new folder>`);
    } finally {
      await server.stop();
    }
  } finally {
    fixture.cleanup();
  }
});
