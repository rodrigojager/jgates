import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { openApp, startServer, wizardFixture } from "./support";

for (const action of ["Try again", "Continue"] as const) {
  test(`a dependency queue lost to a restart can be requeued with ${action}`, async ({ page }) => {
    const fixture = wizardFixture("en");
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
      server = await startServer(fixture);
      const workspace = path.join(fixture.home, "workspaces", server.info.workspace.id);
      fs.mkdirSync(workspace, { recursive: true });
      fs.writeFileSync(path.join(workspace, "setup.json"), JSON.stringify({
        schemaVersion: 1,
        step: "dependencies",
        done: ["docker", "tools", "project", "profile"],
        dependencies: "queued",
        jobs: { pull: "job_missing" },
      }));
      const base = await openApp(page, server);
      await page.goto(`${base}#/setup`);
      await expect(page.getByTestId("wizard-deps-status")).toHaveAttribute("data-state", "retry");
      await expect(page.getByText("Dependency preparation was interrupted. Try again to resume.")).toBeVisible();
      const endpoint = action === "Continue" ? "/api/setup/advance" : "/api/setup/dependencies";
      const posted = page.waitForResponse((response) => response.url().includes(endpoint) && response.request().method() === "POST");
      await page.getByRole("button", { name: action, exact: true }).click();
      const response = await posted;
      expect(response.ok()).toBe(true);
      const { setup } = await response.json();
      expect(setup.dependencies).toBe("queued");
      expect(setup.jobs.pull.id).toMatch(/^job_[a-f0-9]+$/);
      expect(setup.jobs.pull.id).not.toBe("job_missing");
    } finally {
      await server?.stop();
      fixture.cleanup();
    }
  });
}
