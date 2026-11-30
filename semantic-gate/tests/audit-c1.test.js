import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { defaultConfig } from "../dist/config.js";
import { callProvider } from "../dist/providers.js";

async function delayedProvider(t, onRequest) {
  const exchanges = [];
  const server = http.createServer((req, res) => {
    req.resume();
    const reply = () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "provider response" } }] }));
    };
    if (exchanges.length === 0) {
      exchanges.push({ url: req.url });
      reply();
      return;
    }
    const closed = Promise.withResolvers();
    const exchange = { url: req.url, closed: closed.promise, replied: false };
    exchanges.push(exchange);
    const timer = setTimeout(() => {
      exchange.replied = true;
      reply();
    }, 2000);
    // IncomingMessage can close as soon as the POST body is read. The response's close tracks the pending reply.
    res.once("close", () => {
      clearTimeout(timer);
      closed.resolve();
    });
    onRequest?.();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    const closed = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    server.closeAllConnections();
    await closed;
  });
  const request = {
    system: "Review the submission.",
    prompt: "Read the test input.",
    cwd: process.cwd(),
    config: {
      ...defaultConfig,
      provider: "openai-compatible",
      connection: "audit-c1-local",
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      model: "test-model",
      secretStore: false,
      timeoutMs: 5000,
    },
  };
  // Warm up the HTTP client before applying a short deadline to the delayed request.
  assert.equal((await callProvider(request)).text, "provider response");
  return { request, exchanges };
}

async function assertClosedBeforeReply(exchanges) {
  assert.deepEqual(exchanges.map((exchange) => exchange.url), ["/v1/chat/completions", "/v1/chat/completions"]);
  const [, delayed] = exchanges;
  await delayed.closed;
  assert.equal(delayed.replied, false, "the pending response was closed before the server sent it");
}

test("15: an HTTP provider sees its request aborted at timeoutMs and the call rejects", async (t) => {
  const { request, exchanges } = await delayedProvider(t);
  const parent = new AbortController();
  await assert.rejects(callProvider({
    ...request,
    config: { ...request.config, timeoutMs: 50 },
    signal: parent.signal,
  }), { kind: "provider", message: /timed out|tempo limite/i });
  assert.equal(parent.signal.aborted, false);
  await assertClosedBeforeReply(exchanges);
});

test("15: caller cancellation also closes the in-flight HTTP request", async (t) => {
  const parent = new AbortController();
  const { request, exchanges } = await delayedProvider(t, () => parent.abort());
  await assert.rejects(callProvider({ ...request, signal: parent.signal }), {
    kind: "provider",
    message: /cancelled|cancelada/i,
  });
  await assertClosedBeforeReply(exchanges);
});
