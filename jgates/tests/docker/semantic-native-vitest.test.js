import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { docker, dockerAvailable } from "./dev-docker.mjs";

// Real-engine test of the native Vitest adaptation (npm run test:docker; never part of npm test). A small ES module
// project pins Vitest and has one Vitest test of its own. A node:test proposal written for .jgates/regressions/ is
// adapted by capabilities.ts adaptForNative after that example, placed among the project's tests, and run by the
// project's own Vitest in a container of the local development image jgates-tools:dev, with no network and no JGates
// code: the container only copies the project, takes the Vitest the image provides as the project's node_modules (the
// version the project pins) and runs `vitest run <file>`. The adopted test passes on the correct code and fails on a
// defective copy, so the run is a real verdict. The host project folder is mounted read-only and never changed by the
// container; every container carries the JGates labels and this suite's workspace id, and is removed when it ends.

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", "..", "dist");
const load = (...parts) => import(pathToFileURL(path.join(dist, ...parts)).href);
const engine = await load("core", "engine", "index.js");
const caps = await load("core", "regressions", "capabilities.js");
const IMAGE = engine.DEV_TOOLS_IMAGE;
const WORKSPACE = `semantic-native-vitest-${crypto.randomBytes(4).toString("hex")}`;
/** Where the tools image keeps its Vitest prefix (docker/tools/node/vitest). */
const IMAGE_VITEST = "/opt/tools/node/vitest/node_modules";
const PINNED = "5.1.0";

const made = [];
const tmp = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
};

function cleanup() {
  const filters = ["--filter", "label=org.jgates.managed=true", "--filter", `label=org.jgates.workspace=${WORKSPACE}`];
  for (const id of docker(["ps", "-aq", ...filters]).out.split(/\s+/).filter(Boolean)) docker(["rm", "-f", id]);
}

before(() => {
  assert.ok(dockerAvailable(), "Docker is required for npm run test:docker (the daemon did not answer)");
  assert.equal(docker(["image", "inspect", IMAGE]).code, 0, `${IMAGE} is missing; build it with npm --prefix jgates run image:build`);
});

after(() => {
  try {
    for (const dir of made) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } finally {
    cleanup();
  }
});

const FILES = {
  "package.json": `${JSON.stringify({ name: "native-vitest-fixture", private: true, type: "module", devDependencies: { vitest: PINNED }, scripts: { test: "vitest run" } }, null, 2)}\n`,
  "src/range.js": "export const lastPage = (items, size) => Math.ceil(items / size);\n",
  "test/range.test.js": 'import { test, expect } from "vitest";\nimport { lastPage } from "../src/range.js";\n\ntest("one page", () => {\n  expect(lastPage(3, 10)).toBe(1);\n});\n',
};

/** The proposal as a method writes it: a node:test module of .jgates/regressions/, importing the project relative to that folder. */
const PROPOSAL = {
  file: "last-page.test.mjs",
  runner: "node-test",
  content: [
    'import test, { describe } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { lastPage } from "../../src/range.js";',
    "",
    'describe("lastPage", () => {',
    '  test("a partial last page counts", () => assert.equal(lastPage(11, 5), 3));',
    '  test("an exact fit adds no page", () => assert.equal(lastPage(10, 5), 2));',
    "});",
    "",
  ].join("\n"),
};

/** Writes a project and the adapted test into a fresh folder; returns the folder and the adapted file. */
function project(overrides = {}) {
  const dir = tmp("jg-native-vitest-");
  const files = { ...FILES, ...overrides };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  const view = caps.packageViewOf(Object.keys(files).sort(), (p) => files[p] ?? null);
  const target = caps.proposalTarget("src/range.js", view);
  const adapted = caps.adaptForNative(PROPOSAL, target);
  assert.ok(!("unsupported" in adapted), `adapted: ${adapted.unsupported ?? ""}`);
  fs.mkdirSync(path.join(dir, path.dirname(adapted.file)), { recursive: true });
  fs.writeFileSync(path.join(dir, adapted.file), adapted.content);
  return { dir, target, adapted };
}

/** Runs the project's own Vitest on one file in a container without network; nothing of JGates is in it. */
function runVitest(dir, file) {
  const script = [
    "set -e",
    "cp -a /project /tmp/p",
    "cd /tmp/p",
    `cp -a ${IMAGE_VITEST} node_modules`,
    'echo "vitest $(node -p "require(\'./node_modules/vitest/package.json\').version")"',
    `exec node node_modules/vitest/vitest.mjs run --reporter=verbose ${file}`,
  ].join("\n");
  return docker([
    "run", "--rm", "--network", "none",
    "--label", "org.jgates.managed=true", "--label", `org.jgates.workspace=${WORKSPACE}`,
    "--memory", "1024m", "--pids-limit", "256",
    "-e", "CI=1", "-e", "NO_COLOR=1",
    "-v", `${dir}:/project:ro`,
    "--entrypoint", "sh",
    IMAGE, "-c", script,
  ]);
}

test("the adaptation follows the project's own Vitest example", () => {
  const { target, adapted } = project();
  assert.equal(target.framework, "vitest");
  assert.equal(target.recipe, null, "Vitest has no isolated recipe in JGates");
  assert.equal(target.capabilities.nativeSource, true);
  assert.equal(adapted.file, "test/last-page.test.js");
  assert.match(adapted.content, /^import \{ test, describe \} from "vitest";$/m);
  assert.match(adapted.content, /from "\.\.\/src\/range\.js"/);
  assert.doesNotMatch(adapted.content, /node:test/);
  assert.equal(adapted.changedAssertion, false);
});

test("the adopted Vitest test runs in its own project without JGates, and fails on a defect", () => {
  const ok = project();
  const passed = runVitest(ok.dir, ok.adapted.file);
  assert.equal(passed.code, 0, `vitest failed:\n${passed.out}\n${passed.err}`);
  assert.match(passed.out, new RegExp(`vitest ${PINNED.replace(/\./g, "\\.")}`), "the project's pinned Vitest ran it");
  assert.match(`${passed.out}\n${passed.err}`, /2 passed/);

  // The same adopted test on a defective copy: the verdict is real.
  const broken = project({ "src/range.js": "export const lastPage = (items, size) => Math.floor(items / size);\n" });
  const failed = runVitest(broken.dir, broken.adapted.file);
  assert.notEqual(failed.code, 0, "a defect makes the adopted test fail");
  assert.match(`${failed.out}\n${failed.err}`, /a partial last page counts/);
  assert.match(`${failed.out}\n${failed.err}`, /1 failed/);
});
