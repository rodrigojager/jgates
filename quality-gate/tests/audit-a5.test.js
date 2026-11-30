"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const { runDockerWrapper } = require("../bin/quality-gate.js");

const nodeLauncher = path.resolve(__dirname, "../bin/quality-gate.js");
const powershellLauncher = path.resolve(__dirname, "../quality-gate.ps1");
const powershell = ["pwsh", "powershell"].find((command) =>
  spawnSync(command, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"]).error?.code !== "ENOENT"
);
const powershellOptions = { skip: !powershell && "PowerShell is unavailable" };

function tempProject(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quality-audit-a5-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function launcherFixture(t) {
  const root = tempProject(t);
  const target = path.join(root, "target");
  const bin = path.join(root, "bin");
  fs.mkdirSync(path.join(target, "dir with space"), { recursive: true });
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(target, "dir with space", "selected.js"), "const selected = true;\n");
  fs.writeFileSync(path.join(target, "unrelated.js"), "const unrelated = true;\n");

  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: target, encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "--quiet", "--template=");
  git("add", ".");
  git("-c", "user.name=Audit Test", "-c", "user.email=audit@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Seed scope fixture");
  fs.mkdirSync(path.join(target, ".git", "info"), { recursive: true });
  fs.appendFileSync(path.join(target, ".git", "info", "exclude"), "/node-probe.cjs\n");

  // The old launcher can invoke Docker before it reaches Node. Keep that path offline too.
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(bin, "docker.cmd"), '@echo off\r\necho attempted>>"%A5_DOCKER_TRACE%"\r\nexit /b 1\r\n');
  } else {
    fs.writeFileSync(path.join(bin, "docker"), '#!/bin/sh\necho attempted >> "$A5_DOCKER_TRACE"\nexit 1\n', { mode: 0o755 });
  }

  fs.writeFileSync(path.join(target, "node-probe.cjs"), `
    const fs = require("node:fs");
    const childProcess = require("node:child_process");
    const spawnSync = childProcess.spawnSync;
    const trace = (entry) => fs.appendFileSync(process.env.A5_NODE_TRACE, JSON.stringify(entry) + "\\n");
    trace({ argv: process.argv.slice(2) });
    childProcess.spawnSync = (command, args, options) => {
      if (command === "git") return spawnSync(command, args, options);
      trace({ command, args });
      const isSidecar = args[0] === "-m" && args[1] === "quality_sidecar";
      return { status: isSidecar ? 7 : 1, stdout: "", stderr: "" };
    };
  `);

  const reports = path.join(target, ".quality", "reports");
  const nodeTrace = path.join(root, "node-trace.jsonl");
  const dockerTrace = path.join(root, "docker-trace.txt");
  const env = {
    ...process.env,
    PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
    NODE_OPTIONS: "--require=./node-probe.cjs",
    QUALITY_GATE_NO_START_DOCKER: "1",
    A5_NODE_TRACE: nodeTrace,
    A5_DOCKER_TRACE: dockerTrace,
    A5_POWERSHELL_LAUNCHER: powershellLauncher
  };

  function launch(launcher, args, expectedStatus, scriptArgs) {
    fs.rmSync(path.join(target, ".quality"), { recursive: true, force: true });
    fs.rmSync(nodeTrace, { force: true });
    fs.rmSync(dockerTrace, { force: true });
    let command = process.execPath;
    let commandArgs = [nodeLauncher, ...args];
    if (launcher === "PowerShell") {
      command = powershell;
      const shellFlags = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"];
      commandArgs = [...shellFlags, powershellLauncher, ...args];
      if (scriptArgs) {
        const driver = path.join(root, "launch.ps1");
        fs.writeFileSync(driver, `& $env:A5_POWERSHELL_LAUNCHER ${scriptArgs}\nexit $LASTEXITCODE\n`);
        commandArgs = [...shellFlags, driver];
      }
    }
    const result = spawnSync(command, commandArgs, { cwd: target, env, encoding: "utf8", timeout: 30_000 });
    assert.ifError(result.error);
    assert.equal(result.status, expectedStatus, `${launcher}: ${result.stderr}`);
    assert.equal(fs.existsSync(dockerTrace), false, `${launcher} contacted Docker directly`);
    const trace = fs.readFileSync(nodeTrace, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(trace[0].argv, args, `${launcher} changed argument boundaries`);
    const { selectedFiles, files, resolution } = JSON.parse(
      fs.readFileSync(path.join(reports, "quality-scope.json"), "utf8")
    );
    if (args.includes("--scope-only")) {
      assert.deepEqual(trace.slice(1), [], `${launcher} started Docker or the sidecar`);
      assert.equal(fs.existsSync(path.join(target, ".quality", "scopes")), false);
    }
    return { selectedFiles, files, resolution, calls: trace.slice(1), stderr: result.stderr };
  }

  return { launch, target };
}

const pathsScope = [".", "--scope", "paths", "--path", "dir with space", "--scope-only"];
const pathsScopeScript = ". --scope paths --path 'dir with space' --scope-only";
const selected = ["dir with space/selected.js"];

