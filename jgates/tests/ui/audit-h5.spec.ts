import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { openApp, pageGet, reloadPage, startServer, wizardFixture, type Fixture, type UiServer } from "./support";

const capabilities = ["unit", "coverage", "properties"];
const previousSteps = ["docker", "tools", "project", "profile", "dependencies"];

function seedSetup(fixture: Fixture, server: UiServer, step: "tools" | "dependencies" | "review") {
  const workspace = path.join(fixture.home, "workspaces", server.info.workspace.id);
  const done = previousSteps.slice(0, step === "tools" ? 1 : 4);
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "setup.json"), JSON.stringify({
    schemaVersion: 1,
    step,
    done,
    skipped: step === "review" ? ["dependencies"] : [],
    dependencies: step === "review" ? "skipped" : "idle",
  }));
}

function seedReadyTools(fixture: Fixture) {
  const engine = path.dirname(fixture.env.JGATES_CONTAINER_RUNTIME!);
  fs.writeFileSync(path.join(engine, "pull-attempts"), "1");
  fs.writeFileSync(path.join(engine, "objects.json"), JSON.stringify({
    volumes: [{ name: "jgates-data", labels: {} }],
  }));
  const dataVolume = path.join(engine, "volumes", "jgates-data");
  fs.mkdirSync(dataVolume, { recursive: true });
  const fetchedAt = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const databases = Object.fromEntries(["trivy", "osv", "govulndb", "rustsec", "grype", "kubescape"].map(
    (id) => [id, { fetchedAt, source: `fake://${id}` }],
  ));
  fs.writeFileSync(path.join(dataVolume, "jgates-data.json"), JSON.stringify({ schemaVersion: 1, databases }));
}

function balancedProject(fixture: Fixture, disablePytest = false) {
  fs.writeFileSync(fixture.pyproject, [
    "[project]",
    'name = "demo"',
    'version = "0.1.0"',
    'requires-python = ">=3.11"',
    'dependencies = ["pytest", "pytest-cov", "hypothesis"]',
    "",
    "[tool.pytest.ini_options]",
    'testpaths = ["tests"]',
    "",
  ].join("\n"));
  const config = path.join(fixture.dir, ".jgates");
  fs.mkdirSync(config);
  fs.writeFileSync(path.join(fixture.dir, "jgates.yml"),
    [
      "schemaVersion: 1",
      "extends: [.jgates/profiles.yml]",
      "selection:",
      "  profile: standard",
      "templates:",
      "  - id: python-pytest",
      "    source: builtin:python-pytest",
      "    activation: always",
      "",
    ].join("\n"));
  fs.writeFileSync(path.join(config, "profiles.yml"), [
    "schemaVersion: 1",
    "profiles:",
    "  standard:",
    "    extends: builtin:standard",
    "    checks:",
    ...capabilities.map((cap) => `      capability:${cap}: { enabled: true, when: available }`),
    ...(disablePytest ? ["      tool:pytest: { enabled: false }"] : []),
    "",
  ].join("\n"));
  fs.mkdirSync(path.join(fixture.dir, "tests"));
  fs.writeFileSync(path.join(fixture.dir, "tests", "test_demo.py"), "def test_one():\n    assert True\n");
}

async function openStep(page: Page, fixture: Fixture, server: UiServer, step: Parameters<typeof seedSetup>[2]) {
  seedSetup(fixture, server, step);
  const base = await openApp(page, server);
  await page.goto(`${base}#/setup`);
  await expect(page.getByTestId(`wizard-step-${step}`)).toBeVisible();
}

