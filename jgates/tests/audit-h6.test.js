import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { planInit, writeInit } from "../dist/core/init/index.js";
import { renderExecution } from "../dist/core/tools/execution.js";

const copy = {
  en: { startsWith: "containing a line that starts with" },
  "pt-BR": { startsWith: "contendo uma linha que começa com" },
};
const templates = new URL("../src/builtin/templates/", import.meta.url);
const affectedAdapters = ["build-check", "import-linter", "jest", "mutation", "performance", "playwright", "pytest", "vitest"];
const code = (value) => `\`${value}\``;

for (const [locale, t] of Object.entries(copy)) {
  test("96: render plain paths and line-prefix conditions in " + locale, async () => {
    const { fileMatcherText, matcherListText } = await import("../scripts/catalog-matchers.mjs");
    const plain = "go.mod";
    const structured = { path: "*_test.go", contains: "func Benchmark" };
    assert.equal(fileMatcherText(plain, t), code(plain));
    const label = fileMatcherText(structured, t);
    assert.ok(label.includes(code(structured.path)), label);
    assert.ok(label.includes(t.startsWith), label);
    assert.ok(label.includes(code(structured.contains)), label);
    assert.equal(matcherListText([plain, structured], t), code(plain) + ", " + label);
    assert.equal(fileMatcherText({ path: plain }, t), code(plain));
  });

  test("96: render real activation evidence for all eight affected native catalog rows in " + locale, async () => {
    const { matcherListText } = await import("../scripts/catalog-matchers.mjs");
    const builtins = fs.readdirSync(templates).filter((name) => name.endsWith(".json"))
      .map((name) => JSON.parse(fs.readFileSync(new URL(name, templates), "utf8")));
    for (const adapter of affectedAdapters) {
      const matches = builtins.filter((template) => template.match?.files?.some((file) => typeof file === "object")
        && Object.values(template.config?.tools ?? {}).some((tool) => tool.adapter === adapter && tool.enabled !== false));
      assert.ok(matches.length > 0, adapter + " must exercise structured input");
      for (const template of matches) {
        const rendered = matcherListText(template.match.files, t);
        assert.doesNotMatch(rendered, /\[object Object\]/, adapter + ": " + template.id);
        for (const file of template.match.files) {
          const pathname = typeof file === "string" ? file : file.path;
          assert.ok(rendered.includes(code(pathname)), template.id + ": " + pathname);
          if (typeof file.contains === "string") {
            assert.ok(rendered.includes(t.startsWith + " " + code(file.contains)), template.id + ": " + file.contains);
          }
        }
      }
    }
  });
}

test("96: reject malformed template matchers instead of printing placeholders", async () => {
  const { fileMatcherText, matcherListText } = await import("../scripts/catalog-matchers.mjs");
  for (const malformed of [null, 42, {}, { path: 42 }, { path: "*.go", contains: 42 }]) {
    assert.throws(() => fileMatcherText(malformed, copy.en), JSON.stringify(malformed));
    assert.throws(() => matcherListText(["go.mod", malformed], copy.en), JSON.stringify(malformed));
  }
});

