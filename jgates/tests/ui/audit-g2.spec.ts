import { expect, test } from "@playwright/test";
import { createFixture, startServer, type UiServer } from "./support";

test("QA-37: the unset time limit displays the inherited 1800-second default", async ({ page }) => {
  const fixture = createFixture();
  let server: UiServer | undefined;
  try {
    server = await startServer(fixture);
    await page.goto(server.bootstrapUrl);
    await page.getByRole("navigation", { name: "Navegação principal" })
      .getByRole("link", { name: "Regras e configuração", exact: true }).click();
    await page.getByTestId("config-hub-execution").click();
    await expect(page.getByRole("heading", { name: "Execução", exact: true, level: 1 })).toBeVisible();

    const timeout = page.getByRole("combobox", { name: "Limite de tempo de cada verificação", exact: true });
    await expect(timeout).toBeVisible();
    const selected = timeout.locator("option:checked");
    await expect(selected).toContainText(/padrão/i);
    await expect(selected).toContainText(/1[.\s]?800 segundos/);
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
});
