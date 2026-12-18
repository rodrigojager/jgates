// The sources of a repository summary (repository-summary.ts): which files of a repository say what a contribution is
// expected to follow, found in the file views of the two ends of the change (semantic-scope/views.ts) and read with
// bounds. Nothing here runs, fetches or writes anything: a file is only listed and read as text.
//
// The families, in this order (the order of the summary):
//   agents              AGENTS.md of the folder of every changed path, then of each parent folder up to the root
//                       (the nearest one first: it governs the folders under it)
//   contributing        CONTRIBUTING* at the root, in .github/ and docs/, and in the folder of the owning package
//   coding-standards    CODING-STANDARDS* at the same places
//   format-lint         formatter and lint configurations of the root and of the owning package
//   manifest            the owning package manifest (its test scripts, its engines) and the root one
//   ci                  CI workflow files
//   versions            version and compatibility files
//   reviewer-bots       configurations and instructions of automated reviewers
//   pr-templates        pull request templates
// The owning package of a changed path is the nearest folder above it with a package manifest: a neighbouring package
// is never a source of a change that does not touch it.
import type { FileView } from "../semantic-scope/views.js";

export type SourceFamily = "agents" | "contributing" | "coding-standards" | "format-lint" | "manifest" | "ci" | "versions" | "reviewer-bots" | "pr-templates";

export const SOURCE_FAMILIES: readonly SourceFamily[] = ["agents", "contributing", "coding-standards", "format-lint", "manifest", "ci", "versions", "reviewer-bots", "pr-templates"];

/** The file of the summary under a run's evidence/ folder (here: the evidence section reads it and bundles nothing else). */
export const REPOSITORY_SUMMARY_FILE = "contributor/repository-summary.json";

/** The bounds of one source: what is read of it at most. */
export const SOURCE_MAX_BYTES = 64 * 1024;
export const SOURCE_MAX_LINES = 400;
/** The bounds of a whole summary: the sources and the bytes read of all of them. */
export const SUMMARY_MAX_SOURCES = 50;
export const SUMMARY_MAX_BYTES = 256 * 1024;

export interface SourceCandidate {
  path: string;
  family: SourceFamily;
  /** The folder the source governs ("" for the root): the changed paths under it are the ones it applies to. */
  governs: string;
}

/** The package manifests that make a folder a package. */
const MANIFESTS = ["package.json", "pyproject.toml", "Cargo.toml", "go.mod"];

const FORMAT_LINT = [
  /^\.editorconfig$/,
  /^\.prettierrc(\.(json|ya?ml|toml|js|cjs|mjs))?$/,
  /^prettier\.config\.(js|cjs|mjs|ts)$/,
  /^\.eslintrc(\.(json|ya?ml|js|cjs))?$/,
  /^eslint\.config\.(js|cjs|mjs|ts)$/,
  /^biome\.jsonc?$/,
  /^\.?rustfmt\.toml$/,
  /^clippy\.toml$/,
  /^\.clang-format$/,
  /^\.?ruff\.toml$/,
  /^\.flake8$/,
  /^\.golangci\.ya?ml$/,
  /^\.markdownlint(\.(json|jsonc|ya?ml))?$/,
  /^\.stylelintrc(\.(json|ya?ml))?$/,
];
const VERSIONS = [/^\.nvmrc$/, /^\.node-version$/, /^\.python-version$/, /^\.tool-versions$/, /^rust-toolchain(\.toml)?$/, /^\.ruby-version$/, /^\.java-version$/, /^COMPATIBILITY(\.[a-z]+)?$/i, /^SUPPORTED[-_]VERSIONS(\.[a-z]+)?$/i];
const REVIEWER_BOTS = ["CODEOWNERS", ".github/CODEOWNERS", "docs/CODEOWNERS", ".coderabbit.yaml", ".coderabbit.yml", ".github/copilot-instructions.md", ".gemini/config.yaml", ".gemini/styleguide.md", ".sourcery.yaml", ".github/dependabot.yml", ".github/renovate.json", "renovate.json"];
const CI_FILES = [/^\.github\/workflows\/[^/]+\.ya?ml$/, /^\.gitlab-ci\.yml$/, /^azure-pipelines\.yml$/, /^\.circleci\/config\.yml$/, /^\.travis\.yml$/, /^bitbucket-pipelines\.yml$/];
const PR_TEMPLATES = [/^(\.github\/|docs\/)?pull_request_template\.md$/i, /^\.github\/PULL_REQUEST_TEMPLATE\/[^/]+\.md$/i];

const dirOf = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const baseName = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
const join = (dir: string, name: string): string => (dir === "" ? name : `${dir}/${name}`);
/** Whether a path is the folder itself or under it ("" is the root, which holds every path). */
export const under = (p: string, dir: string): boolean => dir === "" || p === dir || p.startsWith(`${dir}/`);

/** The folders from a path's folder up to the root, the nearest first ("" is the root). */
function foldersUp(p: string): string[] {
  const out: string[] = [];
  let dir = dirOf(p);
  for (;;) {
    out.push(dir);
    if (dir === "") return out;
    dir = dirOf(dir);
  }
}

