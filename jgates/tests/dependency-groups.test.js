import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// components[].dependencies.groups of workspace.yml: the install takes the main dependencies and the listed groups, with
// the options of each manager; a list that cannot be followed leaves the unit not ready with the reason, and a component
// without a list installs everything, as before. The options themselves are proven with the real managers in
// tests/docker/deps-ecosystems.test.js.

const here = path.dirname(fileURLToPath(import.meta.url));
const load = (...parts) => import(pathToFileURL(path.join(here, "..", "dist", ...parts)).href);
const deps = await load("core", "deps", "index.js");
const discovery = await load("core", "discovery", "index.js");
const { translator } = await load("i18n", "index.js");

const made = [];
test.after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

/** A project with the files and one declared component per entry of `components` (path -> [language, groups, extra yaml]). */
function projectWith(files, components) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-dep-groups-"));
  made.push(project);
  const declared = Object.entries(components).map(([dir, { language, groups, manager }]) => {
    const id = dir === "." ? "root" : dir.replace(/\//g, "-");
    const own = [...(manager ? [`      manager: ${manager}`] : []), ...(groups ? [`      groups: ${JSON.stringify(groups)}`] : [])];
    return [`  - id: ${id}`, `    path: "${dir}"`, `    language: ${language}`, ...(own.length > 0 ? ["    dependencies:", ...own] : [])].join("\n");
  });
  const all = { ...files, ".jgates/workspace.yml": `schemaVersion: 1\ncomponents:\n${declared.join("\n")}\n` };
  for (const [rel, text] of Object.entries(all)) {
    const file = path.join(project, ...rel.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const { inventory } = discovery.discoverWorkspace(project);
  const { units } = deps.installUnits(inventory.classifications.filter((c) => c.approvable));
  const plan = (unit, governed = false) =>
    deps.planUnit(unit, { projectDir: project, workspace: "ws", imageId: `sha256:${"a".repeat(64)}`, governed, settings: deps.loadDependencySettings(project), env: {}, vault: false });
  return { project, units, plan, classifications: inventory.classifications };
}

/** The last install command of a one-component project in "app". */
function installOf(files, language, groups, governed = false) {
  const w = projectWith(Object.fromEntries(Object.entries(files).map(([name, text]) => [`app/${name}`, text])), { app: { language, groups } });
  assert.equal(w.units.length, 1);
  const planned = w.plan(w.units[0], governed);
  return { ...w, planned, line: planned.recipe?.commands.at(-1).join(" ") ?? null, blocked: planned.blocked };
}

const PROJECT = '[project]\nname = "a"\nversion = "0.1.0"\ndependencies = ["iniconfig"]\n\n[project.optional-dependencies]\nhttp = ["sniffio"]\n\n[dependency-groups]\ndev = ["idna"]\nunit_tests = ["packaging"]\n';
const UV = { "pyproject.toml": PROJECT, "uv.lock": "version = 1\n" };
const POETRY = { "pyproject.toml": `${PROJECT}\n[tool.poetry]\npackage-mode = false\n\n[tool.poetry.group.docs.dependencies]\nsix = "*"\n`, "poetry.lock": "# lock\n" };
const PDM = { "pyproject.toml": `${PROJECT}\n[tool.pdm.dev-dependencies]\nlint = ["six"]\n`, "pdm.lock": "# lock\n" };
const PIPENV = { Pipfile: '[packages]\niniconfig = "*"\n\n[dev-packages]\nidna = "*"\n\n[docs]\npackaging = "*"\n\n[scripts]\nstart = "python a.py"\n', "Pipfile.lock": "{}\n" };
const PIP = { "requirements.txt": "iniconfig\n", "requirements-dev.txt": "idna\n", "requirements_docs.txt": "six\n" };
const PACKAGE = (extra = {}) => `${JSON.stringify({ name: "a", version: "1.0.0", private: true, dependencies: { a: "1" }, devDependencies: { b: "1" }, ...extra }, null, 2)}\n`;
const OPTIONAL = { optionalDependencies: { c: "1" } };
const NPM = { "package.json": PACKAGE(OPTIONAL), "package-lock.json": "{}\n" };

test("each manager installs the main dependencies and the listed groups only", () => {
  const cases = [
    [UV, "python", ["unit-tests"], "uv sync --frozen --no-default-groups --group unit_tests"],
    [UV, "python", ["http", "dev"], "uv sync --frozen --no-default-groups --extra http --group dev"],
    [UV, "python", [], "uv sync --frozen --no-default-groups"],
    [UV, "python", ["main"], "uv sync --frozen --no-default-groups"],
    [POETRY, "python", ["dev", "http"], /poetry sync --no-root --extras http --with dev --without unit_tests,docs$/],
    [POETRY, "python", [], /poetry sync --no-root --without dev,unit_tests,docs$/],
    [PDM, "python", ["unit_tests"], /pdm sync --no-self -G :all --without http --without dev --without lint$/],
    [PIPENV, "python", ["dev"], /pipenv sync --categories packages,dev-packages$/],
    [PIPENV, "python", ["docs"], /pipenv sync --categories packages,docs$/],
    [PIPENV, "python", [], /pipenv sync --categories packages$/],
    [PIP, "python", ["dev"], /uv pip install --python \S+ -r requirements-dev\.txt -r requirements\.txt$/],
    [PIP, "python", [], /uv pip install --python \S+ -r requirements\.txt$/],
    [NPM, "typescript", ["dev"], "npm ci --omit=optional"],
    [NPM, "typescript", ["optionalDependencies"], "npm ci --omit=dev"],
    [NPM, "typescript", [], "npm ci --omit=dev --omit=optional"],
    [NPM, "typescript", ["devDependencies", "optional"], "npm ci"],
    // Nothing optional is declared: the optional packages of the dependencies (platform binaries) stay.
    [{ "package.json": PACKAGE(), "package-lock.json": "{}\n" }, "typescript", [], "npm ci --omit=dev"],
    [{ "package.json": PACKAGE(OPTIONAL), "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" }, "typescript", [], /pnpm install --frozen-lockfile .* --prod --no-optional$/],
    [{ "package.json": PACKAGE(OPTIONAL), "yarn.lock": "# yarn lockfile v1\n" }, "typescript", [], /yarn install --frozen-lockfile .* --production=true --ignore-optional$/],
  ];
  for (const [files, language, groups, expected] of cases) {
    const { line, blocked } = installOf(files, language, groups);
    const what = `${Object.keys(files).join(", ")} with ${JSON.stringify(groups)}: ${line ?? JSON.stringify(blocked)}`;
    if (typeof expected === "string") assert.equal(line, expected, what);
    else assert.match(line ?? "", expected, what);
  }
  assert.equal(installOf(UV, "python", ["dev"], true).line, "uv sync --locked --no-default-groups --group dev", "a governed install follows the choice too");
  const onlyDev = installOf({ "requirements-dev.txt": "idna\n" }, "python", []);
  assert.equal(onlyDev.blocked, null);
  assert.deepEqual(onlyDev.planned.recipe.commands.map((c) => c.slice(0, 2).join(" ")), ["uv venv"], "nothing is left to install: an empty environment");
});

test("without a list the install takes everything, and a list has a volume of its own", () => {
  for (const [files, language, expected] of [
    [UV, "python", "uv sync --frozen --all-extras --all-groups"],
    [POETRY, "python", /poetry sync --no-root --all-extras --all-groups$/],
    [PDM, "python", /pdm sync --no-self -G :all$/],
    [PIPENV, "python", /pipenv sync --dev$/],
    [NPM, "typescript", "npm ci"],
  ]) {
    const { line } = installOf(files, language, undefined);
    if (typeof expected === "string") assert.equal(line, expected);
    else assert.match(line, expected);
  }
  assert.notEqual(installOf(NPM, "typescript", []).planned.key, installOf(NPM, "typescript", undefined).planned.key);
});

test("a list that cannot be followed leaves the unit not ready, with the reason in both languages", () => {
  const unknown = installOf(UV, "python", ["dev", "tests"]);
  assert.equal(unknown.blocked.reasonKey, "deps_not_ready_groups_unknown");
  assert.equal(unknown.blocked.params.unknown, "tests");
  assert.equal(unknown.blocked.params.known, "main, http, dev, unit_tests");
  assert.equal(installOf(NPM, "typescript", ["test"]).blocked.reasonKey, "deps_not_ready_groups_unknown");

  const unsupported = {
    go: [{ "go.mod": "module example.com/a\n\ngo 1.22\n", "go.sum": "", "a.go": "package a\n" }, "go"],
    cargo: [{ "Cargo.toml": '[package]\nname = "a"\nversion = "0.1.0"\n', "Cargo.lock": "version = 4\n", "src/lib.rs": "" }, "rust"],
    "yarn 2+": [{ "package.json": PACKAGE(), "yarn.lock": "__metadata:\n  version: 8\n", ".yarnrc.yml": "nodeLinker: node-modules\n" }, "typescript"],
  };
  for (const [manager, [files, language]] of Object.entries(unsupported)) {
    const { blocked } = installOf(files, language, ["dev"]);
    assert.equal(blocked?.reasonKey, "deps_not_ready_groups_unsupported", manager);
    assert.equal(blocked.params.manager, manager);
  }
  for (const locale of ["en", "pt-BR"]) {
    const text = translator("deps", locale)(unknown.blocked.reasonKey, unknown.blocked.params);
    assert.match(text, /tests/);
    assert.match(text, /main, http, dev, unit_tests/);
    assert.doesNotMatch(text, /[{}]/);
  }
});

test("components installed together need one choice: at the install root, or the same in each", () => {
  const files = {
    "package.json": `${JSON.stringify({ name: "w", private: true, workspaces: ["packages/*"] })}\n`,
    "package-lock.json": "{}\n",
    "packages/a/package.json": PACKAGE(),
    "packages/b/package.json": PACKAGE(OPTIONAL),
  };
  const plan = (root, a, b) => {
    const node = (groups) => ({ language: "typescript", groups });
    const w = projectWith(files, { ...(root === null ? {} : { ".": node(root) }), "packages/a": node(a), "packages/b": node(b) });
    const unit = w.units.find((u) => u.components.includes("packages-a"));
    assert.ok(unit.components.includes("packages-b"), "one install for both packages");
    const planned = w.plan(unit);
    return planned.blocked?.reasonKey ?? planned.recipe.commands.at(-1).join(" ");
  };
  assert.equal(plan([], undefined, undefined), "npm ci --omit=dev --omit=optional", "the choice at the root covers the packages, and the optional ones of a package count");
  assert.equal(plan(null, ["dev"], ["devDependencies", "dependencies"]), "npm ci --omit=optional", "the same choice written in two ways");
  assert.equal(plan(null, [], undefined), "deps_not_ready_groups_conflict", "the other package installs everything");
  assert.equal(plan(null, [], ["dev"]), "deps_not_ready_groups_conflict");
  assert.equal(plan([], ["dev"], undefined), "deps_not_ready_groups_conflict");
  assert.equal(plan(undefined, undefined, undefined), "npm ci");
});

test("Playwright browsers are fetched only when a kept group brings Playwright", () => {
  const fetches = (files, language, groups) => (installOf(files, language, groups).planned.recipe.toolchains ?? []).some((p) => p.kind === "playwright");
  const node = { "package.json": PACKAGE({ devDependencies: { "@playwright/test": "1.50.0" } }), "package-lock.json": "{}\n" };
  assert.equal(fetches(node, "typescript", undefined), true);
  assert.equal(fetches(node, "typescript", ["dev"]), true);
  assert.equal(fetches(node, "typescript", []), false);
  const python = { "pyproject.toml": '[project]\nname = "a"\nversion = "0.1.0"\n\n[dependency-groups]\ne2e = ["pytest-playwright"]\nunit = ["pytest"]\nall = [{ include-group = "e2e" }]\n', "uv.lock": "version = 1\n" };
  assert.equal(fetches(python, "python", undefined), true);
  assert.equal(fetches(python, "python", ["e2e"]), true);
  assert.equal(fetches(python, "python", ["all"]), true);
  assert.equal(fetches(python, "python", ["unit"]), false);
  assert.equal(fetches({ "requirements.txt": "iniconfig\n", "requirements-e2e.txt": "pytest-playwright\n" }, "python", []), false);
  // The browsers script leaves in peace an environment without Playwright only when groups were chosen.
  assert.match(deps.playwrightPin("app", "/x", "python").script, /exit 5; \}\nmkdir/);
  assert.match(deps.playwrightPin("app", "/x", "python", true).script, /not in the chosen dependency groups.*exit 0; \}/);
  assert.match(deps.playwrightPin("app", "/x", "node", true).script, /not in the chosen dependency groups.*exit 0; \}/);
});

