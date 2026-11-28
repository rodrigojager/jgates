import { expect, test, type Locator, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { createFixture, openApp, startServer, type Fixture, type UiServer } from "./support";

// Tools area, "save only what was reviewed" (G-020, R-01). The own-tool dialog saves the request of the diff on screen
// with the file revisions of that diff: a file that moves after the review refuses the save and asks for a new review,
// a tool saved before stays intact until its replacement is saved, and a rename after a save removes the old entry in
// the same reviewed write. The file editor refuses a save when the file moved while its diff was open, and the list of
// pending drafts refuses to save a draft that was typed again after its diff was shown.

const EDITOR = ".editor-host .cm-content";

function build(): Fixture {
  const fixture = createFixture();
  fs.writeFileSync(path.join(fixture.home, "preferences.json"), `${JSON.stringify({ schemaVersion: 1, theme: "system", language: "en" }, null, 2)}\n`, { mode: 0o600 });
  return fixture;
}

async function withApp(page: Page, fixture: Fixture, body: (base: string) => Promise<void>) {
  let server: UiServer | null = null;
  try {
    server = await startServer(fixture);
    await body(await openApp(page, server));
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

const toolsFile = (fixture: Fixture): string => path.join(fixture.dir, ".jgates", "tools.yml");
const toolIds = (fixture: Fixture): string[] => Object.keys((parseYaml(fs.readFileSync(toolsFile(fixture), "utf8")) as { tools: Record<string, unknown> }).tools).sort();

/** Steps 1 to 4 of the own-tool dialog for a tool that runs in a ready image; ends on the review. */
async function fillOwnTool(own: Locator, command: string): Promise<void> {
  await own.getByRole("radio", { name: "A ready image already exists" }).check();
  await own.getByLabel("Image", { exact: true }).fill("ghcr.io/acme/scanner:2.1");
  await own.getByTestId("ctl-next").click();
  await own.getByTestId("ctl-command").fill(command);
  await expect(own.getByTestId("ctl-id")).toHaveValue(command);
  await own.getByTestId("ctl-next").click();
  await own.getByTestId("ctl-next").click();
  await own.locator('input[data-capability="sast"]').check();
  await own.getByTestId("ctl-next").click();
  await expect(own).toHaveAttribute("data-step", "review");
}

test("own tool: a file that changed after the review refuses the save; reviewing again saves over the file as it is", async ({ page }) => {
  const fixture = build();
  await withApp(page, fixture, async (base) => {
    await page.goto(`${base}#/tools?custom=1`);
    const own = page.getByTestId("custom-tool-dialog");
    await fillOwnTool(own, "acme-lint");
    const diff = own.locator('[data-testid="ctl-diff"][data-file=".jgates/tools.yml"]');
    await expect(diff.locator(".diff-line.add", { hasText: "acme-lint:" })).toHaveCount(1);
    await expect(own.getByTestId("ctl-save")).toBeEnabled();

    // Someone else writes tools.yml while the diff is on screen.
    fs.appendFileSync(toolsFile(fixture), "  theirs:\n    adapter: ruff\n");
    await own.getByTestId("ctl-save").click();
    await expect(own.getByTestId("ctl-error")).toContainText("changed on disk after the changes were shown");
    await expect(own).toHaveAttribute("data-step", "review");
    await expect(own.getByTestId("ctl-save")).toBeDisabled();
    await expect(own.getByTestId("ctl-diff")).toHaveCount(0);
    expect(toolIds(fixture), "nothing was written over the change made outside").toEqual(["ruff", "theirs"]);

    // A new review is built over the file as it is now, and that one can be saved.
    await own.getByTestId("ctl-review-again").click();
    await expect(diff.locator(".diff-line.add", { hasText: "acme-lint:" })).toHaveCount(1);
    await expect(own.getByTestId("ctl-error")).toHaveCount(0);
    await own.getByTestId("ctl-save").click();
    await expect(own.getByTestId("ctl-saved")).toContainText("acme-lint was saved");
    expect(toolIds(fixture)).toEqual(["acme-lint", "ruff", "theirs"]);
  });
});

test("own tool: after a save, reviewing a change keeps the saved tool; a rename removes the old entry in the reviewed write", async ({ page }) => {
  const fixture = build();
  await withApp(page, fixture, async (base) => {
    await page.goto(`${base}#/tools?custom=1`);
    const own = page.getByTestId("custom-tool-dialog");
    await fillOwnTool(own, "acme-lint");
    await own.getByTestId("ctl-save").click();
    await expect(own.getByTestId("ctl-saved")).toContainText("acme-lint was saved");
    expect(toolIds(fixture)).toEqual(["acme-lint", "ruff"]);

    // Back to the second step: the name changes. The saved tool is still there while the change is only reviewed.
    await own.getByRole("navigation").getByRole("button", { name: /How to run it/ }).click();
    await expect(own).toHaveAttribute("data-step", "run");
    await own.getByTestId("ctl-id").fill("acme-check");
    await own.getByTestId("ctl-next").click();
    await own.getByTestId("ctl-next").click();
    await own.getByTestId("ctl-next").click();
    await expect(own).toHaveAttribute("data-step", "review");
    const diff = own.locator('[data-testid="ctl-diff"][data-file=".jgates/tools.yml"]');
    await expect(diff.locator(".diff-line.add", { hasText: "acme-check:" })).toHaveCount(1);
    await expect(diff.locator(".diff-line.del", { hasText: "acme-lint:" })).toHaveCount(1);
    await expect(own.getByTestId("ctl-supersedes")).toContainText("acme-lint");
    expect(toolIds(fixture), "the review deletes nothing").toEqual(["acme-lint", "ruff"]);

    // Closing here leaves the saved tool as it was (the finding: it used to be deleted by this second review).
    // Saving writes the replacement and removes the old name in one request.
    const writes: string[] = [];
    page.on("request", (request) => {
      if (request.method() !== "GET" && request.url().includes("/api/tools")) writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
    });
    await own.getByTestId("ctl-save").click();
    await expect(own.getByTestId("ctl-saved")).toContainText("acme-check was saved");
    expect(toolIds(fixture)).toEqual(["acme-check", "ruff"]);
    expect(writes).toEqual(["POST /api/tools/custom/save"]);

    // The review reached again from the stepper shows the saved tool against itself, never the diff of before the save.
    await own.getByRole("navigation").getByRole("button", { name: /Review/ }).click();
    await expect(own).toHaveAttribute("data-step", "review");
    await expect(own.getByTestId("ctl-diff")).toHaveCount(1);
    await expect(own.getByTestId("ctl-supersedes")).toHaveCount(0);
    await expect(own.locator(".diff-line.add", { hasText: "acme-check:" })).toHaveCount(0);
  });
});

test("file editor: a file that moved while its diff was open is a conflict, and the text of the diff is not written", async ({ page }) => {
  const fixture = build();
  await withApp(page, fixture, async (base) => {
    await page.goto(`${base}#/tools/ruff`);
    await page.getByRole("tab", { name: "Files" }).click();
    await page.getByRole("button", { name: /pyproject\.toml/ }).first().click();
    await page.locator(EDITOR).click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("\n# typed in the editor");
    await page.getByRole("region", { name: "Edit bar" }).getByRole("button", { name: "Review changes" }).click();
    const review = page.getByRole("dialog", { name: "Changes before saving" });
    await expect(review.locator(".diff-line.add", { hasText: "# typed in the editor" })).toHaveCount(1);

    const theirs = `${fs.readFileSync(fixture.pyproject, "utf8")}\n# written outside\n`;
    fs.writeFileSync(fixture.pyproject, theirs);
    await review.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "The file changed on disk" })).toBeVisible();
    await expect(page.getByTestId("conflict-current")).toContainText("# written outside");
    expect(fs.readFileSync(fixture.pyproject, "utf8")).toBe(theirs);
  });
});

