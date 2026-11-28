import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { createFixture, openGroups, startServer, type Fixture, type UiServer } from "./support";

// The actions of a capability row that write the project ("Ligar neste perfil", "Ativar o template") in governed mode,
// on the plan of a validation: the server refuses them (PUT /api/config/selection and the template switch are project
// configuration), so each button is disabled and described by the reason shown beside it, with the policy named, and
// nothing is written.
//
// The server of these tests is a local one and only GET /api/shell is answered as governed: the lock of the screen
// comes from the shell, and the plan is built from the project as usual (a really governed server plans from its policy
// folder, which these fixtures do not have). The refusal by the server is covered in server-mode-classification.test.js.

const REQUEST_KEY = "jgates.validation.request";
const STRICT = { profile: "strict", target: "full", path: "", head: "", base: "", skip: [] as string[] };
const POLICY = "company-policy";
const capRow = (page: Page, cap: string) => page.locator(`[data-testid="capability-states"] [data-testid="capability-state"][data-capability="${cap}"]`);
const base = (page: Page): string => page.url().split("#")[0] as string;

/** Every answer of GET /api/shell says the project is governed by POLICY. */
async function governedShell(page: Page): Promise<void> {
  await page.route("**/api/shell*", async (route) => {
    // The interface asks again on its own (the frame refreshes): a request still open when the test ends finds the
    // server stopped, which is not a failure of the test.
    const response = await route.fetch().catch(() => null);
    if (!response) return route.abort().catch(() => undefined);
    if (!response.ok()) return route.fulfill({ response });
    const json = await response.json();
    await route.fulfill({ response, json: { ...json, mode: "governed", governed: { policy: POLICY, shaPinned: true } } });
  });
}

async function withServer(page: Page, prepare: ((fixture: Fixture) => void) | null, body: (ctx: { fixture: Fixture; server: UiServer }) => Promise<void>) {
  const fixture = createFixture();
  // Portuguese is what the assertions read.
  fs.writeFileSync(path.join(fixture.home, "preferences.json"), `${JSON.stringify({ schemaVersion: 1, theme: "system", language: "pt-BR" }, null, 2)}\n`, { mode: 0o600 });
  let server: UiServer | null = null;
  try {
    prepare?.(fixture);
    server = await startServer(fixture);
    await governedShell(page);
    await page.goto(server.bootstrapUrl);
    await expect(page.locator("h1").first()).toBeVisible();
    await body({ fixture, server });
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

async function review(page: Page) {
  await page.evaluate(([key, value]) => window.sessionStorage.setItem(key as string, value as string), [REQUEST_KEY, JSON.stringify(STRICT)]);
  await page.goto(`${base(page)}#/validations/review`);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Plano da validação", level: 1 })).toBeVisible();
  await expect(page.getByText("Montando o plano...")).toHaveCount(0, { timeout: 60_000 });
  await expect(page.getByTestId("capability-states")).toBeVisible();
  await openGroups(page);
}

/** The button is disabled and described by the governed reason of its own row. */
async function expectLocked(page: Page, cap: string, name: RegExp): Promise<void> {
  const row = capRow(page, cap);
  const button = row.getByRole("button", { name });
  await expect(button).toBeDisabled();
  const note = row.getByTestId("capability-governed");
  await expect(note).toContainText("Modo governado");
  await expect(note).toContainText(POLICY);
  const id = await note.getAttribute("id");
  expect(id).toBeTruthy();
  await expect(button).toHaveAttribute("aria-describedby", id as string);
}

/** The servers run in in-image mode (support.ts): an image.json without these tools makes them missing here. */
function imageWithout(fixture: Fixture, ...names: string[]): void {
  const doc = JSON.parse(fs.readFileSync(fixture.env.JGATES_IMAGE_JSON as string, "utf8"));
  for (const name of names) delete doc.tools[name];
  const home = fixture.env.JGATES_HOME as string;
  fs.mkdirSync(home, { recursive: true });
  const file = path.join(home, "image.json");
  fs.writeFileSync(file, JSON.stringify(doc));
  fixture.env.JGATES_IMAGE_JSON = file;
}

test("governed: 'Ligar neste perfil' of a capability the profile file switched off is disabled with the reason", async ({ page }) => {
  test.setTimeout(180_000);
  const profiles = ".jgates/profiles.yml";
  const prepare = (fixture: Fixture) => {
    const file = path.join(fixture.dir, profiles);
    const text = fs.readFileSync(file, "utf8");
    const entry = "      capability:format-check:\n        enabled: true\n        when: available\n";
    expect(text).toContain(entry);
    fs.writeFileSync(file, text.replace(entry, "      capability:format-check:\n        enabled: false\n"));
  };
  await withServer(page, prepare, async ({ fixture }) => {
    const before = fs.readFileSync(path.join(fixture.dir, profiles), "utf8");
    await review(page);
    await expect(capRow(page, "format-check")).toHaveAttribute("data-state", "off");
    await expectLocked(page, "format-check", /^Ligar neste perfil: /);
    // The note about where the switch is saved gives way to the reason: nothing is saved from here.
    await expect(capRow(page, "format-check")).not.toContainText("Grava em .jgates/profiles.yml");
    expect(fs.readFileSync(path.join(fixture.dir, profiles), "utf8")).toBe(before);
  });
});

test("governed: 'Ativar o template' of a capability whose template is not in jgates.yml is disabled with the reason", async ({ page }) => {
  test.setTimeout(180_000);
  const prepare = (fixture: Fixture) => {
    // With an OpenAPI file the built-in oasdiff template is what the capability asks for first.
    fs.writeFileSync(path.join(fixture.dir, "openapi.yaml"), "openapi: 3.0.0\ninfo: {title: demo, version: '1'}\npaths: {}\n");
    imageWithout(fixture, "oasdiff");
  };
  await withServer(page, prepare, async ({ fixture }) => {
    const before = fs.readFileSync(path.join(fixture.dir, "jgates.yml"), "utf8");
    await review(page);
    await expectLocked(page, "api-compatibility", /^Ativar o template/);
    expect(fs.readFileSync(path.join(fixture.dir, "jgates.yml"), "utf8")).toBe(before);
  });
});
