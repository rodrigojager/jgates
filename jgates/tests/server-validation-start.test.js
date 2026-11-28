import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// The start of a validation from the interface runs what the person reviewed (interface audit R-02):
// - POST /api/sequences takes the hash of the Quality plan the review showed (POST /api/plans of the same request). The
//   sequence plans its Quality half from the same request and gets the same hash; when the project changed between the
//   review and the start, the start is refused with PLAN_CHANGED and no sequence is created.
// - POST /api/validations/profile writes .jgates/profiles.yml, so a project governed by a CI policy refuses it like the
//   other writes of its configuration (C-016).
// Semantic has no provider in these projects: a start whose hash matches stops at NOT_READY, which is what proves that the
// hash of the review and the hash of the sequence's Quality half agree. No run, engine call or model call happens.

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", "dist");
const MAIN = path.join(dist, "cli", "main.js");
const FAKE = path.join(here, "docker", "fake-docker.cjs");
const VERSION = JSON.parse(fs.readFileSync(path.resolve(here, "..", "..", "package.json"), "utf8")).version;

const dirs = [];
test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});
const made = (prefix) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
};

/** A project with the configuration `jgates init` writes, a fake container engine and an empty data folder. */
function setup() {
  const home = made("jg-vstart-home-");
  const engine = made("jg-vstart-engine-");
  const project = made("jg-vstart-project-");
  const runtime = path.join(engine, "docker.cjs");
  fs.writeFileSync(
    runtime,
    `process.env.FAKE_DOCKER_STATE = ${JSON.stringify(engine)};\nprocess.env.FAKE_DOCKER_LOG = ${JSON.stringify(path.join(engine, "calls.jsonl"))};\nprocess.env.FAKE_DOCKER_LABELS = ${JSON.stringify(JSON.stringify({ "org.jgates.version": VERSION }))};\nrequire(${JSON.stringify(FAKE)});\n`,
  );
  fs.writeFileSync(path.join(engine, "objects.json"), JSON.stringify({ containers: [], volumes: [], networks: [], images: [] }));
  fs.writeFileSync(path.join(project, "pyproject.toml"), '[project]\nname = "demo"\nversion = "0.1.0"\n');
  fs.writeFileSync(path.join(project, "app.py"), "def add(a, b):\n    return a + b\n");
  const env = { ...process.env, JGATES_HOME: home, JGATES_CONTAINER_RUNTIME: runtime, JGATES_IMAGE_JSON: "", JGATES_TOOLS_IMAGE: `registry.example.test/jgates/jgates-tools@sha256:${"ef".repeat(32)}`, JGATES_LOCALE: "en", NO_COLOR: "1", JGATES_POLICY_DIR: "", JGATES_POLICY_SHA256: "" };
  const init = spawnSync(process.execPath, [MAIN, "init", "--cwd", project, "--profile", "minimal", "--no-interactive", "--json"], { env, encoding: "utf8", timeout: 120_000 });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  return { home, project, env };
}

function request(port, method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({ host: "127.0.0.1", port, method, path: p, agent: false, headers: { Host: `127.0.0.1:${port}`, ...(data ? { "Content-Type": "application/json", "Content-Length": String(data.length) } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

function startUi(env, cwd) {
  const proc = spawn(process.execPath, [MAIN, "ui", "--cwd", cwd, "--no-open", "--port", "0", "--json"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const ui = { proc, info: null, out: "", err: "" };
  proc.stdout.setEncoding("utf8");
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (d) => (ui.err += d));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`jgates ui did not start:\n${ui.out}\n${ui.err}`)), 60_000);
    proc.stdout.on("data", (d) => {
      ui.out += d;
      if (ui.info) return;
      try {
        ui.info = JSON.parse(ui.out);
        clearTimeout(timer);
        resolve(ui);
      } catch {
        // Not complete yet.
      }
    });
    proc.on("exit", (code) => {
      if (ui.info) return;
      clearTimeout(timer);
      reject(new Error(`jgates ui exited with ${code}:\n${ui.out}\n${ui.err}`));
    });
  });
}

async function withUi(env, project, fn) {
  const ui = await startUi(env, project);
  try {
    const html = fs.readFileSync(ui.info.launcher, "utf8");
    const href = /href="([^"]+)"/.exec(html)?.[1]?.replace(/&amp;/g, "&");
    assert.ok(href, "launcher has no bootstrap link");
    const url = new URL(href);
    const port = ui.info.port;
    const boot = await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: url.pathname + url.search, agent: false }, (res) => {
        res.resume();
        res.on("end", () => resolve(res));
      }).on("error", reject);
    });
    const cookie = String(boot.headers["set-cookie"]?.[0] ?? "").split(";")[0];
    const s = await request(port, "GET", "/api/session", { headers: { Cookie: cookie } });
    assert.equal(s.status, 200, s.text);
    const origin = `http://127.0.0.1:${port}`;
    const call = (method, p, body) => request(port, method, p, { headers: method === "GET" ? { Cookie: cookie } : { Cookie: cookie, Origin: origin, "X-JGates-CSRF": s.json.csrfToken }, body });
    await fn(call);
  } finally {
    if (ui.proc.exitCode === null) {
      const exited = once(ui.proc, "exit");
      ui.proc.kill("SIGTERM");
      await exited;
    }
  }
}