test("69: present tools and databases say they are ready and Continue opens Project", async ({ page }) => {
  const fixture = wizardFixture("en");
  let server: UiServer | undefined;
  try {
    seedReadyTools(fixture);
    server = await startServer(fixture);
    await openStep(page, fixture, server, "tools");
    const tools = page.getByTestId("wizard-step-tools");
    const lead = tools.locator(".wizard-lead");
    await expect(tools.getByTestId("wizard-data-state").filter({ hasText: /Up to date/i })).toHaveCount(6);
    await expect(tools.getByTestId("wizard-download")).toHaveAttribute("data-state", "ready");
    await expect(tools.getByTestId("wizard-tools-doctor")).toHaveAttribute("data-state", "ok");
    await expect.soft(lead).toContainText(/tools are ready/i);
    await expect.soft(lead).not.toContainText(/download/i);
    const next = tools.getByRole("button", { name: "Continue", exact: true });
    await expect(next).toHaveClass(/\bprimary\b/);
    await next.click();
    await expect(page.getByTestId("wizard-step-project")).toBeVisible();
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
});

function installCount(fixture: Fixture) {
  const log = path.join(path.dirname(fixture.env.JGATES_CONTAINER_RUNTIME!), "calls.jsonl");
  return fs.readFileSync(log, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as string[])
    .filter((args) => args[0] === "run" && args.includes("org.jgates.kind=deps") &&
      args.some((arg) => arg.startsWith("JGATES_DEPS_KEY="))).length;
}

for (const failed of [false, true]) {
  test(`104: Review shows ${failed ? "Failed after a failed preparation" : "Ready after preparing skipped dependencies and reuses the volume"}`, async ({ page }) => {
    test.setTimeout(180_000);
    const fixture = wizardFixture("en");
    let server: UiServer | undefined;
    try {
      seedReadyTools(fixture);
      balancedProject(fixture);
      if (failed) {
        // The engine client filters test-only variables before launching the fake.
        const runtime = fixture.env.JGATES_CONTAINER_RUNTIME!;
        const wrapper = fs.readFileSync(runtime, "utf8");
        fs.writeFileSync(runtime, `process.env.FAKE_DOCKER_DEPS_EXIT = "1";\n${wrapper}`);
      }
      server = await startServer(fixture);
      await openStep(page, fixture, server, "dependencies");
      await page.getByRole("button", { name: "Skip for now", exact: true }).click();
      const preparation = page.getByTestId("wizard-preparation");
      const dependencyPhase = preparation.locator('[data-phase="dependencies"]');
      const pending = preparation.locator('[data-pending="dependencies"]');
      await expect(dependencyPhase).toHaveText(/Project dependencies\s*Skipped/);
      const installsBefore = installCount(fixture);
      await pending.getByRole("button", { name: "Prepare the dependencies", exact: true }).click();

      if (failed) {
        await expect(pending.getByTestId("job-action")).toHaveAttribute("data-state", "failed");
        await expect(dependencyPhase).toHaveText(/Project dependencies\s*Failed/);
        return;
      }

      await expect(pending).toHaveCount(0, { timeout: 60_000 });
      await expect.soft(dependencyPhase).toHaveText(/Project dependencies\s*Ready/);
      await expect(preparation.getByText("Nothing is left to prepare.", { exact: true })).toBeVisible();
      expect(installCount(fixture)).toBe(installsBefore + 1);
      await reloadPage(page);
      await expect(page.getByTestId("wizard-plan")).toHaveAttribute("aria-busy", "false");
      await expect(pending).toHaveCount(0);
      await expect.soft(dependencyPhase).toHaveText(/Project dependencies\s*Ready/);
      await page.getByRole("button", { name: "Run the first validation", exact: true }).click();
      await page.waitForURL(/#\/runs\/job_[0-9a-f]{16}$/);
      const runId = new URL(page.url()).hash.slice("#/runs/".length);
      await expect.poll(async () => (await pageGet(page, `/api/runs/${runId}`)).run?.state, {
        timeout: 120_000,
      }).toBe("finished");
      expect(installCount(fixture)).toBe(installsBefore + 1);
    } finally {
      await server?.stop();
      fixture.cleanup();
    }
  });
}

for (const disabled of [true, false]) {
  test(`105: ${disabled ? "the Unit tests action discloses shared pytest requirements before saving tool:pytest" : "Balanced with pytest enabled has no enable disclosure"}`, async ({ page }) => {
    test.setTimeout(90_000);
    const fixture = wizardFixture("en");
    let server: UiServer | undefined;
    try {
      seedReadyTools(fixture);
      balancedProject(fixture, disabled);
      const profiles = path.join(fixture.dir, ".jgates", "profiles.yml");
      const before = fs.readFileSync(profiles, "utf8");
      server = await startServer(fixture);
      await openStep(page, fixture, server, "review");
      const review = page.getByTestId("wizard-step-review");
      await expect(review.getByTestId("wizard-plan")).toHaveAttribute("aria-busy", "false");
      if (disabled) {
        for (const capability of capabilities) {
          const row = review.locator(`[data-testid="not-running-item"][data-selector="capability:${capability}"]`);
          await expect(row).toHaveAttribute("data-reason", "CHECKS_DISABLED");
        }
        const row = review.locator('[data-selector="capability:unit"][data-reason="CHECKS_DISABLED"]');
        const enable = row.getByRole("button", { name: "Turn on: Unit tests", exact: true });
        await expect(enable).toBeEnabled();
        const hint = row.getByText(/Also turns on:/);
        await expect.soft(hint).toBeVisible({ timeout: 5_000 });
        await expect.soft(hint).toContainText(/coverage/i, { timeout: 5_000 });
        await expect.soft(hint).toContainText(/propert/i, { timeout: 5_000 });
        await expect.soft(hint).toContainText(/pytest/i, { timeout: 5_000 });
        expect(fs.readFileSync(profiles, "utf8")).toBe(before);
        const saved = page.waitForResponse((response) =>
          new URL(response.url()).pathname === "/api/config/selection" && response.request().method() === "PUT");
        await enable.click();
        const response = await saved;
        expect(response.ok()).toBe(true);
        expect(response.request().postDataJSON()).toEqual({
          profile: "standard", changes: [{ selector: "tool:pytest", enabled: true }],
        });
        const expected = parse(before);
        expected.profiles.standard.checks["tool:pytest"].enabled = true;
        expect(parse(fs.readFileSync(profiles, "utf8"))).toEqual(expected);
      } else {
        await expect(review.getByText(/Also turns on:/)).toHaveCount(0);
      }
      for (const capability of capabilities) {
        const running = review.locator(`[data-testid="wizard-plan-row"][data-capability="${capability}"]`);
        await expect(running).toContainText(/pytest/i);
      }
    } finally {
      await server?.stop();
      fixture.cleanup();
    }
  });
}