/** The nearest folder above a path with a package manifest in either view; the root when none has one. */
export function owningPackage(p: string, has: (path: string) => boolean): string {
  for (const dir of foldersUp(p)) if (MANIFESTS.some((m) => has(join(dir, m)))) return dir;
  return "";
}

/**
 * The sources of a change, in the order of the families and without duplicates. `files` is every path of both ends
 * (a rule the change adds or removes is still a source); `changed` the changed paths, previous names included.
 */
export function discoverSources(files: readonly string[], changed: readonly string[]): SourceCandidate[] {
  const present = new Set(files);
  const has = (p: string): boolean => present.has(p);
  const out: SourceCandidate[] = [];
  const seen = new Set<string>();
  const add = (path: string, family: SourceFamily, governs: string): void => {
    if (!has(path) || seen.has(path)) return;
    seen.add(path);
    out.push({ path, family, governs });
  };
  const packages = [...new Set(changed.map((p) => owningPackage(p, has)))].sort();
  // The places a guide may sit: the root, its .github/ and docs/ folders, and every owning package.
  const guideDirs = [...new Set(["", ".github", "docs", ...packages])];
  const byDir = new Map<string, string[]>();
  for (const f of files) {
    const dir = dirOf(f);
    const list = byDir.get(dir);
    if (list) list.push(f);
    else byDir.set(dir, [f]);
  }
  const byName = (dir: string, test: (name: string) => boolean): string[] => (byDir.get(dir) ?? []).filter((f) => test(baseName(f))).sort();
  const governsOf = (dir: string): string => (dir === ".github" || dir === "docs" ? "" : dir);

  // agents: the nearest AGENTS.md first, for every changed path.
  const agentDirs = new Map<string, number>();
  for (const p of changed) foldersUp(p).forEach((dir, depth) => agentDirs.set(dir, Math.min(agentDirs.get(dir) ?? Infinity, depth)));
  const byDepth = [...agentDirs.keys()].sort((a, b) => b.split("/").length - a.split("/").length || (a < b ? -1 : 1));
  for (const dir of byDepth) add(join(dir, "AGENTS.md"), "agents", dir);
  for (const dir of guideDirs) for (const f of byName(dir, (n) => /^CONTRIBUTING(\.[a-z]+)*$/i.test(n))) add(f, "contributing", governsOf(dir));
  for (const dir of guideDirs) for (const f of byName(dir, (n) => /^CODING[-_]STANDARDS(\.[a-z]+)*$/i.test(n))) add(f, "coding-standards", governsOf(dir));
  for (const dir of [...new Set(["", ...packages])]) for (const f of byName(dir, (n) => FORMAT_LINT.some((re) => re.test(n)))) add(f, "format-lint", dir);
  // The root manifest's settings (a pyproject's tool tables) are also formatter and lint settings.
  for (const dir of [...new Set([...packages, ""])]) for (const m of MANIFESTS) add(join(dir, m), "manifest", dir);
  for (const f of files.filter((f) => CI_FILES.some((re) => re.test(f))).sort()) add(f, "ci", "");
  for (const dir of [...new Set(["", ...packages])]) for (const f of byName(dir, (n) => VERSIONS.some((re) => re.test(n)))) add(f, "versions", dir);
  for (const f of REVIEWER_BOTS) add(f, "reviewer-bots", "");
  for (const f of files.filter((f) => PR_TEMPLATES.some((re) => re.test(f))).sort()) add(f, "pr-templates", "");
  return out;
}

export type ReadState = "read" | "missing" | "unreadable" | "truncated";

export interface SourceText {
  state: ReadState;
  /** The bounded text (empty unless read or truncated). */
  text: string;
  lines: string[];
  /** The bytes of the file that were read (what counts against the summary's bound). */
  bytes: number;
}

/**
 * Reads one source of a view, bounded: at most SOURCE_MAX_BYTES and SOURCE_MAX_LINES (truncated beyond either). A file
 * the view lists but cannot give is missing; a link, a submodule, a binary or a path the scope does not allow is
 * unreadable. Nothing is decoded beyond UTF-8.
 */
export function readSource(view: FileView, p: string, readable: (path: string) => boolean): SourceText {
  const none = (state: ReadState): SourceText => ({ state, text: "", lines: [], bytes: 0 });
  if (!readable(p) || view.unread.some((u) => u.path === p)) return none("unreadable");
  if (!view.has(p)) return none("missing");
  const buf = view.read(p);
  if (buf === null) return none("missing");
  let cut = buf.length > SOURCE_MAX_BYTES;
  const slice = cut ? buf.subarray(0, SOURCE_MAX_BYTES) : buf;
  if (slice.includes(0)) return none("unreadable");
  let text = slice.toString("utf8").replace(/^﻿/, "");
  // A cut in the middle of a character leaves a replacement mark: drop the partial last line instead.
  if (cut && text.includes("\n")) text = text.slice(0, text.lastIndexOf("\n"));
  let lines = text.split(/\r\n|\n|\r/);
  if (lines.length > 0 && lines[lines.length - 1] === "" && !cut) lines.pop();
  if (lines.length > SOURCE_MAX_LINES) {
    lines = lines.slice(0, SOURCE_MAX_LINES);
    cut = true;
  }
  return { state: cut ? "truncated" : "read", text: lines.join("\n"), lines, bytes: Math.min(buf.length, SOURCE_MAX_BYTES) };
}
