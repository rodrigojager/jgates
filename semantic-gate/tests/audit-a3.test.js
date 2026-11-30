import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseCli } from "../dist/args.js";
import { SemanticGateError } from "../dist/errors.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const typoMessage = /Unknown option --timout-ms for status\. Did you mean --timeout-ms\?/;
const missingTimeout = /Missing value for --timeout-ms\./;

function runStatus(t, ...args) {
  const cwd = fs.mkdtempSync(fileURLToPath(new URL("./a3-status-", import.meta.url)));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, ".semantic-gate.json"), "{}\n");

  const result = spawnSync(process.execPath, [CLI, "status", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      SystemRoot: process.env.SystemRoot,
      SEMANTIC_GATE_HOME: path.join(cwd, "home"),
      SEMANTIC_GATE_TIMEOUT_MS: "300000",
    },
  });
  assert.ifError(result.error);
  return result;
}

function assertUsage(args, message) {
  assert.throws(
    () => parseCli(args),
    (error) => {
      assert.ok(error instanceof SemanticGateError);
      assert.equal(error.kind, "usage");
      assert.match(error.message, message);
      return true;
    },
  );
}

test("25: status parser rejects the timeout typo and suggests the closest option", () => {
  assertUsage(["status", "--timout-ms", "5"], typoMessage);
});

test("25: status CLI rejects the timeout typo without printing a status summary", (t) => {
  const result = runStatus(t, "--timout-ms", "5");
  assert.equal(result.status, 3, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, typoMessage);
});

test("25: status parser reports a missing timeout value before another flag", () => {
  assertUsage(["status", "--timeout-ms", "--json"], missingTimeout);
});

test("25: status CLI reports a missing timeout value and explains the equals syntax", (t) => {
  const result = runStatus(t, "--timeout-ms", "--json");
  assert.equal(result.status, 3, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, missingTimeout);
  assert.match(result.stderr, /--timeout-ms=value/);
});

test("25: status parser reports a missing value at the end of the command", () => {
  assertUsage(["status", "--timeout-ms"], missingTimeout);
});

test("25: repeatable options also require a value before another flag", () => {
  assertUsage(["status", "--ignore-file", "--json"], /Missing value for --ignore-file\./);
});

for (const [spelling, args] of [
  ["separate value", ["--timeout-ms", "5000"]],
  ["equals syntax", ["--timeout-ms=5000"]],
  ["camelCase alias", ["--timeoutMs", "5000"]],
]) {
  test(`25: status JSON reports the effective timeout with ${spelling}`, (t) => {
    const result = runStatus(t, ...args, "--json");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(JSON.parse(result.stdout).timeoutMs, 5000);
  });
}

test("25: options too distant from a valid name get no suggestion", () => {
  assertUsage(["status", "--zzzzzzzzzzzz", "5"], /^Unknown option --zzzzzzzzzzzz for status\.$/);
});

test("25: a value option cannot be negated by adding no-", () => {
  assertUsage(["status", "--no-scope"], /Unknown option --no-scope for status\./);
});

test("25: documented run options retain their keys and values", () => {
  const parsed = parseCli([
    "run", "--cwd", "project with spaces",
    "--objective-file", "objective with spaces.md", "--objective-stdin",
    "--provider", "codex-cli", "--model=gpt-5.5", "--reasoning-effort", "high",
    "--variant", "high", "--api-key-env", "EXAMPLE_API_KEY",
    "--base-url", "http://localhost:8000/v1",
    "--scope", "paths", "--base", "origin/main", "--head", "HEAD",
    "--path", "docs", "--path=src", "--exclude", "dist/**", "--include", "dist/keep.md",
    "--ignore-file", "a", "--ignore-file", "b",
    "--codex-sandbox", "read-only", "--codex-bypass-sandbox", "--no-codex-skip-git-repo-check",
    "--no-include-untracked", "--no-write-reports", "--no-interactive", "--json", "--ci",
  ]);
  assert.deepEqual(parsed, {
    command: "run",
    positional: [],
    options: {
      cwd: "project with spaces", objectiveFile: "objective with spaces.md", objectiveStdin: true,
      provider: "codex-cli", model: "gpt-5.5", reasoningEffort: "high", variant: "high",
      apiKeyEnv: "EXAMPLE_API_KEY", baseUrl: "http://localhost:8000/v1",
      scope: "paths", base: "origin/main", head: "HEAD",
      paths: ["docs", "src"], excludes: ["dist/**"], includes: ["dist/keep.md"], ignoreFiles: ["a", "b"],
      codexSandbox: "read-only", codexBypassSandbox: true, codexSkipGitRepoCheck: false,
      includeUntracked: false, writeReports: false, "no-interactive": false, json: true, ci: true,
    },
  });
});

