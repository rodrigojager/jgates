import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { MAIN, createFixture, openApp, pageGet, startServer, type Fixture } from "./support";

// PLAN-guided-flows sections 5 and 6: the result reads at a glance. A stored run with one check in each state (passed,
// failed, incomplete, blocked, not applicable) and findings of three tools: every check is a card with its own icon and
// word, every finding a card with severity, tool, rule, message and a file:line link, filters by category (the mascot
// strip), severity and tool, the exports and "Copiar para o agente" on the screen; the run page is short with its logs
// closed and one step table that becomes cards at 375 px; the overview names the next step and its tiles; Ambiente
// opens with the doctor; History rows are cards at 375 px. Keyboard only, in pt-BR and en.

const RUN_ID = "run_20261112T100000Z_aaaaaaaa";

/** Name, tool, state and findings of the five checks (the same order as the stages of the stored run). */
const CHECKS = [
  { id: "ruff#lint", label: "Ruff", tool: "ruff", state: "completed", card: "passed", findings: 0, durationMs: 1200, duration: "1,2 s" },
  { id: "mypy#types", label: "Mypy", tool: "mypy", state: "completed", card: "failed", findings: 2, durationMs: 59_960, duration: "1 min 0 s" },
  { id: "pytest#unit", label: "pytest", tool: "pytest", state: "error", card: "incomplete", findings: 0, durationMs: 800, duration: "800 ms" },
  { id: "codeql#sast", label: "CodeQL", tool: "codeql", state: "blocked", card: "blocked", findings: 0 },
  { id: "cargo#audit", label: "cargo audit", tool: "cargo-audit", state: "not_applicable", card: "not_applicable", findings: 0 },
] as const;

const WORDS = {
  "pt-BR": { passed: "Aprovada", failed: "Reprovada", incomplete: "Incompleta", blocked: "Bloqueada", not_applicable: "Não se aplica" },
  en: { passed: "Passed", failed: "Failed", incomplete: "Incomplete", blocked: "Blocked", not_applicable: "Not applicable" },
} as const;

function finding(over: Record<string, unknown>) {
  return { stageId: "mypy#types", tool: "mypy", ruleId: "assignment", category: "quality", severity: "error", normalizedSeverity: "high", message: "Incompatible types in assignment", blocking: true, waived: false, fingerprint: "fp", ...over };
}

const FINDINGS = [
  finding({ fingerprint: "f1", location: { path: "demo/mod.py", line: 7, column: 5 }, remediation: "Annotate the value with the declared type.", evidence: "value: int = 'seven'" }),
  finding({ fingerprint: "f2", ruleId: "return-value", normalizedSeverity: "medium", message: "Incompatible return value type", location: { path: "demo/util.py", line: 21 } }),
  finding({ fingerprint: "f3", stageId: "ruff#lint", tool: "ruff", ruleId: "F401", category: "style", normalizedSeverity: "low", severity: "warning", blocking: false, message: "os imported but unused", location: { path: "demo/__init__.py", line: 1 } }),
];

function storedResult(fixture: Fixture, runId = RUN_ID, findings: unknown[] = FINDINGS, over: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    runId,
    tool: "jgates",
    version: "0.0.0",
    startedAt: "2026-11-12T10:00:00.000Z",
    finishedAt: "2026-11-12T10:00:09.000Z",
    workspace: { id: "ws_x", path: fixture.dir },
    runDir: path.join(fixture.dir, "run"),
    selection: { adapter: "plan", options: {}, overrides: [], profile: "minimal", scope: "workspace" },
    decision: "failed",
    complete: false,
    reduced: false,
    exitCode: 1,
    requirements: [],
    stages: CHECKS.map((c) => ({
      id: c.id,
      label: c.label,
      adapter: c.tool,
      state: c.state,
      findings: c.findings,
      ...(c.card === "failed" ? { blockingViolations: 2 } : {}),
      ...(c.card === "blocked" ? { reason: "CodeQL ainda não foi preparado" } : {}),
      ..."durationMs" in c ? { execution: { step: c.tool, durationMs: c.durationMs } } : {},
    })),
    findings,
    unsatisfied: [],
    warnings: [],
    blockingViolations: 2,
    disabled: [],
    workspaceChanges: { checked: true, added: [], modified: [], removed: [] },
    artifacts: { result: "result.json", logs: [], outputs: [] },
    ...over,
  };
}

