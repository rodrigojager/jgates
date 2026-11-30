import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { createFixture, openApp, startServer } from "./support";

const variants = [
  { state: "outdated", imageLabel: "Reconstruir a imagem própria" },
  { state: "present", imageLabel: "Ver a imagem própria" },
  { state: "none", imageLabel: null },
] as const;

for (const { state, imageLabel } of variants) {
  test("C-061: the own-image card offers the appropriate actions when " + state, async ({ page }) => {
    const fixture = createFixture();
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
      fs.writeFileSync(path.join(fixture.home, "preferences.json"), JSON.stringify({
        schemaVersion: 1, theme: "system", language: "pt-BR",
      }));
      await page.route("**/api/environment/state*", async (route) => {
        const response = await route.fetch();
        const stateResponse = await response.json();
        stateResponse.sections.extension = { state, images: [], reasons: [] };
        await route.fulfill({ response, json: stateResponse });
      });
      server = await startServer(fixture);
      const base = await openApp(page, server);
      await page.goto(base + "#/environment");

      const card = page.locator('[data-section="extension"]');
      await expect(card).toBeVisible();
      const tools = card.locator('a[href="#/tools"]');
      await expect(tools).toBeVisible();
      const image = card.getByTestId("env-extension-image");
      if (imageLabel === null) {
        await expect(image).toHaveCount(0);
        await expect(tools).toHaveText("Adicionar ferramenta própria");
      } else {
        await expect(image).toHaveText(imageLabel);
        await expect(image).toHaveAttribute("href", "#/config/image");
        if (state === "outdated") {
          await image.click();
          await expect(page).toHaveURL(/#\/config\/image$/);
        }
      }
    } finally {
      await server?.stop();
      fixture.cleanup();
    }
  });
}
