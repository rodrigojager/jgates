import { expect, test } from "@playwright/test";
import { createFixture, openApp, startServer } from "./support";

test("an image build started elsewhere restores Rebuild when it finishes", async ({ page }) => {
  const fixture = createFixture();
  const server = await startServer(fixture);
  try {
    const base = await openApp(page, server);
    let building = true;
    await page.route((url) => url.pathname === "/api/extension", (route) => route.fulfill({ json: {
      file: ".jgates/image/Dockerfile", exists: true, dockerfile: { bytes: 12, text: "FROM scratch", truncated: false },
      state: building ? { status: "outdated", cause: "never-built", tag: null } : { status: "ready", cause: null, tag: "jgates:test" },
      building,
    } }));
    await page.goto(`${base}#/config/image`);
    await expect(page.getByRole("button", { name: "Reconstruindo…" })).toBeDisabled();
    building = false;
    await expect(page.getByTestId("img-state")).toHaveAttribute("data-status", "ready");
    await expect(page.getByRole("button", { name: "Reconstruir", exact: true })).toBeEnabled();
  } finally {
    await server.stop();
    fixture.cleanup();
  }
});
