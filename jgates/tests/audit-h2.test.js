import test from "node:test";
import assert from "node:assert/strict";
import { IMAGE_DEFAULT_VERSIONS, resolveToolchain, satisfiesSpecifier } from "../dist/core/deps/index.js";
import { translator, withLocale } from "../dist/i18n/index.js";

const unitOf = (ecosystem, version, source, sourceKind) => ({
  id: "root",
  installRoot: ".",
  components: ["root"],
  info: {
    ecosystem,
    state: "detected",
    manager: null,
    variant: null,
    candidates: [],
    lockfile: null,
    installRoot: ".",
    language: { version, source, sourceKind },
    groups: [],
    note: null,
    reasonCode: null,
    chosenBy: "detected",
  },
});

const resolvePython = (specifier) =>
  resolveToolchain(unitOf("python", specifier, "pyproject.toml", "requires-python"), { env: {} });
const resolveNode = (request) =>
  resolveToolchain(unitOf("node", request, ".nvmrc", "nvmrc"), { env: {} });

for (const { specifier, candidate, excluded } of [
  { specifier: ">=3.11.1,<3.11.4", candidate: [3, 11, 2] },
  { specifier: "==3.11.9", candidate: [3, 11, 9] },
  { specifier: ">=3.11.1,<3.11.4,!=3.11.2", candidate: [3, 11, 3], excluded: [3, 11, 2] },
  { specifier: ">=3.11,<3.12", candidate: [3, 11, 0] },
]) {
  test(`142: Python ${specifier} pins a satisfiable request for preparation`, () => {
    const result = resolvePython(specifier);
    assert.equal(result.kind, "pinned");
    assert.equal(result.pin.ecosystem, "python");
    assert.equal(result.pin.request, specifier);
    assert.equal(result.pin.source, "pyproject.toml");
    assert.equal(result.pin.phase, "before-install");
    assert.ok(result.pin.script.split("\n").includes(`uv python install '${specifier}'`));
    assert.equal(satisfiesSpecifier(candidate, result.pin.request), true);
    if (excluded) assert.equal(satisfiesSpecifier(excluded, result.pin.request), false);
  });
}

for (const specifier of [">=3.11.5,<3.11.2", "==3.11.99"]) {
  test(`142: Python ${specifier} reports an unknown version`, () => {
    const result = resolvePython(specifier);
    assert.equal(result.kind, "invalid");
    assert.equal(result.reasonKey, "toolchain_unknown_version");
    assert.deepEqual(result.params, {
      language: "Python",
      version: specifier,
      source: "pyproject.toml",
      default: IMAGE_DEFAULT_VERSIONS.python,
    });
  });
}

test("142: a numeric .python-version still pins Python 3.11", () => {
  const result = resolveToolchain(unitOf("python", "3.11", ".python-version", "python-version"), { env: {} });
  assert.equal(result.kind, "pinned");
  assert.equal(result.pin.request, "3.11");
  assert.equal(result.pin.id, "python-3.11");
});

// Expected major lines come from the release names in the audit, independently of the resolver's table.
for (const [alias, major] of [["lts/iron", "20"], ["lts/hydrogen", "18"]]) {
  test(`143: Node ${alias} pins line ${major} and retains the alias`, () => {
    const result = resolveNode(alias);
    assert.equal(result.kind, "pinned");
    assert.equal(result.pin.request, major);
    assert.equal(result.pin.id, `node-${major}`);
    assert.equal(result.pin.alias, alias);
    assert.equal(result.pin.source, ".nvmrc");
    assert.equal(result.pin.fetchEnv.JGATES_REQUEST, major);
  });

  test(`143: numeric Node ${major} still pins its line with the same cache ID`, () => {
    const result = resolveNode(major);
    assert.equal(result.kind, "pinned");
    assert.equal(result.pin.request, major);
    assert.equal(result.pin.id, `node-${major}`);
    assert.equal(result.pin.alias, undefined);
  });
}

test("143: an unknown Node LTS alias explains the error and offers both recovery actions", () => {
  const alias = "lts/nonexistent-audit";
  const result = withLocale("en", () => resolveNode(alias));
  assert.equal(result.kind, "invalid");
  assert.equal(result.reasonKey, "toolchain_unknown_alias");
  assert.equal(result.params.alias, alias);
  assert.equal(result.params.source, ".nvmrc");
  assert.match(result.params.known, /\biron\b/i);
  assert.match(result.params.known, /\bhydrogen\b/i);
  assert.deepEqual(result.actions, [
    {
      id: "use-default-version",
      label: `Use the default version ${IMAGE_DEFAULT_VERSIONS.node} this time`,
      env: { JGATES_TOOLCHAIN_DEFAULT: "node" },
    },
    { id: "fix-version-file", label: "Fix .nvmrc", file: ".nvmrc" },
  ]);

  for (const locale of ["en", "pt-BR"]) {
    const message = translator("deps", locale)(result.reasonKey, result.params);
    assert.ok(message.includes(alias), locale);
    assert.match(message, /\biron\b/i, locale);
    assert.match(message, /\bhydrogen\b/i, locale);
  }
});

for (const request of ["lts/*", "node", "stable", "latest", "current"]) {
  test(`143: Node ${request} still selects the image default`, () => {
    assert.deepEqual(resolveNode(request), { kind: "default" });
  });
}
