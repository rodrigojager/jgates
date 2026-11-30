import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { createFixture, openApp, REPO, startServer } from "./support";

const FAKE_ENGINE = path.join(REPO, "jgates", "tests", "docker", "fake-docker.cjs");
const FREE_VOLUME = "f7-free-volume";
const SECOND_VOLUME = "f7-second-volume";
const OUTSIDE_VOLUME = "f7-unmanaged-volume";

for (const keepInUse of [false, true]) {
  test(`137 / QA-28: workspace usage refreshes after ${keepInUse ? "cleanup with an in-use volume" : "successful volume cleanup"}`, async ({ page }) => {
    const fixture = createFixture();
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
      const engine = path.join(fixture.home, "audit-f7-engine");
      fs.mkdirSync(engine);
      const runtime = path.join(engine, "docker.cjs");
      fs.writeFileSync(runtime, [
        `process.env.FAKE_DOCKER_STATE = ${JSON.stringify(engine)};`,
        // Both volumes are eligible in the preview. Only the engine sees the second volume become busy at removal.
        `if (${keepInUse} && process.argv.slice(2).join(" ") === "volume rm ${SECOND_VOLUME}") {`,
        '  process.stderr.write("Error response from daemon: volume is in use\\n");',
        "  process.exit(1);",
        "}",
        `require(${JSON.stringify(FAKE_ENGINE)});`,
      ].join("\n"));
      fixture.env.JGATES_IMAGE_JSON = "";
      fixture.env.JGATES_CONTAINER_RUNTIME = runtime;
      fixture.env.JGATES_TOOLS_IMAGE = "jgates-tools:dev";
      fs.writeFileSync(path.join(fixture.home, "preferences.json"), JSON.stringify({ schemaVersion: 1, theme: "system", language: "en" }));

      server = await startServer(fixture);
      const workspace = server.info.workspace.id as string;
      const labels = {
        "org.jgates.managed": "true",
        "org.jgates.kind": "workspace",
        "org.jgates.workspace": workspace,
      };
      const objectsFile = path.join(engine, "objects.json");
      fs.writeFileSync(objectsFile, JSON.stringify({
        images: [], containers: [], networks: [],
        volumes: [
          { name: FREE_VOLUME, labels, sizeBytes: 2000 },
          { name: SECOND_VOLUME, labels, sizeBytes: 3000 },
          { name: OUTSIDE_VOLUME, labels: {}, sizeBytes: 7000 },
        ],
      }));
      await openApp(page, server);
      await page.evaluate(() => { window.location.hash = "#/preferences/storage"; });

      const table = page.getByRole("table", { name: "Workspaces" });
      const row = table.locator(`tr[data-workspace="${workspace}"]`);
      const usage = row.locator('td[data-label="Engine volumes"]');
      await expect(usage).toHaveText("5 KB");
      await row.getByRole("button", { name: /^Clean\b/ }).click();
      const dialog = page.getByRole("dialog");
      const preview = dialog.getByTestId("cleanup-list");
      await expect(preview.getByRole("listitem")).toHaveCount(2);
      await expect(preview).toContainText(FREE_VOLUME);
      await expect(preview).toContainText(SECOND_VOLUME);
      await expect(preview).not.toContainText(OUTSIDE_VOLUME);
      await dialog.getByTestId("cleanup-confirm").click();
      const receipt = dialog.getByTestId("cleanup-result");
      await expect(receipt).toContainText(keepInUse ? "1 item removed, 2 KB freed." : "2 items removed, 5 KB freed.");
      await expect(receipt.getByRole("listitem").filter({ hasText: SECOND_VOLUME })).toContainText(keepInUse ? "In use" : "Removed");
      const { volumes } = JSON.parse(fs.readFileSync(objectsFile, "utf8")) as { volumes: Array<{ name: string }> };
      expect(volumes.map(({ name }) => name)).toEqual(keepInUse ? [SECOND_VOLUME, OUTSIDE_VOLUME] : [OUTSIDE_VOLUME]);

      // Hold the real reload response so the busy state is observable without relying on engine speed.
      let releaseReload!: () => void;
      const holdReload = new Promise<void>((resolve) => { releaseReload = resolve; });
      const storageUrl = (url: URL) => url.pathname === "/api/storage";
      await page.route(storageUrl, async (route) => {
        await holdReload;
        await route.continue();
      }, { times: 1 });
      try {
        const requested = page.waitForRequest((request) => request.method() === "GET" && storageUrl(new URL(request.url())));
        await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
        const request = await requested;
        expect.soft(new URL(request.url()).searchParams.get("fresh")).toBe("1");
        await expect.soft(table).toHaveAttribute("aria-busy", "true", { timeout: 1500 });
      } finally {
        releaseReload();
      }
      await expect(dialog).toBeHidden();
      await expect(usage).toHaveText(keepInUse ? "3 KB" : "-");
      await expect(table).not.toHaveAttribute("aria-busy", "true");
    } finally {
      try {
        await server?.stop();
      } finally {
        fixture.cleanup();
      }
    }
  });
}
