import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The governed lock (JGATES_POLICY_DIR in the environment of the server) is derived from one explicit list in
// server/policy-mode.ts: every POST, PUT and DELETE route of the server is classified as writing the project
// configuration (locked) or as something else (open, with the kind saying why). The route files carry no flag, so this
// file is what keeps the list whole:
//   - every mutating route the router loads from server/routes/*.js is classified, and the list names no route that
//     does not exist (a new route is locked or consciously exempted, never forgotten);
//   - the writes that used to escape the old prefix list (services, "save as profile", init, the wizard's advance) are
//     refused with 403 GOVERNED_LOCKED, and the actions that write nothing in the project (testing an own tool, the
//     template preview) are not;
//   - a derived form in governed mode says that the policy is the reason it is read-only, and names the policy.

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

const home = made("jg-mode-home-");
Object.assign(process.env, { JGATES_HOME: home, JGATES_LOCALE: "en", JGATES_POLICY_DIR: "", JGATES_POLICY_SHA256: "", NO_COLOR: "1" });

const { Router } = await import(dist("server/router.js"));
const { MUTATING_ROUTES, modeRefusal, mutationKindOf, writesProjectConfig } = await import(dist("server/policy-mode.js"));

const MUTATIONS = new Set(["POST", "PUT", "DELETE"]);
const KINDS = new Set(["project-config", "preview", "data-folder", "user-settings", "machine", "session"]);

/** Runs `work` with the server governed by a policy folder named `name`, and restores the local mode after. */
async function governed(name, work) {
  const before = process.env.JGATES_POLICY_DIR;
  process.env.JGATES_POLICY_DIR = path.join(made("jg-mode-pol-"), name);
  try {
    return await work();
  } finally {
    process.env.JGATES_POLICY_DIR = before;
  }
}

test("every POST, PUT and DELETE route of the server is classified, and the list names only routes that exist", async () => {
  const router = await Router.load();
  const mutating = router.routes.filter((r) => MUTATIONS.has(r.method)).map((r) => `${r.method} ${r.path}`);
  assert.ok(mutating.length > 50, `the router loaded ${mutating.length} mutating routes`);
  const unclassified = mutating.filter((key) => !(key in MUTATING_ROUTES));
  assert.deepEqual(unclassified, [], "classify each of these routes in MUTATING_ROUTES (server/policy-mode.ts): does it write the project configuration?");
  const known = new Set(mutating);
  const stale = Object.keys(MUTATING_ROUTES).filter((key) => !known.has(key));
  assert.deepEqual(stale, [], "these entries of MUTATING_ROUTES name no route: remove or rename them");
  for (const [key, kind] of Object.entries(MUTATING_ROUTES)) assert.ok(KINDS.has(kind), `${key}: unknown kind ${kind}`);
});

test("an unclassified mutation counts as a write of the project configuration; a read never does", () => {
  assert.equal(mutationKindOf("POST", "/api/not-a-route"), null);
  assert.equal(writesProjectConfig("POST", "/api/not-a-route"), true);
  assert.equal(writesProjectConfig("GET", "/api/services"), false);
  assert.equal(writesProjectConfig("HEAD", "/api/profiles"), false);
});

test("in governed mode the writes of the project are refused with 403 and the policy name; the rest stays open", async () => {
  const locked = [
    ["PUT", "/api/services"],
    ["POST", "/api/validations/profile"],
    ["PUT", "/api/validations/selection"],
    ["POST", "/api/init"],
    ["POST", "/api/setup/advance"],
    ["PUT", "/api/pii"],
    ["POST", "/api/profiles"],
    ["PUT", "/api/forms/derived/key"],
    ["POST", "/api/tools/custom/save"],
  ];
  const open = [
    // Testing an own tool writes only a record in the data folder (C-048).
    ["POST", "/api/tools/custom/test"],
    ["POST", "/api/tools/custom/check-image"],
    ["POST", "/api/tools/custom/install-lines"],
    // A preview whose path does not end in "/preview" was locked by the old prefix list.
    ["POST", "/api/config/template-preview"],
    ["POST", "/api/services/preview"],
    ["POST", "/api/services/test"],
    ["POST", "/api/forms/derived/key/preview"],
    ["PUT", "/api/config/yaml/draft"],
    ["POST", "/api/runs"],
    ["PUT", "/api/preferences"],
  ];
  await governed("acme-policy", () => {
    for (const [method, p] of locked) {
      const refusal = modeRefusal(method, p);
      assert.ok(refusal, `${method} ${p} is not locked in governed mode`);
      assert.equal(refusal.status, 403, `${method} ${p}`);
      assert.equal(refusal.code, "GOVERNED_LOCKED", `${method} ${p}`);
      assert.match(refusal.message, /acme-policy/, `${method} ${p}: the refusal names the policy`);
    }
    for (const [method, p] of open) assert.equal(modeRefusal(method, p), null, `${method} ${p} is locked in governed mode but writes nothing in the project`);
    for (const p of ["/api/services", "/api/profiles", "/api/pii"]) assert.equal(modeRefusal("GET", p), null, `GET ${p}`);
  });
  // Without the variable nothing of the project is locked.
  for (const [method, p] of locked) assert.equal(modeRefusal(method, p), null, `${method} ${p} is locked without JGATES_POLICY_DIR`);
});

test("a derived form in governed mode is read-only because of the policy, and names it; outside it the file is editable", async () => {
  const { routes } = await import(dist("server/routes/forms.js"));
  const { invalidateProjectCache } = await import(dist("core/cache/project.js"));
  const dir = made("jg-mode-proj-");
  fs.mkdirSync(path.join(dir, ".jgates"));
  fs.writeFileSync(path.join(dir, "jgates.yml"), "schemaVersion: 2\nselection:\n  profile: standard\n");
  const server = { projectDir: dir, policyMode: false, workspace: { id: "ws_modeclassify0000", path: dir, name: "demo" }, home, version: "0.0.0", plans: new Map(), log: () => undefined };
  const fileForm = routes.find((r) => r.method === "GET" && r.path === "/api/forms/derived/file");
  const open = async () => {
    invalidateProjectCache();
    return (await fileForm.handler({ params: {}, query: { file: "jgates.yml" }, body: undefined, session: null, server, raw: null })).json.form.file;
  };
  const local = await open();
  assert.equal(local.editable, true);
  assert.equal(local.readOnlyReason, null);
  assert.equal(local.governedBy, null);
  const locked = await governed("acme-policy", open);
  assert.equal(locked.editable, false);
  assert.equal(locked.readOnlyReason, "governed");
  assert.equal(locked.governedBy, "acme-policy");
});
