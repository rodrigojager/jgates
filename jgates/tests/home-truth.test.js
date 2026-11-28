import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// What the start screen, the Environment and the Workspace are told by the server: the engine that was checked is the
// one named in its reasons (never always Docker), and a validation that was interrupted without a result sends the
// person to its run screen (the result route would answer 404).

const here = path.dirname(fileURLToPath(import.meta.url));
const load = (...parts) => import(pathToFileURL(path.join(here, "..", "dist", ...parts)).href);

test("engineLabel names the executable that was checked", async () => {
  const { engineLabel } = await load("core", "reasons", "index.js");
  assert.equal(engineLabel("docker"), "Docker");
  assert.equal(engineLabel(undefined), "Docker");
  assert.equal(engineLabel("C:\\Program Files\\Docker\\docker.exe"), "Docker");
  assert.equal(engineLabel("podman"), "Podman");
  assert.equal(engineLabel("/usr/bin/podman"), "Podman");
  assert.equal(engineLabel("/opt/bin/nerdctl"), "nerdctl");
});

test("a stopped or missing Podman gets Podman's words and no Docker page", async () => {
  const { resolveReason } = await load("core", "reasons", "index.js");
  for (const locale of ["en", "pt-BR"]) {
    for (const code of ["ENGINE_STOPPED", "ENGINE_NOT_INSTALLED"]) {
      const podman = resolveReason(code, { engine: "Podman" }, locale);
      assert.match(podman.message, /Podman/);
      assert.doesNotMatch(podman.message, /Docker/);
      assert.equal(podman.action.kind, "none", "Docker's download page does not apply to another engine");
      assert.doesNotMatch(podman.action.label, /Docker/);
      // Without an engine the words are the old ones: Docker.
      const plain = resolveReason(code, {}, locale);
      assert.match(plain.message, /Docker/);
    }
  }
  assert.equal(resolveReason("ENGINE_NOT_INSTALLED", { engine: "Docker" }, "en").action.kind, "link");
});

test("engineReason gives no Docker recipe for another engine", async () => {
  const { engineReason } = await load("core", "lifecycle", "status.js");
  const detection = { code: "ENGINE_NOT_INSTALLED", facts: { serverVersion: null, os: null, arch: null, memoryMb: null, cpus: null, diskFreeMb: null }, details: "" };
  const podman = engineReason(detection, "en", undefined, "podman");
  assert.match(podman.message, /^Podman is not installed/);
  assert.equal(podman.recipe, undefined);
  const docker = engineReason(detection, "en", undefined, "docker");
  assert.match(docker.message, /^Docker is not installed/);
  assert.ok(docker.recipe, "Docker keeps its install recipe");
});

test("the next step after an interrupted run without a result opens the run screen", async () => {
  const { nextStepOf } = await load("server", "routes", "overview.js");
  const interrupted = nextStepOf({ runId: "20260101-000000-abcd", decision: "incomplete", partial: true, running: false, resultMissing: true, stages: [] });
  assert.equal(interrupted.route, "runs/20260101-000000-abcd");
  const failed = nextStepOf({ runId: "20260101-000000-abcd", decision: "failed", partial: false, running: false });
  assert.equal(failed.route, "validations/result/20260101-000000-abcd");
  assert.equal(nextStepOf({ runId: "x", decision: "passed", running: false }), null);
});