// Findings of the pack: one that blocks (with the requirement ids its rule was written for) and two informational ones.
const MIXED_RUN = "run_20261112T110000Z_bbbbbbbb";
const INFO_ONLY_RUN = "run_20261112T120000Z_cccccccc";
const REVIEW_BASE_RUN = "run_20261110T100000Z_dddddddd";
const BLOCKING_PACK = finding({ fingerprint: "p1", stageId: "semgrep#pack", tool: "semgrep", ruleId: "jgates.python.weak-hash", message: "Weak hash for a password", asvsRequirements: ["V11.4.2"], location: { path: "app/auth.py", line: 12 } });
const INFO_PACK = [
  finding({ fingerprint: "i1", stageId: "semgrep#pack", tool: "semgrep", ruleId: "jgates.python.policy-min-length", normalizedSeverity: "info", severity: "info", blocking: false, informational: true, message: "Password length policy not found", asvsRequirements: ["V3.3.1", "V6.2.1"], location: { path: "app/policy.py", line: 3 } }),
  finding({ fingerprint: "i2", stageId: "semgrep#pack", tool: "semgrep", ruleId: "jgates.js.policy-session", normalizedSeverity: "info", severity: "info", blocking: false, informational: true, message: "Session timeout policy not found", location: { path: "web/session.js", line: 9 } }),
];
const reviewFinding = (digit: string, ruleId: string) => finding({
  fingerprint: `jgf1:${digit.repeat(64)}`, stageId: "semgrep#pack", tool: "semgrep", ruleId,
  normalizedSeverity: "info", severity: "info", blocking: false, review: true,
  message: "The library default needs a review of the surrounding protection.",
  asvsRequirements: ["V3.3.1"], location: { path: "demo/mod.py", line: 1 },
});
const REVIEW_PACK = [
  reviewFinding("a", "jgates.python.session-by-default"),
  reviewFinding("b", "jgates.python.xml-by-default"),
];
const OLDER = { startedAt: "2026-11-11T10:00:00.000Z", finishedAt: "2026-11-11T10:00:09.000Z" };
const PACK_STAGE =[{ id: "semgrep#pack", label: "Semgrep", adapter: "semgrep", state: "completed", findings: 3 }];

async function workspaceIdOf(fixture: Fixture): Promise<string> {
  const mod = await import(pathToFileURL(path.join(path.dirname(MAIN), "..", "core", "ids", "index.js")).href);
  return mod.workspaceId(fixture.dir);
}

/** The stored run, written the way the runner writes it: result.json, a log folder and the events of its steps. */
async function writeStoredRun(fixture: Fixture) {
  // Two more stored runs with a pack stage: blocking plus informational findings, and informational findings only.
  for (const extra of [
    // Older than the main run, so the overview and the history still lead with it.
    { id: MIXED_RUN, findings: [BLOCKING_PACK, ...INFO_PACK, ...REVIEW_PACK], over: { ...OLDER, stages: PACK_STAGE, decision: "failed", complete: true, blockingViolations: 1 } },
    { id: REVIEW_BASE_RUN, findings: [BLOCKING_PACK, ...INFO_PACK, REVIEW_PACK[0], reviewFinding("c", "jgates.python.cookie-by-default")], over: { startedAt: "2026-11-10T10:00:00.000Z", stages: PACK_STAGE, decision: "failed", complete: true, blockingViolations: 1 } },
    { id: INFO_ONLY_RUN, findings: INFO_PACK, over: { ...OLDER, stages: PACK_STAGE, decision: "passed", complete: true, exitCode: 0, blockingViolations: 0 } },
  ]) {
    const extraDir = path.join(fixture.home, "workspaces", await workspaceIdOf(fixture), "runs", extra.id);
    fs.mkdirSync(path.join(extraDir, "logs"), { recursive: true });
    fs.writeFileSync(path.join(extraDir, "result.json"), JSON.stringify(storedResult(fixture, extra.id, extra.findings, extra.over)));
  }
  const dir = path.join(fixture.home, "workspaces", await workspaceIdOf(fixture), "runs", RUN_ID);
  fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(storedResult(fixture)));
  let sequence = 0;
  const event = (type: string, data: Record<string, unknown>) => JSON.stringify({ schemaVersion: 1, runId: RUN_ID, sequence: ++sequence, type, at: "2026-11-12T10:00:01.000Z", data });
  const lines = [event("run-started", {})];
  for (const c of CHECKS) {
    if (c.state === "blocked" || c.state === "not_applicable") {
      lines.push(event("step-skipped", { step: c.id, cause: "preflight" }));
      continue;
    }
    lines.push(event("step-started", { step: c.id, label: c.label }), event("stage", { step: c.id, stageId: c.id, state: c.state }));
    lines.push(event("step-finished", { step: c.id, status: c.state === "error" ? "failed" : "succeeded", durationMs: c.durationMs }));
    fs.writeFileSync(path.join(dir, "logs", `${c.tool}.stdout.log`), `${c.label} output\n`);
  }
  lines.push(event("run-finished", { decision: "failed" }));
  fs.writeFileSync(path.join(dir, "events.jsonl"), `${lines.join("\n")}\n`);
}

