import { expect, test } from "@playwright/test";
import { createFixture, openApp, startServer } from "./support";

test("History keeps a compare selection across pages and offers to clear empty filters", async ({ page }) => {
  const fixture = createFixture();
  const server = await startServer(fixture);
  try {
    const base = await openApp(page, server);
    const run = (number: number) => ({
      runId: `run-${number}`, startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, number)).toISOString(),
      decision: "failed", durationMs: null, findings: { blocking: 0, total: 0, active: 0 },
      severities: [], categories: [], components: ["root"],
    });
    await page.route((url) => url.pathname === "/api/history", async (route) => {
      const { searchParams } = new URL(route.request().url());
      const offset = Number(searchParams.get("offset"));
      const matches = searchParams.get("result") !== "passed";
      const rows = offset === 0 ? Array.from({ length: 50 }, (_, i) => run(50 - i)) : [run(0)];
      await route.fulfill({ json: {
        runs: matches ? rows : [],
        page: { offset, limit: 50, total: matches ? 51 : 0, unfilteredTotal: 51 },
        filters: { severities: [], categories: [], components: ["root"] },
      } });
    });
    const findings = Array.from({ length: 101 }, (_, i) => ({ fingerprint: String(i), ruleId: `rule-${i}`, tool: "ruff", message: `Finding ${i}`, severity: "high", path: "module.py", line: i + 1, blocking: true }));
    await page.route((url) => url.pathname === "/api/history/compare", async (route) => {
      const { searchParams } = new URL(route.request().url());
      expect(searchParams.get("base")).toBe("run-0");
      expect(searchParams.get("head")).toBe("run-50");
      await route.fulfill({ json: searchParams.has("group")
        ? { items: findings.slice(Number(searchParams.get("offset"))), page: { total: findings.length } }
        : {
          base: "run-0", head: "run-50", warnings: [], comparable: true,
          counts: { new: findings.length, kept: 0, resolved: 0 }, new: findings.slice(0, 100), kept: [], resolved: [],
        } });
    });
    await page.goto(`${base}#/validations`);
    await page.locator('tr[data-run="run-50"] input').check();
    await page.getByRole("button", { name: "Próxima página" }).click();
    await page.locator('tr[data-run="run-0"] input').check();
    await page.getByRole("button", { name: "Comparar as duas escolhidas" }).click();
    const list = page.locator('[data-compare="new"]');
    await expect(list.getByRole("listitem")).toHaveCount(100);
    await list.getByRole("button", { name: "Mostrar mais achados" }).click();
    await expect(list.getByRole("listitem")).toHaveCount(101);
    await page.getByRole("button", { name: "Aprovadas" }).click();
    await expect(page.getByText("Nenhuma validação corresponde aos filtros.")).toBeVisible();
    await page.getByRole("button", { name: "Limpar filtros" }).click();
    await expect(page.locator('tr[data-run="run-50"] input')).toBeChecked();
  } finally {
    await server.stop();
    fixture.cleanup();
  }
});