const readyImage = "alpine:3.20";
const toolsImage = "test-registry.invalid/jgates-tools:h6";

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-h6-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const dir = path.join(root, "workspace");
  const home = path.join(root, "home");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "pyproject.toml"), '[project]\nname = "h6-fixture"\nversion = "0.1.0"\n');
  fs.writeFileSync(path.join(dir, "demo.py"), "print('demo')\n");
  writeInit(dir, planInit(dir, "minimal"));
  const extension = path.join(dir, ".jgates", "image");
  fs.mkdirSync(extension, { recursive: true });
  fs.writeFileSync(path.join(extension, "Dockerfile"), "ARG JGATES_TOOLS\nFROM ${JGATES_TOOLS}\n");
  const custom = {
    adapter: "generic-command",
    enabled: true,
    command: "jq",
    args: ["--version"],
    capabilities: ["lint"],
    config: {
      effects: { readsCode: false, writesOutputs: false, mayChangeCode: false, executesProjectCode: false, usesNetwork: false },
      evidence: { kind: "exit-code" },
    },
  };
  fs.writeFileSync(path.join(dir, ".jgates", "tools.yml"), JSON.stringify({
    schemaVersion: 1,
    tools: {
      "jq-extension": { ...custom, image: "extension" },
      "jq-ready": { ...custom, image: readyImage },
      "version-smoke": { ...custom, command: process.execPath, args: ["-e", "console.log('jq-1.7')"] },
      ruff: { adapter: "ruff" },
      "file-size": { adapter: "file-size", capabilities: ["file-size"] },
    },
  }));
  const env = { ...process.env, JGATES_TOOLS_IMAGE: toolsImage, JGATES_IMAGE_JSON: path.join(dir, "absent-image.json") };
  return { dir, env, home };
}

for (const [id, image, where] of [
  ["jq-extension", "extension", "extension-image"],
  ["jq-ready", readyImage, "ready-image"],
]) {
  test("125: " + id + " reports the configured image and an unreported version", (t) => {
    const { dir, env } = workspace(t);
    const execution = renderExecution(dir, id, env);
    assert.ok(execution?.planned);
    assert.equal(execution.adapter, "generic-command");
    assert.equal(execution.command.executable, "jq");
    assert.deepEqual(execution.command.args, ["--version"]);
    assert.equal(execution.toolVersion, null);
    assert.equal(execution.target?.image, image);
    assert.equal(execution.target.where, where);
    if (where === "ready-image") assert.equal(execution.target.reference, readyImage);
    assert.equal(execution.versionOrigin, "not-reported");
  });
}

test("125: the tools-image Ruff adapter still shows its inventory version", (t) => {
  const { dir, env } = workspace(t);
  const inventory = JSON.parse(fs.readFileSync(new URL("../release/image-tools.json", import.meta.url), "utf8"));
  const execution = renderExecution(dir, "ruff", env);
  assert.ok(execution?.planned);
  assert.ok(inventory.tools.ruff, "the tools image records a Ruff version");
  assert.equal(execution.toolVersion, inventory.tools.ruff);
});

test("125: the default tools target names its image reference and attributes the version to the inventory", (t) => {
  const { dir, env } = workspace(t);
  const execution = renderExecution(dir, "ruff", env);
  assert.ok(execution?.planned);
  assert.deepEqual(execution.target, { image: "tools", where: "tools-image", reference: toolsImage });
  assert.equal(execution.versionOrigin, "image-inventory");
});

test("125: an adapter's own reported version has adapter origin", (t) => {
  const { dir, env } = workspace(t);
  const execution = renderExecution(dir, "file-size", env);
  assert.ok(execution?.planned);
  assert.ok(execution.toolVersion);
  assert.equal(execution.versionOrigin, "adapter");
});

test("QA-24: a successful custom version smoke test retains stdout as run evidence", (t) => {
  const { dir, env, home } = workspace(t);
  const imageJson = fileURLToPath(new URL("../release/image-tools.json", import.meta.url));
  const cli = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));
  // A Node stub stands in for the tool inside the controlled in-image environment.
  const run = spawnSync(process.execPath, [
    cli, "tools", "test", "version-smoke", "--no-build", "--cwd", dir, "--no-interactive", "--json",
  ], {
    cwd: dir,
    env: { ...env, JGATES_HOME: home, JGATES_IMAGE_JSON: imageJson, JGATES_NO_CACHE: "1" },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.state, "ok");
  assert.equal(result.findingCount, 0);
  assert.ok(result.runId);
  assert.equal(fs.readFileSync(path.join(result.runDir, "logs", "version-smoke.stdout.log"), "utf8").trim(), "jq-1.7");
});
