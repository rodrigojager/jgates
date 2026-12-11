import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { load, recordingScript, setupWorkspace } from "../../tests/v2/fixtures/semantic-executor/helpers.mjs";

const { cachedCliProvidersStatus, dropCliStatusEntry } = await load("core/providers/cli-status.js");
const { buildSemanticPlan, executeSemanticRun, readSemanticRun } = await load("core/semantic/index.js");
const { buildGatePlan } = await load("core/sequence/plan.js");
const { routes: providers } = await load("server/routes/providers.js");
const { routes: semantic } = await load("server/routes/semantic.js");
const { Router, check } = await load("server/router.js");
const { setLocale } = await load("i18n/index.js");
setLocale("en");

function workspace(t, options) {
  const ws = setupWorkspace("jgates-audit-c9", { "src/app.js": "export const answer = 42;\n" }, options);
  ws.env.SEMANTIC_GATE_HOME = ws.home;
  const previous = process.env.SEMANTIC_GATE_HOME;
  process.env.SEMANTIC_GATE_HOME = ws.home;
  t.after(() => {
    if (previous === undefined) delete process.env.SEMANTIC_GATE_HOME;
    else process.env.SEMANTIC_GATE_HOME = previous;
    ws.cleanup();
  });
  return { ...ws, server: { projectDir: ws.dir, home: ws.home, log() {} } };
}

function deferred() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

function delayedCatalog({ holdSecond = false } = {}) {
  const sampled = deferred();
  const oldReply = deferred();
  const resampled = deferred();
  const newReply = deferred();
  const listings = [];
  let model = "audit/old";
  return {
    sampled: sampled.promise,
    resampled: resampled.promise,
    releaseOld: oldReply.release,
    releaseNew: newReply.release,
    listings,
    change(next) { model = next; },
    async list() {
      const answer = model;
      listings.push(answer);
      if (listings.length === 1) {
        sampled.release();
        await oldReply.promise;
      } else {
        resampled.release();
        if (holdSecond && listings.length === 2) await newReply.promise;
      }
      return answer;
    },
  };
}

