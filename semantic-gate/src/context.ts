import fs from "node:fs";
import path from "node:path";
import { SemanticGateError } from "./errors.js";
import { gitChecked, isWithin, readWorktreeFile, resolveRevision, SourceView, splitNul } from "./git.js";
import { compileIgnore, parseIgnoreFile, type IgnoreRule } from "./ignore.js";
import type {
  CommandRecord, ExcludingRule, FileContext, GitReviewContext, RequestedPathReport, ScopeReport, SemanticGateConfig,
} from "./types.js";

const defaultIgnoreFiles = [".gitignore", ".jgates.ignore", ".semantic-gate.ignore"];
const fixedExclusions = [
  "node_modules/", "dist/", "build/", "coverage/", ".quality/", "vendor/", "__pycache__/", "*.egg-info/",
  "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "Cargo.lock",
];

export async function collectGitReviewContext(cwd: string, config: SemanticGateConfig): Promise<GitReviewContext> {
  const commands: CommandRecord[] = [];
  const warnings: string[] = [];
  const root = await gitChecked(cwd, ["rev-parse", "--show-toplevel"], "find Git repository root", commands);
  const repoRoot = fs.realpathSync(root.replace(/\r?\n$/, ""));
  const revision = await resolveRevision(repoRoot, config, commands);
  const git = (args: string[], purpose: string) => gitChecked(
    repoRoot, args, purpose, commands, revision ? { attributeSource: revision.headSha } : {},
  );
  const view = new SourceView(repoRoot, commands, revision?.headSha);
  const range = revision ? revision.baseSha + "..." + revision.headSha : undefined;
  let listed = await view.listFiles(config.scope, config.includeUntracked);
  const ignorePlan = await loadIgnorePlan(repoRoot, view, config, warnings);
  const requestedPaths = config.paths.map((requested) => {
    const absolute = resolveRequestedPath(repoRoot, requested);
    const relative = isWithin(repoRoot, absolute) ? path.relative(repoRoot, absolute).split(path.sep).join("/") : undefined;
    return { requested, absolute, relative };
  });
  const pathspecs = requestedPaths.flatMap(({ relative }) => relative === undefined ? [] : [relative || "."]);

  let diffStat = config.scope === "full" ? "(full project scan; diff not applicable)" : "(path scan; diff not applicable)";
  let stagedDiffStat = "";
  let rangeDiffStat: string | undefined;
  let statusShort: string;
  if (range) {
    diffStat = "";
    rangeDiffStat = (await git(diffArgs("--stat", range), "summarize comparison range")).trim();
    // A deletion or submodule update still has a diff even when the head has no file content to read.
    listed = splitNul(await git(diffArgs("--name-only", "-z", range), "list changed files in comparison range"));
    statusShort = (await git(diffArgs("--name-status", range), "identify changes in comparison range")).trim();
  } else {
    statusShort = (await git(
      ["--literal-pathspecs", "status", "--short", ...(config.includeUntracked ? [] : ["--untracked-files=no"]), "--", ...pathspecs],
      "identify changed files",
    )).trim();
    if (config.scope === "changed") {
      diffStat = (await git(diffArgs("--stat"), "summarize unstaged changes")).trim();
      stagedDiffStat = (await git(diffArgs("--cached", "--stat"), "summarize staged changes")).trim();
      listed.push(...splitNul(await git(diffArgs("--name-only", "-z"), "list unstaged changed files")));
      listed.push(...splitNul(await git(diffArgs("--cached", "--name-only", "-z"), "list staged changed files")));
    }
  }

  const matchesRequest = (file: string) => !requestedPaths.length || requestedPaths.some(({ relative }) => covers(relative, file));
  const matcher = compileIgnore(ignorePlan.rules);
  const reportHidden = config.scope === "paths" || (config.scope === "full" && !listed.length);
  const hidden = view.kind === "worktree" && config.includeUntracked && (reportHidden || config.includes.length)
    ? (await view.listIgnoredUntracked(pathspecs)).filter(matchesRequest)
    : [];
  const restored = hidden.filter((file) => matcher.decide(file).rule?.source === "--include");
  const gitExcluded = reportHidden ? hidden.filter((file) => {
    const { ignored, rule } = matcher.decide(file);
    return !ignored && rule?.source !== "--include";
  }) : [];
  const gitRules = await view.ignoredRules(gitExcluded);
  const candidates = [...new Set([
    ...listed, ...(reportHidden ? hidden : restored),
  ])].filter(matchesRequest).sort();

  const excluded = new Map<string, ExcludingRule>();
  const selected = candidates.filter((file) => {
    const decision = matcher.decide(file);
    const rule = decision.ignored ? decision.rule : gitRules.get(file);
    if (!rule) return true;
    excluded.set(file, rule);
    warnings.push("Skipped path: " + file + " (" + describeRule(rule) + ")");
    return false;
  });
  const requested = requestedPaths.map(({ requested, relative, absolute }): RequestedPathReport => {
    const matches = candidates.filter((file) => covers(relative, file));
    const count = matches.filter((file) => !excluded.has(file)).length;
    const present = relative !== undefined && (view.kind === "worktree" ? fs.existsSync(absolute) : matches.length > 0);
    const state = config.scope === "paths" && !present ? "missing"
      : count ? "selected" : matches.length ? "fully-excluded" : present ? "empty" : "missing";
    const excludedBy = state === "fully-excluded" ? excluded.get(matches[0]!) : undefined;
    return { path: requested, state, listed: matches.length, selected: count, ...(excludedBy ? { excludedBy } : {}) };
  });
  const scopeReport: ScopeReport = {
    view: view.kind, ...(revision ? { revision } : {}), requested, listedCount: candidates.length,
    excludedCount: excluded.size,
    omitted: [...excluded].slice(0, 200).map(([file, rule]) => ({ path: file, ...rule })),
  };

  if (config.scope === "paths" && requested.some(({ state }) => state === "missing")) {
    throw new SemanticGateError("Missing requested path: " + requested.filter(({ state }) => state === "missing")
      .map((entry) => JSON.stringify(entry.path)).join(", ") + ".", "context", { scopeReport });
  }
  if (!selected.length) {
    if (config.scope !== "changed") {
      const reason = excluded.size ? "all files were excluded (" + describeRule(excluded.values().next().value!) + ")"
        : "the scope is empty (no files)";
      const targets = config.paths.length ? " for " + config.paths.map((file) => JSON.stringify(file)).join(", ") : "";
      throw new SemanticGateError("Cannot review " + config.scope + " scope" + targets + ": " + reason + ".", "context", { scopeReport });
    }
    scopeReport.emptyReason = excluded.size ? "fully-excluded" : "unchanged";
  }

  const changedFiles: FileContext[] = [];
  for (const relativeFile of selected) {
    const file: FileContext = { path: relativeFile, changeKinds: [] };
    if (config.scope === "changed") {
      await attachDiffs(file, config, range, git, warnings);
    } else {
      file.changeKinds.push(config.scope === "full" ? "full-scan" : "path-scan");
    }
    await attachFileContent(view, config, warnings, file);
    if (!file.changeKinds.length) file.changeKinds.push("untracked");
    changedFiles.push(file);
  }

  return {
    repoRoot, scope: config.scope, paths: config.paths, excludes: config.excludes, includes: config.includes,
    ignoreFiles: ignorePlan.files, statusShort, diffStat, stagedDiffStat,
    ...(rangeDiffStat === undefined ? {} : { rangeDiffStat }),
    commandsExecuted: commands, changedFiles, warnings, scopeReport, ...(revision ? { revision } : {}),
  };
}

