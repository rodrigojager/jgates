import test from "node:test";
import assert from "node:assert/strict";
import { discoverWorkspace } from "../dist/core/discovery/index.js";
import { installUnits } from "../dist/core/deps/units.js";
import { routes } from "../dist/server/routes/tools.js";
import { removeTree, writeTree } from "./fixtures/discovery/index.js";

function fixture(t, files) {
  const dir = writeTree(files);
  t.after(() => removeTree(dir));
  return dir;
}

function npmInventory(t, patterns, children) {
  const files = { "package.json": JSON.stringify({ name: "root", private: true, workspaces: patterns }) };
  for (const child of children) {
    files[`packages/${child}/package.json`] = JSON.stringify({ name: child.replaceAll("/", "-"), version: "1.0.0" });
  }
  return discoverWorkspace(fixture(t, files)).inventory;
}

function assertNpmMembership(inventory, children, selected) {
  // Discovery represents the root container by omitting it from the component inventory.
  assert.deepEqual(
    inventory.classifications.map((component) => component.componentRoot).sort(),
    children.map((name) => `packages/${name}`).sort(),
  );
  for (const component of inventory.classifications) {
    const member = selected.includes(component.componentRoot.slice("packages/".length));
    assert.deepEqual(
      [component.classificationStatus, component.reasonCode, component.approvable],
      member ? ["detected", "WORKSPACE_MEMBER", true] : ["ambiguous", "NESTED_PROJECT", false],
      component.componentRoot,
    );
  }
}

for (const [label, patterns, selected, children = ["a", "b", "c"]] of [
  ["brace alternation", ["packages/{a,b}"], ["a", "b"]],
  ["character class", ["packages/[ab]"], ["a", "b"]],
  ["negated character class", ["packages/[!c]"], ["a", "b"]],
  ["character range", ["packages/[a-b]"], ["a", "b"]],
  ["caret-negated character class", ["packages/[^c]"], ["a", "b"]],
  ["nested brace alternation", ["packages/{a,{b,c}}"], ["a", "b", "c"], ["a", "b", "c", "d"]],
  ["numeric brace range", ["packages/{1..3}"], ["1", "2", "3"], ["1", "2", "3", "4"]],
  ["single-character wildcard", ["packages/?"], ["a", "b", "c"], ["a", "b", "c", "long"]],
  ["single-segment wildcard", ["packages/*"], ["a", "b", "c"], ["a", "b", "c", "nested/d"]],
  ["globstar across directory levels", ["packages/**/a"], ["a", "nested/a"], ["a", "nested/a", "nested/b"]],
  ["negated workspace pattern", ["packages/*", "!packages/b"], ["a", "c"]],
  ["extglob alternation", ["packages/+(a|b)"], ["a", "b", "ab"], ["a", "b", "ab", "c"]],
  ["negated extglob", ["packages/!(b)"], ["a", "c"]],
]) {
  test(`140: ${label} selects the declared npm members`, (t) => {
    assertNpmMembership(npmInventory(t, patterns, children), children, selected);
  });
}

for (const pattern of ["packages/+(a|b", "packages/[ab", "packages/{a,b"]) {
  test(`140: reports unsupported workspace pattern ${pattern} while resolving valid members`, (t) => {
    const children = ["a", "b", "c"];
    const inventory = npmInventory(t, ["packages/c", pattern], children);
    assertNpmMembership(inventory, children, ["c"]);
    assert.equal(inventory.schemaVersion, 1);
    assert.ok(Array.isArray(inventory.workspaceProblems));
    assert.equal(inventory.workspaceProblems.length, 1);
    const [{ code, manifest, pattern: reportedPattern, detail }] = inventory.workspaceProblems;
    assert.deepEqual({ code, manifest, pattern: reportedPattern }, {
      code: "WORKSPACE_PATTERN_UNSUPPORTED",
      manifest: "package.json",
      pattern,
    });
    assert.match(detail, /\S/);
  });
}

