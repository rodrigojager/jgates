import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The service pickers (GET /api/pickers/service and /service-target) read `services.compose` of jgates.yml the way
// GET /api/services and a run do (R-05): the key omitted discovers the compose files, an explicit list is the selection,
// and an explicit empty list selects no file, so the picker offers nothing a run would not start.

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

const home = made("jg-pickers-compose-home-");
Object.assign(process.env, { JGATES_HOME: home, JGATES_LOCALE: "en", NO_COLOR: "1" });

const { pickerList } = await import(dist("server/routes/pickers.js"));

/** A project with a compose file Compose itself finds and one it does not, and the given `services:` section. */
function project(servicesSection) {
  const dir = made("jg-pickers-compose-proj-");
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  write("jgates.yml", `schemaVersion: 1\n${servicesSection}`);
  write("compose.yaml", 'services:\n  web:\n    image: nginx\n    ports: ["8080:80"]\n  db:\n    image: postgres\n    expose: ["5432"]\n');
  write("deploy/stack.yaml", 'services:\n  api:\n    image: nginx\n    expose: ["9000"]\n');
  return dir;
}

const values = (list) => list.items.map((i) => i.value).sort();

test("no services section, or one without the compose key: the pickers offer the discovered files' services", async () => {
  for (const section of ["", "services:\n  build: forbid\n"]) {
    const dir = project(section);
    assert.deepEqual(values(await pickerList(dir, "service")), ["db", "web"], JSON.stringify(section));
    assert.deepEqual(values(await pickerList(dir, "service-target")), ["service:db:5432", "service:web:80"], JSON.stringify(section));
  }
});

test("an explicit list of compose files is the selection, not the discovered files", async () => {
  const dir = project("services:\n  compose: [deploy/stack.yaml]\n");
  assert.deepEqual(values(await pickerList(dir, "service")), ["api"]);
  assert.deepEqual(values(await pickerList(dir, "service-target")), ["service:api:9000"]);
});

test("an explicit empty list selects no compose file: the pickers offer no service", async () => {
  const dir = project("services:\n  compose: []\n");
  assert.deepEqual((await pickerList(dir, "service")).items, []);
  assert.deepEqual((await pickerList(dir, "service-target")).items, []);
});