const launcherCases = [
  { name: "keeps a paths-scope directory containing spaces", args: pathsScope, files: selected },
  {
    name: "resolves changed scope against the same revision without starting the sidecar",
    args: [".", "--scope", "changed", "--base", "HEAD", "--head", "HEAD", "--scope-only"],
    files: []
  },
  {
    name: "preserves an argument containing an embedded quote",
    args: [...pathsScope, "--allow-path", 'dir "quoted" pattern'],
    scriptArgs: `${pathsScopeScript} --allow-path 'dir "quoted" pattern'`,
    files: selected
  },
  {
    name: "preserves the comma-separated json,md format",
    args: [...pathsScope, "--format", "json,md"],
    scriptArgs: `${pathsScopeScript} --format json,md`,
    files: selected
  }
];

for (const { name, args, files, scriptArgs } of launcherCases) {
  test(`26: ${name}`, powershellOptions, (t) => {
    const { launch } = launcherFixture(t);
    const node = launch("Node", args, 0);
    const shell = launch("PowerShell", args, 0, scriptArgs);
    assert.deepEqual(node.selectedFiles, files);
    assert.deepEqual(node.files, files);
    assert.equal(node.resolution.status, "available");
    assert.deepEqual(shell.selectedFiles, node.selectedFiles);
    assert.deepEqual(shell.files, node.files);
    assert.deepEqual(shell.resolution, node.resolution);
  });
}

test("26: PowerShell delegates to the local fallback and propagates its exit code", powershellOptions, (t) => {
  const { launch, target } = launcherFixture(t);
  const args = [".", "--scope", "changed", "--no-start-docker", "--no-interactive"];
  fs.writeFileSync(path.join(target, "unrelated.js"), "const unrelated = false;\n");
  for (const launcher of ["Node", "PowerShell"]) {
    const result = launch(launcher, args, 7);
    assert.deepEqual(result.selectedFiles, ["unrelated.js"]);
    assert.deepEqual(result.files, ["unrelated.js"]);
    assert.equal(result.resolution.status, "available");
    assert.match(result.stderr, /running the bundled Quality Gate sidecar locally in full mode/);
    const sidecarCalls = result.calls.filter(({ args }) => args[0] === "-m" && args[1] === "quality_sidecar");
    assert.equal(sidecarCalls.length, 1);
    assert.ok(sidecarCalls[0].args.includes("--scope-manifest"));
    assert.ok(!sidecarCalls[0].args.includes("--scope"));
  }
});

const image = "example/quality-sidecar:a5";

function dockerRun(t, flags, imagePresent = true) {
  const target = tempProject(t);
  fs.writeFileSync(path.join(target, "sample.js"), "const sample = true;\n");
  const stderr = t.mock.method(console, "error", () => {});
  const calls = [];
  const code = runDockerWrapper([target, "--scope", "full", "--image", image, ...flags], {}, (command, args) => {
    assert.equal(command, "docker");
    calls.push(args);
    switch (args[0]) {
      case "version":
        return { status: 0, stdout: "28.1.1\n", stderr: "" };
      case "image":
        assert.deepEqual(args, ["image", "inspect", image]);
        return { status: imagePresent ? 0 : 1 };
      case "pull":
        return { status: 0 };
      case "run":
        return { status: 7 };
      default:
        assert.fail(`Unexpected Docker command: ${args.join(" ")}`);
    }
  });
  return { code, calls, stderr: stderr.mock.calls.flatMap(({ arguments: args }) => args).join("\n") };
}

test("27: an absent image with no build and no pull fails before Docker can start it", (t) => {
  const { code, calls, stderr } = dockerRun(t, ["--no-build", "--no-pull"], false);
  assert.deepEqual(calls.map(([command]) => command), ["version", "image"]);
  assert.equal(code, 3);
  assert.ok(stderr.includes(
    `Docker image ${image} is not available locally; --no-pull forbids downloading it and --no-build forbids building it. Load it, pass --image <existing-image>, or remove the flag.`
  ), stderr);
});

test("27: a local image runs with the no-pull policy after user Docker arguments", (t) => {
  const { code, calls } = dockerRun(t, ["--no-build", "--no-pull", "--docker-arg", "--pull=always"]);
  assert.equal(code, 7);
  const runs = calls.filter(([command]) => command === "run");
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].slice(0, runs[0].indexOf(image)).filter((arg) => arg.startsWith("--pull")), [
    "--pull=always",
    "--pull=never"
  ]);
  assert.ok(!calls.some(([command]) => command === "pull"));
});

test("27: the default Docker run leaves the pull policy unspecified", (t) => {
  const { code, calls } = dockerRun(t, []);
  assert.equal(code, 7);
  assert.deepEqual(calls.map(([command]) => command), ["version", "image", "run"]);
  assert.ok(!calls[2].some((arg) => arg.startsWith("--pull")));
});

test("27: explicit pull requests one Docker pull before running", (t) => {
  const { code, calls } = dockerRun(t, ["--pull", "--no-build"]);
  assert.equal(code, 7);
  assert.deepEqual(calls.map(([command]) => command), ["version", "pull", "run"]);
  assert.deepEqual(calls[1], ["pull", image]);
  assert.ok(!calls[2].some((arg) => arg.startsWith("--pull")));
});