test("25: command provider arguments retain JSON scalar parsing", () => {
  const { options } = parseCli(["run", "--command", "reviewer", '--command-args=["--stdin"]']);
  assert.deepEqual(options, { command: "reviewer", commandArgs: ["--stdin"] });
});

test("25: equals syntax accepts a literal value beginning with --", () => {
  assert.deepEqual(parseCli(["prompts", "--export=--draft", "--force", "--json"]).options, {
    export: "--draft",
    force: true,
    json: true,
  });
});

test("25: the option terminator preserves config set positional values", () => {
  assert.deepEqual(parseCli(["config", "set", "--project", "model", "--", "--literal-model"]), {
    command: "config", subcommand: "set", positional: ["model", "--literal-model"],
    options: { project: true },
  });
});

test("25: auth set preserves the name and the stdin option", () => {
  assert.deepEqual(parseCli(["auth", "set", "X", "--key-stdin"]), {
    command: "auth", subcommand: "set", positional: ["X"], options: { keyStdin: true },
  });
});

test("25: models set-default maps --no-verify to verify false", () => {
  assert.deepEqual(parseCli(["models", "set-default", "openrouter", "example/model", "--no-verify"]), {
    command: "models", subcommand: "set-default", positional: ["openrouter", "example/model"],
    options: { verify: false },
  });
});

for (const [command, args, misplaced] of [
  ["run", [], "key-stdin"],
  ["status", [], "key-stdin"],
  ["setup", [], "key-stdin"],
  ["models", ["list", "openrouter"], "key-stdin"],
  ["init", [], "scope"],
  ["prompts", ["--export", "d"], "scope"],
  ["config", ["get", "provider"], "scope"],
  ["auth", ["list"], "scope"],
]) {
  test(`25: ${command} rejects --${misplaced} from another command`, () => {
    const value = misplaced === "scope" ? ["full"] : [];
    assertUsage(
      [command, ...args, `--${misplaced}`, ...value],
      new RegExp(`Unknown option --${misplaced} for ${command}\\.`),
    );
  });
}

test("25: help lists the command option names specified by the slice", () => {
  const result = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const shown = new Set(result.stdout.match(/--[a-z][a-z-]*\b/g));
  const expected = [
    "--scope", "--provider", "--model", "--threshold", "--output", "--base", "--head",
    "--temperature", "--command", "--connection", "--variant", "--allow-insecure-http", "--secret-store",
    "--path", "--exclude", "--include", "--ignore-file", "--include-untracked", "--no-include-untracked",
    "--write-reports", "--no-write-reports", "--codex-bypass-sandbox", "--no-codex-bypass-sandbox",
    "--codex-skip-git-repo-check", "--no-codex-skip-git-repo-check", "--codex-sandbox",
    "--max-context-chars", "--max-file-chars", "--max-file-bytes", "--max-diff-chars",
    "--context-strategy", "--output-dir", "--timeout-ms", "--base-url", "--api-key-env",
    "--api-key-provider", "--reasoning-effort", "--command-args", "--model-list-command",
    "--model-list-args", "--command-prompt-mode", "--command-output",
    "--objective-file", "--objective-stdin", "--json", "--ci", "--no-interactive", "--cwd",
    "--export", "--force", "--project", "--global", "--key-stdin", "--verify", "--no-verify",
  ];
  assert.deepEqual(expected.filter((option) => !shown.has(option)), []);
});

for (const args of [["run", "--help"], ["run", "-h"], ["status", "--json", "--help"], ["config", "--help"], ["models", "-h"]]) {
  test(`R1: ${args.join(" ")} shows the help instead of an unknown option`, () => {
    assert.deepEqual(parseCli(args), { command: "help", positional: [], options: {} });
  });
}

test("R1: semantic-gate run --help prints the help and exits 0", () => {
  const general = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });
  const result = spawnSync(process.execPath, [CLI, "run", "--help"], { encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, general.stdout);
  assert.doesNotMatch(result.stderr, /Unknown option/);
});

test("R1: --help after the option terminator stays a positional value", () => {
  assert.deepEqual(parseCli(["config", "set", "--", "model", "--help"]).positional, ["model", "--help"]);
});

test("R1: a provider timeout of 0 means no deadline for the call", async () => {
  const { callProvider } = await import("../dist/providers.js");
  const { defaultConfig } = await import("../dist/config.js");
  const response = await callProvider({
    system: "Review the submission.",
    prompt: "Read the test input.",
    cwd: process.cwd(),
    config: { ...defaultConfig, provider: "mock", timeoutMs: 0 },
  });
  assert.equal(typeof response.text, "string");
  assert.ok(response.text.length > 0);
});
