import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The environment diagnosis (what `jgates doctor`, the preparation and the Environment screen read) names the container
// engine that was checked, the one JGATES_CONTAINER_RUNTIME points to, in the row of the engine: its "ready" line and
// the fix of a missing or stopped engine. Docker keeps its own words, including the start command `doctor --fix`
// offers; another engine is never told to install or start Docker. The engine is the fake one
// (tests/docker/fake-docker.cjs) under the name each case gives it; nothing reaches a real engine or the network.

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", "dist");
const FAKE = path.join(here, "docker", "fake-docker.cjs");
const { diagnoseEnvironment } = await import(pathToFileURL(path.join(dist, "core", "prepare", "index.js")).href);
const { withLocale } = await import(pathToFileURL(path.join(dist, "i18n", "index.js")).href);

const made = [];
const tmp = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
};
test.after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

/** The environment of a container-mode JGates whose engine is the fake one, saved under `name` (docker.cjs, podman.cjs...). */
function engineEnv(name, fake = {}) {
  const bin = tmp("jgates-pen-bin-");
  const wrapper = path.join(bin, name);
  fs.writeFileSync(wrapper, `Object.assign(process.env, ${JSON.stringify({ FAKE_DOCKER_STATE: bin, ...fake })});\nrequire(${JSON.stringify(FAKE)});\n`);
  return { ...process.env, JGATES_HOME: tmp("jgates-pen-home-"), JGATES_CONTAINER_RUNTIME: wrapper, JGATES_IMAGE_JSON: "" };
}

/** The engine's row of the diagnosis of an empty project, in a language. */
function engineRow(env, locale) {
  const dir = tmp("jgates-pen-ws-");
  const row = withLocale(locale, () => diagnoseEnvironment(dir, { env })).runtimes.find((r) => r.id === "docker");
  assert.ok(row, "the diagnosis has the engine's row");
  return row;
}

test("a stopped engine is told to start by its own name; only Docker is pointed to doctor --fix", () => {
  const stopped = { FAKE_DOCKER_DAEMON: "stopped" };
  const podmanEn = engineRow(engineEnv("podman.cjs", stopped), "en");
  assert.equal(podmanEn.reasonCode, "ENGINE_STOPPED");
  assert.equal(podmanEn.stopped, true);
  assert.equal(podmanEn.fix, "Start Podman and run the preparation again.");
  assert.doesNotMatch(podmanEn.message, /Docker/);
  const podmanPt = engineRow(engineEnv("podman.cjs", stopped), "pt-BR");
  assert.equal(podmanPt.fix, "Inicie o Podman e rode a preparação de novo.");
  assert.doesNotMatch(podmanPt.message, /Docker/);

  // Docker's sentences are the ones it always had.
  assert.equal(engineRow(engineEnv("docker.cjs", stopped), "en").fix, "Start Docker (jgates doctor --fix offers the system's command).");
  assert.equal(engineRow(engineEnv("docker.cjs", stopped), "pt-BR").fix, "Inicie o Docker (jgates doctor --fix oferece o comando do sistema).");
});

test("a missing engine is told to install the engine that was looked for", () => {
  // A path that does not exist: the engine is not installed, whatever the machine has on its PATH.
  const missing = (name) => ({ ...process.env, JGATES_HOME: tmp("jgates-pen-home-"), JGATES_CONTAINER_RUNTIME: path.join(tmp("jgates-pen-none-"), name), JGATES_IMAGE_JSON: "" });
  const podman = engineRow(missing("podman"), "en");
  assert.equal(podman.reasonCode, "ENGINE_NOT_INSTALLED");
  assert.equal(podman.fix, "Install Podman (or point JGATES_CONTAINER_RUNTIME to the container engine) and run the preparation again.");
  assert.equal(engineRow(missing("podman"), "pt-BR").fix, "Instale o Podman (ou aponte JGATES_CONTAINER_RUNTIME para o motor de contêineres) e rode a preparação de novo.");
  const custom = engineRow(missing("nerdctl"), "en");
  assert.match(custom.fix, /^Install nerdctl \(/);
  assert.doesNotMatch(custom.fix, /Docker/);
  assert.equal(engineRow(missing("docker"), "en").fix, "Install Docker (or point JGATES_CONTAINER_RUNTIME to the container engine) and run the preparation again.");
  assert.equal(engineRow(missing("docker"), "pt-BR").fix, "Instale o Docker (ou aponte JGATES_CONTAINER_RUNTIME para o motor de contêineres) e rode a preparação de novo.");
});

test("an engine that answers is reported ready under its own name", () => {
  const podman = engineRow(engineEnv("podman.cjs"), "en");
  assert.equal(podman.state, "ready");
  assert.match(podman.message, /^Podman .*: ready\.$/);
  assert.match(engineRow(engineEnv("podman.cjs"), "pt-BR").message, /^Podman .*: pronto\.$/);
  assert.match(engineRow(engineEnv("docker.cjs"), "en").message, /^Docker .*: ready\.$/);
});
