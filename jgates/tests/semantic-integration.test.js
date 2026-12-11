import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

// The AI review is an optional integration that only an independent Semantic run starts: `jgates init` writes no
// provider, and a Quality run (`jgates run`) never calls one, whatever the project configures.

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..");
const DIST = path.join(repo, "jgates", "dist");
const MAIN = path.join(DIST, "cli", "main.js");
const VENV_BIN = path.join(repo, ".venv", process.platform === "win32" ? "Scripts" : "bin");
const PYTHON = path.join(VENV_BIN, process.platform === "win32" ? "python.exe" : "python");
const require = createRequire(import.meta.url);
const { createPiiFixture, removePiiFixture } = require(path.join(repo, "tests", "fixtures", "jgates", "pii-fixture.js"));

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const git = (cwd, ...args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
};

function project({ configure = true } = {}) {
  const fixture = createPiiFixture();
  const home = tmp("jgates-semantic-home-");
  const env = { ...process.env, JGATES_HOME: home, JGATES_PYTHON: PYTHON };
  const cli = (args) => {
    const r = spawnSync(process.execPath, [MAIN, ...args], { encoding: "utf8", env, input: "", timeout: 120_000 });
    let doc = null;
    try {
      doc = JSON.parse(r.stdout);
    } catch {
      doc = null;
    }
    return { code: r.status, out: r.stdout, err: r.stderr, doc };
  };
  const init = cli(["init", "--cwd", fixture.dir, "--profile", "minimal", "--no-interactive", "--json"]);
  assert.equal(init.code, 0, init.out + init.err);
  const configFile = path.join(fixture.dir, "jgates.yml");
  const freshConfig = fs.readFileSync(configFile, "utf8");
  if (configure) {
    const block = ["extensions:", "  semantic-gate:", "    provider: mock", "    model: fake-model", "    timeoutSeconds: 30", "    costPerCall: 0.01", ""].join("\n");
    assert.ok(!/^extensions:/m.test(freshConfig), "init must not write extensions");
    fs.writeFileSync(configFile, `${freshConfig.replace(/\n*$/, "\n")}${block}`);
  }
  git(fixture.dir, "init", "-q");
  /** The Semantic runs of the data folder: only a Semantic run can call a provider. */
  const semanticRuns = () => {
    const workspaces = path.join(home, "workspaces");
    if (!fs.existsSync(workspaces)) return [];
    return fs.readdirSync(workspaces).flatMap((ws) => {
      const dir = path.join(workspaces, ws, "semantic-runs");
      return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    });
  };
  return {
    ...fixture,
    cli,
    freshConfig,
    semanticRuns,
    // Only the PII instance runs: the other stages need tools the test machine does not have.
    run: (...more) => cli(["run", "--cwd", fixture.dir, "--no-interactive", "--json", "--only", "tool:builtin-pii", ...more]),
    cleanup() {
      removePiiFixture(fixture.dir);
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

test("jgates init writes no semantic-gate configuration and the card data says off", async () => {
  const p = project({ configure: false });
  try {
    assert.ok(!/semantic/i.test(p.freshConfig), "a fresh jgates.yml has no semantic-gate block");
    const { routes } = await import(pathToFileURL(path.join(DIST, "server", "routes", "semantic.js")).href);
    const route = routes.find((r) => r.path === "/api/semantic");
    const answer = await route.handler({ server: { projectDir: p.dir } });
    assert.equal(answer.json.state, "off");
    assert.equal(answer.json.provider, null);
  } finally {
    p.cleanup();
  }
});

test("a Quality run never calls the provider, even when one is configured, and its result has no semantic block", () => {
  const p = project();
  try {
    const r = p.run();
    assert.ok(r.doc, r.out + r.err);
    assert.equal(r.doc.semantic, undefined);
    assert.deepEqual(p.semanticRuns(), []);
  } finally {
    p.cleanup();
  }
});

test("jgates run has no --semantic option: the flag is refused before anything runs", () => {
  const p = project();
  try {
    const r = p.run("--semantic");
    assert.notEqual(r.code, 0);
    assert.equal(r.doc.error.code, "UNKNOWN_FLAG", r.out + r.err);
    assert.deepEqual(p.semanticRuns(), []);
  } finally {
    p.cleanup();
  }
});
