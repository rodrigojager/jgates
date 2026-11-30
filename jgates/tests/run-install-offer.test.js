import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

// A required tool missing from the JGates tools image refuses the plan at startup (ADR-0004, finding 13).
// Interactive and non-interactive callers get the same reason and setup guidance without a host install prompt.
// The in-image metadata lacks Ruff (tests/setup/image-json.mjs), so the checks do not use the network.

process.env.JGATES_LOCALE = "en";
const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", "dist");
const MAIN = path.join(dist, "cli", "main.js");
const install = await import(pathToFileURL(path.join(dist, "core", "install", "index.js")).href);
const runModule = await import(pathToFileURL(path.join(dist, "cli", "commands", "run.js")).href);
const { imageJsonWithout } = await import(pathToFileURL(path.join(here, "setup", "image-json.mjs")).href);

const tmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

function project() {
  const dir = tmp("jgates-rio-ws-");
  const home = path.join(tmp("jgates-rio-home-"), "data");
  const bin = tmp("jgates-rio-bin-");
  fs.mkdirSync(path.join(dir, "demo"));
  fs.writeFileSync(path.join(dir, "pyproject.toml"), '[project]\nname = "demo"\nversion = "0.1.0"\n');
  fs.writeFileSync(path.join(dir, "demo", "mod.py"), "import os\n");
  const env = { ...process.env, JGATES_HOME: home, PATH: bin, JGATES_LOCALE: "en", JGATES_IMAGE_JSON: imageJsonWithout("ruff") };
  for (const name of ["JGATES_PYTHON", "JGATES_RUFF", "JGATES_SEMGREP", "PIP_INDEX_URL"]) delete env[name];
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
  const init = cli(["init", "--cwd", dir, "--profile", "minimal", "--no-interactive", "--json"]);
  assert.equal(init.code, 0, init.out + init.err);
  fs.writeFileSync(path.join(dir, ".jgates", "tools.yml"), "schemaVersion: 1\ntools:\n  ruff:\n    adapter: ruff\n    config: pyproject.toml\n");
  return { dir, home, bin, env, cli, cleanup: () => [dir, path.dirname(home), bin].forEach((d) => fs.rmSync(d, { recursive: true, force: true })) };
}

/** Runs the command in this process with a simulated terminal and a recording executor. */
async function interactiveRun(p, answers) {
  const input = new PassThrough();
  const output = new PassThrough();
  let asked = "";
  output.on("data", (c) => (asked += c.toString()));
  input.end(answers);
  const terminal = install.lineTerminal(input, output, true);
  const calls = [];
  runModule.installHooks.terminal = terminal;
  runModule.installHooks.env = p.env;
  runModule.installHooks.executor = {
    run(argv) {
      calls.push(argv);
      return { status: 0 };
    },
    async prepare() {},
  };
  const saved = { ...process.env };
  Object.assign(process.env, p.env);
  let out = "";
  let err = "";
  const ctx = {
    args: [],
    options: { cwd: p.dir, only: "tool:ruff" },
    lists: { only: ["tool:ruff"] },
    json: false,
    version: "0.0.0-test",
    commands: [],
    t: (k) => k,
    stdout: (s) => (out += s),
    stderr: (s) => (err += s),
  };
  try {
    const code = await runModule.command.run(ctx);
    return { code, out, err, asked, calls };
  } finally {
    terminal.close();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    delete runModule.installHooks.terminal;
    delete runModule.installHooks.env;
    delete runModule.installHooks.executor;
  }
}

test("a required tool missing from the image refuses the interactive run without an installation offer", async () => {
  const p = project();
  try {
    const r = await interactiveRun(p, "y\ny\n");
    assert.doesNotMatch(r.asked, /Install the essential items now/);
    assert.doesNotMatch(r.asked, /Run again now/);
    assert.equal(r.calls.length, 0, "nothing ran through the executor: " + JSON.stringify(r.calls));
    assert.equal(r.code, 3, r.out + r.err);
    assert.equal(r.out, "");
    assert.match(r.err, /ERROR PLAN_NOT_APPROVABLE/);
    assert.match(r.err, /TOOL_UNAVAILABLE/);
    assert.match(r.err, /not in the JGates tools image/);
    assert.match(r.err, /jgates setup/);
  } finally {
    p.cleanup();
  }
});

test("JSON, CI and non-interactive callers get the same refusal and image setup guidance without an installation offer", () => {
  const p = project();
  try {
    for (const extra of [["--json"], ["--ci", "--json"], ["--no-interactive"], []]) {
      const r = p.cli(["run", "--cwd", p.dir, "--only", "tool:ruff", ...extra]);
      const output = r.out + r.err;
      assert.equal(r.code, 3, extra.join(" ") + "\n" + output);
      assert.doesNotMatch(output, /\[y\/N\]|doctor --fix|pip install/);
      assert.match(output, /PLAN_NOT_APPROVABLE/);
      assert.match(output, /TOOL_UNAVAILABLE/);
      assert.match(output, /not in the JGates tools image/);
      assert.match(output, /jgates setup/);
      if (extra.includes("--json")) {
        assert.equal(r.doc.code, "PLAN_NOT_APPROVABLE");
        assert.equal(r.doc.executed, false);
        assert.equal(r.doc.stages, undefined);
        const blocker = r.doc.blockers.find(({ items }) => items?.includes("ruff#lint"));
        assert.equal(blocker?.code, "TOOL_UNAVAILABLE");
      }
      assert.equal(fs.existsSync(path.join(p.home, "tools", "python")), false, "nothing was installed");
    }
  } finally {
    p.cleanup();
  }
});
