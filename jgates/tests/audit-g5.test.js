import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { detectEngine, detectEngineSync } from "../dist/core/engine/index.js";
import { testTool } from "../dist/core/extension/test-tool.js";
import { planInit, writeInit } from "../dist/core/init/index.js";
import { engineReason } from "../dist/core/lifecycle/status.js";
import { buildPlan } from "../dist/core/plan/index.js";
import { toolsImagePreflight } from "../dist/core/tools-image/index.js";
import { withLocale } from "../dist/i18n/index.js";
import { routes } from "../dist/server/routes/setup.js";

const VERSION = "0.0.0-test";
const INSTANCE = "audit-network-check";
const ITEM = INSTANCE + "#lint";
const ENDPOINT = "npipe:////./pipe/jgates-audit-g5-unavailable";
const STARTUP_ERROR = "Docker Desktop is unable to start";
const CONNECTION_ERROR = "Cannot connect to the Docker daemon";
const STOPPED_INFO = { ServerErrors: [STARTUP_ERROR, "The server returned no information"], ServerVersion: "", OSType: "", Architecture: "" };
const PROBE_OPTIONS = { requiredDiskMb: 0, requiredMemoryMb: 0 };

function sandbox(t, { info, error } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-g5-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  fs.mkdirSync(home);

  // Expect only a read-only info probe. The runtime cannot contact a daemon or start a container.
  const runtime = path.join(root, "docker.cjs");
  fs.writeFileSync(runtime, [
    'const assert = require("node:assert/strict");',
    'assert.deepEqual(process.argv.slice(2), ["info", "--format", "{{json .}}"]);',
    error ? 'console.error(' + JSON.stringify(error) + '); process.exitCode = 1;'
      : 'console.log(' + JSON.stringify(JSON.stringify(info ?? STOPPED_INFO)) + ');',
  ].join("\n"));
  const env = {
    ...process.env,
    JGATES_HOME: home,
    JGATES_CONTAINER_RUNTIME: runtime,
    JGATES_IMAGE_JSON: path.join(root, "outside-image.json"),
    DOCKER_HOST: "",
    DOCKER_CONTEXT: "",
  };
  return { root, home, runtime, env };
}

function context(env) {
  return { runtime: env.JGATES_CONTAINER_RUNTIME, runnerOptions: { parentEnv: env } };
}

