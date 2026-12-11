import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { MAIN, REPO, createGateFixture, openApp, startGateServer, type GateFixture } from "./support";

const AT = "2026-11-27T22:00:00.000Z";
const QUALITY = "run_20261127T220000Z_c1000001";
const PLAIN_QUALITY = "run_20261127T220000Z_c1000002";
const SEQUENCE = "seq_20261127T220000Z_c1000001";
const REVIEW = "sem_20261127T220000Z_c1000001";
const MODEL = "scripted-model";
const DIAGNOSTIC = "The review response did not match the required output.";

async function withApp(
  page: Page,
  language: "pt-BR" | "en",
  body: (base: string, fixture: GateFixture) => Promise<void>,
) {
  const fixture = createGateFixture();
  let server: Awaited<ReturnType<typeof startGateServer>> | undefined;
  try {
    fs.writeFileSync(path.join(fixture.home, "preferences.json"), JSON.stringify({ schemaVersion: 1, language, theme: "system" }));
    server = await startGateServer(fixture);
    await body(await openApp(page, server), fixture);
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

const EVENTS = [
  "created", "preflight", "quality-starting", "quality-started", "quality-reused",
  "quality-finished", "quality-not-started", "advance-requested", "transition",
  "semantic-started", "semantic-finished", "semantic-not-started", "cancel",
];

const STORED_REASON = `The source changed after Quality run ${QUALITY}: its approval is stale. Run Quality again for this sequence, or select Semantic only for the new state.`;

for (const language of ["pt-BR", "en"] as const) {
  const portuguese = language === "pt-BR";

  test(`89: the combined plan localizes its General review method (${language})`, async ({ page }) => {
    await withApp(page, language, async (base) => {
      await page.goto(`${base}#/validations/choose`);
      await page.getByTestId("gate-choice").getByRole("radio", {
        name: portuguese ? "Quality e depois Semantic" : "Quality, then Semantic",
      }).check();
      const planResponse = page.waitForResponse((r) => r.url().endsWith("/api/sequence/plan") && r.ok());
      await page.getByRole("button", { name: portuguese ? "Continuar: ver o plano" : /continue.*plan/i }).click();
      const body = await (await planResponse).json();
      expect(body.plan.semantic.methods.map((method: { id: string }) => method.id)).toContain("general-review");
      await expect(page.getByTestId("sequence-semantic-methods")).toHaveText(portuguese ? "Revisão geral" : "General review");
    });
  });

  test(`89: known timeline transitions are localized and keep their event IDs (${language})`, async ({ page }) => {
    await withApp(page, language, async (base) => {
      await serveSequence(page, EVENTS);
      await page.goto(`${base}#/sequence/${SEQUENCE}`);
      const catalog: Record<string, string> = JSON.parse(fs.readFileSync(
        path.join(REPO, "jgates", "ui", "src", "screens", "sequence", `messages.${language}.json`), "utf8",
      ));
      const timeline = page.locator("li[data-event]");
      await expect(timeline).toHaveCount(EVENTS.length);
      expect(await timeline.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-event")))).toEqual(EVENTS);
      for (const event of EVENTS) {
        const label = catalog[`seq_event_${event.replace(/-/g, "_")}`];
        expect.soft(label, `${language} label for ${event}`).toBeTruthy();
        const text = await page.locator(`li[data-event="${event}"]`).innerText();
        if (label) expect.soft(text.split(" · ").at(-1), `visible label for ${event}`).toBe(label);
      }
    });
  });

  test(`89: the stale-source reason uses the selected locale and linked Quality run (${language})`, async ({ page }) => {
    await withApp(page, language, async (base) => {
      await serveSequence(page, ["quality-finished", "advance-requested", "semantic-not-started"]);
      await page.goto(`${base}#/sequence/${SEQUENCE}`);
      const notice = page.getByTestId("semantic-not-started");
      await expect(notice.getByText("SOURCE_CHANGED", { exact: true })).toBeVisible();
      await expect(notice.locator("p").first()).toContainText(QUALITY);
      await expect(notice.locator("p").first()).toContainText(portuguese ? /fonte mudou/i : /source changed/i);
      await expect(page.getByTestId("sequence-quality")).toHaveAttribute("data-state", "passed");
      await expect(page.getByTestId("sequence-semantic")).toHaveAttribute("data-state", "not-started");
    });
  });
}

async function serveSequence(page: Page, events: string[]) {
  await page.route(`**/api/sequences/${SEQUENCE}`, (route) => route.fulfill({ json: {
    sequence: {
      sequenceId: SEQUENCE,
      lifecycle: "settled",
      record: {
        status: "paused", selectedGates: ["quality", "semantic"],
        runs: [{ gate: "quality", runId: QUALITY }], reason: { code: "SOURCE_CHANGED", message: STORED_REASON },
      },
      details: {
        quality: { runId: QUALITY, decision: "passed", complete: true, reduced: false },
        semantic: null, assessment: null, coverage: null,
        timeline: events.map((event) => ({ at: AT, event })),
      },
    },
  } }));
}

const FINDING_TITLE = "The parser drops the last item";
const LOCATION = { path: "demo/mod.py", line: 1 };
const FINDING = {
  id: "finding-1", title: FINDING_TITLE, detail: "The loop ends before processing the last item.",
  severity: "important", category: "correctness", confirmation: "confirmed", locations: [LOCATION],
};

async function serveReview(page: Page, decision: "incomplete" | "passed", withFinding: boolean) {
  const findings = withFinding ? [FINDING] : [];
  const complete = decision === "passed";
  const method = "general-review";
  const calls = withFinding ? 1 : 0;
  const usage = { calls, durationMs: 1000 };
  await page.route(`**/api/semantic/runs/${REVIEW}/report`, (route) => route.fulfill({ json: {
    status: "OK",
    mascots: { schemaVersion: 1, runId: REVIEW, running: false, cancelled: false, mascots: [] },
    report: {
      runId: REVIEW, lifecycle: "settled", decision, complete, partial: !complete,
      reviewState: null, code: null, focus: null, reason: null, explanation: null, summary: null, purpose: method,
      rigor: "standard", methods: [method], provider: "mock", model: MODEL, mode: "full",
      units: { examinedNow: [], reused: [], unresolved: [], outOfScope: [], withFindings: [] },
      scope: { subjects: 1, toExamine: 1, covered: withFinding ? 1 : 0, repositoryFiles: 1, claim: null, completion: withFinding ? 100 : 0, repositoryCoverage: withFinding ? 100 : 0, inheritedCoverage: null },
      investigation: null,
      findings: findings.map((finding) => ({
        message: finding.title, severity: finding.severity, category: finding.category,
        confirmation: finding.confirmation, ...LOCATION,
      })),
      asvsReview: null, dependencyDeployment: null,
      reproduction: { reproduces: null, counts: { confirmed: 0, attempted: 0, none: 0 }, runs: [] },
      reproducible: false, resumedFrom: null, selection: null,
      confirmation: { confirmed: findings.length, "needs-validation": 0, rejected: 0 },
      severity: withFinding ? { important: 1 } : {}, usage: { ...usage, cost: null, tokens: null, budget: null },
      resume: { available: false, code: "RESUME_RUN_COMPLETE" },
    },
  } }));
  await page.route(`**/api/semantic/runs/${REVIEW}/final-report`, (route) => route.fulfill({ json: {
    status: "OK",
    report: {
      schemaVersion: 1, kind: "run", id: REVIEW, live: false, workspace: { name: null },
      startedAt: AT, finishedAt: AT, provider: "mock", model: MODEL, rigor: "standard", scope: "full",
      counts: { waiting: 0, running: 0, passed: Number(complete), failed: 0, incomplete: Number(!complete), invalid: 0, cancelled: 0, "not-applicable": 0, "not-run": 0 },
      reviews: [{ runId: REVIEW, method, state: decision, complete, reason: null, explanation: null, findings: findings.length, ...usage }],
      records: findings.length,
      findings: findings.map((finding) => ({
        ...finding, key: finding.id, records: 1, sources: [{ runId: REVIEW, method }],
        safe: { title: finding.title, detail: finding.detail },
      })),
      usage,
    },
  } }));
}

for (const { decision, withFinding } of [
  { decision: "incomplete", withFinding: false },
  { decision: "incomplete", withFinding: true },
  { decision: "passed", withFinding: true },
] as const) {
  test(`QA-51: a settled ${decision} review with ${withFinding ? "one finding" : "zero findings"} offers copy and both report formats`, async ({ page }) => {
    await withApp(page, "en", async (base) => {
      await serveReview(page, decision, withFinding);
      await page.goto(`${base}#/semantic/results/${REVIEW}`);
      await expect(page.getByTestId("semantic-results")).toHaveAttribute("data-decision", decision);
      if (withFinding) await expect(page.getByRole("rowheader", { name: new RegExp(`^${FINDING_TITLE}\\b`) })).toBeVisible();
      await expect(page.getByTestId("semfin-copy")).toBeVisible();

      const jsonIcon = page.getByRole("button", { name: "Export JSON" }).locator("svg path");
      const markdownIcon = page.getByRole("button", { name: "Export Markdown" }).locator("svg path");
      await expect(jsonIcon).toBeVisible();
      await expect(markdownIcon).toBeVisible();
      expect(await jsonIcon.getAttribute("d")).not.toBe(await markdownIcon.getAttribute("d"));

      for (const [button, extension] of [["semfin-json", "json"], ["semfin-markdown", "md"]] as const) {
        const action = page.getByTestId(button);
        await expect(action).toBeVisible();
        const [download] = await Promise.all([page.waitForEvent("download"), action.click()]);
        expect(download.suggestedFilename()).toBe(`${REVIEW}.${extension}`);
        const content = fs.readFileSync(await download.path(), "utf8");
        if (extension === "json") {
          const report = JSON.parse(content);
          expect(report.reviews).toEqual([expect.objectContaining({ runId: REVIEW, state: decision, findings: Number(withFinding) })]);
          expect(report.findings.map((finding: { title: string }) => finding.title)).toEqual(withFinding ? [FINDING_TITLE] : []);
        } else {
          expect(content).toContain(REVIEW);
          expect(content).toMatch(decision === "incomplete" ? /^- Reviews: 1 incomplete$/m : /^- Reviews: 1 approved$/m);
          if (withFinding) expect(content).toContain(FINDING_TITLE);
        }
      }
    });
  });
}

async function writeQualityResult(fixture: GateFixture, runId: string, withAdvisory: boolean) {
  const { workspaceId } = await import(pathToFileURL(path.join(path.dirname(MAIN), "..", "core", "ids", "index.js")).href);
  const id = workspaceId(fixture.dir);
  const runDir = path.join(fixture.home, "workspaces", id, "runs", runId);
  fs.mkdirSync(path.join(runDir, "logs"), { recursive: true });
  fs.writeFileSync(path.join(runDir, "result.json"), JSON.stringify({
    schemaVersion: 1, runId, tool: "jgates", version: "0.0.0", startedAt: AT, finishedAt: AT,
    workspace: { id, path: fixture.dir }, runDir,
    selection: { adapter: "plan", options: {}, overrides: [], profile: "minimal", scope: "workspace" },
    decision: "passed", complete: true, reduced: false, exitCode: 0, blockingViolations: 0,
    requirements: [], stages: [{ id: "ruff#lint", label: "Ruff", adapter: "ruff", state: "completed", findings: 0 }],
    findings: [], metrics: [], unsatisfied: [], warnings: [], disabled: [],
    workspaceChanges: { checked: true, added: [], modified: [], removed: [] },
    artifacts: { result: "result.json", logs: [], outputs: [] },
    ...(withAdvisory ? { semantic: {
      requested: true, separateFromDecision: true, state: "invalid", provider: "mock", model: MODEL, calls: 1, reason: DIAGNOSTIC,
    } } : {}),
  }));
  fs.writeFileSync(path.join(runDir, "events.jsonl"), JSON.stringify({
    schemaVersion: 1, runId, sequence: 1, type: "run-finished", at: AT, data: { decision: "passed" },
  }) + "\n");
}

for (const view of ["validations/result", "runs"]) {
  test(`QA-57: ${view} shows an invalid advisory separately from Quality approval`, async ({ page }) => {
    await withApp(page, "en", async (base, fixture) => {
      await writeQualityResult(fixture, QUALITY, true);
      await page.goto(`${base}#/${view}/${QUALITY}`);
      const banner = page.getByTestId("result-banner");
      await expect(banner).toHaveAttribute("data-kind", "passed");
      await expect(banner).toContainText("Approved");
      await expect(banner).not.toContainText(DIAGNOSTIC);
      const card = page.getByRole("region", { name: "Attached advisory AI review" });
      await expect(card.getByText(DIAGNOSTIC, { exact: true })).toBeVisible();
      await expect(card.locator(".pill")).toHaveText(/invalid/i);
      await expect(card).toContainText(MODEL);
      await expect(card.getByText("1 model call", { exact: true })).toBeVisible();
    });
  });
}

test("QA-57: a Quality result without stored Semantic data has no advisory card", async ({ page }) => {
  await withApp(page, "en", async (base, fixture) => {
    await writeQualityResult(fixture, PLAIN_QUALITY, false);
    for (const view of ["validations/result", "runs"]) {
      await page.goto(`${base}#/${view}/${PLAIN_QUALITY}`);
      await expect(page.getByTestId("result-banner")).toHaveAttribute("data-kind", "passed");
      await expect(page.getByRole("heading", { name: /attached.*review|advisory review/i })).toHaveCount(0);
    }
  });
});
