import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { createFixture, openApp, reloadPage, startServer } from "./support";

const labels = {
  en: {
    question: "What does the ASVS coverage map tell me?",
    map: "Open the ASVS coverage map",
    guide: "The ASVS coverage guide, in the repository:",
    heading: "ASVS coverage map",
  },
  "pt-BR": {
    question: "O que o mapa de cobertura ASVS me diz?",
    map: "Abrir o mapa de cobertura ASVS",
    guide: "O guia de cobertura ASVS, no repositório:",
    heading: "Mapa de cobertura ASVS",
  },
};

for (const [language, text] of Object.entries(labels)) {
  test(`Help opens the ASVS map and names the ${language} guide by its file`, async ({ page }) => {
    const fixture = createFixture();
    try {
      fs.writeFileSync(path.join(fixture.home, "preferences.json"), JSON.stringify({ schemaVersion: 1, language }));
      const server = await startServer(fixture);
      try {
        const base = await openApp(page, server);
        await page.goto(`${base}#/help`);
        await reloadPage(page);
        const answer = page.locator("details").filter({ hasText: text.question });
        await answer.locator("summary").click();
        // The guide is named by its file in the repository: the interface links to no address outside this computer.
        const guide = answer.getByTestId("help-asvs-guide");
        await expect(guide).toContainText(text.guide);
        await expect(guide.locator("code")).toHaveText(`docs/jgates/asvs-coverage.${language}.md`);
        await expect(answer.locator('a[href^="http"]')).toHaveCount(0);

        await answer.getByRole("link", { name: text.map, exact: true }).click();
        await expect(page).toHaveURL(/#\/validations\/coverage\/asvs$/);
        await expect(page.getByRole("heading", { level: 1, name: text.heading })).toBeVisible();
      } finally {
        await server.stop();
      }
    } finally {
      fixture.cleanup();
    }
  });
}