function useProcessEnv(t, env) {
  for (const key of ["JGATES_HOME", "JGATES_CONTAINER_RUNTIME", "JGATES_IMAGE_JSON", "DOCKER_HOST", "DOCKER_CONTEXT"]) {
    const previous = process.env[key];
    process.env[key] = env[key] ?? "";
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

function customToolProject(s, networkPolicy = "allow") {
  const project = path.join(s.root, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "README.md"), "# Audit project\n");
  writeInit(project, planInit(project, "minimal"));
  fs.appendFileSync(path.join(project, "jgates.yml"), "execution:\n  network: " + networkPolicy + "\n");
  fs.writeFileSync(path.join(project, ".jgates", "tools.yml"), [
    "schemaVersion: 1",
    "tools:",
    "  " + INSTANCE + ":",
    "    adapter: generic-command",
    "    enabled: true",
    "    command: node",
    '    args: ["-e", "process.exit(0)"]',
    "    capabilities: [lint]",
    "    config:",
    "      effects: { readsCode: true, writesOutputs: false, mayChangeCode: false, executesProjectCode: false, usesNetwork: true }",
    "      evidence: { kind: exit-code }",
    "",
  ].join("\n"));
  return project;
}

test("QA-43: exit-zero info with ServerErrors reports a stopped daemon", async (t) => {
  const { env } = sandbox(t);
  for (const detect of [detectEngineSync, detectEngine]) {
    const result = await detect(PROBE_OPTIONS, context(env));
    assert.equal(result.code, "ENGINE_STOPPED", detect.name);
    assert.equal(result.facts.installed, true);
    assert.equal(result.facts.running, false);
    for (const diagnostic of STOPPED_INFO.ServerErrors) assert.ok(result.details.includes(diagnostic), result.details);
  }
});

test("QA-43: client-only info without a server version reports a stopped daemon", async (t) => {
  const { env } = sandbox(t, { info: { ServerErrors: [], ServerVersion: "", OSType: "", Architecture: "" } });
  const result = await detectEngine(PROBE_OPTIONS, context(env));
  assert.equal(result.code, "ENGINE_STOPPED");
  assert.equal(result.facts.installed, true);
  assert.equal(result.facts.running, false);
});

test("QA-43: a responding linux/arm64 daemon remains an unsupported platform", (t) => {
  const { env } = sandbox(t, { info: { ServerVersion: "29.6.1", OSType: "linux", Architecture: "arm64" } });
  const result = detectEngineSync(PROBE_OPTIONS, context(env));
  assert.equal(result.code, "UNSUPPORTED_PLATFORM");
  assert.equal(result.facts.running, true);
  assert.equal(result.facts.serverVersion, "29.6.1");
  assert.equal(result.facts.os, "linux");
  assert.equal(result.facts.arch, "arm64");
  assert.match(result.details, /linux\/arm64/);
});

test("QA-43: an unknown architecture is not an identified unsupported platform", (t) => {
  const { env } = sandbox(t, { info: { ServerVersion: "29.6.1", OSType: "linux", Architecture: "" } });
  const result = detectEngineSync(PROBE_OPTIONS, context(env));
  assert.notEqual(result.code, "UNSUPPORTED_PLATFORM");
});

test("QA-43: the plan blocks execution and explains the stopped daemon", (t) => {
  const s = sandbox(t);
  const project = customToolProject(s);
  const built = withLocale("en", () => buildPlan(project, {
    only: ["tool:" + INSTANCE], compare: false, env: s.env, home: s.home, version: VERSION,
  }));
  assert.equal(built.ok, true, JSON.stringify(built.errors ?? built.error));
  assert.ok(built.plan.groups.willRun.some(({ id }) => id === ITEM));
  assert.equal(built.plan.approvable, false);
  assert.ok(!built.plan.blockers.some(({ code }) => code === "UNSUPPORTED_PLATFORM"));
  const blocker = built.plan.blockers.find(({ code }) => code === "ENGINE_STOPPED");
  assert.ok(blocker, JSON.stringify(built.plan.blockers));
  assert.match(blocker.message, /\bDocker\b.*\bstopped\b/i);
  assert.ok(blocker.details.includes(STARTUP_ERROR), blocker.details);
});

test("QA-40: the unreachable DOCKER_HOST is named by preflight and setup", async (t) => {
  const s = sandbox(t, { error: CONNECTION_ERROR });
  const env = { ...s.env, DOCKER_HOST: ENDPOINT, DOCKER_CONTEXT: "unused-context" };
  useProcessEnv(t, env);

  const detection = detectEngineSync(PROBE_OPTIONS, context(env));
  assert.equal(detection.code, "ENGINE_STOPPED");
  assert.equal(detection.facts.endpoint, ENDPOINT);
  const reason = engineReason(detection, "en", undefined, "docker");
  assert.equal(reason.code, "ENGINE_UNREACHABLE");
  assert.ok(reason.message.includes(ENDPOINT), reason.message);
  assert.equal(reason.action.kind, "route");
  assert.equal(reason.action.route, "environment");

  const [preflight] = toolsImagePreflight({ env, version: VERSION, locale: "en" });
  assert.equal(preflight.code, "ENGINE_UNREACHABLE");
  assert.ok(preflight.message.includes(ENDPOINT), preflight.message);
  assert.equal(preflight.details, CONNECTION_ERROR);

  const server = { home: s.home, policyMode: false };
  const originalPath = process.env.PATH;
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });
  const dockerRoute = routes.find(({ method, path }) => method === "GET" && path === "/api/setup/docker");
  const response = await dockerRoute.handler({ query: { locale: "en" }, server });
  assert.equal(response.status, 200);
  assert.equal(response.json.ready, false);
  assert.equal(response.json.state, "stopped");
  const [headline] = response.json.reasons;
  assert.equal(headline.code, "ENGINE_UNREACHABLE");
  assert.ok(headline.message.includes(ENDPOINT), headline.message);
  assert.equal(headline.details, CONNECTION_ERROR);
  const requirement = response.json.requirements.find(({ id }) => id === "engine");
  assert.equal(requirement.state, "error");
  assert.equal(requirement.blocking, true);
  assert.ok(requirement.message.includes(ENDPOINT), requirement.message);

  const runtimeRoute = routes.find(({ method, path }) => method === "POST" && path === "/api/setup/runtime/test");
  const runtime = await runtimeRoute.handler({ body: { path: s.runtime, locale: "en" }, server });
  assert.equal(runtime.status, 200);
  assert.equal(runtime.json.ok, false);
  assert.ok(runtime.json.message.includes(ENDPOINT), runtime.json.message);
  assert.equal(runtime.json.details, CONNECTION_ERROR);
});
test("QA-40: the selected Docker context supplies the endpoint when DOCKER_HOST is unset", async (t) => {
  const { env } = sandbox(t, { error: CONNECTION_ERROR });
  const detection = await detectEngine(PROBE_OPTIONS, context({ ...env, DOCKER_CONTEXT: "audit-context" }));
  assert.equal(detection.code, "ENGINE_STOPPED");
  assert.equal(detection.facts.endpoint, "context audit-context");
  const reason = engineReason(detection, "en", undefined, "docker");
  assert.equal(reason.code, "ENGINE_UNREACHABLE");
  assert.ok(reason.message.includes("context audit-context"), reason.message);
});

