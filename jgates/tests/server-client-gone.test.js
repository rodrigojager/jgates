import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { ClientGone, withClientSignal, withEngineFacts } from "../dist/core/engine/facts.js";
import { SERVER_LOG, serverDirOf, startServer } from "../dist/server/index.js";
import { Router } from "../dist/server/router.js";

// The heavy computations of the local server take turns (core/engine/facts.ts). A request whose client left (the
// browser aborted the request of a screen that was left) must not keep its place: its computation never starts and the
// one behind it starts at once, instead of every later request waiting for an answer nobody reads (and ending in
// 503 TIMEOUT). These cases use the real queue; the last one uses a real server and a real closed connection.

const dirs = [];
test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});
const made = (prefix) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
};
const until = async (check, ms, what) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
};
/** The outcome of a computation, with its handlers attached at once (a dropped one rejects before it is awaited). */
const outcomeOf = (work) => work.then((value) => ({ value }), (error) => ({ error }));

test("a waiting computation whose client left never runs, and the next one starts at once", async () => {
  const order = [];
  const client = new AbortController();
  const first = outcomeOf(
    withEngineFacts(() => {
      order.push("first");
      // The client of the second computation leaves while the first one computes.
      client.abort();
      // Two turns of the event loop after this computation: each computation that runs costs one of them.
      setImmediate(() => {
        order.push("turn 1");
        setImmediate(() => order.push("turn 2"));
      });
      return 1;
    }),
  );
  const second = outcomeOf(withClientSignal(client.signal, () => withEngineFacts(() => order.push("second"))));
  const third = outcomeOf(withEngineFacts(() => order.push("third")));
  assert.deepEqual(await first, { value: 1 });
  const dropped = await second;
  assert.ok(dropped.error instanceof ClientGone, "the dropped computation rejects with ClientGone");
  assert.ok("value" in (await third));
  await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
  // "third" comes in the very next turn, where "second" would have run: the dropped one cost no turn of its own.
  assert.deepEqual(order, ["first", "turn 1", "third", "turn 2"]);
});

test("the signal can be given to the computation itself, with the same effect", async () => {
  const ran = [];
  const client = new AbortController();
  const first = outcomeOf(
    withEngineFacts(() => {
      client.abort();
      ran.push("first");
    }),
  );
  const second = outcomeOf(withEngineFacts(() => ran.push("second"), { signal: client.signal }));
  await first;
  assert.ok((await second).error instanceof ClientGone);
  assert.deepEqual(ran, ["first"]);
});

test("a computation that already started finishes even if its client leaves, and a client that stays changes nothing", async () => {
  const leaving = new AbortController();
  const started = await withClientSignal(leaving.signal, () =>
    withEngineFacts(() => {
      leaving.abort();
      return "finished";
    }),
  );
  assert.equal(started, "finished", "a running computation is never interrupted");

  const staying = new AbortController();
  const order = [];
  const all = await Promise.all([
    withEngineFacts(() => order.push("a")),
    withClientSignal(staying.signal, () => withEngineFacts(() => order.push("b"))),
    withEngineFacts(() => order.push("c")),
  ]);
  assert.deepEqual(order, ["a", "b", "c"], "computations still take turns in the order they were asked");
  assert.deepEqual(all, [1, 2, 3]);
});

function get(port, p, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "GET", path: p, agent: false, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("the server drops the computation of a read whose connection closed, carries out a mutation anyway, and answers the clients that stayed", async () => {
  const home = made("jgates-gone-home-");
  const project = made("jgates-gone-ws-");
  const routesDir = made("jgates-gone-routes-");
  // A route module of this test only: the handler waits (as a request waits behind others) and then computes.
  let open = () => undefined;
  const state = { withEngineFacts, gate: new Promise((resolve) => (open = resolve)), signals: [], computed: [] };
  globalThis.__jgatesClientGoneTest = state;
  fs.writeFileSync(path.join(routesDir, "package.json"), '{ "type": "module" }\n');
  fs.writeFileSync(
    path.join(routesDir, "heavy.js"),
    [
      "const state = globalThis.__jgatesClientGoneTest;",
      "const handler = (name) => async ({ signal }) => {",
      "  state.signals.push({ name, signal });",
      "  await state.gate;",
      "  await state.withEngineFacts(() => state.computed.push(name));",
      '  return { status: 200, json: { status: "OK", name } };',
      "};",
      "export const routes = [",
      '  { method: "GET", path: "/api/test/left", auth: "control", handler: handler("left") },',
      '  { method: "GET", path: "/api/test/stayed", auth: "control", handler: handler("stayed") },',
      '  { method: "POST", path: "/api/test/order", auth: "control", handler: handler("order") },',
      "];",
      "",
    ].join("\n"),
  );
  const server = await startServer({ projectDir: project, workspace: { id: "ws_fixture", path: project, name: "fixture" }, home, version: "0.0.0-test", router: await Router.load([routesDir]) });
  try {
    const { port, controlToken } = server.context;
    const headers = { "x-jgates-control": controlToken };
    const signalOf = (name) => state.signals.find((s) => s.name === name)?.signal;
    const leave = async (method, p, name) => {
      const req = http.request({ host: "127.0.0.1", port, method, path: p, agent: false, headers: { Host: `127.0.0.1:${port}`, ...headers } });
      req.on("error", () => undefined);
      req.end();
      await until(() => signalOf(name) !== undefined, 5000, `${name} to reach its handler`);
      req.destroy();
      await until(() => signalOf(name).aborted, 5000, `the server to notice that the client of ${name} left`);
    };
    // Two clients leave while their requests wait: one asked for a read, the other gave an order.
    await leave("GET", "/api/test/left", "left");
    await leave("POST", "/api/test/order", "order");
    const stayed = get(port, "/api/test/stayed", headers);
    await until(() => signalOf("stayed") !== undefined, 5000, "the third request to reach its handler");
    assert.equal(signalOf("stayed").aborted, false);
    open();
    const answer = await stayed;
    assert.equal(answer.status, 200);
    assert.equal(answer.json.name, "stayed");
    const logFile = path.join(serverDirOf(home, "ws_fixture"), SERVER_LOG);
    await until(() => fs.readFileSync(logFile, "utf8").includes("GET /api/test/left dropped (client gone)"), 5000, "the dropped request in the server log");
    assert.deepEqual(state.computed, ["order", "stayed"], "the read nobody waits for is never computed; the order is, and so is the read of the client that stayed");
  } finally {
    await server.close();
    delete globalThis.__jgatesClientGoneTest;
  }
});
