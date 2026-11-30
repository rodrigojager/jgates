import { expect, test, type Page } from "@playwright/test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { MAIN, createFixture, openApp, startServer, type Fixture } from "./support";

const RUN_ID = "run_20261112T100000Z_b6b6b6b6";
const REQUEST_KEY = "jgates.validation.request";
const MISSING_FIELDS = ["paths", "base", "head", "skip", "only", "templates"];

interface PlanPost {
  profile: string;
  scope: "full" | "changed" | "paths";
  paths?: string[];
  base?: string;
  head?: string;
  skip?: string[];
  only?: string[];
  templates?: string[];
}

function write(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

async function writeStoredRun(fixture: Fixture, request?: Record<string, unknown>, planHash?: string) {
  const core = path.join(path.dirname(MAIN), "..", "core");
  const { workspaceId } = await import(pathToFileURL(path.join(core, "ids", "index.js")).href);
  const id = workspaceId(fixture.dir);
  const runDir = path.join(fixture.home, "workspaces", id, "runs", RUN_ID);
  fs.mkdirSync(path.join(runDir, "logs"), { recursive: true });
  write(path.join(runDir, "result.json"), JSON.stringify({
    schemaVersion: 1,
    runId: RUN_ID,
    tool: "jgates",
    version: "0.0.0",
    startedAt: "2026-11-12T10:00:00.000Z",
    finishedAt: "2026-11-12T10:00:09.000Z",
    workspace: { id, path: fixture.dir },
    runDir,
    selection: {
      adapter: "plan",
      options: {},
      overrides: [],
      profile: "minimal",
      scope: request?.scope ?? "full",
      ...(request && { request, planHash }),
    },
    decision: "passed",
    complete: true,
    reduced: false,
    exitCode: 0,
    requirements: [],
    stages: [],
    findings: [],
    unsatisfied: [],
    warnings: [],
    blockingViolations: 0,
    disabled: [],
    workspaceChanges: { checked: true, added: [], modified: [], removed: [] },
    artifacts: { result: "result.json", logs: [], outputs: [] },
  }));
}

async function withServer(page: Page, body: (fixture: Fixture, base: string) => Promise<void>, prepare?: (fixture: Fixture) => void) {
  const fixture = createFixture();
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    prepare?.(fixture);
    server = await startServer(fixture);
    await body(fixture, await openApp(page, server));
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

const isPlanPost = (request: { url(): string; method(): string }) =>
  request.method() === "POST" && new URL(request.url()).pathname === "/api/plans";

async function repeat(page: Page, base: string) {
  await page.goto(`${base}#/validations/result/${RUN_ID}`);
  const [post] = await Promise.all([
    page.waitForRequest(isPlanPost),
    page.getByTestId("result-validate-again").click(),
  ]);
  return post;
}

function prepareComparison(fixture: Fixture) {
  const exe = process.platform === "win32" ? "git.exe" : "git";
  const git = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, exe))
    .find((candidate) => fs.existsSync(candidate));
  if (!git) throw new Error("git not found on the PATH");
  fixture.env.JGATES_GIT = git;
  write(path.join(fixture.dir, "src/a b/example.py"), "value = 1\n");
  write(path.join(fixture.dir, "lib/example.py"), "value = 2\n");
  write(path.join(fixture.dir, ".jgates/templates/extra.yml"), "schemaVersion: 1\nid: extra\n");
  fs.appendFileSync(path.join(fixture.dir, "jgates.yml"), "  - id: extra\n    source: .jgates/templates/extra.yml\n    activation: manual\n");
  for (const args of [["init"], ["add", "-A"], ["commit", "--no-verify", "-m", "Replay fixture"]]) {
    const result = spawnSync(git, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
      cwd: fixture.dir, encoding: "utf8",
    });
    expect(result.status, result.error?.message ?? result.stderr).toBe(0);
  }
}

test("07: Validate again submits the full stored paths request and rebuilds the same plan", async ({ page }) => {
  await withServer(page, async (fixture, base) => {
    const request: PlanPost = {
      profile: "strict",
      scope: "paths",
      paths: ["src/a b", "lib"],
      head: "HEAD",
      skip: ["capability:lint"],
      only: ["capability:secrets", "capability:file-size"],
      templates: ["extra"],
    };
    const original = await page.evaluate(async (body) => {
      const { csrfHeader, csrfToken } = await (await fetch("/api/session")).json();
      const response = await fetch("/api/plans", {
        method: "POST",
        headers: { "Content-Type": "application/json", [csrfHeader]: csrfToken },
        body: JSON.stringify(body),
      });
      return { status: response.status, doc: await response.json() };
    }, request);
    expect(original.status, JSON.stringify(original.doc)).toBe(201);
    expect(original.doc.plan.selection.request).toStrictEqual({ ...request, base: null });
    await writeStoredRun(fixture, original.doc.plan.selection.request, original.doc.planHash);

    const post = await repeat(page, base);
    expect(post.postDataJSON()).toStrictEqual(request);
    const response = await post.response();
    expect(response?.status()).toBe(201);
    const replay = await response?.json();
    expect(replay.planHash).toBe(original.doc.planHash);
    expect(replay.plan.selection.request).toStrictEqual(original.doc.plan.selection.request);
  }, prepareComparison);
});

const controls: Array<[name: string, request: PlanPost]> = [
  ["last-commit", { profile: "minimal", scope: "changed", base: "HEAD~1", head: "HEAD" }],
  ["changed", { profile: "minimal", scope: "changed", base: "main" }],
  ["compare", { profile: "minimal", scope: "changed", base: "main", head: "feature" }],
  ["full", { profile: "minimal", scope: "full" }],
];

for (const [name, request] of controls) {
  test(`07: Validate again preserves the ${name} target`, async ({ page }) => {
    await withServer(page, async (fixture, base) => {
      await writeStoredRun(fixture, { paths: [], base: null, head: null, skip: [], only: [], templates: [], ...request });
      expect((await repeat(page, base)).postDataJSON()).toStrictEqual(request);
    });
  });
}

test("07: a legacy result replays the known target and names the missing fields in the review", async ({ page }) => {
  await withServer(page, async (fixture, base) => {
    await writeStoredRun(fixture);
    expect((await repeat(page, base)).postDataJSON()).toStrictEqual({ profile: "minimal", scope: "full" });
    const lacking = await page.evaluate((key) => JSON.parse(sessionStorage.getItem(key) ?? "{}").lacking, REQUEST_KEY);
    expect(lacking?.sort()).toEqual([...MISSING_FIELDS].sort());
    const fieldsInOneNotice = new RegExp(MISSING_FIELDS.map((field) => `(?=.*\\b${field}\\b)`).join(""), "i");
    await expect(page.getByText(fieldsInOneNotice)).toBeVisible();
  });
});

test("07: a review draft saved with the old path field still submits its folder", async ({ page }) => {
  await withServer(page, async (_fixture, base) => {
    await page.evaluate(([key, draft]) => sessionStorage.setItem(key, draft), [
      REQUEST_KEY, JSON.stringify({ profile: "minimal", target: "paths", path: "demo" }),
    ] as const);
    const [post] = await Promise.all([
      page.waitForRequest(isPlanPost),
      page.goto(`${base}#/validations/review`),
    ]);
    expect(post.postDataJSON()).toStrictEqual({ profile: "minimal", scope: "paths", paths: ["demo"] });
  });
});
