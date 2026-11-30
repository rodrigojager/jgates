import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { createFixture, openApp, startServer, type UiServer } from "./support";

for (const { key, field, value, fieldPath } of [
  { key: "security.block-from", field: "severity", value: "warning", fieldPath: 'rules["security.block-from"].severity' },
  { key: "tool:file-size", field: "enabled", value: false, fieldPath: "rules.tool:file-size.enabled" },
]) {
  test(`B-31d: the policy form presents ${key} ${field} as applied`, async ({ page }) => {
    const fixture = createFixture();
    let server: UiServer | null = null;
    try {
      fs.writeFileSync(path.join(fixture.dir, ".jgates", "policy.yml"), JSON.stringify({
        schemaVersion: 1,
        rules: { [key]: { [field]: value } },
      }));
      server = await startServer(fixture);
      const base = await openApp(page, server);
      await page.goto(`${base}#/policy`);
      const row = page.getByTestId("policy-rules").locator(`[data-field='${fieldPath}']`);
      await expect(row).toBeVisible();
      await expect(row.locator("select, input, [role=switch]").first()).toBeEnabled();
      await expect(row.locator("[data-control-unavailable]")).toHaveCount(0);
    } finally {
      await server?.stop();
      fixture.cleanup();
    }
  });
}