function covers(target: string | undefined, file: string): boolean {
  return target !== undefined && (target === "" || file === target || file.startsWith(target + "/"));
}

function describeRule(rule: ExcludingRule): string {
  return "ignored by " + rule.source + ": " + rule.pattern;
}

function diffArgs(...args: string[]): string[] {
  return ["--literal-pathspecs", "diff", "--no-color", "--no-ext-diff", "--no-textconv", ...args];
}

async function attachDiffs(
  file: FileContext, config: SemanticGateConfig, range: string | undefined,
  git: (args: string[], purpose: string) => Promise<string>, warnings: string[],
): Promise<void> {
  const relativeFile = file.path;
  if (range) {
    const diff = await git(diffArgs(range, "--", relativeFile), "read diff for " + relativeFile);
    file.diff = limitText(diff, config.maxDiffChars, "diff for " + relativeFile, warnings, file);
    file.changeKinds.push("range");
    return;
  }
  const unstaged = await git(diffArgs("--", relativeFile), "read unstaged diff for " + relativeFile);
  const staged = await git(diffArgs("--cached", "--", relativeFile), "read staged diff for " + relativeFile);
  if (unstaged.trim()) {
    file.diff = limitText(unstaged, config.maxDiffChars, "unstaged diff for " + relativeFile, warnings, file);
    file.changeKinds.push("unstaged");
  }
  if (staged.trim()) {
    file.stagedDiff = limitText(staged, config.maxDiffChars, "staged diff for " + relativeFile, warnings, file);
    file.changeKinds.push("staged");
  }
}

