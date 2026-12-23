import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

// The identity `jgates ui` compares to decide whether an open server is of the same build: a change of server code alone
// must count, because an update that leaves the screens as they were would otherwise keep the old server open.

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist");
const { buildIdentity, identityOf } = await import(pathToFileURL(path.join(DIST, "core", "build-identity", "index.js")).href);

test("the identity changes with server code, with a rebuild and with the commit, and with nothing else", (t) => {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), "jg-build-"));
  t.after(() => fs.rmSync(dist, { recursive: true, force: true }));
  const page = path.join(dist, "ui", "index.html");
  const server = path.join(dist, "server", "index.js");
  const info = path.join(dist, "build-info.json");
  // npm gives every packed file the same time.
  const packed = new Date("1985-10-26T08:15:00.000Z");
  const write = (file, text, time = packed) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    fs.utimesSync(file, time, time);
  };
  write(page, "<html></html>");
  write(server, "export const a = 1;\n");
  write(info, '{"commit":"aaaa"}');
  const first = identityOf(dist);
  assert.equal(first.dir, dist);
  assert.match(first.hash, /^[0-9a-f]{16}$/);
  assert.deepEqual(identityOf(dist), first);
  const seen = new Set([first.hash]);
  const changed = (what) => {
    const { hash } = identityOf(dist);
    assert.ok(!seen.has(hash), what);
    seen.add(hash);
  };
  write(server, "export const ab = 1;\n");
  changed("server code of another size");
  write(info, '{"commit":"bbbb"}');
  changed("another commit whose files have the same size and time");
  write(server, "export const ac = 1;\n", new Date("2026-01-01T00:00:00.000Z"));
  changed("a local rebuild");
  assert.equal(identityOf(path.join(dist, "missing")).hash.length, 16);
});

test("jgates --version reports the identity the server's lock records", () => {
  const r = spawnSync(process.execPath, [path.join(DIST, "cli", "main.js"), "--version", "--json"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).build, buildIdentity());
  assert.equal(buildIdentity().dir, DIST);
});