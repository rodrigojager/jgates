import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { createFixture, openApp, pageGet, startServer } from "./support";
import type { AsvsMap } from "../../ui/src/screens/coverage-asvs";

test("a restored chapter or section exception can be removed at its heading", async ({ page }) => {
  const fixture = createFixture();
  const server = await startServer(fixture);
  try {
    const base = await openApp(page, server);
    const map = await pageGet<AsvsMap>(page, "/api/coverage/asvs");
    const chapter = map.chapters[0]!.id;
    const section = map.chapters[1]!.sections[0]!.id;
    const file = path.join(fixture.dir, ".jgates", "asvs.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const decision = (id: string) => ({ id, recorded: "2026-11-13", reason: `Stored reason for ${id}` });
    fs.writeFileSync(file, JSON.stringify({ version: map.asvsVersion, level: map.level, notApplicable: [decision(chapter), decision(section)] }));

    await page.goto(`${base}#/validations/coverage/asvs`);
    for (const id of [chapter, section]) {
      await expect(page.getByText(`Stored reason for ${id}`, { exact: false }).first()).toBeVisible();
      await page.getByTestId(`asvs-applicable-${id}`).click();
      await expect(page.getByTestId(`asvs-na-${id}`)).toBeEnabled();
    }
    expect(JSON.parse(fs.readFileSync(file, "utf8")).notApplicable).toEqual([]);
  } finally {
    await server.stop();
    fixture.cleanup();
  }
});

test("the exception dialog waits for the reviewed text and cannot discard a write in flight", async ({ page }) => {
  const fixture = createFixture();
  const server = await startServer(fixture);
  let releaseWrite!: () => void;
  const pendingWrite = new Promise<void>((resolve) => { releaseWrite = resolve; });
  try {
    const base = await openApp(page, server);
    const map = await pageGet<AsvsMap>(page, "/api/coverage/asvs");
    let write: { reason: string; expectedRevision: string; reviewHash: string } | undefined;
    await page.route((url) => url.pathname === "/api/coverage/asvs/decisions", async (route) => {
      const body = route.request().postDataJSON();
      if (!body.preview) {
        write = body;
        await pendingWrite;
      }
      await route.continue();
    });
    await page.goto(`${base}#/validations/coverage/asvs`);
    await page.getByTestId(`asvs-na-${map.chapters[0]!.id}`).click();
    const reason = page.getByTestId("asvs-na-reason");
    const save = page.getByTestId("asvs-na-save");
    await reason.fill("First reviewed reason");
    await expect(page.getByTestId("asvs-na-diff")).toContainText("First reviewed reason");
    await expect(save).toBeEnabled();
    await reason.fill("Reason that will be stored");
    await expect(save).toBeDisabled();
    await expect(page.getByTestId("asvs-na-diff")).toContainText("Reason that will be stored");
    await save.click();
    await expect(page.getByTestId("asvs-na-cancel")).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("asvs-na-dialog")).toBeVisible();
    await expect(page.getByTestId("asvs-na-discard")).toHaveCount(0);
    await expect.poll(() => write?.reason).toBe("Reason that will be stored");
    expect(write?.expectedRevision).toBe(map.decisions.revision);
    expect(write?.reviewHash).toMatch(/^[a-f0-9]{64}$/);
    releaseWrite();
    await expect(page.getByTestId("asvs-undo")).toBeVisible();
  } finally {
    releaseWrite();
    await server.stop();
    fixture.cleanup();
  }
});

test("saving an ASVS preview refuses a decision file changed on disk", async ({ page }) => {
  const fixture = createFixture();
  const server = await startServer(fixture);
  try {
    const base = await openApp(page, server);
    const map = await pageGet<AsvsMap>(page, "/api/coverage/asvs");
    await page.goto(`${base}#/validations/coverage/asvs`);
    await page.getByTestId(`asvs-na-${map.chapters[0]!.id}`).click();
    await page.getByTestId("asvs-na-reason").fill("Reason reviewed before the external edit");
    const save = page.getByTestId("asvs-na-save");
    await expect(save).toBeEnabled();

    const file = path.join(fixture.dir, ".jgates", "asvs.json");
    const external = JSON.stringify({ version: map.asvsVersion, level: map.level, notApplicable: [] });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, external);
    const response = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/coverage/asvs/decisions" && r.status() === 409);
    await save.click();
    await response;
    await expect(page.getByTestId("asvs-na-dialog")).toBeVisible();
    expect(fs.readFileSync(file, "utf8")).toBe(external);
  } finally {
    await server.stop();
    fixture.cleanup();
  }
});
