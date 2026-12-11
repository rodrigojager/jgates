import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { defaultConfig } from "../dist/config.js";
import { callProviderTurn, listProviderModels } from "../dist/providers.js";

// A named connection (an openai-compatible gateway of the user's preferences), as the host hands it to a call: its
// URL, its key name and its extra headers. Every test uses a temporary SEMANTIC_GATE_HOME and a local fake gateway:
// no real file of the user is read, no token is spent.

const VARS = ["SEMANTIC_GATE_HOME", "GATEWAY_KEY", "LOCAL_GW_API_KEY"];

async function withHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "semantic-gate-connection-"));
  const saved = Object.fromEntries(VARS.map((n) => [n, process.env[n]]));
  for (const n of VARS) delete process.env[n];
  process.env.SEMANTIC_GATE_HOME = home;
  const store = (secrets) =>
    fs.writeFileSync(path.join(home, "secrets.json"), JSON.stringify({ schemaVersion: 2, secrets: Object.fromEntries(Object.entries(secrets).map(([name, value]) => [name, { value, updatedAt: null }])) }), { mode: 0o600 });
  try {
    return await fn({ home, store });
  } finally {
    for (const [n, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function fakeGateway() {
  const seen = [];
  const server = http.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      seen.push({ method: request.method, url: request.url, auth: request.headers.authorization ?? null, team: request.headers["x-team"] ?? null });
      response.setHeader("content-type", "application/json");
      if (request.url === "/v1/models") response.end(JSON.stringify({ data: [{ id: "gw-model" }] }));
      else response.end(JSON.stringify({ choices: [{ message: { content: "{\"summary\":\"ok\"}" } }] }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { seen, url: `http://127.0.0.1:${server.address().port}/v1`, close: () => new Promise((resolve) => server.close(resolve)) };
}

const turn = (config) => callProviderTurn({ system: "s", messages: [{ role: "user", content: "p" }], tools: [], config });

test("a connection sends the turn to its URL with its key and its extra headers; the listing does the same", async () => {
  const gateway = await fakeGateway();
  try {
    await withHome(async ({ store }) => {
      store({ GATEWAY_KEY: "gw-secret-1" });
      const config = { ...defaultConfig, provider: "local-gw", connection: "local-gw", baseUrl: gateway.url, model: "gw-model", apiKeyEnv: "GATEWAY_KEY", headers: { "X-Team": "core" } };
      const response = await turn(config);
      assert.equal(response.text, "{\"summary\":\"ok\"}");
      const models = await listProviderModels(config);
      assert.deepEqual(models.map((m) => m.id), ["gw-model"]);
      assert.deepEqual(gateway.seen, [
        { method: "POST", url: "/v1/chat/completions", auth: "Bearer gw-secret-1", team: "core" },
        { method: "GET", url: "/v1/models", auth: "Bearer gw-secret-1", team: "core" },
      ]);
      // A connection that declares no key name uses <NAME>_API_KEY when it exists, and no key at all otherwise.
      gateway.seen.length = 0;
      const { apiKeyEnv: _declared, ...unnamed } = config;
      await turn(unnamed);
      store({ LOCAL_GW_API_KEY: "derived-secret-1" });
      await turn(unnamed);
      assert.deepEqual(gateway.seen.map((s) => s.auth), [null, "Bearer derived-secret-1"]);
    });
  } finally {
    await gateway.close();
  }
});

test("a connection whose URL or headers break the rules never reaches the network", async () => {
  await withHome(async () => {
    const base = { ...defaultConfig, provider: "gw", connection: "gw", model: "m", apiKeyEnv: "GATEWAY_KEY" };
    process.env.GATEWAY_KEY = "k";
    await assert.rejects(turn({ ...base, baseUrl: "http://10.0.0.1/v1" }), /clear text/);
    await assert.rejects(turn({ ...base, baseUrl: "https://gw.example.com/v1", headers: { "X-Api-Key": "k" } }), /header X-Api-Key is refused \(CREDENTIAL_HEADER\)/);
    await assert.rejects(listProviderModels({ ...base, baseUrl: "https://u:p@gw.example.com/v1" }), /URL_CREDENTIALS/);
    await assert.rejects(turn(base), /Connection gw has no baseUrl/);
  });
});
