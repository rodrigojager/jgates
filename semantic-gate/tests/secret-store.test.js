import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { resolveApiKey, resolveApiKeySource, secretNameForProvider } from "../dist/credentials.js";
import { callProviderTurn } from "../dist/providers.js";
import { defaultConfig } from "../dist/config.js";

// Reading the user key store: one file outside every project, by variable name, written by JGates (`jgates secrets`).
// Every test uses a temporary SEMANTIC_GATE_HOME: the real user's store is never read.

function withHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "semantic-gate-store-"));
  const saved = { home: process.env.SEMANTIC_GATE_HOME };
  process.env.SEMANTIC_GATE_HOME = home;
  const restore = () => {
    if (saved.home === undefined) delete process.env.SEMANTIC_GATE_HOME;
    else process.env.SEMANTIC_GATE_HOME = saved.home;
    fs.rmSync(home, { recursive: true, force: true });
  };
  try {
    const out = fn(home);
    if (out && typeof out.then === "function") return out.finally(restore);
    restore();
    return out;
  } catch (error) {
    restore();
    throw error;
  }
}

function withoutEnv(names, fn) {
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  for (const n of names) delete process.env[n];
  const restore = () => {
    for (const [n, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
  };
  try {
    const out = fn();
    if (out && typeof out.then === "function") return out.finally(restore);
    restore();
    return out;
  } catch (error) {
    restore();
    throw error;
  }
}

/** Writes the store as JGates does: by name, with the date of the write. */
function writeStore(home, secrets) {
  const entries = Object.fromEntries(Object.entries(secrets).map(([name, value]) => [name, { value, updatedAt: "2026-10-27T10:00:00.000Z" }]));
  fs.writeFileSync(path.join(home, "secrets.json"), `${JSON.stringify({ schemaVersion: 2, secrets: entries }, null, 2)}\n`, { mode: 0o600 });
}

test("a key is read by the name of its variable; a provider's default name and its alternates count", () =>
  withHome((home) =>
    withoutEnv(["MY_GATEWAY_KEY", "ANTHROPIC_API_KEY", "CLAUDE_API_KEY", "LOCAL_GW_API_KEY"], () => {
      writeStore(home, { MY_GATEWAY_KEY: "gw-value-123", CLAUDE_API_KEY: "stored-claude-key", LOCAL_GW_API_KEY: "derived-value", "not a name": "ignored" });
      assert.deepEqual(resolveApiKeySource({ provider: "openai-compatible", envName: "MY_GATEWAY_KEY" }), { value: "gw-value-123", source: "stored", name: "MY_GATEWAY_KEY" });
      // The aliases of a provider share its key, and so does its alternate variable.
      assert.equal(resolveApiKey({ provider: "anthropic" }), "stored-claude-key");
      assert.equal(resolveApiKey({ provider: "claude" }), "stored-claude-key");
      process.env.CLAUDE_API_KEY = "env-claude-key";
      assert.deepEqual(resolveApiKeySource({ provider: "anthropic" }), { value: "env-claude-key", source: "env", name: "CLAUDE_API_KEY" });
      // Any other provider name (a connection) has <NAME>_API_KEY.
      assert.equal(secretNameForProvider("local-gw"), "LOCAL_GW_API_KEY");
      assert.equal(resolveApiKey({ provider: "local-gw" }), "derived-value");
      assert.equal(resolveApiKey({ provider: "openai" }), undefined);
    }),
  ));

test("an entry of the first format (by provider) is still read, and reading never rewrites the file", () =>
  withHome((home) =>
    withoutEnv(["OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "CLAUDE_API_KEY", "MY_GATEWAY_API_KEY"], () => {
      const file = path.join(home, "secrets.json");
      const legacy = JSON.stringify({ openrouter: "legacy-or", anthropic: "legacy-an", "my-gateway": "legacy-gw" });
      fs.writeFileSync(file, legacy, { mode: 0o600 });
      assert.equal(resolveApiKey({ provider: "openrouter" }), "legacy-or");
      assert.equal(resolveApiKey({ provider: "claude" }), "legacy-an");
      assert.equal(resolveApiKey({ provider: "my-gateway" }), "legacy-gw");
      assert.equal(fs.readFileSync(file, "utf8"), legacy);
    }),
  ));

test("the environment wins over the store; store: false reads only the environment", () =>
  withHome((home) =>
    withoutEnv(["OPENAI_API_KEY"], () => {
      writeStore(home, { OPENAI_API_KEY: "from-store" });
      assert.deepEqual(resolveApiKeySource({ provider: "openai" }), { value: "from-store", source: "stored", name: "OPENAI_API_KEY" });
      assert.equal(resolveApiKey({ provider: "openai", store: false }), undefined);
      const env = { OPENAI_API_KEY: "from-env" };
      assert.deepEqual(resolveApiKeySource({ provider: "openai", env }), { value: "from-env", source: "env", name: "OPENAI_API_KEY" });
    }),
  ));

test("a store that is not a JSON object is an error that never repeats its content", () =>
  withHome((home) =>
    withoutEnv(["OPENAI_API_KEY"], () => {
      fs.writeFileSync(path.join(home, "secrets.json"), '["sk-not-a-store"]');
      assert.throws(() => resolveApiKey({ provider: "openai" }), (error) => /must hold a JSON object/.test(error.message) && !error.message.includes("sk-not-a-store"));
    }),
  ));

test("an HTTP provider gets the stored key of its apiKeyEnv; with secretStore false it does not", async () =>
  withHome(async (home) => {
    writeStore(home, { MY_GATEWAY_KEY: "gateway-secret-1" });
    const seen = [];
    const server = http.createServer((request, response) => {
      seen.push(request.headers.authorization ?? null);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ choices: [{ message: { content: "{}" } }] }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      const config = { ...defaultConfig, provider: "openai-compatible", baseUrl, apiKeyEnv: "MY_GATEWAY_KEY", model: "m" };
      const turn = (overrides = {}) => callProviderTurn({ system: "s", messages: [{ role: "user", content: "p" }], tools: [], config: { ...config, ...overrides } });
      await withoutEnv(["MY_GATEWAY_KEY", "SEMANTIC_GATE_API_KEY"], async () => {
        await turn();
        assert.deepEqual(seen, ["Bearer gateway-secret-1"]);
        await assert.rejects(turn({ secretStore: false }), /Missing API key/);
        assert.equal(seen.length, 1, "nothing is sent without a key");
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }));