const sequencesDir = (home) => path.join(home, "workspaces");
const sequenceFolders = (home) => {
  const out = [];
  const walk = (dir, depth) => {
    if (!fs.existsSync(dir) || depth > 3) return;
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (name === "sequences" && fs.statSync(full).isDirectory()) out.push(...fs.readdirSync(full));
      else if (fs.statSync(full).isDirectory()) walk(full, depth + 1);
    }
  };
  walk(sequencesDir(home), 0);
  return out;
};

test("a sequence starts only from the reviewed Quality plan: the same request gives the same hash, a changed project is refused with PLAN_CHANGED", async () => {
  const p = setup();
  await withUi(p.env, p.project, async (call) => {
    const reviewed = await call("POST", "/api/plans", { scope: "full" });
    assert.equal(reviewed.status, 201, reviewed.text);
    const planHash = reviewed.json.planHash;
    assert.match(planHash, /^sha256:[0-9a-f]{64}$/);

    // The sequence plans its Quality half from the same request: the hash the review showed.
    const sequencePlan = await call("POST", "/api/sequence/plan", { scope: "full", gates: ["quality", "semantic"] });
    assert.equal(sequencePlan.status, 200, sequencePlan.text);
    assert.equal(sequencePlan.json.plan.quality.planHash, planHash, "the review and the sequence plan the same Quality plan");

    // Same hash: the start goes past the check and stops only because the AI review has no provider here.
    const matching = await call("POST", "/api/sequences", { scope: "full", gates: ["quality", "semantic"], planHash });
    assert.notEqual(matching.json?.code, "PLAN_CHANGED", matching.text);
    assert.equal(matching.status, 422, matching.text);
    assert.equal(matching.json.code, "NOT_READY");

    // A hash that is not the plan this request gives now: refused, nothing created.
    const unknown = await call("POST", "/api/sequences", { scope: "full", gates: ["quality", "semantic"], planHash: `sha256:${"0".repeat(64)}` });
    assert.equal(unknown.status, 409, unknown.text);
    assert.equal(unknown.json.code, "PLAN_CHANGED");
    assert.ok(unknown.json.message, "the refusal says why");

    // The configuration changes between the review and the start: the reviewed hash no longer holds.
    fs.appendFileSync(path.join(p.project, "jgates.yml"), "\n# changed after the review\n");
    const changed = await call("POST", "/api/sequences", { scope: "full", gates: ["quality", "semantic"], planHash });
    assert.equal(changed.status, 409, changed.text);
    assert.equal(changed.json.code, "PLAN_CHANGED");
    assert.deepEqual(sequenceFolders(p.home), [], "no sequence was created");

    // A malformed hash is refused by the schema, before anything is planned.
    const malformed = await call("POST", "/api/sequences", { scope: "full", gates: ["quality", "semantic"], planHash: "abc" });
    assert.equal(malformed.status, 400, malformed.text);
  });
});

test("in governed mode saving a profile from Nova validação is refused and profiles.yml stays as it was", async () => {
  const p = setup();
  const file = path.join(p.project, ".jgates", "profiles.yml");
  const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
  const outside = made("jg-vstart-policy-");
  const env = { ...p.env, JGATES_POLICY_DIR: outside, JGATES_POLICY_SHA256: "a".repeat(64) };
  await withUi(env, p.project, async (call) => {
    for (const body of [
      { mode: "create", id: "reduced", from: "minimal", skip: ["capability:lint"] },
      { mode: "update", id: "minimal", skip: ["capability:lint"] },
    ]) {
      const r = await call("POST", "/api/validations/profile", body);
      assert.equal(r.status, 403, `${body.mode}: ${r.text}`);
      assert.equal(r.json.code, "GOVERNED_LOCKED");
    }
  });
  const after = fs.existsSync(file) ? fs.readFileSync(file) : null;
  assert.deepEqual(after, before, "profiles.yml is byte for byte as it was");
});