async function attachFileContent(
  view: SourceView, config: SemanticGateConfig, warnings: string[], file: FileContext,
): Promise<void> {
  const source = await view.read(file.path, config.maxFileBytes);
  if (source.kind === "missing") {
    file.skippedReason = "file deleted or unavailable in " + (view.kind === "revision" ? "head revision" : "working tree");
    file.changeKinds.push("deleted");
    return;
  }
  if (source.kind === "non-regular") {
    file.skippedReason = "not a regular file";
    return;
  }
  if (source.kind === "text" && source.text.includes("\0")) {
    file.skippedReason = "binary file";
    warnings.push("Skipped binary file content: " + file.path);
    return;
  }
  if (source.kind === "text" && source.text.length <= config.maxFileChars) {
    file.content = source.text;
    return;
  }
  const [name, size, value] = source.kind === "too-large"
    ? ["maxFileBytes", source.size, config.maxFileBytes]
    : ["maxFileChars", source.text.length, config.maxFileChars];
  file.skippedReason = "file exceeds " + name + " (" + size + " > " + value + ")";
  file.truncated = true;
  warnings.push("Skipped full content for " + file.path + ": " + file.skippedReason);
}

// A requested path such as "/src" historically meant the repository's "src". An absolute path inside the
// repository still resolves as written; a leading slash pointing outside it is read as repository-relative.
function resolveRequestedPath(repoRoot: string, requested: string): string {
  const absolute = path.resolve(repoRoot, requested);
  if (isWithin(repoRoot, absolute) || !/^[\\/]/.test(requested)) return absolute;
  return path.resolve(repoRoot, requested.replace(/^[\\/]+/, ""));
}

function limitText(text: string, limit: number, label: string, warnings: string[], file: FileContext): string {
  if (text.length <= limit) return text;
  file.truncated = true;
  warnings.push("Truncated " + label + ": " + text.length + " chars > " + limit + ".");
  return text.slice(0, limit) + "\n[semantic-gate truncated " + label + "; original chars=" + text.length + "]";
}

async function loadIgnorePlan(
  repoRoot: string, view: SourceView, config: SemanticGateConfig, warnings: string[],
): Promise<{ files: string[]; rules: IgnoreRule[] }> {
  const files: string[] = [];
  const rules = fixedExclusions.map((pattern) => ({ pattern, include: false, source: "fixed exclusions" }));
  const custom = new Set(config.ignoreFiles.map((file) => path.resolve(repoRoot, file)));
  const candidates = new Set([...defaultIgnoreFiles.map((file) => path.resolve(repoRoot, file)), ...custom]);
  for (const absolute of candidates) {
    const within = isWithin(repoRoot, absolute);
    const label = within ? path.relative(repoRoot, absolute).split(path.sep).join("/") : absolute;
    let source = within ? await view.read(label, config.maxFileBytes) : { kind: "missing" } as const;
    if (source.kind === "missing" && custom.has(absolute) && (!within || view.kind === "revision")) {
      source = readWorktreeFile(absolute, undefined, config.maxFileBytes);
      if (source.kind === "text") {
        warnings.push("Read explicit ignore file from the working tree: " + label);
      }
    }
    if (source.kind === "missing") continue;
    if (source.kind !== "text" || source.text.includes("\0")) {
      throw new SemanticGateError("Cannot read ignore rules from " + label + ".", "context");
    }
    files.push(label);
    rules.push(...parseIgnoreFile(source.text, label));
  }
  rules.push(...config.excludes.map((pattern) => ({ pattern, include: false, source: "--exclude" })));
  rules.push(...config.includes.map((pattern) => ({ pattern, include: true, source: "--include" })));
  return { files, rules };
}