test("pending drafts: a draft typed again after its diff was shown is not saved from the old diff", async ({ page, context }) => {
  const fixture = build();
  await withApp(page, fixture, async (base) => {
    const typeInFile = async (target: Page, text: string) => {
      await target.goto(`${base}#/tools/ruff`);
      await target.getByRole("tab", { name: "Files" }).click();
      await target.getByRole("button", { name: /pyproject\.toml/ }).first().click();
      await target.locator(EDITOR).click();
      await target.keyboard.press("Control+End");
      // The draft is kept a moment after the last key: wait for the request that carries the whole typed text, so the
      // server holds it before the test goes on (the state mark alone can still be the one of an earlier draft).
      const kept = target.waitForResponse((r) => r.request().method() === "PUT" && r.url().includes("/api/drafts/") && (r.request().postData() ?? "").includes(text.trim()));
      await target.keyboard.type(text);
      await kept;
      await expect(target.getByTestId("draft-state")).toHaveAttribute("data-state", "saved");
    };
    const saved = fs.readFileSync(fixture.pyproject, "utf8");
    await typeInFile(page, "\n# first note");

    await page.goto(`${base}#/plan`);
    await expect(page.getByTestId("plan-hash")).toHaveText(/^\S{16,}$/, { timeout: 60_000 });
    const pending = page.getByTestId("pending-drafts");
    await pending.getByText("Draft changes").click();
    await expect(pending.locator(".diff-line.add", { hasText: "# first note" })).toHaveCount(1);

    // Another tab types more into the same draft.
    const other = await context.newPage();
    await typeInFile(other, "\n# second note");
    await other.close();

    await pending.getByRole("button", { name: "Save and use the new version" }).click();
    await expect(page.getByTestId("pending-review-changed")).toBeVisible();
    expect(fs.readFileSync(fixture.pyproject, "utf8"), "the draft nobody saw in this list was not written").toBe(saved);

    // The list was read again: the diff now shows the draft as it is, and that one can be saved.
    await pending.getByText("Draft changes").click();
    await expect(pending.locator(".diff-line.add", { hasText: "# second note" })).toHaveCount(1);
    await pending.getByRole("button", { name: "Save and use the new version" }).click();
    await expect(page.getByTestId("pending-drafts")).toHaveCount(0);
    const text = fs.readFileSync(fixture.pyproject, "utf8");
    expect(text).toContain("# first note");
    expect(text).toContain("# second note");
  });
});