test("QA-40: no configured endpoint retains the stopped-engine diagnosis", (t) => {
  const { env } = sandbox(t, { error: CONNECTION_ERROR });
  const [reason] = toolsImagePreflight({ env, version: VERSION, locale: "en" });
  assert.equal(reason.code, "ENGINE_STOPPED");
  assert.match(reason.message, /\bDocker\b.*\bstopped\b/i);
  assert.equal(reason.details, CONNECTION_ERROR);
});

test("33: both troubleshooting guides explain unanswered image probes and unreachable endpoints", () => {
  const languages = {
    en: { unanswered: /(?:no (?:answer|response)|did not (?:answer|respond)|didn.t (?:answer|respond)|unanswered)/i, endpoint: /endpoint/i },
    "pt-BR": { unanswered: /(?:sem resposta|não respondeu|não deu resposta|não retornou resposta)/i, endpoint: /(?:endpoint|ponto de conexão|endereço)/i },
  };
  for (const [locale, wording] of Object.entries(languages)) {
    const guide = fs.readFileSync(new URL("../../docs/jgates/troubleshooting." + locale + ".md", import.meta.url), "utf8");
    const entries = (code) => guide.split(/\r?\n(?=\s*[-*] |\s*#)/).filter((entry) => entry.includes("\x60" + code + "\x60"));
    const image = entries("IMAGE_UNANSWERED");
    assert.ok(image.length >= 2, locale + ": explain IMAGE_UNANSWERED in the engine and reason-code lists");
    assert.match(image.join("\n"), wording.unanswered, locale);
    assert.match(image.join("\n"), /jgates status/, locale + ": retry the probe");
    assert.ok(image.every((entry) => !/jgates setup/.test(entry)), locale + ": do not prescribe the missing-image remedy");

    const engine = entries("ENGINE_UNREACHABLE");
    assert.ok(engine.length >= 2, locale + ": explain ENGINE_UNREACHABLE in both lists");
    assert.match(engine.join("\n"), wording.endpoint, locale);
    assert.match(engine.join("\n"), /DOCKER_HOST|DOCKER_CONTEXT|jgates status|[Ee]nvironment|[Aa]mbiente/, locale + ": point to a recovery action");
  }
});

test("QA-38: testing a network tool under deny names the policy and check", async (t) => {
  const s = sandbox(t);
  const projectDir = customToolProject(s, "deny");
  // Isolate the network refusal from engine and tools-image prerequisites.
  fs.writeFileSync(s.env.JGATES_IMAGE_JSON, "{}");
  useProcessEnv(t, s.env);
  const result = await withLocale("en", () => testTool({ projectDir, instance: INSTANCE, version: VERSION, env: s.env, build: false }));
  assert.equal(result.state, "blocked");
  assert.equal(result.runId, null);
  assert.equal(result.runDir, null);
  assert.equal(result.findingCount, 0);
  assert.equal(result.blockingCount, 0);
  const blocker = result.blockers.find(({ code }) => code === "NETWORK_DENIED");
  assert.ok(blocker, JSON.stringify(result.blockers));
  assert.deepEqual(blocker.items, [ITEM]);
  assert.equal(result.reason, result.blockers.map(({ message }) => message).join(" "));
  assert.match(result.reason, /execution\.network:\s*deny/);
  assert.ok(result.reason.includes(ITEM), result.reason);
});