async function withServer(page: Page, body: (ctx: { fixture: Fixture; base: string }) => Promise<void>) {
  const fixture = createFixture();
  let server: Awaited<ReturnType<typeof startServer>> | null = null;
  try {
    await writeStoredRun(fixture);
    server = await startServer(fixture);
    const base = await openApp(page, server);
    await body({ fixture, base });
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

/** Focuses the control and presses the key: the keyboard path, never a mouse click. */
async function press(page: Page, locator: Locator, key = "Enter") {
  await locator.focus();
  await page.keyboard.press(key);
}

async function noSidewaysScroll(page: Page, what: string) {
  const extra = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(extra, `${what}: no horizontal scroll`).toBeLessThanOrEqual(0);
}

function setLanguage(fixture: Fixture, language: "pt-BR" | "en") {
  const prefs = path.join(fixture.home, "preferences.json");
  const stored = fs.existsSync(prefs) ? JSON.parse(fs.readFileSync(prefs, "utf8")) : { schemaVersion: 1, theme: "system" };
  fs.writeFileSync(prefs, `${JSON.stringify({ ...stored, language }, null, 2)}\n`, { mode: 0o600 });
}

for (const language of ["pt-BR", "en"] as const) {
  test(`the result: a card per check with its own icon and word, a card per finding, filters, exports and the agent copy (${language}, keyboard only)`, async ({ page }) => {
    await withServer(page, async ({ fixture, base }) => {
      setLanguage(fixture, language);
      await page.goto(`${base}#/validations/result/${RUN_ID}`);
      await page.reload();
      const words = WORDS[language];

      // The checks: one card each, the state as an icon and a word, the tool, the duration and the findings.
      const cards = page.getByTestId("check-card");
      await expect(cards).toHaveCount(CHECKS.length);
      const icons = new Set<string>();
      for (const c of CHECKS) {
        const card = page.locator(`[data-testid="check-card"][data-stage="${c.id}"]`);
        await expect(card).toHaveAttribute("data-state", c.card);
        await expect(card).toContainText(words[c.card]);
        await expect(card.getByTestId("check-tool")).toHaveText(c.tool);
        await expect(card.getByTestId("check-findings")).toContainText(String(c.findings));
        if ("duration" in c) await expect(card.getByTestId("check-duration")).toContainText(language === "en" ? c.duration.replace(",", ".") : c.duration);
        const pill = card.locator(".pill").first();
        await expect(pill.locator("svg")).toHaveCount(1);
        icons.add(await pill.locator("svg").innerHTML());
      }
      expect(icons.size, "each state has its own icon").toBe(CHECKS.length);

      // The findings: severity, tool, rule, message and a file:line link that opens the file at that line.
      const findings = page.getByTestId("finding-card");
      await expect(findings).toHaveCount(FINDINGS.length);
      const first = findings.first();
      await expect(first.getByTestId("finding-severity")).toHaveText(language === "en" ? "High" : "Alta");
      await expect(first.getByTestId("finding-tool")).toHaveText("mypy");
      await expect(first.getByTestId("finding-rule")).toHaveText("assignment");
      await expect(first.getByTestId("finding-message")).toHaveText("Incompatible types in assignment");
      const location = first.getByTestId("finding-location");
      await expect(location).toHaveText("demo/mod.py:7");
      await expect(location).toHaveAttribute("data-file", "demo/mod.py");
      await expect(location).toHaveAttribute("data-line", "7");
      const href = (await location.getAttribute("href")) as string;
      expect(href).toMatch(/^vscode:\/\/file\/.+demo\/mod\.py:7$/);
      expect(href.replace(/%20/g, " ")).toContain(fixture.dir.replace(/\\/g, "/").replace(/^\//, ""));
      await expect(first.getByTestId("finding-remediation")).toContainText("Annotate the value");

      // The details of a finding open in place from its eye icon, by keyboard, and close again.
      const details = first.getByRole("button", { name: language === "en" ? "Details" : "Detalhes", exact: true });
      await expect(details).toHaveAttribute("aria-expanded", "false");
      await expect(first.getByTestId("finding-details")).toHaveCount(0);
      await press(page, details);
      await expect(details).toHaveAttribute("aria-expanded", "true");
      await expect(first.getByTestId("finding-details")).toContainText("value: int = 'seven'");
      await press(page, details, "Space");
      await expect(first.getByTestId("finding-details")).toHaveCount(0);

      // The verdict says how many findings the failed validation has.
      const spread = page.getByTestId("result-banner-spread");
      await expect(spread).toHaveAttribute("data-findings", String(FINDINGS.length));
      await expect(spread).toContainText(language === "en" ? `${FINDINGS.length} findings` : `${FINDINGS.length} achados`);

      // The search box narrows the findings by rule or by file, by keyboard; the count follows.
      const search = page.getByTestId("filter-search");
      await expect(search).toHaveAccessibleName(language === "en" ? "Search rule or file" : "Buscar regra ou arquivo");
      await search.focus();
      await page.keyboard.insertText("util.py");
      await expect(findings).toHaveCount(1);
      await expect(findings.first().getByTestId("finding-rule")).toHaveText("return-value");
      await search.fill("F401");
      await expect(findings).toHaveCount(1);
      await expect(findings.first().getByTestId("finding-location")).toHaveText("demo/__init__.py:1");
      await search.fill("");
      await expect(findings).toHaveCount(FINDINGS.length);

      // Filters by severity and by tool, by keyboard; the count follows.
      const severity = page.getByTestId("filter-severity");
      await severity.focus();
      await page.keyboard.press("ArrowDown");
      await expect(findings).toHaveCount(1);
      await expect(page.getByTestId("filter-count")).toContainText("1");
      await severity.selectOption("");
      await expect(findings).toHaveCount(FINDINGS.length);
      const tool = page.getByTestId("filter-tool");
      await tool.focus();
      await tool.selectOption("ruff");
      await expect(findings).toHaveCount(1);
      await expect(findings.first().getByTestId("finding-rule")).toHaveText("F401");
      await tool.selectOption("");
      await expect(findings).toHaveCount(FINDINGS.length);

      // The categories are cards under the verdict (no mascot beside the verdict itself), each with its count of findings;
      // choosing one narrows the checks and the findings to it, choosing it again or "Limpar filtro" clears it.
      const strip = page.getByTestId("quality-mascots");
      await expect(strip).toBeVisible();
      await expect(strip).toHaveAttribute("data-variant", "cards");
      await expect(page.getByTestId("result-banner").locator("[data-domain], canvas")).toHaveCount(0);
      const verdictBottom = await page.getByTestId("result-banner").evaluate((e) => e.getBoundingClientRect().bottom);
      expect(await strip.evaluate((e) => e.getBoundingClientRect().top)).toBeGreaterThanOrEqual(verdictBottom);
      const detail = await pageGet(page, `/api/results/${RUN_ID}`);
      const domain = (detail.mascots?.domains ?? []).find((d: any) => d.checks.some((c: any) => CHECKS.some((k) => k.id === c.id)));
      if (domain) {
        const ids = domain.checks.map((c: any) => c.id);
        const inDomain = FINDINGS.filter((f) => ids.includes(f.stageId));
        await expect(strip.getByTestId(`mascot-count-${domain.domain}`)).toContainText(inDomain.length > 0 ? String(inDomain.length) : language === "en" ? "no findings" : "sem achados");
        const card = strip.locator(`.quality-mascot[data-domain="${domain.domain}"]`);
        await press(page, card);
        await expect(card).toHaveAttribute("aria-pressed", "true");
        await expect(cards).toHaveCount(CHECKS.filter((c) => ids.includes(c.id)).length);
        await expect(findings).toHaveCount(inDomain.length);
        // The checks behind the category are open exactly while it is the filter.
        const behind = strip.locator(".quality-mascot-evidence");
        await expect(behind).toHaveCount(1);
        await press(page, card);
        await expect(behind).toHaveCount(0);
        await expect(card).toHaveAttribute("aria-pressed", "false");
        await expect(cards).toHaveCount(CHECKS.length);
        await press(page, card);
        await expect(cards).toHaveCount(CHECKS.filter((c) => ids.includes(c.id)).length);
        await press(page, page.getByRole("button", { name: language === "en" ? "Clear filter" : "Limpar filtro" }));
        await expect(cards).toHaveCount(CHECKS.length);
        await expect(behind).toHaveCount(0);
        await expect(card).toHaveAttribute("aria-expanded", "false");
      }

      // What to do now is in the verdict: the agent copy (the main action), the exports and the run folder as icons,
      // and validating again.
      const verdict = page.getByTestId("result-banner");
      await expect(verdict.getByRole("button", { name: language === "en" ? "Export JSON" : "Exportar JSON" })).toBeVisible();
      await expect(verdict.getByRole("button", { name: language === "en" ? "Export SARIF" : "Exportar SARIF" })).toBeVisible();
      await expect(verdict.getByRole("button", { name: language === "en" ? "Copy for the agent" : "Copiar para o agente" })).toHaveClass(/primary/);
      await expect(verdict.getByRole("button", { name: language === "en" ? "Open the run folder" : "Abrir a pasta da execução" })).toBeVisible();
      await expect(verdict.getByRole("button", { name: language === "en" ? "Validate again" : "Validar de novo" })).toBeVisible();
      // The JSON export still downloads the result.
      const [file] = await Promise.all([page.waitForEvent("download"), press(page, verdict.getByRole("button", { name: language === "en" ? "Export JSON" : "Exportar JSON" }))]);
      expect(file.suggestedFilename()).toBe(`${RUN_ID}.json`);
      // The header: the title of the screen, the run, and the ASVS coverage of this validation as an icon.
      const head = page.getByTestId("result-head");
      await expect(head.getByRole("heading", { level: 1 })).toHaveText(language === "en" ? "Validation result" : "Resultado da validação");
      await expect(head).toContainText(RUN_ID);
      await expect(head.getByRole("link", { name: language === "en" ? "ASVS coverage of this validation" : "Cobertura ASVS desta validação" })).toHaveAttribute("href", `#/validations/coverage/asvs?run=${RUN_ID}`);

      const axe = await new AxeBuilder({ page }).analyze();
      expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
    });
  });
}

for (const language of ["pt-BR", "en"] as const) {
  for (const width of [1280, 375]) {
    test(`informational findings come after the blocking ones, cannot be waived, and requirement labels open the map (${language}, ${width} px, keyboard only)`, async ({ page }) => {
      await withServer(page, async ({ fixture, base }) => {
        setLanguage(fixture, language);
        await page.setViewportSize({ width, height: 900 });
        const en = language === "en";
        await page.goto(`${base}#/validations/result/${MIXED_RUN}`);
        await page.reload();

        // The verdict counts the blocking finding only and adds how many are informational.
        const title = page.getByTestId("result-banner-title");
        await expect(title).toContainText(en ? "Rejected" : "Reprovado");
        await expect(page.getByTestId("result-banner-informational")).toHaveText(en ? "and 2 informational" : "e 2 informativos");

        // Blocking first, then the informational ones under their own heading.
        const blocking = page.getByTestId("finding-cards").getByTestId("finding-card");
        await expect(blocking).toHaveCount(1);
        await expect(blocking.first().getByTestId("finding-rule")).toHaveText("jgates.python.weak-hash");
        // On a wide screen a finding is one row under the names of the columns: the message, then where, then the
        // actions, left to right on one line; on a narrow one the same finding stacks (checked by the screens' scans).
        if ((page.viewportSize()?.width ?? 0) >= 900) {
          await expect(page.locator(".res-findings-head").first()).toBeVisible();
          const boxes = await blocking.first().evaluate((row) => {
            const box = (testid: string) => row.querySelector(`[data-testid="${testid}"]`)!.getBoundingClientRect();
            const [message, where, row0] = [box("finding-message"), box("finding-location"), row.getBoundingClientRect()];
            return { messageLeft: message.left, messageRight: message.right, whereLeft: where.left, whereTop: where.top, rowTop: row0.top, rowBottom: row0.bottom };
          });
          expect(boxes.whereLeft, "the place sits to the right of the message").toBeGreaterThan(boxes.messageLeft);
          expect(boxes.whereTop).toBeGreaterThanOrEqual(boxes.rowTop);
          expect(boxes.whereTop).toBeLessThan(boxes.rowBottom);
        }
        const section = page.getByTestId("informational-findings");
        await expect(section.getByRole("heading", { name: en ? "Informational findings (2)" : "Achados informativos (2)" })).toBeVisible();
        await expect(section).toContainText(en ? "does not block the validation" : "não bloqueia a validação");
        const info = section.getByTestId("finding-card");
        await expect(info).toHaveCount(2);
        const order = await page.evaluate(() => {
          const a = document.querySelector('[data-testid="finding-cards"]')!;
          const b = document.querySelector('[data-testid="informational-findings"]')!;
          return a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING;
        });
        expect(order, "informational findings come after the blocking ones").toBeTruthy();

        // Waive stays on the blocking finding and is never offered on an informational one.
        const waive = en ? "Waive" : "Dispensar";
        await expect(blocking.first().getByRole("button", { name: waive })).toHaveCount(1);
        await expect(section.getByRole("button", { name: waive })).toHaveCount(0);

        // Requirement labels: links to the map's row, never a statement that a requirement is or is not met.
        const labels = info.first().getByTestId("finding-requirement");
        await expect(labels).toHaveCount(2);
        await expect(labels.first()).toHaveText("ASVS V3.3.1");
        await expect(labels.first()).toHaveAttribute("href", "#/validations/coverage/asvs?requirement=V3.3.1");
        await expect(labels.nth(1)).toHaveAttribute("href", "#/validations/coverage/asvs?requirement=V6.2.1");
        await expect(info.nth(1).getByTestId("finding-requirement")).toHaveCount(0);
        await expect(blocking.first().getByTestId("finding-requirement")).toHaveText("ASVS V11.4.2");
        const sentence = (await page.getByTestId("finding-requirements").first().innerText()).toLowerCase();
        expect(sentence).not.toMatch(/\b(met|not met|atendid|cumpr|compliant|conforme)/);
        await noSidewaysScroll(page, "result with informational findings");

        // The keyboard opens the link; the address carries the requirement.
        await press(page, labels.first());
        await expect(page).toHaveURL(/requirement=V3\.3\.1/);
        // The map is loaded on demand: axe looks at it only once its screen is there.
        await expect(page.getByTestId("asvs-screen")).toBeVisible();
        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

        const axe = await new AxeBuilder({ page }).analyze();
        expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
      });
    });
  }

  test(`a run with only informational findings reads as approved with their count (${language})`, async ({ page }) => {
    await withServer(page, async ({ fixture, base }) => {
      setLanguage(fixture, language);
      const en = language === "en";
      await page.goto(`${base}#/validations/result/${INFO_ONLY_RUN}`);
      await page.reload();
      await expect(page.getByTestId("result-banner")).toHaveAttribute("data-kind", "passed");
      await expect(page.getByTestId("result-banner-title")).toContainText(en ? "Approved and 2 informational" : "Aprovado e 2 informativos");
      await expect(page.getByTestId("finding-cards")).toHaveCount(0);
      await expect(page.getByTestId("informational-findings").getByTestId("finding-card")).toHaveCount(2);
    });
  });
}

for (const language of ["pt-BR", "en"] as const) {
  for (const width of [1280, 375]) {
    for (const theme of ["light", "dark"] as const) {
      test(`Review findings are separate and can be marked as reviewed (${language}, ${width} px, ${theme}, keyboard only)`, async ({ page }) => {
        await withServer(page, async ({ fixture, base }) => {
          setLanguage(fixture, language);
          const prefs = path.join(fixture.home, "preferences.json");
          fs.writeFileSync(prefs, JSON.stringify({ ...JSON.parse(fs.readFileSync(prefs, "utf8")), theme }));
          const en = language === "en";
          await page.setViewportSize({ width, height: 900 });
          await page.goto(`${base}#/validations/result/${MIXED_RUN}`);
          await page.reload();
          await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
          await expect(page.getByTestId("result-banner-informational")).toContainText("2");
          await expect(page.getByTestId("result-banner-review")).toHaveText(en ? "and 2 to review" : "e 2 para revisar");
          await expect(page.getByTestId("result-banner")).toContainText(en ? "1 point to take care of before approving." : "1 ponto para cuidar antes de aprovar.");
          await expect(page.getByRole("heading", { name: en ? "Blocking and waived findings" : "Achados bloqueantes e dispensados", exact: true })).toBeVisible();
          await expect(page.getByRole("heading", { name: en ? "Informational findings (2)" : "Achados informativos (2)", exact: true })).toBeVisible();
          const section = page.getByTestId("review-findings");
          await expect(section.getByRole("heading")).toHaveText(en ? "To review (2)" : "Para revisar (2)");
          await expect(section.getByTestId("finding-card")).toHaveCount(2);
          await expect(section.getByRole("button", { name: en ? "Waive" : "Dispensar", exact: true })).toHaveCount(0);
          await expect(section.getByTestId("finding-requirement").first()).toHaveAttribute("href", "#/validations/coverage/asvs?requirement=V3.3.1");
          expect(await page.evaluate(() => !!(document.querySelector('[data-testid="informational-findings"]')!.compareDocumentPosition(document.querySelector('[data-testid="review-findings"]')!) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
          const action = en ? "Mark as reviewed" : "Marcar como revisado";
          await press(page, section.getByRole("button", { name: action }).first());
          const dialog = page.getByRole("dialog");
          await expect(dialog.getByRole("heading", { name: action, exact: true })).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(dialog).toHaveCount(0);
          await press(page, section.getByRole("button", { name: action }).first());
          await press(page, dialog.getByTestId("waive-preset-90"));
          await dialog.getByTestId("waive-reason").focus();
          await page.keyboard.insertText("Protection confirmed in the surrounding application");
          await expect(dialog.getByTestId("waive-entry-diff")).toContainText(REVIEW_PACK[0].ruleId);
          await noSidewaysScroll(page, "review dialog");
          await press(page, dialog.getByTestId("waive-save"));
          await expect(dialog).toHaveCount(0);
          await expect(section.getByTestId("finding-card")).toHaveCount(1);
          await expect(page.getByTestId("result-banner-review")).toContainText("1");
          const reviewed = page.getByTestId("finding-cards").getByTestId("finding-card").filter({ has: page.getByTestId("finding-rule").filter({ hasText: REVIEW_PACK[0].ruleId }) });
          await expect(reviewed).toContainText(en ? "Reviewed" : "Revisado");
          await expect(reviewed.getByTestId("waive-undo")).toBeVisible();
          await noSidewaysScroll(page, "reviewed finding");
          expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
          // Undo returns the occurrence to its own heading and count without changing the stored run.
          await press(page, reviewed.getByTestId("waive-undo"));
          await expect(section.getByTestId("finding-card")).toHaveCount(2);
          await page.goto(`${base}#/validations/result/${INFO_ONLY_RUN}`);
          await expect(page.getByTestId("informational-findings")).toBeVisible();
          await expect(page.getByTestId("review-findings")).toHaveCount(0);
          await expect(page.getByTestId("result-banner-review")).toHaveCount(0);
        });
      });
    }

    test(`history counts and compares Review findings apart (${language}, ${width} px, keyboard only)`, async ({ page }) => {
      await withServer(page, async ({ fixture, base }) => {
        setLanguage(fixture, language);
        const en = language === "en";
        await page.setViewportSize({ width, height: 900 });
        await page.goto(`${base}#/validations`);
        await page.reload();
        const head = page.locator(`tr[data-run="${MIXED_RUN}"]`);
        await expect(head.getByTestId("history-review-count")).toHaveText(en ? "2 to review" : "2 para revisar");
        await press(page, head.getByRole("checkbox"), "Space");
        await press(page, page.locator(`tr[data-run="${REVIEW_BASE_RUN}"]`).getByRole("checkbox"), "Space");
        await press(page, page.getByRole("button", { name: en ? "Compare the two chosen" : "Comparar as duas escolhidas" }));
        const panel = page.getByTestId("history-compare-review");
        await expect(panel.getByRole("heading", { name: en ? "To review" : "Para revisar", exact: true })).toBeVisible();
        for (const [kind, rule] of [["new", REVIEW_PACK[1].ruleId], ["kept", REVIEW_PACK[0].ruleId], ["resolved", "jgates.python.cookie-by-default"]]) {
          const group = panel.locator(`[data-compare="${kind}-review"]`);
          await expect(group.locator("li")).toHaveCount(1);
          await expect(group.locator("li")).toContainText(rule);
          await expect(group.locator(".pill").first()).toHaveText("1");
          await expect(page.locator(`[data-compare="${kind}"]`)).not.toContainText(rule);
          await expect(page.locator(`[data-compare="${kind}-informational"]`)).not.toContainText(rule);
        }
        await noSidewaysScroll(page, "history Review comparison");
        expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
      });
    });
  }
}

for (const width of [1280, 375]) {
  test(`the run page is a summary, one step table and closed logs; it is short and nothing is cut (${width} px)`, async ({ page }) => {
    await withServer(page, async ({ base }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${base}#/runs/${RUN_ID}`);
      await expect(page.locator('tr[data-step="ruff#lint"]')).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId("result-banner")).toBeVisible();

      // The header says how the run ended and opens its result; each step's state is an icon and a word.
      await expect(page.getByTestId("run-head").getByRole("heading", { level: 1 })).toHaveText("Validação concluída");
      await expect(page.getByTestId("run-open-result")).toHaveAttribute("href", `#/validations/result/${RUN_ID}`);
      await expect(page.locator('tr[data-step="ruff#lint"] .pill svg')).toHaveCount(1);
      await expect(page.locator('tr[data-step="ruff#lint"] .pill')).toContainText("Concluída");

      // A summary first, then one step table; the checks are not listed a second time.
      await expect(page.getByTestId("run-state")).toBeVisible();
      await expect(page.getByTestId("check-cards")).toHaveCount(0);
      await expect(page.getByRole("table")).toHaveCount(1);
      const summaryTop = await page.locator(".run-summary").evaluate((e) => e.getBoundingClientRect().top);
      const tableTop = await page.locator(".vrun-steps-card").evaluate((e) => e.getBoundingClientRect().top);
      expect(summaryTop).toBeLessThan(tableTop);

      // Logs stay closed until opened, also the one of the step that errored.
      await expect(page.locator(".step-log")).toHaveCount(0);
      await expect(page.getByRole("region", { name: /^Log de / })).toHaveCount(0);
      const toggle = page.getByRole("button", { name: "Ver log de pytest" });
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await press(page, toggle);
      await expect(page.getByRole("region", { name: "Log de pytest" })).toBeVisible();
      await press(page, page.getByRole("button", { name: "Ocultar log de pytest" }), "Space");
      await expect(page.getByRole("region", { name: "Log de pytest" })).toHaveCount(0);

      await noSidewaysScroll(page, "run page");
      const height = await page.evaluate(() => document.documentElement.scrollHeight);
      const newChecks = page.getByTestId("new-checks");
      await expect(newChecks).toBeVisible();
      await expect(newChecks).not.toHaveAttribute("open", "");
      if (width === 1280) {
        const warnings = page.getByRole("region", { name: "Avisos (1)" });
        await expect(warnings.getByRole("heading", { name: "Avisos (1)" })).toBeVisible();
        await expect(warnings.getByRole("listitem")).toHaveCount(1);
        // QA-31 gives the warning its own heading, column labels and spacing.
        expect(height, "height of the run page and separate warning group at 1280 px").toBeLessThan(3100 + 140);
      }

      // No column is cut: every cell is inside the card of the table.
      const card = await page.locator(".vrun-steps-card").evaluate((e) => e.getBoundingClientRect().right);
      const cells = await page.locator(".vrun-steps-card td, .vrun-steps-card th").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().right));
      for (const right of cells) expect(right).toBeLessThanOrEqual(card + 0.5);

      const summary = newChecks.locator("summary");
      const explanation = newChecks.locator("p");
      const checks = newChecks.getByRole("list");
      await summary.press("Enter");
      await expect(checks).toBeVisible();
      const [title, lead, list] = await Promise.all([summary.boundingBox(), explanation.boundingBox(), checks.boundingBox()]);
      expect(lead!.y).toBeGreaterThanOrEqual(title!.y + title!.height);
      expect(list!.y).toBeGreaterThanOrEqual(lead!.y + lead!.height);
      await noSidewaysScroll(page, "expanded new checks");
      await summary.press("Enter");
      await expect(explanation).toBeHidden();

      if (width === 375) {
        // The table becomes stacked cards: each row a block, each value under its label.
        expect(await page.locator('tr[data-step="ruff#lint"]').evaluate((e) => getComputedStyle(e).display)).toBe("block");
        expect(await page.locator('tr[data-step="ruff#lint"] td').first().evaluate((e) => getComputedStyle(e, "::before").content)).toMatch(/Estado/);
      } else {
        expect(await page.locator('tr[data-step="ruff#lint"]').evaluate((e) => getComputedStyle(e).display)).toBe("table-row");
      }
    });
  });
}

test("the overview names the next step after a validation that did not pass, its tiles name the checks, and Ambiente opens with the doctor", async ({ page }) => {
  await withServer(page, async ({ base }) => {
    await page.goto(`${base}#/overview`);
    await expect(page.getByTestId("last-run")).toBeVisible();

    // The first step (after the environment's, when it has one) is to open the result: in the list of the project's
    // steps and, when the environment needs nothing, as the next step block with the page's one primary action.
    const step = page.locator('[data-testid="next-steps"] li[data-step="result"]');
    await expect(step).toHaveCount(1);
    await expect(step).toContainText("Reprovado");
    await expect(step.locator('a[href="#/validations/result/' + RUN_ID + '"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="next-steps"] li[data-step="03"]')).toHaveAttribute("data-pending", "false");
    await expect(page.getByText("Em dia", { exact: true })).toHaveCount(0);
    const next = page.getByTestId("next-step");
    await expect(next).toBeVisible();
    const fromEnvironment = (await next.getAttribute("data-next")) === "readiness";
    if (fromEnvironment) await page.getByTestId("overview-road").locator("summary").click();
    const block = fromEnvironment ? step : next;
    if (!fromEnvironment) {
      await expect(next).toHaveAttribute("data-next", "result");
      await expect(next).toContainText("Reprovado");
      // A verdict never has a category mascot beside it: an icon instead.
      await expect(next.locator("[data-mascot], [data-domain]")).toHaveCount(0);
    }
    const open = block.getByRole("link", { name: "Abrir o resultado" });
    await expect(open).toBeVisible();
    await expect(open).toHaveAttribute("href", `#/validations/result/${RUN_ID}`);

    // The tiles carry the name of the check and its state in words.
    for (const c of CHECKS) {
      const tile = page.locator(`[data-testid="stage-segments"] li[data-stage="${c.id}"]`);
      await expect(tile).toContainText(c.label);
      await expect(tile).toHaveAttribute("data-state", c.state);
    }
    await expect(page.locator('li[data-stage="codeql#sast"]')).toContainText("Bloqueada");
    await press(page, open);
    await expect(page).toHaveURL(new RegExp(`#/validations/result/${RUN_ID}`));
    await expect(page.getByTestId("result-banner")).toBeVisible();

    // Ambiente: the doctor is its header, and the CodeQL link of the doctor card lands on its section.
    await page.goto(`${base}#/environment?section=codeql`);
    const head = page.getByTestId("env-head");
    await expect(head).toBeVisible();
    await expect(head.locator('[data-mascot="doctor"]')).toHaveCount(1);
    await expect(head.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.locator("#env-h-codeql")).toBeFocused();
  });
});

test("History rows are stacked cards at 375 px and a table at 1280 px", async ({ page }) => {
  await withServer(page, async ({ base }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${base}#/validations`);
    const row = page.locator(`tr[data-run="${RUN_ID}"]`);
    await expect(row).toBeVisible();
    expect(await row.evaluate((e) => getComputedStyle(e).display)).toBe("table-row");

    await page.setViewportSize({ width: 375, height: 800 });
    expect(await row.evaluate((e) => getComputedStyle(e).display)).toBe("block");
    expect(await page.locator("thead").first().evaluate((e) => e.getBoundingClientRect().width)).toBeLessThanOrEqual(1);
    await expect(row.locator("td[data-label]").first()).toBeVisible();
    const box = await row.evaluate((e) => {
      const r = e.getBoundingClientRect();
      return { left: r.left, right: r.right };
    });
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(375);
    await noSidewaysScroll(page, "history");
    // The link of the run is still reachable by keyboard and opens its result.
    await press(page, row.getByRole("link", { name: RUN_ID }));
    await expect(page).toHaveURL(new RegExp(`#/validations/result/${RUN_ID}`));
  });
});