test("the plan names the image's tool when the group that brings the project's own is left out", () => {
  const source = (files, language, groups, item) => {
    const { project, classifications } = installOf(files, language, groups);
    return deps.toolSourceOf(project, { ...item, components: [{ id: "app", root: "app", language }], effects: { executesProjectCode: true } }, classifications);
  };
  const pytest = { adapter: "pytest", tool: "pytest" };
  const python = { "pyproject.toml": '[project]\nname = "a"\nversion = "0.1.0"\n\n[dependency-groups]\ntest = ["pytest"]\ndev = ["ruff"]\n', "uv.lock": 'version = 1\n\n[[package]]\nname = "pytest"\n' };
  assert.equal(source(python, "python", undefined, pytest).origin, "project");
  assert.equal(source(python, "python", ["test"], pytest).origin, "project");
  const left = source(python, "python", ["dev"], pytest);
  assert.deepEqual([left.origin, left.declaredIn], ["image", null]);
  assert.match(left.message, /not installed|não é instalado/);
  const eslint = { adapter: "eslint", tool: "eslint" };
  const node = { "package.json": PACKAGE({ devDependencies: { eslint: "9" } }), "package-lock.json": "{}\n" };
  assert.equal(source(node, "typescript", ["dev"], eslint).origin, "project");
  assert.equal(source(node, "typescript", [], eslint).origin, "image");
});

test("discovery tells the groups that are installed, the ones that exist and the choice", () => {
  const of = (files, language, groups) => installOf(files, language, groups).classifications.find((c) => c.id === "app").dependencies;
  const all = of(PIPENV, "python", undefined);
  assert.deepEqual([all.groups, all.availableGroups, all.chosenGroups], [["dev", "main"], ["dev", "docs", "main"], null]);
  const chosen = of(PIPENV, "python", ["docs"]);
  assert.deepEqual([chosen.groups, chosen.availableGroups, chosen.chosenGroups], [["docs"], ["dev", "docs", "main"], ["docs"]]);
  assert.deepEqual(of(PIP, "python", undefined).groups, ["dev", "docs", "main"]);
  assert.deepEqual(of(NPM, "typescript", []).chosenGroups, []);
});
