import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { scanAll, type Scan } from "./look-scan";
import { createGateFixture, openApp, pageGet, reloadPage, startGateServer, type GateFixture, type UiServer } from "./support";

// The screen Review with AI > Instructions: what each review method is told and what the project puts in its place or
// adds to it (.jgates/ai-review), edited in the browser instead of by hand. It opens from the menu with the methods, the
// parts of the chosen one in the order a review uses them and the fixed explanation; a part saved here is a file on
// disk and changes its pill; a stage is replaced and restored to the default after a confirmation; a refused save and
// a file with a problem say why in the person's language, on the screen and in the preview of a new review; the
// governed mode is read-only with its reason; everything is reachable by keyboard, in pt-BR and en, light and dark,
// wide and narrow. No test calls a model: the fixture's provider is the scripted mock and no review is started.
// JGATES_INSTRUCTIONS_SHOTS names a folder for the review screenshots (1280 and 375 px, light and dark).

const FOLDER = ".jgates/ai-review";
const DIMENSIONS = ["functional-correctness", "tests", "maintainability", "architecture", "performance-reliability", "security"];
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

interface Context {
  fixture: GateFixture;
  server: UiServer;
  base: string;
  errors: string[];
}

async function withServer(page: Page, body: (ctx: Context) => Promise<void>, prepare?: (fixture: GateFixture) => void): Promise<void> {
  const fixture = createGateFixture();
  let server: UiServer | null = null;
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  try {
    prepare?.(fixture);
    server = await startGateServer(fixture);
    const base = await openApp(page, server);
    await body({ fixture, server, base, errors });
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

/** The language of the interface, set before the server starts (the preferences of the data folder). */
const language = (value: "pt-BR" | "en") => (fixture: GateFixture) => fs.writeFileSync(path.join(fixture.home, "preferences.json"), JSON.stringify({ schemaVersion: 1, theme: "light", language: value }));

const instructionFile = (fixture: GateFixture, rel: string): string => path.join(fixture.dir, ".jgates", "ai-review", ...rel.split("/"));
const readInstruction = (fixture: GateFixture, rel: string): string | null => (fs.existsSync(instructionFile(fixture, rel)) ? fs.readFileSync(instructionFile(fixture, rel), "utf8") : null);
const writeInstruction = (fixture: GateFixture, rel: string, text: string) => fixture.write(`${FOLDER}/${rel}`, text);

/** Opens the screen afresh (a reload, so it reads the files again even when the address did not change). */
async function openScreen(page: Page, base: string, query = ""): Promise<void> {
  await page.goto(`${base}#/semantic/instructions${query}`);
  await reloadPage(page);
  await expect(page.locator("main h1")).toBeVisible();
  await expect(page.getByTestId("semins-methods")).toBeVisible();
}

const methodButton = (page: Page, id: string): Locator => page.getByTestId("semins-methods").locator(`button[data-method="${id}"]`);
const entry = (page: Page, part: string): Locator => page.locator(`[data-testid="semins-entry"][data-part="${part}"]`);
const head = (page: Page, part: string): Locator => entry(page, part).locator("button.semins-entry-head");

/** Opens a part of the chosen method and waits for its texts. */
async function openEntry(page: Page, part: string): Promise<Locator> {
  const row = entry(page, part);
  if ((await head(page, part).getAttribute("aria-expanded")) !== "true") await head(page, part).click();
  await expect(row.getByTestId("semins-actions")).toBeVisible();
  return row;
}

/** The rules of the look-and-access scan that hold on every screen, as readable lines. */
function offenders(scan: Scan): string[] {
  const lines: string[] = [];
  for (const rule of ["disabled", "targets", "cut", "native", "single", "sideways", "layout"] as const) for (const line of scan[rule]) lines.push(`${rule}: ${line}`);
  if (scan.primary.length > 1) lines.push(`primary: ${scan.primary.join(" | ")}`);
  return lines;
}

async function serious(page: Page, label: string): Promise<string[]> {
  const result = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  return result.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => `${label}: ${v.id} (${v.impact}) ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`);
}

/** Chooses the theme as a person does (the preference of the data folder); the next load of a screen paints it. */
async function chooseTheme(page: Page, scheme: "light" | "dark"): Promise<void> {
  await page.emulateMedia({ colorScheme: scheme });
  await page.evaluate(async (theme) => {
    const session = await (await fetch("/api/session")).json();
    const response = await fetch("/api/preferences", { method: "PUT", headers: { "Content-Type": "application/json", [session.csrfHeader]: session.csrfToken }, body: JSON.stringify({ theme }) });
    if (!response.ok) throw new Error(`preferences: ${response.status}`);
  }, scheme);
}

/** Calls the API from the page with the session and the CSRF token, as the screen does. */
function call(page: Page, method: string, url: string, body?: unknown): Promise<{ status: number; code: string | null }> {
  return page.evaluate(
    async ({ method, url, body }) => {
      const session = await (await fetch("/api/session", { credentials: "same-origin" })).json();
      const r = await fetch(url, { method, credentials: "same-origin", headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), [session.csrfHeader]: session.csrfToken }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const json = await r.json().catch(() => ({}));
      return { status: r.status, code: (json as { code?: string }).code ?? null };
    },
    { method, url, body },
  );
}

/** The setup of a new review up to its preview (the default scope and the default method, the general review). */
async function toPreview(page: Page, base: string): Promise<void> {
  await page.goto(`${base}#/semantic/setup`);
  await page.getByRole("button", { name: "Continuar: escolher os métodos" }).click();
  await page.getByTestId("semsetup-show-preview").click();
  await expect(page.getByTestId("semsetup-preview")).toBeVisible({ timeout: 60_000 });
}

test("the screen opens from the menu: the methods, the parts of the general review in the order a review uses them, the default texts and the fixed explanation", async ({ page }) => {
  await withServer(page, async ({ base, errors }) => {
    const nav = page.getByRole("navigation", { name: "Navegação principal" });
    const link = nav.getByRole("list", { name: "Revisar com IA" }).getByRole("link", { name: "Instruções", exact: true });
    await link.click();
    await expect.poll(() => new URL(page.url()).hash).toBe("#/semantic/instructions");
    await expect(page.getByRole("heading", { name: "Instruções da revisão por IA", level: 1 })).toBeVisible();
    await expect(link).toHaveAttribute("aria-current", "page");
    await expect(page.getByTestId("crumb-page")).toHaveText("Instruções da revisão por IA");

    // The explanation is on the screen without a click: what can change, what cannot and why, the record, the folder.
    const about = page.getByTestId("semins-about");
    await expect(about).toBeVisible();
    for (const text of ["Você pode mudar", "instruções de cada etapa", "Você não pode mudar", "O formato em que cada etapa precisa responder", "limites de segurança", "Cada resultado registra quais partes foram personalizadas", "versionados junto com o projeto"]) await expect(about).toContainText(text);
    await expect(page.getByTestId("semins-folder").locator("code")).toHaveText(`${FOLDER}/`);
    await expect(page.getByTestId("governed-note")).toHaveCount(0);
    await expect(page.getByTestId("semins-problems")).toHaveCount(0);

    // Every method of the build by the name the interface gives it, then the text every method gets.
    const listed = await pageGet<{ methods: Array<{ id: string }> }>(page, "/api/semantic/instructions");
    const methods = page.getByTestId("semins-methods").locator("button");
    await expect(methods).toHaveCount(listed.methods.length + 1);
    await expect(methods.first()).toHaveText("Revisão geral");
    await expect(methods.nth(1)).toHaveText("Auditoria de segurança");
    await expect(methods.last()).toHaveText("Todos os métodos");
    await expect(methodButton(page, "general-review")).toHaveAttribute("aria-current", "true");
    await expect(page.getByTestId("semins-methods")).not.toContainText("Personalizado");

    // The general review: objective, criteria, each stage, its own extra instructions; all default, none open.
    const detail = page.getByTestId("semins-detail");
    await expect(detail.getByRole("heading", { name: "Revisão geral", level: 2 })).toBeVisible();
    await expect(detail.locator("code").first()).toHaveText(`${FOLDER}/general-review/`);
    const rows = detail.getByTestId("semins-entry");
    await expect(rows).toHaveCount(7);
    expect(await rows.evaluateAll((items) => items.map((item) => item.getAttribute("data-part")))).toEqual(["objective", "criteria", "stage:evidence-planning", "stage:hunting", "stage:coverage-pass", "stage:challenge", "extra"]);
    await expect(rows.locator("strong")).toHaveText(["Objetivo", "Critérios", "Etapa 1: Planejamento de evidências", "Etapa 2: Caça a problemas", "Etapa 3: Leitura do que ficou sem ler", "Etapa 4: Desafio independente", "Instruções extras deste método"]);
    await expect(rows.getByTestId("semins-entry-state")).toHaveText(Array(7).fill("Padrão"));
    await expect(head(page, "criteria")).toContainText("Entregues às etapas: Planejamento de evidências, Caça a problemas.");
    await expect(detail.locator('button[aria-expanded="true"]')).toHaveCount(0);

    // The objective: its default text read-only and whole, an empty editor, and nothing to save yet.
    const objective = await openEntry(page, "objective");
    const read = await pageGet<{ part: { defaultText: string } }>(page, "/api/semantic/instructions/part?method=general-review&part=objective");
    const text = objective.getByTestId("semins-default").locator("pre");
    await expect(text).toHaveText(read.part.defaultText);
    await expect(text).toHaveAttribute("lang", "en");
    await expect(text).not.toHaveAttribute("data-collapsed", "true");
    await expect(objective.getByTestId("semins-default-toggle")).toHaveCount(0);
    await expect(objective.getByTestId("semins-editor")).toHaveValue("");
    await expect(objective.getByTestId("semins-file")).toHaveText(`${FOLDER}/general-review/objective.md`);
    await expect(objective.getByTestId("semins-save")).toBeDisabled();
    await expect(objective.getByTestId("semins-save")).toHaveAttribute("title", "Nada foi alterado ainda.");
    await expect(objective.getByTestId("semins-restore")).toHaveAttribute("title", "Esta parte já usa o padrão: não há arquivo para remover.");
    // One part is open at a time: the criteria (a long text) start folded and unfold in place.
    const criteria = await openEntry(page, "criteria");
    await expect(head(page, "objective")).toHaveAttribute("aria-expanded", "false");
    const long = criteria.getByTestId("semins-default").locator("pre");
    await expect(long).toHaveAttribute("data-collapsed", "true");
    const toggle = criteria.getByTestId("semins-default-toggle");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    const folded = (await long.boundingBox())?.height ?? 0;
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(toggle).toHaveText("Mostrar menos");
    expect((await long.boundingBox())?.height ?? 0).toBeGreaterThan(folded);
    for (const id of DIMENSIONS) await expect(long).toContainText(id);
    // A stage offers both ways, adding first; the entry of every method has one part, open from the start.
    const hunting = await openEntry(page, "stage:hunting");
    await expect(hunting.getByTestId("semins-modes").getByRole("radio")).toHaveCount(2);
    await expect(hunting.getByRole("radio", { name: "Acrescentar depois do padrão" })).toBeChecked();
    await expect(hunting.getByTestId("semins-file")).toHaveText(`${FOLDER}/general-review/hunting.append.md`);
    await hunting.getByRole("radio", { name: "Substituir o padrão" }).check();
    await expect(hunting.getByTestId("semins-file")).toHaveText(`${FOLDER}/general-review/hunting.md`);
    expect(offenders(await page.evaluate(scanAll))).toEqual([]);
    await methodButton(page, "*").click();
    await expect(detail.getByRole("heading", { name: "Todos os métodos", level: 2 })).toBeFocused();
    await expect(detail.getByTestId("semins-entry")).toHaveCount(1);
    await expect(head(page, "global-extra")).toHaveAttribute("aria-expanded", "true");
    await expect(entry(page, "global-extra").getByTestId("semins-file")).toHaveText(`${FOLDER}/extra.md`);
    await expect(entry(page, "global-extra").getByTestId("semins-modes")).toHaveCount(0);
    // Another method has its own stages and no criteria.
    await methodButton(page, "security-audit").click();
    await expect(detail.getByRole("heading", { name: "Auditoria de segurança", level: 2 })).toBeFocused();
    await expect(entry(page, "criteria")).toHaveCount(0);
    await expect(detail.getByTestId("semins-entry").locator("strong").nth(1)).toHaveText("Etapa 1: Reconhecimento");
    expect(offenders(await page.evaluate(scanAll))).toEqual([]);
    expect(errors).toEqual([]);
  });
});

test("customizing the general review with extra instructions of its own: the pill changes, the file is on disk, what is typed survives moving around, and a new review says it is customized", async ({ page }) => {
  await withServer(page, async ({ fixture, base, errors }) => {
    await openScreen(page, base);
    const extra = await openEntry(page, "extra");
    await expect(extra).toContainText("Esta parte não tem texto padrão.");
    await expect(extra.getByTestId("semins-default")).toHaveCount(0);
    const editor = extra.getByLabel("As suas instruções extras");
    await editor.fill("Prefira funções pequenas.\nDatas sempre em UTC.");
    await expect(head(page, "extra")).toContainText("Não salvo");
    await expect(methodButton(page, "general-review")).toContainText("Não salvo");
    await expect(extra.getByTestId("semins-save")).toBeEnabled();

    // Another method, another part, back again: what was typed and not saved is still there, and still marked.
    await methodButton(page, "security-audit").click();
    await expect(methodButton(page, "general-review")).toContainText("Não salvo");
    await methodButton(page, "general-review").click();
    await expect(head(page, "extra")).toContainText("Não salvo");
    await openEntry(page, "objective");
    const again = await openEntry(page, "extra");
    await expect(again.getByTestId("semins-editor")).toHaveValue("Prefira funções pequenas.\nDatas sempre em UTC.");
    expect(readInstruction(fixture, "general-review/extra.md")).toBeNull();

    await again.getByTestId("semins-save").click();
    await expect(page.getByTestId("toasts")).toContainText(`Salvo: ${FOLDER}/general-review/extra.md`);
    await expect(head(page, "extra").getByTestId("semins-entry-state")).toHaveText("Personalizado");
    await expect(entry(page, "extra")).toHaveAttribute("data-state", "customized");
    await expect(head(page, "extra")).not.toContainText("Não salvo");
    await expect(methodButton(page, "general-review")).toContainText("Personalizado");
    await expect(methodButton(page, "general-review")).not.toContainText("Não salvo");
    await expect(methodButton(page, "security-audit")).not.toContainText("Personalizado");
    expect(readInstruction(fixture, "general-review/extra.md")).toBe("Prefira funções pequenas.\nDatas sempre em UTC.\n");
    // After the save the focus is on the part's own line, and nothing is left to save or discard.
    await expect(head(page, "extra")).toBeFocused();
    await expect(again.getByTestId("semins-save")).toBeDisabled();
    await expect(again.getByTestId("semins-discard")).toBeDisabled();
    await expect(again.getByTestId("semins-restore")).toBeEnabled();
    await expect(again).toContainText("Arquivo:");

    // Discard brings the saved text back.
    await again.getByTestId("semins-editor").fill("Outro texto.");
    await again.getByTestId("semins-discard").click();
    await expect(again.getByTestId("semins-editor")).toHaveValue("Prefira funções pequenas.\nDatas sempre em UTC.");
    await expect(again.getByTestId("semins-editor")).toBeFocused();

    // A reload reads the file again; a link names the method and the part to open.
    await openScreen(page, base, "?method=general-review&part=extra");
    await expect(head(page, "extra")).toHaveAttribute("aria-expanded", "true");
    await expect(entry(page, "extra").getByTestId("semins-editor")).toHaveValue("Prefira funções pequenas.\nDatas sempre em UTC.");
    await expect(methodButton(page, "general-review")).toContainText("Personalizado");

    // The text every method gets counts for each method, and the method says where it comes from.
    await methodButton(page, "*").click();
    await entry(page, "global-extra").getByTestId("semins-editor").fill("Responda em português.");
    await entry(page, "global-extra").getByTestId("semins-save").click();
    await expect(methodButton(page, "*")).toContainText("Personalizado");
    expect(readInstruction(fixture, "extra.md")).toBe("Responda em português.\n");
    await methodButton(page, "security-audit").click();
    await expect(page.getByTestId("semins-shared-note")).toContainText("Este método também recebe as instruções extras de todos os métodos.");
    await expect(methodButton(page, "security-audit")).not.toContainText("Personalizado");

    // The preview of a new review says, for the method, that its instructions are customized, and links here.
    await toPreview(page, base);
    const line = page.getByTestId("semsetup-methods").locator('li[data-method="general-review"]').getByTestId("semsetup-method-instructions");
    await expect(line).toContainText("Instruções personalizadas pelo projeto (2 partes).");
    await expect(page.getByTestId("semsetup-blockers")).toHaveCount(0);
    await expect(page.getByTestId("semsetup-start")).toBeEnabled();
    await line.getByRole("link", { name: "Ver as instruções" }).click();
    await expect.poll(() => new URL(page.url()).hash).toBe("#/semantic/instructions?method=general-review");
    await expect(methodButton(page, "general-review")).toHaveAttribute("aria-current", "true");
    await expect(head(page, "extra").getByTestId("semins-entry-state")).toHaveText("Personalizado");
    expect(fixture.runFolders("semantic-runs")).toEqual([]);
    expect(errors).toEqual([]);
  });
});

test("a stage is replaced, gets an addition too, and each goes back to the default after a confirmation", async ({ page }) => {
  await withServer(page, async ({ fixture, base, errors }) => {
    await openScreen(page, base);
    const hunting = await openEntry(page, "stage:hunting");
    const replace = hunting.getByRole("radio", { name: "Substituir o padrão" });
    const append = hunting.getByRole("radio", { name: "Acrescentar depois do padrão" });
    await replace.check();
    await expect(hunting).toContainText("Uma versão futura do JGates pode melhorar o padrão, e a sua cópia não acompanha.");
    // The default text is the starting point of a replacement, one click away.
    const read = await pageGet<{ part: { defaultText: string } }>(page, "/api/semantic/instructions/part?method=general-review&part=stage%3Ahunting");
    const editor = hunting.getByLabel("O seu texto, no lugar do padrão");
    await hunting.getByTestId("semins-use-default").click();
    await expect(editor).toHaveValue(read.part.defaultText);
    await editor.fill("Procure somente em src e explique cada hipótese.");
    await hunting.getByTestId("semins-save").click();
    await expect(page.getByTestId("toasts")).toContainText(`Salvo: ${FOLDER}/general-review/hunting.md`);
    expect(readInstruction(fixture, "general-review/hunting.md")).toBe("Procure somente em src e explique cada hipótese.\n");
    await expect(head(page, "stage:hunting").getByTestId("semins-entry-state")).toHaveText("Personalizado");
    await expect(head(page, "stage:hunting")).toContainText("substitui o padrão");
    await expect(hunting.locator('[data-mode="replace"]')).toContainText("Em uso");
    await expect(hunting.locator('[data-mode="append"]')).not.toContainText("Em uso");

    // An addition may exist at the same time: its own text, its own file.
    await append.check();
    const added = hunting.getByLabel("O seu texto, acrescentado depois do padrão");
    await expect(added).toHaveValue("");
    await added.fill("Olhe duas vezes para SQL.");
    await hunting.getByTestId("semins-save").click();
    await expect(head(page, "stage:hunting")).toContainText("substitui o padrão e acrescenta depois");
    await expect(hunting.locator('[data-mode="append"]')).toContainText("Em uso");
    expect(readInstruction(fixture, "general-review/hunting.append.md")).toBe("Olhe duas vezes para SQL.\n");
    expect(readInstruction(fixture, "general-review/hunting.md")).toBe("Procure somente em src e explique cada hipótese.\n");

    // Restoring the default asks first: cancelling keeps the file.
    await replace.check();
    await expect(editor).toHaveValue("Procure somente em src e explique cada hipótese.");
    await hunting.getByTestId("semins-restore").click();
    const dialog = page.getByRole("dialog", { name: "Restaurar o padrão?" });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(`O arquivo ${FOLDER}/general-review/hunting.md é apagado do projeto, e esta parte volta ao texto padrão do método.`);
    await expect(dialog.locator("#dialog-title")).toBeFocused();
    await dialog.getByRole("button", { name: "Cancelar" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(hunting.getByTestId("semins-restore")).toBeFocused();
    expect(readInstruction(fixture, "general-review/hunting.md")).not.toBeNull();
    // Confirming deletes the replacement and leaves the addition.
    await hunting.getByTestId("semins-restore").click();
    await page.getByTestId("semins-restore-confirm").click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByTestId("toasts")).toContainText(`Padrão restaurado: ${FOLDER}/general-review/hunting.md foi removido.`);
    expect(readInstruction(fixture, "general-review/hunting.md")).toBeNull();
    expect(readInstruction(fixture, "general-review/hunting.append.md")).toBe("Olhe duas vezes para SQL.\n");
    await expect(head(page, "stage:hunting")).toBeFocused();
    await expect(head(page, "stage:hunting")).toContainText("acrescenta depois do padrão");
    await expect(editor).toHaveValue("");
    await expect(hunting.locator('[data-mode="replace"]')).not.toContainText("Em uso");
    await expect(hunting.getByTestId("semins-restore")).toBeDisabled();

    // The addition goes the same way: the stage is default again and the method's folder is gone.
    await append.check();
    await hunting.getByTestId("semins-restore").click();
    await expect(page.getByRole("dialog", { name: "Restaurar o padrão?" })).toContainText("nada do projeto é mais acrescentado aqui");
    await page.getByTestId("semins-restore-confirm").click();
    await expect(head(page, "stage:hunting").getByTestId("semins-entry-state")).toHaveText("Padrão");
    await expect(entry(page, "stage:hunting")).toHaveAttribute("data-state", "default");
    await expect(methodButton(page, "general-review")).not.toContainText("Personalizado");
    expect(fs.existsSync(path.join(fixture.dir, ".jgates", "ai-review", "general-review"))).toBe(false);
    expect(errors).toEqual([]);
  });
});

test("a refused save says why beside the part and writes nothing; a file with a problem warns on the list and blocks the preview of a new review with a sentence", async ({ page }) => {
  await withServer(page, async ({ fixture, base, errors }) => {
    await openScreen(page, base);
    // Criteria that lost the dimension ids of the general review: the server refuses, and its sentence is shown.
    const criteria = await openEntry(page, "criteria");
    await expect(criteria).toContainText("Um texto de critérios precisa continuar citando os ids das dimensões do método");
    await criteria.getByTestId("semins-editor").fill("Só importa a correção.");
    await criteria.getByTestId("semins-save").click();
    const refusal = criteria.getByTestId("semins-refusal");
    await expect(refusal).toBeVisible();
    await expect(refusal).toContainText("O texto não foi salvo");
    await expect(refusal).toContainText(`${FOLDER}/general-review/criteria.md não pode substituir os critérios de general-review`);
    await expect(refusal).not.toContainText("SEMANTIC_INSTRUCTIONS");
    // Nothing was written, and what was typed is still in the editor to be corrected.
    expect(fs.existsSync(path.join(fixture.dir, ".jgates", "ai-review"))).toBe(false);
    await expect(criteria.getByTestId("semins-editor")).toHaveValue("Só importa a correção.");
    await expect(head(page, "criteria").getByTestId("semins-entry-state")).toHaveText("Padrão");
    await expect(head(page, "criteria")).toContainText("Não salvo");
    // A corrected text is accepted and the refusal goes away.
    await criteria.getByTestId("semins-editor").fill(`Só importa a correção.\n${DIMENSIONS.map((id) => `- ${id}: uma regra`).join("\n")}`);
    await criteria.getByTestId("semins-save").click();
    await expect(head(page, "criteria").getByTestId("semins-entry-state")).toHaveText("Personalizado");
    await expect(criteria.getByTestId("semins-refusal")).toHaveCount(0);
    // An empty text cannot be saved, and the button says what to do instead.
    await criteria.getByTestId("semins-editor").fill("   ");
    await expect(criteria.getByTestId("semins-save")).toBeDisabled();
    await expect(criteria.getByTestId("semins-save")).toHaveAttribute("title", "O texto está vazio. Escreva-o, ou use Restaurar o padrão para remover o seu.");
    await criteria.getByTestId("semins-discard").click();

    // Files written by hand with problems: an empty part, and a name that matches no stage.
    writeInstruction(fixture, "general-review/extra.md", "  \n");
    writeInstruction(fixture, "general-review/huntng.md", "Um nome com erro de digitação.\n");
    await openScreen(page, base);
    const warning = page.getByTestId("semins-problems");
    await expect(warning).toHaveAttribute("data-count", "2");
    await expect(warning).toContainText("2 arquivos de instruções com problema");
    await expect(warning).toContainText("Nenhuma revisão por IA começa enquanto isso não for resolvido");
    await expect(warning).toContainText(`${FOLDER}/general-review/extra.md está vazio.`);
    await expect(warning).toContainText(`${FOLDER}/general-review/huntng.md não corresponde a nenhuma parte do método general-review`);
    await expect(warning).not.toContainText("SEMANTIC_INSTRUCTIONS");
    await expect(methodButton(page, "general-review")).toContainText("Com problema");
    await expect(methodButton(page, "security-audit")).not.toContainText("Com problema");
    // The stray file belongs to the method, the empty one to its part: "Abrir" lands on it.
    await methodButton(page, "security-audit").click();
    await warning.locator('li[data-problem="SEMANTIC_INSTRUCTIONS_EMPTY"]').getByRole("button", { name: "Abrir Revisão geral" }).click();
    await expect(page.getByTestId("semins-detail").getByRole("heading", { name: "Revisão geral", level: 2 })).toBeVisible();
    await expect(page.getByTestId("semins-method-problems")).toContainText("huntng.md");
    await expect(head(page, "extra")).toHaveAttribute("aria-expanded", "true");
    await expect(head(page, "extra")).toContainText("Com problema");
    const extra = entry(page, "extra");
    await expect(extra.getByTestId("semins-part-problems")).toContainText(`${FOLDER}/general-review/extra.md está vazio.`);
    await expect(extra.getByTestId("semins-editor")).toHaveAttribute("aria-invalid", "true");
    expect(offenders(await page.evaluate(scanAll))).toEqual([]);

    // The preview of a new review is blocked by the same sentences (never by a bare code) and links to this screen.
    await toPreview(page, base);
    const blockers = page.getByTestId("semsetup-blockers");
    await expect(blockers.locator("li")).toHaveCount(2);
    await expect(blockers.locator('li[data-blocker="SEMANTIC_INSTRUCTIONS_EMPTY"]')).toContainText(`${FOLDER}/general-review/extra.md está vazio.`);
    await expect(blockers.locator('li[data-blocker="SEMANTIC_INSTRUCTIONS_UNKNOWN_FILE"]')).toContainText("não corresponde a nenhuma parte do método general-review");
    await expect(blockers).not.toContainText("SEMANTIC_INSTRUCTIONS");
    await expect(page.getByTestId("semsetup-start")).toBeDisabled();
    await blockers.getByTestId("semsetup-blocker-instructions").first().click();
    await expect.poll(() => new URL(page.url()).hash).toBe("#/semantic/instructions");

    // Restoring the default removes the empty file: one problem is left, the one only a person can solve.
    await openEntry(page, "extra");
    await entry(page, "extra").getByTestId("semins-restore").click();
    await page.getByTestId("semins-restore-confirm").click();
    await expect(page.getByTestId("semins-problems")).toHaveAttribute("data-count", "1");
    await expect(page.getByTestId("semins-problems")).toContainText("1 arquivo de instruções com problema");
    expect(readInstruction(fixture, "general-review/extra.md")).toBeNull();
    fs.rmSync(instructionFile(fixture, "general-review/huntng.md"));
    await openScreen(page, base);
    await expect(page.getByTestId("semins-problems")).toHaveCount(0);

    // A file changed by hand after the editor read it is never overwritten: the conflict offers the current text.
    const objective = await openEntry(page, "objective");
    await objective.getByTestId("semins-editor").fill("Digitado na tela.");
    writeInstruction(fixture, "general-review/objective.md", "Escrito à mão no editor da pessoa.\n");
    await objective.getByTestId("semins-save").click();
    await expect(objective.getByTestId("semins-conflict")).toContainText("O arquivo mudou fora desta tela");
    expect(readInstruction(fixture, "general-review/objective.md")).toBe("Escrito à mão no editor da pessoa.\n");
    // The list shows what is on disk now; closing the part and opening it again keeps what was typed, and the stale
    // typing still cannot replace the file.
    await expect(head(page, "objective").getByTestId("semins-entry-state")).toHaveText("Personalizado");
    await expect(head(page, "objective")).toContainText("Não salvo");
    await head(page, "objective").click();
    const reopened = await openEntry(page, "objective");
    await expect(reopened.getByTestId("semins-editor")).toHaveValue("Digitado na tela.");
    await reopened.getByTestId("semins-editor").fill("Digitado na tela, e depois mais um pouco.");
    await reopened.getByTestId("semins-save").click();
    await expect(reopened.getByTestId("semins-conflict")).toBeVisible();
    expect(readInstruction(fixture, "general-review/objective.md")).toBe("Escrito à mão no editor da pessoa.\n");
    await reopened.getByTestId("semins-conflict-reload").click();
    await expect(reopened.getByTestId("semins-editor")).toHaveValue("Escrito à mão no editor da pessoa.");
    await expect(reopened.getByTestId("semins-conflict")).toHaveCount(0);
    await expect(head(page, "objective")).not.toContainText("Não salvo");
    await expect(methodButton(page, "general-review")).toContainText("Personalizado");
    expect(fixture.runFolders("semantic-runs")).toEqual([]);
    expect(errors).toEqual([]);
  });
});

test("governed mode: the instructions are read-only, every control that writes says why, and the server refuses the write", async ({ page }) => {
  await withServer(
    page,
    async ({ fixture, base, errors }) => {
      await openScreen(page, base);
      const note = page.getByTestId("governed-note");
      await expect(note).toContainText("company-policy");
      await expect(note).toContainText("as instruções ficam somente para leitura aqui");
      await expect(note).toContainText("lê os arquivos de instruções da política, não os do projeto");
      await expect(methodButton(page, "general-review")).toContainText("Personalizado");

      // What the project has is shown, selectable, and cannot be changed.
      const extra = await openEntry(page, "extra");
      const editor = extra.getByTestId("semins-editor");
      await expect(editor).toHaveValue("Regras do projeto.");
      await expect(editor).toHaveAttribute("readonly", "");
      await editor.focus();
      await page.keyboard.type("x");
      await expect(editor).toHaveValue("Regras do projeto.");
      for (const id of ["semins-save", "semins-discard", "semins-restore"]) {
        await expect(extra.getByTestId(id)).toBeDisabled();
        await expect(extra.getByTestId(id)).toHaveAttribute("title", "Modo governado: a política fixa este arquivo, então ele não muda aqui.");
      }
      // A part without a text of the project says so instead of showing an empty editor; the default text still shows.
      const objective = await openEntry(page, "objective");
      await expect(objective.getByTestId("semins-default").locator("pre")).not.toBeEmpty();
      await expect(objective.getByTestId("semins-no-text")).toHaveText("O projeto não tem texto próprio para esta parte.");
      await expect(objective.getByTestId("semins-editor")).toHaveCount(0);
      await expect(objective.getByTestId("semins-use-default")).toHaveCount(0);
      const hunting = await openEntry(page, "stage:hunting");
      await expect(hunting.getByTestId("semins-modes").getByRole("radio")).toHaveCount(2);
      expect(offenders(await page.evaluate(scanAll))).toEqual([]);

      // The server refuses both writes whatever the page sends.
      const saved = await call(page, "PUT", "/api/config/semantic/instructions", { method: "general-review", part: "extra", text: "Mudado.", expected: null });
      expect(saved).toEqual({ status: 403, code: "GOVERNED_LOCKED" });
      const removed = await call(page, "DELETE", "/api/config/semantic/instructions?method=general-review&part=extra");
      expect(removed).toEqual({ status: 403, code: "GOVERNED_LOCKED" });
      expect(readInstruction(fixture, "general-review/extra.md")).toBe("Regras do projeto.\n");
      expect(errors).toEqual([]);
    },
    (fixture) => {
      fixture.env.JGATES_POLICY_DIR = "/etc/policies/company-policy";
      fixture.env.JGATES_POLICY_SHA256 = "c".repeat(64);
      writeInstruction(fixture, "general-review/extra.md", "Regras do projeto.\n");
    },
  );
});

test("keyboard: choosing a method, opening a part, choosing how the text applies, saving and restoring the default need no pointer", async ({ page }) => {
  await withServer(page, async ({ fixture, base, errors }) => {
    await openScreen(page, base);
    /** Tab until the element has the focus (disabled controls are skipped by the browser). */
    const tabTo = async (target: Locator, limit = 25): Promise<void> => {
      for (let i = 0; i < limit; i++) {
        if (await target.evaluate((el) => el === document.activeElement)) return;
        await page.keyboard.press("Tab");
      }
      await expect(target).toBeFocused();
    };

    // A method chosen with Enter: the reading goes on at its title, and Tab lands on its first part.
    await methodButton(page, "security-audit").focus();
    await page.keyboard.press("Enter");
    const title = page.getByTestId("semins-detail").getByRole("heading", { level: 2 });
    await expect(title).toHaveText("Auditoria de segurança");
    await expect(title).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(head(page, "objective")).toBeFocused();
    await methodButton(page, "general-review").focus();
    await page.keyboard.press("Space");
    await expect(title).toHaveText("Revisão geral");
    await expect(title).toBeFocused();

    // A stage opened with Enter; the two ways are one radio group moved by the arrows.
    await tabTo(head(page, "stage:hunting"));
    await page.keyboard.press("Enter");
    const hunting = entry(page, "stage:hunting");
    await expect(head(page, "stage:hunting")).toHaveAttribute("aria-expanded", "true");
    await expect(hunting.getByTestId("semins-actions")).toBeVisible();
    const append = hunting.getByRole("radio", { name: "Acrescentar depois do padrão" });
    const replace = hunting.getByRole("radio", { name: "Substituir o padrão" });
    await tabTo(hunting.getByTestId("semins-default").locator("pre"));
    await tabTo(append);
    await page.keyboard.press("ArrowDown");
    await expect(replace).toBeChecked();
    await expect(replace).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(append).toBeChecked();

    // The editor, then the actions in order: discard, (restore is not available yet), save.
    const editor = hunting.getByTestId("semins-editor");
    await tabTo(editor);
    await page.keyboard.type("Olhe duas vezes para SQL.");
    await page.keyboard.press("Tab");
    await expect(hunting.getByTestId("semins-discard")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(hunting.getByTestId("semins-save")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(head(page, "stage:hunting").getByTestId("semins-entry-state")).toHaveText("Personalizado");
    await expect(head(page, "stage:hunting")).toBeFocused();
    expect(readInstruction(fixture, "general-review/hunting.append.md")).toBe("Olhe duas vezes para SQL.\n");

    // Restore the default: the confirmation opens on its title, Escape leaves everything as it was, Enter confirms.
    const restore = hunting.getByTestId("semins-restore");
    await tabTo(restore);
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Restaurar o padrão?" });
    await expect(dialog.locator("#dialog-title")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(restore).toBeFocused();
    expect(readInstruction(fixture, "general-review/hunting.append.md")).not.toBeNull();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    // A person presses Tab on a dialog that has settled: the focus is on its title and the header's own Fechar has
    // stepped aside for the dialog's Cancelar (it is there for an instant, and a Tab sent in that instant lands on it).
    await expect(dialog.locator("#dialog-title")).toBeFocused();
    await expect(dialog.getByRole("button", { name: "Fechar" })).toHaveCount(0);
    await page.keyboard.press("Tab");
    await expect(page.getByTestId("semins-restore-confirm")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Cancelar" })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(head(page, "stage:hunting").getByTestId("semins-entry-state")).toHaveText("Padrão");
    await expect(head(page, "stage:hunting")).toBeFocused();
    expect(readInstruction(fixture, "general-review/hunting.append.md")).toBeNull();
    // The part closes with the same key that opened it.
    await page.keyboard.press("Enter");
    await expect(head(page, "stage:hunting")).toHaveAttribute("aria-expanded", "false");
    expect(errors).toEqual([]);
  });
});

test("the same screen in English: names, states, the explanation and a refusal, with nothing left in Portuguese", async ({ page }) => {
  await withServer(
    page,
    async ({ fixture, base, errors }) => {
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
      const nav = page.getByRole("navigation", { name: "Main navigation" });
      await nav.getByRole("list", { name: "Review with AI" }).getByRole("link", { name: "Instructions", exact: true }).click();
      await expect(page.getByRole("heading", { name: "AI review instructions", level: 1 })).toBeVisible();
      const about = page.getByTestId("semins-about");
      for (const text of ["You can change", "You cannot change", "The format each stage must answer in and the safety limits", "Each result records which parts were customized", "meant to be versioned with it"]) await expect(about).toContainText(text);
      const methods = page.getByTestId("semins-methods").locator("button");
      await expect(methods.first()).toHaveText("General review");
      await expect(methods.last()).toHaveText("All methods");
      const rows = page.getByTestId("semins-detail").getByTestId("semins-entry");
      await expect(rows.locator("strong")).toHaveText(["Objective", "Criteria", "Stage 1: Evidence planning", "Stage 2: Hunting", "Stage 3: Reading what was left unread", "Stage 4: Independent challenge", "Extra instructions of this method"]);
      await expect(rows.getByTestId("semins-entry-state")).toHaveText(Array(7).fill("Default"));

      const criteria = await openEntry(page, "criteria");
      await criteria.getByLabel("Your text, in place of the default").fill("Only correctness matters.");
      await criteria.getByRole("button", { name: "Save", exact: true }).click();
      await expect(criteria.getByTestId("semins-refusal")).toContainText("The text was not saved");
      await expect(criteria.getByTestId("semins-refusal")).toContainText(`${FOLDER}/general-review/criteria.md cannot replace the criteria of general-review`);
      await criteria.getByRole("button", { name: "Discard changes" }).click();

      const extra = await openEntry(page, "extra");
      await extra.getByLabel("Your extra instructions").fill("Prefer small functions.");
      await expect(head(page, "extra")).toContainText("Not saved");
      await extra.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByTestId("toasts")).toContainText(`Saved: ${FOLDER}/general-review/extra.md`);
      await expect(head(page, "extra").getByTestId("semins-entry-state")).toHaveText("Customized");
      expect(readInstruction(fixture, "general-review/extra.md")).toBe("Prefer small functions.\n");
      await extra.getByRole("button", { name: "Restore the default", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Restore the default?" });
      await expect(dialog).toContainText(`${FOLDER}/general-review/extra.md is deleted from the project`);
      await dialog.getByRole("button", { name: "Cancel" }).click();

      // The whole content area, with a stage open: no Portuguese word of this screen is left.
      const hunting = await openEntry(page, "stage:hunting");
      await expect(hunting.getByRole("radio", { name: "Add after the default" })).toBeChecked();
      await expect(hunting.getByRole("radio", { name: "Replace the default" })).toBeVisible();
      const text = await page.locator("main").innerText();
      for (const leak of [/\bnão\b/i, /Instruções/, /Padrão/, /Personalizado/, /Etapa/, /método/i, /Salvar/, /Descartar/, /Restaurar/, /Arquivo/, /revisão/i]) expect(text, String(leak)).not.toMatch(leak);
      expect(errors).toEqual([]);
    },
    language("en"),
  );
});

test("a customized general review in pt-BR, light and dark, at 1280 and 375 px: accessible, nothing cut, no sideways scroll", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  const shots = process.env.JGATES_INSTRUCTIONS_SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const shot = (file: string): string => (shots ? path.join(shots, file) : testInfo.outputPath(file));
  await withServer(
    page,
    async ({ base, errors }) => {
      const problems: string[] = [];
      for (const scheme of ["light", "dark"] as const) {
        await chooseTheme(page, scheme);
        for (const width of [1280, 375]) {
          await page.setViewportSize({ width, height: 900 });
          await openScreen(page, base, "?method=general-review&part=extra");
          await expect(page.locator("html")).toHaveAttribute("data-theme", scheme);
          await expect(head(page, "extra")).toHaveAttribute("aria-expanded", "true");
          await expect(entry(page, "extra").getByTestId("semins-editor")).toHaveValue(/Prefira funções pequenas/);
          await expect(methodButton(page, "general-review")).toContainText("Personalizado");
          await expect(head(page, "stage:hunting")).toContainText("substitui o padrão");
          await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => undefined);
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          expect(overflow, `${width} px ${scheme} overflows`).toBeLessThanOrEqual(0);
          problems.push(...offenders(await page.evaluate(scanAll)).map((line) => `${width} ${scheme} ${line}`));
          problems.push(...(await serious(page, `${width} ${scheme}`)));
          // On a narrow page the methods are chips above the parts, not a column beside them.
          const list = await page.getByTestId("semins-methods").boundingBox();
          const detail = await page.getByTestId("semins-detail").boundingBox();
          if (width === 375) expect((list?.y ?? 0) + (list?.height ?? 0)).toBeLessThanOrEqual((detail?.y ?? 0) + 1);
          else expect((list?.x ?? 0) + (list?.width ?? 0)).toBeLessThanOrEqual((detail?.x ?? 0) + 1);
          await page.screenshot({ path: shot(`ai-review-instructions-pt-BR-${scheme}-${width}.png`), fullPage: true });
        }
      }
      // A stage open in the dark theme at the narrow width: the choice between the two ways and its long hints.
      await openEntry(page, "stage:hunting");
      problems.push(...offenders(await page.evaluate(scanAll)).map((line) => `375 dark stage ${line}`));
      problems.push(...(await serious(page, "375 dark stage")));
      await page.screenshot({ path: shot("ai-review-instructions-pt-BR-dark-375-stage.png"), fullPage: true });
      // The same stage on a wide page in the light theme, opened by a link that names it: its replacement is shown.
      await chooseTheme(page, "light");
      await page.setViewportSize({ width: 1280, height: 900 });
      await openScreen(page, base, `?method=general-review&part=${encodeURIComponent("stage:hunting")}`);
      const hunting = entry(page, "stage:hunting");
      await expect(hunting.getByRole("radio", { name: "Substituir o padrão" })).toBeChecked();
      await expect(hunting.getByTestId("semins-editor")).toHaveValue(/Procure somente em src/);
      problems.push(...offenders(await page.evaluate(scanAll)).map((line) => `1280 light stage ${line}`));
      problems.push(...(await serious(page, "1280 light stage")));
      await page.screenshot({ path: shot("ai-review-instructions-pt-BR-light-1280-stage.png"), fullPage: true });
      expect(problems).toEqual([]);
      expect(errors).toEqual([]);
    },
    (fixture) => {
      language("pt-BR")(fixture);
      writeInstruction(fixture, "general-review/extra.md", "Prefira funções pequenas e com um só motivo para mudar.\nDatas sempre em UTC, com o fuso dito no nome do campo.\nTodo acesso a dados passa pela camada de repositório.\n");
      writeInstruction(fixture, "general-review/hunting.md", "Procure somente em src e explique cada hipótese antes de ler o código.\n");
    },
  );
});