const childRoot = "tools/child";
const goFiles = {
  "go.mod": "module example.com/parent\n\ngo 1.23.0\n",
  "go.sum": "",
  "tools/child/go.mod": "module example.com/child\n\ngo 1.23.0\n",
};

function goComponents(t, extraFiles, reasonCode) {
  const dir = fixture(t, { ...goFiles, ...extraFiles });
  const { classifications } = discoverWorkspace(dir).inventory;
  assert.deepEqual(classifications.map((component) => component.componentRoot), [".", childRoot]);
  for (const [component, manifest] of [
    [classifications[0], "go.mod"],
    [classifications[1], `${childRoot}/go.mod`],
  ]) {
    assert.equal(component.classificationStatus, "detected");
    assert.equal(component.reasonCode, reasonCode);
    assert.equal(component.approvable, true);
    assert.ok(component.evidencePaths.includes(manifest), `missing manifest evidence: ${manifest}`);
    assert.equal(component.dependencies.ecosystem, "go");
    assert.equal(component.dependencies.manager, "go");
  }
  return classifications;
}

for (const hasChildSum of [false, true]) {
  test(`141: independent nested Go module keeps its own install unit ${hasChildSum ? "with" : "without"} go.sum`, (t) => {
    const childSum = `${childRoot}/go.sum`;
    const components = goComponents(t, hasChildSum ? { [childSum]: "" } : {}, "GO_MODULE");
    assert.deepEqual(components.map((component) => component.dependencies.lockfile), ["go.sum", hasChildSum ? childSum : null]);
    assert.deepEqual(components.map((component) => component.dependencies.installRoot), [".", childRoot]);
    const { units } = installUnits(components);
    assert.deepEqual(units.map((unit) => [unit.installRoot, unit.components]), [
      [".", [components[0].id]],
      [childRoot, [components[1].id]],
    ]);
  });
}

test("141: go.work listing both modules keeps one workspace install boundary", (t) => {
  const components = goComponents(t, { "go.work": "go 1.23.0\n\nuse (\n\t.\n\t./tools/child\n)\n" }, "WORKSPACE_MEMBER");
  for (const component of components) {
    assert.ok(component.evidencePaths.includes("go.work"));
    assert.equal(component.dependencies.lockfile, "go.sum");
    assert.equal(component.dependencies.installRoot, ".");
  }
  const { units } = installUnits(components);
  assert.deepEqual(units.map((unit) => [unit.installRoot, unit.components]), [
    [".", components.map((component) => component.id).sort()],
  ]);
});

const javascriptFiles = {
  "web/package.json": '{"name":"web","private":true}',
  "web/index.js": "export const answer = 42;\n",
};
const typescriptFiles = {
  "lib/package.json": '{"name":"lib","private":true}',
  "lib/tsconfig.json": "{}",
  "lib/index.ts": "export const answer: number = 42;\n",
};

const catalogRoute = routes.find((route) => route.method === "GET" && route.path === "/api/tool-catalog");

for (const [label, files, expected] of [
  ["JavaScript-only", javascriptFiles, ["javascript"]],
  ["TypeScript-only", typescriptFiles, ["typescript"]],
  ["mixed JavaScript and TypeScript", { ...javascriptFiles, ...typescriptFiles }, ["javascript", "typescript"]],
]) {
  test(`74: ${label} catalog displays discovered languages and preserves ESLint relevance`, (t) => {
    const dir = fixture(t, files);
    assert.deepEqual(discoverWorkspace(dir).inventory.languages, expected);
    const server = { projectDir: dir, policyMode: false, workspace: { id: "w", path: dir, name: "w" }, home: dir, log() {} };
    const response = catalogRoute.handler({ server, params: {}, query: {} });
    assert.equal(response.status, 200);
    const eslint = response.json.adapters.find((item) => item.adapter === "eslint");
    assert.ok(eslint, "ESLint is present in the tool catalog");
    assert.deepEqual([...eslint.languages].sort(), ["javascript", "typescript"]);
    assert.equal(eslint.relevance, 0);
    assert.deepEqual(response.json.projectLanguages, expected);
  });
}