async function sampledAgain(catalog) {
  let timer;
  try {
    return await Promise.race([
      catalog.resampled.then(() => true),
      new Promise((resolve) => { timer = setTimeout(resolve, 1_000, false); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function refreshWhileListing(catalog, read) {
  const old = read();
  try {
    await catalog.sampled;
    catalog.change("audit/new");
    const refreshed = read({ refresh: true });
    // Let a fresh generation finish first. Bound the wait so a broken refresh that joins the old flight can settle.
    try {
      if (await sampledAgain(catalog)) await refreshed;
    } finally {
      catalog.releaseOld();
    }
    const [first, second] = await Promise.all([old, refreshed]);
    const warm = await read();
    assert.deepEqual({ first, second, warm, listings: catalog.listings }, {
      first: ["audit/old"], second: ["audit/new"], warm: ["audit/new"], listings: ["audit/old", "audit/new"],
    });
  } finally {
    catalog.releaseOld();
  }
}

function cliCatalog(t, ws, catalog) {
  const bin = path.join(ws.root, "bin");
  fs.mkdirSync(bin);
  const executable = path.join(bin, process.platform === "win32" ? "opencode.exe" : "opencode");
  fs.writeFileSync(executable, "", { mode: 0o755 });
  t.after(() => dropCliStatusEntry("opencode"));
  const result = (stdout) => ({ code: 0, stdout, stderr: "", timedOut: false, error: null });
  async function runner(file, args) {
    assert.equal(path.normalize(file), executable);
    switch (args.join(" ")) {
      case "--version": return result("v2.2.5\n");
      case "auth list --standalone": return result("1 credential\n");
      case "api model.list --standalone": {
        const [providerID, id] = (await catalog.list()).split("/");
        return result(JSON.stringify({ data: [{ providerID, id, enabled: true, variants: [] }] }));
      }
      default: throw new Error(`Unexpected OpenCode arguments: ${args.join(" ")}`);
    }
  }
  return async ({ refresh = false, cwd = ws.dir } = {}) => {
    const report = await cachedCliProvidersStatus({
      refresh, cwd, only: ["opencode"], runner, env: { PATH: bin, Path: bin, PATHEXT: ".EXE", USERPROFILE: ws.home },
    });
    return report.providers[0].models?.list;
  };
}

function handler(routes, method, routePath) {
  return routes.find((route) => route.method === method && route.path === routePath).handler;
}

const KEY_NAME = "JGATES_AUDIT_C9_SYNTHETIC_KEY";

function configureGateway(t, ws, withKey, names = ["audit-primary"]) {
  const previous = process.env[KEY_NAME];
  if (withKey) {
    const syntheticValue = "catalog-fixture-value";
    process.env[KEY_NAME] = syntheticValue;
    ws.env[KEY_NAME] = syntheticValue;
  } else {
    delete process.env[KEY_NAME];
    delete ws.env[KEY_NAME];
  }
  t.after(() => {
    if (previous === undefined) delete process.env[KEY_NAME];
    else process.env[KEY_NAME] = previous;
  });
  fs.writeFileSync(path.join(ws.home, "config.json"), JSON.stringify({
    connections: Object.fromEntries(names.map((name) => [name, {
      type: "openai-compatible", baseUrl: `https://${name}.example.invalid/v1`, apiKeyEnv: KEY_NAME, model: "audit/new",
    }])),
  }));
}

function httpCatalog(t, ws, catalog, scenario = "refresh") {
  const primary = `audit-primary-${scenario}`;
  const secondary = "audit-secondary";
  configureGateway(t, ws, true, [primary, secondary]);
  t.mock.method(globalThis, "fetch", async (url) => {
    const endpoint = new URL(String(url));
    assert.equal(endpoint.pathname, "/v1/models");
    assert.ok([`${primary}.example.invalid`, `${secondary}.example.invalid`].includes(endpoint.hostname));
    const id = endpoint.hostname === `${primary}.example.invalid` ? await catalog.list() : "audit/secondary";
    return Response.json({ data: [{ id }] });
  });
  const read = handler(providers, "GET", "/api/providers/:name/models");
  return async ({ refresh = false, cwd = ws.dir, name = primary } = {}) => {
    const response = await read({
      server: { ...ws.server, projectDir: cwd }, params: { name }, query: refresh ? { refresh: "1" } : {},
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.status, "OK");
    return response.json.models;
  };
}

for (const [boundary, fixture] of [["CLI detection", cliCatalog], ["HTTP catalog", httpCatalog]]) {
  test(`135: ${boundary} refresh returns and caches the newest generation even when the old reply finishes last`, { timeout: 10_000 }, async (t) => {
    const ws = workspace(t);
    const catalog = delayedCatalog();
    await refreshWhileListing(catalog, fixture(t, ws, catalog));
  });

  test(`135: ${boundary} coalesces concurrent ordinary reads into one listing`, { timeout: 10_000 }, async (t) => {
    const ws = workspace(t);
    const catalog = delayedCatalog();
    // HTTP connection identity includes its endpoint. Change the name used here so an earlier case cannot warm it.
    const read = fixture(t, ws, catalog, "coalesced");
    const first = read();
    await catalog.sampled;
    const second = read();
    catalog.releaseOld();
    assert.deepEqual(await Promise.all([first, second]), [["audit/old"], ["audit/old"]]);
    assert.deepEqual(catalog.listings, ["audit/old"]);
  });

  test(`135: ${boundary} settling the old flight leaves the new active flight joinable`, { timeout: 10_000 }, async (t) => {
    const ws = workspace(t);
    const catalog = delayedCatalog({ holdSecond: true });
    const read = fixture(t, ws, catalog, "joinable");
    const old = read();
    let refreshed;
    try {
      await catalog.sampled;
      catalog.change("audit/new");
      refreshed = read({ refresh: true });
      const started = await sampledAgain(catalog);
      catalog.releaseOld();
      await old;
      assert.equal(started, true, "refresh started a new listing while the old one was active");
      const ordinary = read();
      catalog.releaseNew();
      assert.deepEqual(await Promise.all([refreshed, ordinary]), [["audit/new"], ["audit/new"]]);
      assert.deepEqual(catalog.listings, ["audit/old", "audit/new"]);
    } finally {
      catalog.releaseOld();
      catalog.releaseNew();
      await Promise.allSettled([old, refreshed]);
    }
  });
}

test("135: CLI login invalidation drops an active detection and another workspace has its own cache", { timeout: 10_000 }, async (t) => {
  const ws = workspace(t);
  const catalog = delayedCatalog();
  const read = cliCatalog(t, ws, catalog);
  const old = read();
  try {
    await catalog.sampled;
    dropCliStatusEntry("opencode");
    catalog.change("audit/new");
    assert.deepEqual(await read(), ["audit/new"]);
    catalog.releaseOld();
    assert.deepEqual(await old, ["audit/old"]);
    assert.deepEqual(await read(), ["audit/new"]);
    catalog.change("audit/workspace");
    assert.deepEqual(await read({ cwd: ws.home }), ["audit/workspace"]);
    assert.deepEqual(await read(), ["audit/new"]);
    assert.deepEqual(catalog.listings, ["audit/old", "audit/new", "audit/workspace"]);
  } finally {
    catalog.releaseOld();
    await old;
  }
});

test("135: HTTP catalogs isolate different connections and share a connection across workspaces", { timeout: 10_000 }, async (t) => {
  const ws = workspace(t);
  const catalog = delayedCatalog();
  const read = httpCatalog(t, ws, catalog, "identities");
  const first = read();
  try {
    await catalog.sampled;
    assert.deepEqual(await read({ name: "audit-secondary", cwd: ws.home }), ["audit/secondary"]);
    const sameConnection = read({ cwd: ws.home });
    catalog.releaseOld();
    assert.deepEqual(await Promise.all([first, sameConnection]), [["audit/old"], ["audit/old"]]);
    assert.deepEqual(catalog.listings, ["audit/old"]);
  } finally {
    catalog.releaseOld();
    await first;
  }
});

const planOf = (ws) => buildSemanticPlan({
  workspacePath: ws.dir, home: ws.home, env: ws.env, purpose: "general-review", budget: { maxCalls: 0 },
});

for (const withKey of [false, true]) {
  test(`QA-30: a named gateway ${withKey ? "with a credential is ready" : "without its credential blocks the plan"}`, (t) => {
    const ws = workspace(t, { provider: "audit-primary" });
    configureGateway(t, ws, withKey);
    const plan = planOf(ws);
    assert.equal(plan.settings.provider, "audit-primary");
    const prerequisite = plan.prerequisites.find(({ id }) => id === "provider");
    assert.equal(prerequisite.required, true);
    assert.equal(prerequisite.ok, withKey);
    assert.equal(plan.ready, withKey);
    if (withKey) assert.deepEqual(plan.blockers, []);
    else {
      const blocker = plan.blockers.find(({ code }) => code === "SEMANTIC_CREDENTIAL_MISSING");
      assert.match(blocker?.message ?? "", new RegExp(KEY_NAME));
      assert.match(prerequisite.message, new RegExp(KEY_NAME));
    }
  });
}

test("QA-30: a provider with no credential name needs no key", (t) => {
  const plan = planOf(workspace(t, { provider: "claude-code" }));
  assert.equal(plan.prerequisites.find(({ id }) => id === "provider")?.ok, true);
  assert.equal(plan.ready, true);
  assert.deepEqual(plan.blockers, []);
});

test("QA-30: an unregistered named gateway still blocks with invalid settings", (t) => {
  const plan = planOf(workspace(t, { provider: "audit-unregistered" }));
  assert.equal(plan.ready, false);
  assert.equal(plan.prerequisites.find(({ id }) => id === "provider")?.ok, false);
  assert.deepEqual(plan.blockers.map(({ code }) => code), ["SEMANTIC_SETTINGS_INVALID"]);
  assert.match(plan.blockers[0].message, /audit-unregistered/);
});

test("QA-54: explicit off blocks the plan with SEMANTIC_DISABLED and explains where to turn it on", (t) => {
  const plan = planOf(workspace(t, { provider: "claude-code", extra: ["    enabled: false"] }));
  assert.equal(plan.ready, false);
  assert.equal(plan.settings.state, "off");
  assert.equal(plan.budget.maxCalls, 0);
  assert.deepEqual(plan.blockers.map(({ code }) => code), ["SEMANTIC_DISABLED"]);
  assert.match(plan.blockers[0].message, /AI review is switched off in jgates\.yml.*turn it on in Tools/i);
});

test("QA-54: a project with no provider keeps SEMANTIC_NOT_CONFIGURED", (t) => {
  const ws = workspace(t);
  fs.writeFileSync(path.join(ws.dir, "jgates.yml"), "schemaVersion: 1\n");
  const plan = planOf(ws);
  assert.equal(plan.ready, false);
  assert.deepEqual(plan.blockers.map(({ code }) => code), ["SEMANTIC_NOT_CONFIGURED"]);
  assert.match(plan.blockers[0].message, /No provider is configured/i);
});

let router;
for (const enable of [undefined, true]) {
  test(`QA-52: saving the project provider ${enable ? "with enable true switches AI review on" : "without enable keeps AI review off"}`, async (t) => {
    const ws = workspace(t, { provider: "claude-code", extra: ["    enabled: false"] });
    const get = handler(semantic, "GET", "/api/semantic");
    const { json: { form } } = await get({ server: ws.server });
    router ??= await Router.load();
    const { route, params } = router.match("PUT", "/api/config/semantic/provider");
    const body = { expectedRevision: form.revision, provider: "claude-code", model: "claude-haiku-5-5", ...(enable ? { enable } : {}) };
    check(route.body, body, "body");
    const saved = await route.def.handler({ server: ws.server, params, body });
    assert.equal(saved.status, 200);
    const yaml = fs.readFileSync(path.join(ws.dir, "jgates.yml"), "utf8");
    assert.match(yaml, /provider: claude-code/);
    assert.match(yaml, /model: claude-haiku-5-5/);
    assert.match(yaml, new RegExp(`enabled: ${Boolean(enable)}`));
    assert.equal(saved.json.semantic.state, enable ? "configured" : "off");
    assert.equal(planOf(ws).ready, Boolean(enable));
  });
}

test("88: the combined plan carries each pinned model and provider into the next stored review", async (t) => {
  const ws = workspace(t);
  const file = path.join(ws.dir, "jgates.yml");
  const yaml = fs.readFileSync(file, "utf8");
  for (const model of ["audit-model-2026-10", "audit-model-2026-11"]) {
    fs.writeFileSync(file, yaml.replace("model: scripted-model", `model: ${model}`));
    const gatePlan = JSON.parse(JSON.stringify(buildGatePlan({
      workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test",
      gates: ["quality", "semantic"], semantic: { purpose: "general-review", budget: { maxCalls: 0 } },
    })));
    const { semantic: plan } = gatePlan;
    assert.equal(plan?.ready, true, JSON.stringify(plan?.blockers));
    assert.deepEqual([plan.settings.provider, plan.settings.model], ["mock", model]);
    const { script, requests } = recordingScript({});
    const result = await executeSemanticRun({
      workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test",
      plan, investigation: { deps: { script } },
    });
    const stored = readSemanticRun(ws.home, plan.workspace.id, result.runId);
    const outcome = stored?.result?.semanticRun?.outcome;
    assert.deepEqual([outcome?.provider, outcome?.model], [plan.settings.provider, plan.settings.model]);
    assert.deepEqual(requests, []);
  }
});
