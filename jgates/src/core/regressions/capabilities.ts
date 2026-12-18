// Test capabilities per owning package (F1): which test framework a target's package actually uses, what JGates can do
// with a test for it, and how a proposal is adapted to the package's own tests.
//
//   owningPackage     the nearest folder above a path with a manifest, and the evidence found for its tests: the manifest,
//                     declared dependencies, the documented test script (described, never run), module format, lockfiles,
//                     test configuration, the imports of neighboring tests, runtime versions and repository rules about
//                     tests. Nothing here runs a script, installs anything or fetches anything.
//   testCapabilities  the framework the evidence establishes (an established nearby pattern first, then the declared
//                     dependencies, then the language's built-in runner), its recipe when the Semantic runner has one, and
//                     the four capabilities of FRAMEWORK_RECIPES, narrowed by the package: a conflict, no evidence or an
//                     unknown language leaves only the scenario; a repository rule against new tests turns the native
//                     destination off and keeps its reason.
//   adaptForNative    the content and place of a proposal among the package's own tests: node:test and pytest keep their
//                     body (relative imports rebased), Vitest and Jest follow the package's own example test (the runner
//                     imports swapped, the assertions kept). The adapted source of Vitest or Jest was never executed.
//
// Decided here (the plan's F1): only node:test and pytest validate in isolation and run as Quality regressions. Vitest and
// Jest have native source only when the owning package already has a test of that framework to follow. fast-check and
// Hypothesis are helpers, used only where the package already uses them. Every other framework, a conflict and a package
// with no evidence get a portable scenario with the reason. Quality support for a framework never implies a recipe here.
import path from "node:path";
import type { FileView } from "../semantic-scope/views.js";
import type { RepositorySummary } from "../semantic-contributor/repository-summary.js";
import { REGRESSIONS_DIR, type TestProposal } from "./proposals.js";
import type { RecipeCapabilities, TestRunnerId } from "./runner.js";

export type { RecipeCapabilities } from "./runner.js";

/** The four capabilities, in the order a person reads them. */
export const CAPABILITY_KEYS: readonly (keyof RecipeCapabilities)[] = ["scenario", "nativeSource", "isolatedValidation", "qualityExecution"];

export type FrameworkLanguage = "javascript" | "typescript" | "python" | "go" | "csharp" | "rust" | "java";
export type FrameworkId = "node:test" | "pytest" | "vitest" | "jest" | "fast-check" | "hypothesis" | "go" | "xunit" | "nunit" | "fscheck" | "cargo" | "proptest" | "junit" | "jqwik";

export interface FrameworkRecipe {
  id: FrameworkId;
  /** The name a person reads. */
  name: string;
  /** runner: it runs tests. helper: a property library used through a runner of `hosts`. */
  kind: "runner" | "helper";
  hosts: readonly FrameworkId[];
  languages: readonly FrameworkLanguage[];
  /** The Semantic recipe (runner.ts) that executes it; null: no isolated execution here. */
  recipe: TestRunnerId | null;
  /** What JGates can do with a test of this framework, before the package narrows it. */
  capabilities: RecipeCapabilities;
  /** Dependency names that declare it (in a manifest). */
  dependencies: readonly string[];
  /** What a test file that uses it contains. */
  uses: RegExp;
  /** The Quality adapter that runs a project's suite of it (never a Semantic recipe). */
  qualityAdapter: string | null;
}

const ALL: RecipeCapabilities = { scenario: true, nativeSource: true, isolatedValidation: true, qualityExecution: true };
const NATIVE_ONLY: RecipeCapabilities = { scenario: true, nativeSource: true, isolatedValidation: false, qualityExecution: false };
const SCENARIO_ONLY: RecipeCapabilities = { scenario: true, nativeSource: false, isolatedValidation: false, qualityExecution: false };
const JS: readonly FrameworkLanguage[] = ["javascript", "typescript"];

