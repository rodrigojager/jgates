import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { loadAsvs, loadMapping, resolveAsvsMap } from "../dist/core/coverage/asvs/index.js";
import { startServer } from "../dist/server/index.js";

// The Vite build bundles this module into the app. Load the same source in Node so
// the cases can drive the client with a real server and a controlled cookie jar.
const source = fs.readFileSync(new URL("../ui/src/api.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
});
const clientUrl = `data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`;

async function sessionFixture(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-h7-"));
  const home = path.join(dir, "home");
  const server = await startServer({
    projectDir: dir,
    workspace: { id: "audit-h7", name: "audit-h7", path: dir },
    home,
    version: "0.0.0",
    port: 0,
  }).catch((error) => {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  });
  t.after(async () => {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const base = server.context.baseUrl;
  const origin = new URL(base).origin;
  const fetchFromNode = globalThis.fetch;
  const calls = [];
  let cookie = "";
  async function bootstrap() {
    const { secret } = server.context.bootstrap.issue(() => {});
    const response = await fetchFromNode(new URL(`/session/bootstrap?token=${secret}`, base));
    assert.equal(response.status, 200);
    const setCookie = response.headers.get("set-cookie");
    assert.ok(setCookie, "bootstrap issued a session cookie");
    cookie = setCookie.split(";")[0];
  }

  t.mock.method(globalThis, "fetch", async (url, init) => {
    const headers = new Headers(init?.headers);
    if (cookie) headers.set("Cookie", cookie);
    if (init?.method && init.method !== "GET") headers.set("Origin", origin);
    const response = await fetchFromNode(new URL(url, base), { ...init, headers });
    calls.push({ method: init?.method ?? "GET", url, status: response.status });
    return response;
  });
  const client = await import(`${clientUrl}#${name}`);
  await bootstrap();
  const write = (theme) => client.api("PUT", "/api/preferences", { theme });
  assert.equal((await write("light")).theme, "light");
  calls.length = 0;
  const storedTheme = () => JSON.parse(fs.readFileSync(path.join(home, "preferences.json"), "utf8")).theme;
  return { bootstrap, client, calls, storedTheme, write };
}

function isLost(client, status, serverCode, renewable) {
  return (error) => {
    assert.ok(error instanceof client.ApiError);
    assert.equal(error.code, "SESSION_LOST");
    assert.ok(error instanceof client.SessionLostError);
    assert.equal(error.status, status);
    assert.equal(error.body.code, serverCode);
    assert.equal(error.renewable, renewable);
    return true;
  };
}

test("123: a stale token with a live session reports a renewable session loss without replaying the write", async (t) => {
  const { bootstrap, client, calls, storedTheme, write } = await sessionFixture(t, "stale");
  await bootstrap();

  await assert.rejects(write("dark"), isLost(client, 403, "CSRF_INVALID", true));
  assert.deepEqual(calls, [
    { method: "PUT", url: "/api/preferences", status: 403 },
    { method: "GET", url: "/api/session", status: 200 },
  ]);
  assert.equal(storedTheme(), "light");
});

test("123: explicit renewal refreshes the session and the next user write succeeds", async (t) => {
  const { bootstrap, client, calls, storedTheme, write } = await sessionFixture(t, "renew");
  await bootstrap();
  await assert.rejects(write("dark"), (error) => error instanceof client.ApiError && error.status === 403);
  calls.length = 0;

  assert.equal(await client.renewSession(), true);
  assert.deepEqual(calls, [{ method: "GET", url: "/api/session", status: 200 }]);
  assert.equal(storedTheme(), "light");
  assert.equal((await write("dark")).theme, "dark");
  assert.deepEqual(calls.slice(1), [{ method: "PUT", url: "/api/preferences", status: 200 }]);
  assert.equal(storedTheme(), "dark");
});

test("123: a write after logout reports a session loss that cannot be renewed", async (t) => {
  const { client, calls, storedTheme, write } = await sessionFixture(t, "logout");
  await client.api("DELETE", "/api/session");
  calls.length = 0;

  await assert.rejects(write("dark"), isLost(client, 401, "SESSION_REQUIRED", false));
  assert.deepEqual(calls, [
    { method: "PUT", url: "/api/preferences", status: 401 },
    { method: "GET", url: "/api/session", status: 401 },
  ]);
  assert.equal(storedTheme(), "light");
  assert.equal(await client.renewSession(), false);
});

const data = loadAsvs("5.0.0");
const mapping = loadMapping("5.0.0");

for (const { recorded, source: expectedSource } of [
  { recorded: 3, source: "project" },
  { recorded: 1, source: "option" },
  { recorded: null, source: "option" },
]) {
  test(`QA-32: explicit Level 3 has provenance ${expectedSource} with recorded level ${recorded ?? "absent"}`, () => {
    const decisions = recorded === null ? null : {
      file: ".jgates/asvs.json",
      exists: true,
      revision: "fixture",
      version: data.version,
      level: recorded,
      notApplicable: [],
    };
    const map = resolveAsvsMap({ data, mapping, quality: null, semantic: [], decisions, level: 3, rulesDir: null, matrixRows: [] });
    assert.equal(map.level, 3);
    assert.equal(map.requirements.length, 345);
    assert.equal(map.decisions.level, recorded);
    assert.equal(map.levelSource, expectedSource);
  });
}
