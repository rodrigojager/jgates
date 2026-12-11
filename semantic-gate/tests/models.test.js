import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { defaultConfig } from "../dist/config.js";
import { listProviderModels } from "../dist/providers.js";

// The model listing of a provider: its own endpoint with the key, or the catalog command of a CLI. Every API is a
// local server and every CLI a fake script, with a temporary SEMANTIC_GATE_HOME: no real key store is read, no token
// is spent.

async function withEnv(vars, fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "semantic-gate-models-"));
  const all = { SEMANTIC_GATE_HOME: home, ...vars };
  const saved = Object.fromEntries(Object.keys(all).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(all)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await fn(home);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function withModels(ids, fn) {
  const seen = [];
  const server = http.createServer((request, response) => {
    seen.push({ url: request.url, auth: request.headers.authorization ?? null });
    response.setHeader("content-type", "application/json");
    if (request.url === "/models") response.end(JSON.stringify({ data: ids.map((id) => ({ id })) }));
    else {
      response.statusCode = 404;
      response.end("{}");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`, seen);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const idsOf = (models) => models.map((model) => model.id);

test("opencode-api lists through the OpenAI-compatible endpoint with OPENCODE_API_KEY", async () => {
  await withModels(["opencode/model-a", "opencode/model-b"], (baseUrl, seen) =>
    withEnv({ OPENCODE_API_KEY: "opencode-key" }, async () => {
      assert.deepEqual(idsOf(await listProviderModels({ ...defaultConfig, provider: "opencode-api", baseUrl })), ["opencode/model-a", "opencode/model-b"]);
      assert.deepEqual(seen, [{ url: "/models", auth: "Bearer opencode-key" }]);
    }),
  );
});

test("openai-compatible lists with the key of the declared variable, and needs a base URL and a key", async () => {
  await withModels(["model-a", "model-b"], (baseUrl, seen) =>
    withEnv({ TEST_KEY: "test-key", SEMANTIC_GATE_API_KEY: undefined }, async () => {
      const config = { ...defaultConfig, provider: "openai-compatible", baseUrl, apiKeyEnv: "TEST_KEY" };
      assert.deepEqual(idsOf(await listProviderModels(config)), ["model-a", "model-b"]);
      assert.deepEqual(seen, [{ url: "/models", auth: "Bearer test-key" }]);
      await assert.rejects(listProviderModels({ ...defaultConfig, provider: "openai-compatible", apiKeyEnv: "TEST_KEY" }), /requires baseUrl/);
      await assert.rejects(listProviderModels({ ...config, apiKeyEnv: "ABSENT_KEY" }), /Missing API key for openai-compatible\. Set ABSENT_KEY in the environment, or store it: jgates secrets set ABSENT_KEY/);
      assert.equal(seen.length, 1, "nothing is asked without a key");
    }),
  );
});

test("openrouter lists from its public endpoint without a key", async () => {
  await withModels(["openrouter/model-a", "openrouter/model-b"], (baseUrl, seen) =>
    withEnv({ OPENROUTER_API_KEY: undefined }, async () => {
      assert.deepEqual(idsOf(await listProviderModels({ ...defaultConfig, provider: "openrouter", baseUrl })), ["openrouter/model-a", "openrouter/model-b"]);
      assert.deepEqual(seen, [{ url: "/models", auth: null }]);
    }),
  );
});

test("codex-cli reads the current catalog from `codex debug models`", async () => {
  await withEnv({}, async (home) => {
    const fakeCodex = path.join(home, "fake-codex.js");
    fs.writeFileSync(
      fakeCodex,
      'if (process.argv[2] === "debug" && process.argv[3] === "models") { console.log(JSON.stringify({ models: [{ slug: "gpt-5.5", display_name: "GPT-5.5" }, { slug: "gpt-5-codex", display_name: "GPT-5 Codex" }] })); process.exit(0); } process.exit(1);\n',
    );
    const models = await listProviderModels({ ...defaultConfig, provider: "codex-cli", timeoutMs: 20_000, modelListCommand: process.execPath, modelListArgs: [fakeCodex, "debug", "models"] });
    assert.deepEqual(models.map((model) => [model.id, model.name]), [["gpt-5.5", "GPT-5.5"], ["gpt-5-codex", "GPT-5 Codex"]]);
  });
});

test("opencode reads the current catalog from `opencode models`", async () => {
  await withEnv({}, async (home) => {
    const fakeOpenCode = path.join(home, "fake-opencode.js");
    fs.writeFileSync(
      fakeOpenCode,
      'if (process.argv[2] === "models") { console.log("opencode/gpt-5.5\\nopencode-go/kimi-k2.7-code\\nopenrouter/openai/gpt-5.5"); process.exit(0); } process.exit(1);\n',
    );
    const models = await listProviderModels({ ...defaultConfig, provider: "opencode", timeoutMs: 20_000, modelListCommand: process.execPath, modelListArgs: [fakeOpenCode, "models"] });
    assert.deepEqual(idsOf(models), ["opencode/gpt-5.5", "opencode-go/kimi-k2.7-code", "openrouter/openai/gpt-5.5"]);
  });
});

test("a provider without a model listing says so", async () => {
  await assert.rejects(listProviderModels({ ...defaultConfig, provider: "claude-code" }), /Provider does not support model listing: claude-code/);
  await assert.rejects(listProviderModels({ ...defaultConfig }), /No provider configured for model listing/);
});