/** Every framework JGates recognizes, with what each can do. A framework absent here is unknown: a scenario. */
export const FRAMEWORK_RECIPES: readonly FrameworkRecipe[] = [
  { id: "node:test", name: "node:test", kind: "runner", hosts: [], languages: ["javascript"], recipe: "node:test", capabilities: ALL, dependencies: [], uses: /["']node:test["']/, qualityAdapter: null },
  { id: "pytest", name: "pytest", kind: "runner", hosts: [], languages: ["python"], recipe: "pytest", capabilities: ALL, dependencies: ["pytest"], uses: /^\s*(?:import\s+pytest\b|from\s+pytest\b)|^\s*def\s+test_\w*\s*\(/m, qualityAdapter: "pytest" },
  { id: "vitest", name: "Vitest", kind: "runner", hosts: [], languages: JS, recipe: null, capabilities: NATIVE_ONLY, dependencies: ["vitest"], uses: /\bfrom\s*["']vitest["']|require\(\s*["']vitest["']\s*\)/, qualityAdapter: "vitest" },
  { id: "jest", name: "Jest", kind: "runner", hosts: [], languages: JS, recipe: null, capabilities: NATIVE_ONLY, dependencies: ["jest", "@jest/globals", "ts-jest", "babel-jest"], uses: /["']@jest\/globals["']|\bjest\.(?:fn|mock|spyOn|useFakeTimers)\s*\(/, qualityAdapter: "jest" },
  { id: "fast-check", name: "fast-check", kind: "helper", hosts: ["node:test", "vitest", "jest"], languages: JS, recipe: null, capabilities: SCENARIO_ONLY, dependencies: ["fast-check", "@fast-check/vitest", "@fast-check/jest"], uses: /["']fast-check["']|["']@fast-check\//, qualityAdapter: null },
  { id: "hypothesis", name: "Hypothesis", kind: "helper", hosts: ["pytest"], languages: ["python"], recipe: null, capabilities: SCENARIO_ONLY, dependencies: ["hypothesis"], uses: /^\s*(?:from|import)\s+hypothesis\b/m, qualityAdapter: null },
  { id: "go", name: "Go testing", kind: "runner", hosts: [], languages: ["go"], recipe: null, capabilities: SCENARIO_ONLY, dependencies: [], uses: /"testing"/, qualityAdapter: "go-test" },
  { id: "xunit", name: "xUnit", kind: "runner", hosts: [], languages: ["csharp"], recipe: null, capabilities: SCENARIO_ONLY, dependencies: ["xunit", "xunit.core"], uses: /\busing\s+Xunit\b|\[Fact\]|\[Theory\]/, qualityAdapter: "dotnet-test" },
  { id: "nunit", name: "NUnit", kind: "runner", hosts: [], languages: ["csharp"], recipe: null, capabilities: SCENARIO_ONLY, dependencies: ["nunit"], uses: /\busing\s+NUnit\.Framework\b|\[TestFixture\]/, qualityAdapter: "dotnet-test" },
  { id: "fscheck", name: "FsCheck", kind: "helper", hosts: ["xunit", "nunit"], languages: ["csharp"], recipe: null, capabilities: SCENARIO_ONLY, dependencies: ["fscheck", "fscheck.xunit", "fscheck.nunit"], uses: /\bFsCheck\b/, qualityAdapter: null },
  { id: "cargo", name: "cargo test", kind: "runner", hosts: [], languages: ["rust"], recipe: null, capabilities: SCENARIO_ONLY, dependencies: [], uses: /#\[test\]|#\[cfg\(test\)\]/, qualityAdapter: "cargo-test" },
  { id: "proptest", name: "proptest", kind: "helper", hosts: ["cargo"], languages: ["rust"], recipe: null, capabilities: SCENARIO_ONLY, dependencies: ["proptest"], uses: /\bproptest!?\b/, qualityAdapter: null },
  { id: "junit", name: "JUnit", kind: "runner", hosts: [], languages: ["java"], recipe: null, capabilities: SCENARIO_ONLY, dependencies: ["junit", "junit-jupiter", "junit-jupiter-api", "org.junit.jupiter"], uses: /\bimport\s+(?:static\s+)?org\.junit\b/, qualityAdapter: null },
  { id: "jqwik", name: "jqwik", kind: "helper", hosts: ["junit"], languages: ["java"], recipe: null, capabilities: SCENARIO_ONLY, dependencies: ["jqwik", "net.jqwik"], uses: /\bnet\.jqwik\b/, qualityAdapter: null },
];

export const frameworkRecipe = (id: string | null): FrameworkRecipe | null => FRAMEWORK_RECIPES.find((f) => f.id === id) ?? null;

// ---- the owning package -----------------------------------------------------------------------------------------------

/** What resolving a package reads: the files of a view and their bytes. A FileView is one. */
export interface PackageView {
  files: readonly string[];
  has(p: string): boolean;
  read(p: string): Buffer | string | null;
}

/**
 * test-import: a test of the package uses a framework (detail: its id). test-style: how such a test is written (detail:
 * "esm" for import syntax, "@jest/globals" for Jest functions imported from there). layout: a src folder of modules.
 */
export type PackageEvidenceKind = "manifest" | "dependency" | "script" | "module-format" | "lockfile" | "config" | "test-import" | "test-style" | "layout" | "runtime" | "rule";

export interface PackageEvidence {
  kind: PackageEvidenceKind;
  path: string;
  /** One bounded line: a dependency and its version, a framework id, a script's text (described, never run), a rule. */
  detail: string;
}

export interface OwningPackage {
  /** The package folder, workspace-relative ("" is the workspace root). */
  root: string;
  /** Its manifest; null when no folder above the path has one. */
  manifest: string | null;
  evidence: PackageEvidence[];
}

const MANIFEST_NAMES = ["package.json", "pyproject.toml", "setup.py", "setup.cfg", "go.mod", "Cargo.toml", "pom.xml", "build.gradle", "build.gradle.kts"];
const PROJECT_FILE = /\.(?:cs|fs)proj$/;
const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "poetry.lock", "uv.lock", "Pipfile.lock", "Cargo.lock", "go.sum", "packages.lock.json"];
const CONFIGS = /^(?:vitest\.config\.[cm]?[jt]s|vite\.config\.[cm]?[jt]s|jest\.config\.[cm]?[jt]s|jest\.config\.json|pytest\.ini|conftest\.py|tox\.ini|\.mocharc\.[a-z]+)$/;
const RULE_FILES = ["CONTRIBUTING.md", ".github/CONTRIBUTING.md", "docs/CONTRIBUTING.md", "AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md"];
/** A rule against new or committed tests (decided here: honored even when a framework is available). */
export const NO_TESTS_RULE = /\b(?:do not|don't|dont|never|must not|should not|no)\b[^.\n]{0,40}\b(?:add|adding|commit|committing|write|writing|include|including|submit|submitting|new)\b[^.\n]{0,30}\btests?\b|\btests?\b[^.\n]{0,30}\b(?:are|is)\s+not\s+(?:accepted|allowed|wanted|welcome)\b/i;
const MAX_TEST_FILES = 30;
const MAX_DETAIL = 200;

const dirOf = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const join = (dir: string, name: string): string => (dir === "" ? name : `${dir}/${name}`);
const under = (p: string, dir: string): boolean => dir === "" || p === dir || p.startsWith(`${dir}/`);
const textOf = (view: PackageView, p: string): string | null => {
  const raw = view.read(p);
  return raw === null ? null : typeof raw === "string" ? raw : raw.toString("utf8");
};
const oneLine = (text: string): string => {
  const flat = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > MAX_DETAIL ? `${flat.slice(0, MAX_DETAIL - 1)}…` : flat;
};

/** The folders from a path's folder up to the root, the nearest first. */
function foldersUp(p: string): string[] {
  const out: string[] = [];
  let dir = dirOf(p);
  for (;;) {
    out.push(dir);
    if (dir === "") return out;
    dir = dirOf(dir);
  }
}

/** The manifest of a folder, or null. */
function manifestIn(view: PackageView, dir: string): string | null {
  for (const name of MANIFEST_NAMES) if (view.has(join(dir, name))) return join(dir, name);
  return view.files.find((f) => dirOf(f) === dir && PROJECT_FILE.test(f)) ?? null;
}

/** The roots of every package of the view (folders with a manifest), to keep a nested package's tests out of its parent. */
function packageRoots(view: PackageView): Set<string> {
  const roots = new Set<string>();
  for (const f of view.files) {
    const name = f.slice(f.lastIndexOf("/") + 1);
    if (MANIFEST_NAMES.includes(name) || PROJECT_FILE.test(name)) roots.add(dirOf(f));
  }
  return roots;
}

/** The package root a file belongs to among `roots` (the nearest above it). */
function rootOf(file: string, roots: Set<string>): string {
  for (const dir of foldersUp(file)) if (roots.has(dir)) return dir;
  return "";
}

/** A test file of any recognized language. */
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)__tests__\/[^/]+\.[cm]?[jt]sx?$|(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$|_test\.go$|(?:Tests?|Spec)\.cs$|(?:^|\/)tests\/[^/]+\.rs$|(?:^|\/)src\/test\/.*\.java$|(?:^|\/)tests?\/[^/]+\.[cm]?js$/;
export const isTestFile = (p: string): boolean => TEST_FILE.test(p) && !p.startsWith(`${REGRESSIONS_DIR}/`);

function manifestEvidence(view: PackageView, manifest: string, out: PackageEvidence[]): void {
  const text = textOf(view, manifest);
  out.push({ kind: "manifest", path: manifest, detail: manifest.slice(manifest.lastIndexOf("/") + 1) });
  if (text === null) return;
  const dep = (name: string, version: string): void => void out.push({ kind: "dependency", path: manifest, detail: oneLine(`${name} ${version}`.trim()) });
  if (manifest.endsWith("package.json")) {
    let pkg: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) pkg = parsed as Record<string, unknown>;
    } catch {
      out.push({ kind: "manifest", path: manifest, detail: "unreadable (not JSON)" });
      return;
    }
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      const deps = pkg[field];
      if (deps && typeof deps === "object" && !Array.isArray(deps)) for (const [name, version] of Object.entries(deps as Record<string, unknown>)) dep(name, typeof version === "string" ? version : "");
    }
    const scripts = pkg.scripts && typeof pkg.scripts === "object" ? (pkg.scripts as Record<string, unknown>) : {};
    if (typeof scripts.test === "string") out.push({ kind: "script", path: manifest, detail: oneLine(scripts.test) });
    out.push({ kind: "module-format", path: manifest, detail: pkg.type === "module" ? "esm" : "commonjs" });
    if (pkg.jest !== undefined) out.push({ kind: "config", path: manifest, detail: "jest" });
    const engines = pkg.engines && typeof pkg.engines === "object" ? (pkg.engines as Record<string, unknown>) : {};
    if (typeof engines.node === "string") out.push({ kind: "runtime", path: manifest, detail: oneLine(`node ${engines.node}`) });
    return;
  }
  const lower = text.toLowerCase();
  for (const f of FRAMEWORK_RECIPES) {
    for (const name of f.dependencies) {
      const escaped = name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const m = new RegExp(`(?:^|["'\\s<>=/:])${escaped}(?=["'\\s<>=~!,\\]:;]|$)[^\\n]{0,40}`, "m").exec(lower);
      if (m) {
        dep(name, "");
        break;
      }
    }
  }
  if (manifest.endsWith("pyproject.toml") && /^\s*\[tool\.pytest/m.test(text)) out.push({ kind: "config", path: manifest, detail: "pytest" });
  const python = /requires-python\s*=\s*["']([^"']+)["']/.exec(text)?.[1];
  if (python) out.push({ kind: "runtime", path: manifest, detail: oneLine(`python ${python}`) });
  const go = /^go\s+(\d+\.\d+(?:\.\d+)?)\s*$/m.exec(text)?.[1];
  if (manifest.endsWith("go.mod") && go) out.push({ kind: "runtime", path: manifest, detail: `go ${go}` });
}

/**
 * The package a path belongs to: the nearest folder above it with a manifest (the workspace root when none has one),
 * with the evidence of how its tests are written. Reads files of the view only; never runs a script.
 */
export function owningPackage(p: string, view: PackageView): OwningPackage {
  let root = "";
  let manifest: string | null = null;
  for (const dir of foldersUp(p)) {
    const found = manifestIn(view, dir);
    if (found) {
      root = dir;
      manifest = found;
      break;
    }
  }
  const evidence: PackageEvidence[] = [];
  if (manifest) manifestEvidence(view, manifest, evidence);
  // A workspace's lockfile may sit at the root of a monorepo above the package.
  for (const dir of foldersUp(join(root, "x"))) {
    for (const name of LOCKFILES) if (view.has(join(dir, name))) evidence.push({ kind: "lockfile", path: join(dir, name), detail: name });
    if (evidence.some((e) => e.kind === "lockfile")) break;
  }
  for (const f of view.files) if (dirOf(f) === root && CONFIGS.test(f.slice(f.lastIndexOf("/") + 1))) evidence.push({ kind: "config", path: f, detail: f.slice(f.lastIndexOf("/") + 1) });
  for (const name of [".nvmrc", ".node-version", ".python-version"]) {
    const file = join(root, name);
    const text = view.has(file) ? textOf(view, file) : null;
    if (text !== null && text.trim() !== "") evidence.push({ kind: "runtime", path: file, detail: oneLine(`${name.includes("python") ? "python" : "node"} ${text.trim().split(/\r?\n/)[0] ?? ""}`) });
  }
  // The tests of this package (not of a package nested in it), nearest to the path first.
  const roots = packageRoots(view);
  const tests = view.files.filter((f) => under(f, root) && isTestFile(f) && rootOf(f, roots) === root);
  const nearness = (f: string): number => -foldersUp(f).filter((d) => under(p, d)).length;
  for (const f of [...tests].sort((a, b) => nearness(a) - nearness(b) || (a < b ? -1 : 1)).slice(0, MAX_TEST_FILES)) {
    const text = textOf(view, f);
    const language = languageOf(f);
    if (text === null || language === null) continue;
    for (const fw of FRAMEWORK_RECIPES) if (fw.uses.test(text) && fw.languages.includes(language)) evidence.push({ kind: "test-import", path: f, detail: fw.id });
    if (/^\s*import\s[^;]*\bfrom\s*["']|^\s*import\s*["']/m.test(text)) evidence.push({ kind: "test-style", path: f, detail: "esm" });
    if (/["']@jest\/globals["']/.test(text)) evidence.push({ kind: "test-style", path: f, detail: "@jest/globals" });
  }
  if (manifestLanguage(manifest) === "python" && view.files.some((f) => f.startsWith(`${join(root, "src")}/`) && f.endsWith(".py"))) evidence.push({ kind: "layout", path: join(root, "src"), detail: "src layout" });
  // Repository rules about tests, from the package's guides and the workspace's.
  for (const dir of [...new Set([root, ""])]) {
    for (const name of RULE_FILES) {
      const file = join(dir, name);
      const text = view.has(file) ? textOf(view, file) : null;
      if (text === null) continue;
      const line = text.split(/\r?\n/).find((l) => NO_TESTS_RULE.test(l));
      if (line) evidence.push({ kind: "rule", path: file, detail: oneLine(line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")) });
    }
  }
  return { root, manifest, evidence };
}

/** A view over a file list and a reader: what a method's finalize holds (its readable files and readFile). */
export function packageViewOf(files: readonly string[], read: (p: string) => string | null): PackageView {
  const present = new Set(files);
  const cache = new Map<string, string | null>();
  return {
    files,
    has: (p) => present.has(p),
    read(p) {
      if (!present.has(p)) return null;
      if (!cache.has(p)) cache.set(p, read(p));
      return cache.get(p) ?? null;
    },
  };
}

/**
 * The view of a method's finalize: the files its run may read and its reader. A finalize given neither (a method driven
 * without a scope) sees an empty view, where only a file's language decides.
 */
export function finalizeView(input: { scope?: { guard?: { readable?(): string[] } }; readFile?(p: string): string | null }): PackageView {
  return packageViewOf(input.scope?.guard?.readable?.() ?? [], (p) => input.readFile?.(p) ?? null);
}

// ---- the capabilities of a package -------------------------------------------------------------------------------------

/** The language of a source or test file by its extension, or null. */
export function languageOf(p: string): FrameworkLanguage | null {
  if (/\.(?:[cm]?js|jsx)$/.test(p)) return "javascript";
  if (/\.(?:[cm]?ts|tsx)$/.test(p)) return "typescript";
  if (/\.py$/.test(p)) return "python";
  if (/\.go$/.test(p)) return "go";
  if (/\.(?:cs|fs)$/.test(p)) return "csharp";
  if (/\.rs$/.test(p)) return "rust";
  if (/\.(?:java|kt)$/.test(p)) return "java";
  return null;
}

/** The language a manifest implies, or null. */
function manifestLanguage(manifest: string | null): FrameworkLanguage | null {
  if (!manifest) return null;
  const name = manifest.slice(manifest.lastIndexOf("/") + 1);
  if (name === "package.json") return "javascript";
  if (["pyproject.toml", "setup.py", "setup.cfg"].includes(name)) return "python";
  if (name === "go.mod") return "go";
  if (name === "Cargo.toml") return "rust";
  if (PROJECT_FILE.test(name)) return "csharp";
  if (["pom.xml", "build.gradle", "build.gradle.kts"].includes(name)) return "java";
  return null;
}

/** The example test a native adaptation follows: its path, its file suffix, how it gets the test functions, its format. */
export interface NativeExample {
  path: string;
  /** ".test.js", ".spec.ts", ...: what follows the name of a test file of the package. */
  suffix: string;
  /** Where its test functions come from: a module ("vitest", "@jest/globals") or the runner's globals. */
  imports: "vitest" | "@jest/globals" | "globals";
  /** It is an ES module (import syntax). */
  esm: boolean;
}

export interface TestCapabilities {
  /** The framework the evidence establishes; null for a conflict, no evidence or an unknown language. */
  framework: string | null;
  /** The Semantic recipe that executes it in isolation; null when none does. */
  recipe: TestRunnerId | null;
  capabilities: RecipeCapabilities;
  /** The folder a native test goes in (workspace-relative); null without a framework. */
  location: string | null;
  /**
   * How a proposal reaches the package from where every proposal is written (.jgates/regressions/): for JavaScript the
   * relative specifier prefix of the package root ("../../packages/web/"), for Python the folder that must be on the
   * import path ("services/api/src"); null without a framework.
   */
  importBase: string | null;
  /** The command that runs one native test file ({file}, relative to the package root), from the package root; null when none is documented. */
  command: string | null;
  /** Sources that disagree about the framework, each worded. */
  conflicts: string[];
  /** Why no framework could be established (the scenario's reason); null when one was. */
  unsupported: string | null;
  /** The reason of every capability that is false. */
  reasons: Partial<Record<keyof RecipeCapabilities, string>>;
  /** The property helpers the package already uses (fast-check, Hypothesis...): a test uses no other. */
  helpers: string[];
  /** The test of the package a native adaptation follows; null when there is none. */
  example: NativeExample | null;
  /** Why the framework is the language's own runner when no test or manifest named one (node:test is built into Node.js); null when evidence named it. */
  basis: string | null;
}

/** Where a proposal is about, as the review recorded it: the owning package and what it allows. */
export interface ProposalTarget extends TestCapabilities {
  packageRoot: string;
  manifest: string | null;
}

const runnerIds = (ids: Iterable<string>): string[] => [...new Set(ids)].filter((id) => frameworkRecipe(id)?.kind === "runner").sort();

/** The relative specifier from folder `from` to folder `to` (both workspace-relative), ending in "/". */
function specifierTo(from: string, to: string): string {
  let rel = path.posix.relative(from === "" ? "." : from, to === "" ? "." : to);
  if (rel === "") rel = ".";
  if (!rel.startsWith(".")) rel = `./${rel}`;
  return rel.endsWith("/") ? rel : `${rel}/`;
}

/** The suffix of a test file name (".test.js", ".spec.ts", "_test.py"); "" when it has none. */
function suffixOf(file: string): string {
  const name = file.slice(file.lastIndexOf("/") + 1);
  const m = /(\.(?:test|spec)\.[cm]?[jt]sx?)$/.exec(name);
  return m ? (m[1] as string) : "";
}

/** A rule of the summary that keeps tests out of this package (its source governs the package or applies to it). */
function summaryRule(pkg: OwningPackage, summary: RepositorySummary | null): PackageEvidence | null {
  for (const e of summary?.expectations ?? []) {
    if (!NO_TESTS_RULE.test(e.text)) continue;
    const governs = under(pkg.root, dirOf(e.source.path)) || e.appliesTo.some((p) => under(p, pkg.root));
    if (governs) return { kind: "rule", path: e.source.path, detail: oneLine(e.text) };
  }
  return null;
}

/**
 * What a package allows for a test (decided here): the framework, its recipe, the four capabilities with the reason of
 * each that is false, the native location and import base, the documented command, the conflicts and the helpers.
 * `language` is the language of the target file when known (it decides between a package's languages).
 */
export function testCapabilities(pkg: OwningPackage, summary: RepositorySummary | null, language: FrameworkLanguage | null = null): TestCapabilities {
  const ev = pkg.evidence;
  const declared = new Set(ev.filter((e) => e.kind === "dependency").map((e) => e.detail.split(" ")[0]?.toLowerCase() ?? ""));
  const declaredIds = FRAMEWORK_RECIPES.filter((f) => f.dependencies.some((d) => declared.has(d.toLowerCase()))).map((f) => f.id);
  const observedIds = ev.filter((e) => e.kind === "test-import").map((e) => e.detail);
  const lang = language ?? manifestLanguage(pkg.manifest);
  const fits = (id: string): boolean => lang === null || (frameworkRecipe(id)?.languages.includes(lang) ?? false);
  const observed = runnerIds(observedIds.filter(fits));
  const declaredRunners = runnerIds(declaredIds.filter(fits));
  const helpers = FRAMEWORK_RECIPES.filter((f) => f.kind === "helper" && fits(f.id) && (observedIds.includes(f.id) || declaredIds.includes(f.id))).map((f) => f.name);
  const conflicts: string[] = [];
  const names = (ids: string[]): string => ids.map((id) => frameworkRecipe(id)?.name ?? id).join(" and ");
  let framework: string | null = null;
  let basis: string | null = null;
  // An established nearby pattern first, then what the manifest declares, then the language's own runner.
  if (observed.length > 1) conflicts.push(`the package's tests use ${names(observed)}`);
  else if (observed.length === 1) framework = observed[0] as string;
  else if (declaredRunners.length > 1) conflicts.push(`the manifest declares ${names(declaredRunners)} and no test of the package shows which one is used`);
  else if (declaredRunners.length === 1) framework = declaredRunners[0] as string;
  else if (lang === "javascript") [framework, basis] = ["node:test", "node:test is built into Node.js"];
  else if (lang === "python") [framework, basis] = ["pytest", "pytest is the Python runner of the tools image"];
  else if (lang === "go" && pkg.manifest?.endsWith("go.mod")) [framework, basis] = ["go", "Go's testing package is part of the toolchain"];
  else if (lang === "rust" && pkg.manifest?.endsWith("Cargo.toml")) [framework, basis] = ["cargo", "cargo test is part of the toolchain"];
  // The documented script names another runner than the tests use: unresolved, never a default.
  const script = ev.find((e) => e.kind === "script")?.detail ?? null;
  if (framework !== null && script !== null) {
    const named = runnerIds(FRAMEWORK_RECIPES.filter((f) => f.kind === "runner" && f.id !== "node:test" && new RegExp(`\\b${f.id}\\b`).test(script)).map((f) => f.id));
    const other = named.filter((id) => id !== framework);
    if (other.length > 0 && !named.includes(framework)) conflicts.push(`the test script runs ${names(other)} while the evidence shows ${names([framework])}`);
  }
  if (conflicts.length > 0) framework = null;
  if (framework === null) {
    const unsupported = conflicts.length > 0
      ? `unresolved: ${conflicts.join("; ")}`
      : lang === "typescript"
        ? "the package is TypeScript and no test framework of it was found (TypeScript sources need its own runner)"
        : lang === null
          ? "no evidence of how this package is tested (no manifest, test or known language)"
          : `no test framework of this ${lang} package was found`;
    return { framework: null, recipe: null, capabilities: { ...SCENARIO_ONLY }, location: null, importBase: null, command: null, conflicts, unsupported, reasons: { nativeSource: unsupported, isolatedValidation: unsupported, qualityExecution: unsupported }, helpers, example: null, basis: null };
  }
  const recipe = frameworkRecipe(framework) as FrameworkRecipe;
  const capabilities: RecipeCapabilities = { ...recipe.capabilities };
  const reasons: TestCapabilities["reasons"] = {};
  const noRecipe = `${recipe.name} has no isolated recipe in JGates (only node:test and pytest run in a container)`;
  if (!capabilities.isolatedValidation) reasons.isolatedValidation = recipe.qualityAdapter ? `${noRecipe}; Quality running the project's ${recipe.name} suite is not a Semantic recipe` : noRecipe;
  if (!capabilities.qualityExecution) reasons.qualityExecution = `a Quality regression runs only node:test and pytest tests; ${recipe.name} is not one`;
  // The test of this framework nearest to the target: the pattern a native test follows.
  const exampleEvidence = ev.find((e) => e.kind === "test-import" && e.detail === framework) ?? null;
  const esmPackage = ev.some((e) => e.kind === "module-format" && e.detail === "esm");
  let example: NativeExample | null = null;
  if (exampleEvidence) {
    const at = exampleEvidence.path;
    const suffix = suffixOf(at);
    const style = (detail: string): boolean => ev.some((e) => e.kind === "test-style" && e.path === at && e.detail === detail);
    const imports: NativeExample["imports"] = framework === "vitest" ? "vitest" : style("@jest/globals") ? "@jest/globals" : "globals";
    example = { path: at, suffix: suffix || (framework === "pytest" ? ".py" : ".test.mjs"), imports, esm: style("esm") && (esmPackage || /\.m[jt]sx?$|\.tsx?$/.test(suffix) || framework === "vitest") };
  }
  if (framework === "vitest" || framework === "jest") {
    if (!example) {
      capabilities.nativeSource = false;
      reasons.nativeSource = `the package has no ${recipe.name} test to follow; a native ${recipe.name} test is only written after an example of the package`;
    } else if (framework === "jest" && !example.esm) {
      capabilities.nativeSource = false;
      reasons.nativeSource = `the package's Jest tests (${example.path}) are CommonJS and a proposal is an ES module; it is not adapted`;
    }
  }
  if (!capabilities.nativeSource && !reasons.nativeSource) reasons.nativeSource = `JGates writes no native ${recipe.name} source; the proposal is a scenario for the fixing agent`;
  if (!capabilities.scenario) reasons.scenario = "no scenario";
  const location = locationOf(pkg, framework, ev);
  // A repository rule against new tests turns the native destination off; its reason stays visible.
  const rule = ev.find((e) => e.kind === "rule") ?? summaryRule(pkg, summary);
  if (rule && capabilities.nativeSource) {
    capabilities.nativeSource = false;
    reasons.nativeSource = `a repository rule keeps new tests out (${rule.path}: ${rule.detail})`;
  }
  const importBase = framework === "pytest" ? pythonBase(pkg) : JS.some((l) => recipe.languages.includes(l)) ? specifierTo(REGRESSIONS_DIR, pkg.root) : null;
  const command = commandOf(framework, script);
  return { framework, recipe: recipe.recipe, capabilities, location, importBase, command, conflicts, unsupported: null, reasons, helpers, example, basis };
}

/** The folder of the package's tests of the framework (the most used one), else its conventional test folder. */
function locationOf(pkg: OwningPackage, framework: string, ev: readonly PackageEvidence[]): string {
  const dirs = new Map<string, number>();
  for (const e of ev) if (e.kind === "test-import" && e.detail === framework) dirs.set(dirOf(e.path), (dirs.get(dirOf(e.path)) ?? 0) + 1);
  const best = [...dirs.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
  if (best) return best[0];
  const conventional = framework === "pytest" ? "tests" : framework === "go" || framework === "cargo" ? "" : "test";
  return join(pkg.root, conventional).replace(/\/$/, "");
}

/** The folder a Python package's modules are imported from: its src folder when it has one, else its root. */
function pythonBase(pkg: OwningPackage): string {
  const layout = pkg.evidence.find((e) => e.kind === "layout");
  return layout ? layout.path : pkg.root === "" ? "." : pkg.root;
}

/** The framework's own command for one file from the package root (its CLI, never a guess); null for a scenario-only framework without a documented script. */
function commandOf(framework: string, script: string | null): string | null {
  switch (framework) {
    case "node:test":
      return "node --test {file}";
    case "pytest":
      return "python -m pytest {file}";
    case "vitest":
      return "npx vitest run {file}";
    case "jest":
      return "npx jest {file}";
    default:
      return script !== null ? `npm test (${script})` : null;
  }
}

/** The owning package and capabilities of a target file, as a proposal records them. */
export function proposalTarget(file: string, view: PackageView, summary: RepositorySummary | null = null): ProposalTarget {
  const pkg = owningPackage(file, view);
  return { packageRoot: pkg.root, manifest: pkg.manifest, ...testCapabilities(pkg, summary, languageOf(file)) };
}

// ---- adapting a proposal to the package's own tests ----------------------------------------------------------------------

const RELATIVE_SPECIFIER = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(["'])(\.{1,2}\/[^"'\n]*)\2/g;

/** Every relative import of a module written for `from` rebased to resolve to the same file from `to` (folders, workspace-relative). */
export function rebaseImports(content: string, from: string, to: string): string {
  return content.replace(RELATIVE_SPECIFIER, (whole, lead: string, quote: string, spec: string) => {
    const target = path.posix.normalize(path.posix.join(from, spec));
    if (target === ".." || target.startsWith("../")) return whole;
    let moved = path.posix.relative(to === "" ? "." : to, target);
    if (!moved.startsWith(".")) moved = `./${moved}`;
    if (spec.endsWith("/") && !moved.endsWith("/")) moved += "/";
    return `${lead}${quote}${moved}${quote}`;
  });
}

/** The node:test functions a Vitest or Jest test has under another name. */
const RUNNER_NAMES: Readonly<Record<string, string>> = { test: "test", it: "it", describe: "describe", suite: "describe", before: "beforeAll", after: "afterAll", beforeEach: "beforeEach", afterEach: "afterEach" };
/** node:test features with no counterpart the adaptation can write: the source is not adapted. */
const NODE_ONLY = /\b(?:t|context|ctx)\.(?:test|mock|plan|diagnostic|todo|skip|runOnly|signal|assert|snapshot|after|before|beforeEach|afterEach)\b/;
const NODE_TEST_IMPORT = /^[ \t]*import\s+([^;'"]*?)\s+from\s*["']node:test["'];?[ \t]*$/gm;
const ASSERTION_LINE = /\bassert\b|\bexpect\s*\(/;

/** The lines of a source that assert, in order (what a changed assertion is measured on). */
const assertionLines = (content: string): string[] => content.split("\n").filter((l) => ASSERTION_LINE.test(l) && !/^\s*import\b/.test(l)).map((l) => l.trim());

export type NativeAdaptation = { file: string; content: string; changedAssertion: boolean } | { unsupported: string };

/**
 * A proposal among the package's own tests: where it goes and what it holds. node:test and pytest keep their body (the
 * relative imports of a node:test test rebased from .jgates/regressions/ to the new place). Vitest and Jest follow the
 * package's example: the node:test imports become the framework's own, node:assert stays, the name takes the example's
 * suffix. `changedAssertion` says an assertion line differs from the proposal's: its earlier evidence no longer applies.
 */
export function adaptForNative(proposal: Pick<TestProposal, "file" | "content" | "runner">, capabilities: TestCapabilities): NativeAdaptation {
  if (!capabilities.capabilities.nativeSource || capabilities.location === null) return { unsupported: capabilities.reasons.nativeSource ?? capabilities.unsupported ?? "no native destination" };
  const location = capabilities.location;
  const framework = capabilities.framework;
  const proposalFramework = proposal.runner === "pytest" ? "pytest" : "node:test";
  if (framework === proposalFramework) {
    const content = proposal.runner === "pytest" ? proposal.content : rebaseImports(proposal.content, REGRESSIONS_DIR, location);
    return { file: join(location, proposal.file), content, changedAssertion: assertionLines(content).join("\n") !== assertionLines(proposal.content).join("\n") };
  }
  if ((framework !== "vitest" && framework !== "jest") || proposalFramework !== "node:test") {
    return { unsupported: `a ${proposalFramework} proposal is not adapted to ${frameworkRecipe(framework)?.name ?? "this package"}: a proposal never changes its runner silently` };
  }
  const example = capabilities.example;
  if (!example) return { unsupported: capabilities.reasons.nativeSource ?? "no example test to follow" };
  if (framework === "jest" && !example.esm) return { unsupported: "the package's Jest tests are CommonJS and the proposal is an ES module; it is not adapted" };
  if (NODE_ONLY.test(proposal.content)) return { unsupported: "the proposal uses node:test features (the test context's subtests, mocks or plan) that have no counterpart the adaptation writes" };
  const imported: Array<{ local: string; name: string }> = [];
  let refused: string | null = null;
  const withoutRunner = proposal.content.replace(NODE_TEST_IMPORT, (_whole, clause: string) => {
    for (const part of splitClause(clause)) {
      if (part.namespace) refused = "a namespace import of node:test is not adapted";
      const name = part.default ? "test" : part.name;
      const mapped = RUNNER_NAMES[name];
      if (!mapped) refused = `node:test's ${name} has no counterpart in ${frameworkRecipe(framework)?.name}`;
      else imported.push({ local: part.local, name: mapped });
    }
    return "\u0000RUNNER\u0000";
  });
  if (refused) return { unsupported: refused };
  if (imported.length === 0) return { unsupported: "the proposal imports nothing from node:test; there is nothing to adapt" };
  const source = example.imports === "globals" ? null : example.imports;
  const header = source
    ? `import { ${imported.map((i) => (i.local === i.name ? i.name : `${i.name} as ${i.local}`)).join(", ")} } from ${JSON.stringify(source)};`
    : imported.filter((i) => i.local !== i.name).map((i) => `const ${i.local} = ${i.name};`).join("\n");
  let placed = false;
  const swapped = withoutRunner.replace(/\u0000RUNNER\u0000\n?/g, () => {
    if (placed) return "";
    placed = true;
    return header === "" ? "" : `${header}\n`;
  });
  const content = rebaseImports(swapped, REGRESSIONS_DIR, location);
  const stem = proposal.file.replace(/\.test\.mjs$/, "");
  return { file: join(location, `${stem}${example.suffix}`), content, changedAssertion: assertionLines(content).join("\n") !== assertionLines(proposal.content).join("\n") };
}

/** The parts of an import clause: `test`, `{ describe, it as check }`, `* as nt`. */
function splitClause(clause: string): Array<{ local: string; name: string; default: boolean; namespace: boolean }> {
  const out: Array<{ local: string; name: string; default: boolean; namespace: boolean }> = [];
  const braces = /\{([^}]*)\}/.exec(clause);
  const rest = clause.replace(/\{[^}]*\}/, "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const r of rest) {
    const ns = /^\*\s+as\s+(\w+)$/.exec(r);
    if (ns) out.push({ local: ns[1] as string, name: "*", default: false, namespace: true });
    else out.push({ local: r, name: "default", default: true, namespace: false });
  }
  for (const item of (braces?.[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const m = /^(\w+)(?:\s+as\s+(\w+))?$/.exec(item);
    if (m) out.push({ local: (m[2] ?? m[1]) as string, name: m[1] as string, default: false, namespace: false });
  }
  return out;
}

/** The workspace-relative path of a native file from its package root (what a native command takes). */
export const fromPackageRoot = (file: string, root: string): string => (root === "" ? file : path.posix.relative(root, file));
