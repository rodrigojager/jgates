import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The guided setup in a project governed by a CI policy (JGATES_POLICY_DIR in the environment of the server): the
// server refuses POST /api/setup/advance there (it writes the project's configuration), so the setup view names the
// policy and the wizard can say why and lock its steps before the first "Continuar". Outside the governed mode the
// field is null, and the wizard of a project without jgates.yml is open as before.

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = (p) => pathToFileURL(path.resolve(here, "..", "dist", p)).href;

const dirs = [];
test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});
const made = (prefix) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
};

const home = made("jg-setup-gov-home-");
Object.assign(process.env, { JGATES_HOME: home, JGATES_LOCALE: "en", JGATES_POLICY_DIR: "", JGATES_POLICY_SHA256: "", NO_COLOR: "1" });

const { routes } = await import(dist("server/routes/setup.js"));
const { modeRefusal } = await import(dist("server/policy-mode.js"));

/** A server context over a project without jgates.yml, as the route handlers receive it. */
function fixture() {
  const dir = made("jg-setup-gov-");
  const server = { projectDir: path.join(dir, "project"), home: path.join(dir, "home"), workspace: { id: "ws_setup_governed" }, version: "test", policyMode: false, log() {} };
  fs.mkdirSync(server.projectDir, { recursive: true });
  const call = (method, route, body) => routes.find((r) => r.method === method && r.path === `/api/setup${route}`).handler({ body, query: {}, server });
  return { server, call };
}

/** Runs `work` as a server governed by a policy folder called `name`. */
function governedBy(name, work) {
  const before = process.env.JGATES_POLICY_DIR;
  process.env.JGATES_POLICY_DIR = path.join(made("jg-setup-gov-pol-"), name);
  try {
    return work();
  } finally {
    process.env.JGATES_POLICY_DIR = before;
  }
}

test("outside the governed mode the setup view carries no policy and the wizard of a new project is open", () => {
  const { call } = fixture();
  const view = call("GET", "").json;
  assert.equal(view.governed, null);
  assert.equal(view.open, true);
  assert.equal(view.configured, false);
  assert.equal(modeRefusal("POST", "/api/setup/advance"), null);
});

test("governed: the setup view names the policy that locks the steps the server refuses", () => {
  const { call } = fixture();
  governedBy("company-policy", () => {
    const view = call("GET", "").json;
    // Only the folder name goes to the browser, as in the shell.
    assert.deepEqual(view.governed, { policy: "company-policy" });
    // The wizard is still what a project without jgates.yml shows: it explains the lock instead of failing on a click.
    assert.equal(view.open, true);
    assert.equal(view.setup.step, "docker");
    const refusal = modeRefusal("POST", "/api/setup/advance");
    assert.equal(refusal?.status, 403);
    assert.equal(refusal?.code, "GOVERNED_LOCKED");
    assert.match(refusal.message, /company-policy/);
  });
});

test("governed: moving between steps answers the same view, still naming the policy", () => {
  const { call } = fixture();
  governedBy("company-policy", () => {
    // Going back only moves the step in the data folder, so the governed mode leaves it open; its answer is the view.
    assert.equal(modeRefusal("PUT", "/api/setup"), null);
    const view = call("PUT", "", { step: "docker" }).json;
    assert.deepEqual(view.governed, { policy: "company-policy" });
  });
  // The mode is read at each answer: the same workspace outside the policy is not governed.
  assert.equal(call("GET", "").json.governed, null);
});
