#!/usr/bin/env node
"use strict";

const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  LARGE_OUTPUT_LIMIT, assertGitCommandSucceeded, commandLine, createRevisionView,
  gitChecked, parseNumstatZ, pinRange, quoteForDisplay, recordCommand, runCapturedLarge, scopeError, splitNul
} = require("./scope/git.js");
const { guardedGitSync } = require("./scope/git-guard.js");
const { compileRules, decide, matchesPattern } = require("./scope/ignore.js");
const { createProjection, signalExitCodes, sweepStaleProjections } = require("./scope/projection.js");
const englishScopeMessages = require("./scope/messages.en.json");
const portugueseScopeMessages = require("./scope/messages.pt-BR.json");

function scopeMessage(parsed, key, values = {}) {
  const env = parsed.gitEnv || process.env;
  const locale = env.LC_ALL || env.LC_MESSAGES || env.LANG || "";
  const catalog = /^pt(?:[-_.]|$)/i.test(locale) ? portugueseScopeMessages : englishScopeMessages;
  return catalog[key].replace(/\{(\w+)\}/g, (_, name) => String(values[name]));
}

const DEFAULT_IMAGE = "jgates/quality-sidecar:latest";
const PACKAGE_ROOT = path.resolve(__dirname, "..");
const DEFAULT_IGNORES = [
  ".git/",
  ".quality/",
  "node_modules/",
  "dist/",
  "build/",
  "coverage/",
  ".turbo/",
  ".vite/",
  "__pycache__/",
  "*.pyc",
  "*.pyo",
  "*.log",
  "*.sqlite",
  "*.sqlite3",
  "*.db"
];
const SUPPORT_FILES = [
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "tsconfig.json",
  "pyproject.toml",
  "requirements.txt",
  "Dockerfile",
  "docker-compose.yml",
  "docker-compose.yaml",
  ".gitignore",
  ".quality-gate-policy.json",
  "README.md"
];
const INPUT_FILE_FLAGS = new Set([
  "--coverage-report",
  "--dependency-graph",
  "--evidence-report",
  "--policy-file",
  "--test-report"
]);
const OPERATIONAL_EXIT_CODE = 3;

function takeValue(raw, index, flag, options = {}) {
  const value = raw[index + 1];
  if (value === undefined || (!options.allowFlagValue && value.startsWith("--"))) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

function normalizeFormatValue(value) {
  return String(value).trim().split(/[\s,]+/).filter(Boolean).join(",");
}

function parseArgs(rawArgs, env = process.env) {
  const raw = [...rawArgs];
  const parsed = {
    target: ".",
    image: env.QUALITY_SIDECAR_IMAGE || DEFAULT_IMAGE,
    pull: false,
    noPull: false,
    startDocker: env.QUALITY_GATE_START_DOCKER !== "0" && env.QUALITY_GATE_NO_START_DOCKER !== "1",
    dockerStartTimeoutMs: Number(env.QUALITY_GATE_DOCKER_START_TIMEOUT_MS || 120000),
    build: env.QUALITY_GATE_AUTO_BUILD !== "0" && env.QUALITY_GATE_NO_BUILD !== "1",
    debugDocker: false,
    help: false,
    version: false,
    scope: env.QUALITY_GATE_SCOPE || "changed",
    scopeOnly: false,
    base: env.QUALITY_GATE_BASE || undefined,
    head: env.QUALITY_GATE_HEAD || undefined,
    paths: [],
    excludes: [],
    includes: [],
    ignoreFiles: [],
    keepScope: env.QUALITY_GATE_KEEP_SCOPE === "1",
    json: false,
    ci: false,
    noInteractive: false,
    output: env.QUALITY_GATE_OUTPUT || ".quality/reports",
    dockerArgs: [],
    containerArgs: []
  };

  if (raw[0] && !raw[0].startsWith("-")) {
    parsed.target = raw.shift();
  }

  for (let i = 0; i < raw.length; i += 1) {
    const arg = raw[i];

    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
      continue;
    }

    if (arg === "--version") {
      parsed.version = true;
      continue;
    }

    if (arg === "--scope") {
      parsed.scope = takeValue(raw, i, arg);
      i += 1;
      continue;
    }

    if (arg === "--scope-only") {
      parsed.scopeOnly = true;
      continue;
    }

    if (arg.startsWith("--scope=")) {
      parsed.scope = arg.slice("--scope=".length);
      continue;
    }

    if (arg === "--base" || arg === "--head") {
      parsed[arg.slice(2)] = takeValue(raw, i, arg);
      i += 1;
      continue;
    }

    if (arg.startsWith("--base=") || arg.startsWith("--head=")) {
      const key = arg.startsWith("--base=") ? "base" : "head";
      parsed[key] = arg.slice(key.length + 3);
      continue;
    }

    if (arg === "--path") {
      parsed.paths.push(takeValue(raw, i, arg));
      i += 1;
      continue;
    }

    if (arg.startsWith("--path=")) {
      parsed.paths.push(arg.slice("--path=".length));
      continue;
    }

    if (arg === "--exclude") {
      parsed.excludes.push(takeValue(raw, i, arg));
      i += 1;
      continue;
    }

    if (arg.startsWith("--exclude=")) {
      parsed.excludes.push(arg.slice("--exclude=".length));
      continue;
    }

    if (arg === "--include") {
      parsed.includes.push(takeValue(raw, i, arg));
      i += 1;
      continue;
    }

    if (arg.startsWith("--include=")) {
      parsed.includes.push(arg.slice("--include=".length));
      continue;
    }

    if (arg === "--ignore-file") {
      parsed.ignoreFiles.push(takeValue(raw, i, arg));
      i += 1;
      continue;
    }

    if (arg.startsWith("--ignore-file=")) {
      parsed.ignoreFiles.push(arg.slice("--ignore-file=".length));
      continue;
    }

    if (arg === "--keep-scope") {
      parsed.keepScope = true;
      continue;
    }

    if (arg === "--ci") {
      parsed.ci = true;
      parsed.noInteractive = true;
      continue;
    }

    if (arg === "--no-interactive") {
      parsed.noInteractive = true;
      continue;
    }

    if (arg === "--json") {
      parsed.json = true;
      continue;
    }

    if (arg === "--image" || arg === "-Image" || arg === "-image") {
      parsed.image = takeValue(raw, i, arg);
      i += 1;
      continue;
    }

    if (arg.startsWith("--image=")) {
      parsed.image = arg.slice("--image=".length);
      continue;
    }

    if (arg === "--pull" || arg === "-Pull" || arg === "-pull") {
      parsed.pull = true;
      continue;
    }

    if (arg === "--no-pull" || arg === "-NoPull" || arg === "-noPull") {
      parsed.noPull = true;
      continue;
    }

    if (arg === "--start-docker") {
      parsed.startDocker = true;
      continue;
    }

    if (arg === "--no-start-docker") {
      parsed.startDocker = false;
      continue;
    }

    if (arg === "--docker-start-timeout-ms") {
      parsed.dockerStartTimeoutMs = Number(takeValue(raw, i, arg));
      i += 1;
      continue;
    }

    if (arg.startsWith("--docker-start-timeout-ms=")) {
      parsed.dockerStartTimeoutMs = Number(arg.slice("--docker-start-timeout-ms=".length));
      continue;
    }

    if (arg === "--build" || arg === "-Build" || arg === "-build") {
      parsed.build = true;
      continue;
    }

    if (arg === "--no-build" || arg === "-NoBuild" || arg === "-noBuild") {
      parsed.build = false;
      continue;
    }

    if (arg === "--debug-docker" || arg === "-DebugDocker" || arg === "-debugDocker") {
      parsed.debugDocker = true;
      continue;
    }

    if (arg === "--docker-arg" || arg === "-DockerArg" || arg === "-dockerArg") {
      parsed.dockerArgs.push(takeValue(raw, i, arg, { allowFlagValue: true }));
      i += 1;
      continue;
    }

    if (arg.startsWith("--docker-arg=")) {
      parsed.dockerArgs.push(arg.slice("--docker-arg=".length));
      continue;
    }

    if (arg === "--format") {
      parsed.containerArgs.push(arg, normalizeFormatValue(takeValue(raw, i, arg)));
      i += 1;
      continue;
    }

    if (arg.startsWith("--format=")) {
      parsed.containerArgs.push(`--format=${normalizeFormatValue(arg.slice("--format=".length))}`);
      continue;
    }

    if (arg === "--output") {
      parsed.output = takeValue(raw, i, arg);
      i += 1;
      continue;
    }

    if (arg.startsWith("--output=")) {
      parsed.output = arg.slice("--output=".length);
      continue;
    }

    parsed.containerArgs.push(arg);
  }

  if (parsed.pull && parsed.noPull) {
    parsed.pull = false;
  }
  if (!["changed", "full", "paths"].includes(parsed.scope)) {
    throw new Error("--scope must be changed, full, or paths");
  }
  if (parsed.scope !== "paths" && parsed.paths.length > 0) {
    throw new Error("--path can only be used with --scope paths");
  }
  if (parsed.scope === "paths" && parsed.paths.length === 0) {
    throw new Error("--scope paths requires at least one --path");
  }
  if (!Number.isFinite(parsed.dockerStartTimeoutMs) || parsed.dockerStartTimeoutMs < 0) {
    throw new Error("--docker-start-timeout-ms must be a non-negative number");
  }
  if (parsed.json && !hasContainerFormat(parsed.containerArgs)) {
    parsed.containerArgs.push("--format", "json");
  }

  Object.defineProperty(parsed, "gitEnv", { value: env, enumerable: false });

  return parsed;
}

function hasContainerFormat(args) {
  return args.some((arg) => arg === "--format" || String(arg).startsWith("--format="));
}

function ensureTarget(target) {
  const targetPath = path.resolve(target);
  if (!fs.existsSync(targetPath)) {
    throw new Error(`Target path does not exist: ${targetPath}`);
  }
  const stat = fs.statSync(targetPath);
  if (!stat.isDirectory()) {
    throw new Error(`Target path must be a directory: ${targetPath}`);
  }
  return targetPath;
}

function buildDockerArgs(parsed, targetPath, reportsPath = path.join(targetPath, ".quality", "reports")) {
  const containerArgs = withoutOutputArgs(parsed.containerArgs);
  return [
    "run",
    "--rm",
    "--user",
    "0",
    "-e",
    `QUALITY_GATE_SCOPE=${parsed.scope}`,
    ...parsed.dockerArgs,
    ...(parsed.noPull ? ["--pull=never"] : []),
    "-v",
    `${targetPath}:/workspace`,
    "-v",
    `${reportsPath}:/workspace/.quality/reports`,
    "-w",
    "/workspace",
    parsed.image,
    "check",
    "/workspace",
    "--output",
    ".quality/reports",
    "--scope-manifest",
    ".quality/reports/quality-scope.json",
    ...containerArgs
  ];
}

function hasSidecarMode(args) {
  return args.some((arg) => arg === "--mode" || String(arg).startsWith("--mode="));
}

function sidecarMode(args) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index]);
    if (arg === "--mode") return args[index + 1] ? String(args[index + 1]) : null;
    if (arg.startsWith("--mode=")) return arg.slice("--mode=".length);
  }
  return null;
}

function buildLocalSidecarArgs(parsed, targetPath, reportsPath) {
  const containerArgs = withoutOutputArgs(parsed.containerArgs);
  const args = [
    "-m",
    "quality_sidecar",
    "check",
    targetPath,
    "--output",
    reportsPath,
    "--scope-manifest",
    path.join(reportsPath, "quality-scope.json"),
    ...containerArgs
  ];
  // Keep the sidecar's normal contract explicit. Reduced modes remain available,
  // but only when the caller consciously requests --mode quick|offline.
  if (!hasSidecarMode(containerArgs)) args.push("--mode", "full");
  return args;
}

function withoutOutputArgs(args) {
  const result = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--output") {
      index += 1;
      continue;
    }
    if (String(arg).startsWith("--output=")) {
      continue;
    }
    result.push(arg);
  }
  return result;
}

function normalizeInputFileArgs(args = [], targetPath) {
  const normalized = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index]);
    if (INPUT_FILE_FLAGS.has(arg)) {
      normalized.push(arg);
      if (index + 1 < args.length) {
        normalized.push(normalizeInputPath(args[++index], targetPath));
      }
      continue;
    }
    const matched = [...INPUT_FILE_FLAGS].find((flag) => arg.startsWith(`${flag}=`));
    if (matched) {
      normalized.push(`${matched}=${normalizeInputPath(arg.slice(matched.length + 1), targetPath)}`);
      continue;
    }
    normalized.push(args[index]);
  }
  return normalized;
}

function normalizeInputPath(value, targetPath) {
  return userScopePath(targetPath, value) || String(value);
}

function inputSupportFiles(args = [], targetPath, view = null, worktreeInputs = new Set()) {
  const policies = new Set();
  const evidence = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const [flag, ...valueParts] = String(args[index]).split("=");
    if (!INPUT_FILE_FLAGS.has(flag)) continue;
    const value = valueParts.length ? valueParts.join("=") : args[++index];
    if (value === undefined) continue;
    const file = userScopePath(targetPath, value);
    if (!file) continue;
    (flag === "--policy-file" ? policies : evidence).add(file);
  }
  if (!policies.size) policies.add(".quality-gate-policy.json");

  const available = new Set();
  for (const file of policies) {
    if (view?.has(file)) available.add(file);
    const content = readScopeText(targetPath, file, view);
    if (content === null) continue;
    available.add(file);
    let policy;
    try {
      policy = JSON.parse(content);
    } catch {
      // The sidecar reports malformed policy as an operational configuration error.
      continue;
    }
    for (const name of ["dependencyGraph", "evidence", "testQuality"]) {
      const reports = policy?.[name]?.reports;
      if (!Array.isArray(reports)) continue;
      for (const value of reports) {
        const report = typeof value === "string" && userScopePath(targetPath, value);
        if (report) evidence.add(report);
      }
    }
  }
  for (const file of evidence) {
    if (view?.has(file)) {
      available.add(file);
    } else if (worktreeFile(targetPath, file)) {
      available.add(file);
      if (view) worktreeInputs.add(file);
    }
  }
  return [...available];
}

function scopedRelativePath(targetPath, value) {
  const resolved = path.resolve(targetPath, value);
  const relative = path.relative(targetPath, resolved).split(path.sep).join("/");
  return relative === ".." || relative.startsWith("../") || path.isAbsolute(relative) ? null : relative;
}

function userScopePath(targetPath, value) {
  return scopedRelativePath(targetPath, String(value).replace(/\\/g, "/"));
}

function worktreeFile(targetPath, file) {
  const stat = fs.statSync(path.join(targetPath, file), { throwIfNoEntry: false });
  return stat?.isFile() ?? false;
}

function readScopeText(targetPath, file, view) {
  if (view) return view.readText(file);
  return worktreeFile(targetPath, file) ? fs.readFileSync(path.join(targetPath, file), "utf8") : null;
}

function pathUnder(file, root) {
  return root === "" || file === root || file.startsWith(root + "/");
}

function unmaterializedError(parsed, context, resolution, files) {
  const notMaterialized = [...new Set(files)].sort();
  return scopeError("SCOPE_INPUT_NOT_MATERIALIZED",
    scopeMessage(parsed, "SCOPE_INPUT_NOT_MATERIALIZED", { files: notMaterialized.join(", ") }),
    { ...context, resolution: { ...resolution, notMaterialized } });
}

function resolveScopedTarget(targetPath, parsed, hooks = {}) {
  const reportsPath = path.resolve(targetPath, parsed.output);
  sweepStaleProjections(targetPath);
  const snapshot = {};
  const scope = resolveScopeFiles(targetPath, parsed, snapshot);
  const realTarget = fs.realpathSync(targetPath);
  const projection = createProjection(targetPath, {
    keep: parsed.keepScope, exit: hooks.exit,
    invalidDirectory: (directory) => scopeMessage(parsed, "SCOPE_PROJECTION_INVALID_DIRECTORY", { path: directory })
  });
  const effectiveTarget = path.join(projection.directory, "workspace");
  const { view, context, worktreeInputs } = snapshot;
  const localInputs = new Set(worktreeInputs);
  try {
    fs.mkdirSync(effectiveTarget);
    for (let offset = 0; offset < scope.files.length; offset += 128) {
      const batch = scope.files.slice(offset, offset + 128);
      const contents = view?.readMany(batch.filter((file) => !localInputs.has(file)));
      for (const file of batch) {
        const destination = path.join(effectiveTarget, file);
        try {
          fs.mkdirSync(path.dirname(destination), { recursive: true });
          if (view && !localInputs.has(file)) {
            const mode = view.entries.get(file).mode === "100755" ? 0o755 : 0o644;
            fs.writeFileSync(destination, contents.get(file), { mode, flag: "wx" });
          } else {
            const source = fs.realpathSync(path.join(targetPath, file));
            if (!scopedRelativePath(realTarget, source)) {
              throw new Error();
            }
            fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
          }
        } catch {
          throw unmaterializedError(parsed, context, scope.resolution, [file]);
        }
      }
    }
    if (parsed.keepScope) {
      scope.resolution.projection = { kept: true, path: projection.directory };
      console.error(scopeMessage(parsed, "SCOPE_PROJECTION_KEPT", { path: projection.directory }));
    }
    return { effectiveTarget, reportsPath, scope, dispose: projection.dispose };
  } catch (error) {
    projection.dispose({ force: true });
    throw error;
  }
}

function worktreeFiles(targetPath, root, includeDependencies = false) {
  return walkFiles(path.join(targetPath, root), includeDependencies)
    .map((file) => path.relative(targetPath, file).split(path.sep).join("/"));
}

function collectIncludedFiles(targetPath, ignorePlan, roots) {
  if (!ignorePlan.rules.some((rule) => rule.include)) return [];
  const candidates = roots.flatMap((root) => worktreeFiles(targetPath, root, true));
  return candidates.filter((file) => decide(file, ignorePlan.rules).rule?.include);
}

function collectIncludedIgnoredUntracked(targetPath, ignorePlan, context) {
  if (!ignorePlan.rules.some((rule) => rule.include)) return [];
  const args = ["ls-files", "-z", "--others", "--ignored", "--exclude-standard"];
  return splitNul(gitChecked(targetPath, args, "gitListIgnored", context))
    .filter((file) => decide(file, ignorePlan.rules).rule?.include);
}

function collectGitIgnored(targetPath, root, context) {
  const args = ["--literal-pathspecs", "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ...(root ? [root] : [])];
  const files = splitNul(gitChecked(targetPath, args, "gitListIgnored", context));
  if (!files.length) return new Map();
  // check-ignore rejects literal pathspec magic. Prefix each path to keep a leading colon literal.
  const output = gitChecked(targetPath, ["check-ignore", "-z", "--stdin", "-v"], "gitIgnoreRules", context, {
    input: files.map((file) => `./${file}\0`).join("")
  }).split("\0");
  const rules = new Map();
  for (let index = 0; index + 3 < output.length; index += 4) {
    const [source, , pattern, file] = output.slice(index, index + 4);
    rules.set(file.slice(2), { source, pattern });
  }
  return rules;
}

function resolveScopeFiles(targetPath, parsed, snapshot = {}) {
  const range = resolveGitRange(parsed);
  const commands = [];
  const context = {
    scope: parsed.scope, base: range.base || null, head: range.head || null, commands,
    message: (key, values) => scopeMessage(parsed, key, values)
  };
  const pinned = range.base || range.head ? pinRange(targetPath, range, context) : null;
  const view = createRevisionView(targetPath, pinned, context);
  const ignorePlan = loadIgnorePlan(targetPath, parsed, view, context);
  const requestedPaths = (parsed.paths || []).map((value) => ({ value, root: userScopePath(targetPath, value) }));
  const roots = requestedPaths.length ? requestedPaths.map(({ root }) => root).filter((root) => root !== null) : [""];
  const gitIgnored = new Map();
  let files = [];

  if (parsed.scope === "changed") {
    const specs = pinned
      ? [["diff", "--relative", "--name-only", "-z", pinned.mergeBase, pinned.headSha, "--"]]
      : [["diff", "--relative", "--name-only", "-z"], ["diff", "--relative", "--cached", "--name-only", "-z"],
        ["ls-files", "-z", "--others", "--exclude-standard"]];
    files = specs.flatMap((args) => splitNul(gitChecked(targetPath, args, "gitResolveChanged", context)));
  } else if (view) {
    files = [...view.entries.keys()].filter((file) => roots.some((root) => pathUnder(file, root)));
  } else {
    for (const root of roots) {
      const args = ["--literal-pathspecs", "ls-files", "-z", "-co", "--exclude-standard", "--", ...(root ? [root] : [])];
      const result = runCapturedLarge("git", args, targetPath);
      commands.push(recordCommand("git", args, result));
      if (result.error && result.error.code !== "ENOENT") assertGitCommandSucceeded(result, args, "gitResolveLocal", context);
      if (result.status !== 0) {
        files.push(...worktreeFiles(targetPath, root));
        continue;
      }
      const listed = splitNul(result.stdout);
      files.push(...listed);
      if (parsed.scope === "paths" || !listed.some((file) => !isIgnored(file, ignorePlan) && worktreeFile(targetPath, file))) {
        for (const [file, rule] of collectGitIgnored(targetPath, root, context)) gitIgnored.set(file, rule);
      }
      if (root && !listed.length && isIgnored(root + "/", ignorePlan)) {
        files.push(...worktreeFiles(targetPath, root, true));
      }
    }
    files.push(...gitIgnored.keys());
  }
  if (parsed.scope === "changed") {
    // A changed scope reviews only what changed. An explicit inclusion can restore a changed file that a rule
    // excluded, or an untracked file Git ignores (such as a lockfile), but never adds an unchanged file.
    if (!pinned) files.push(...collectIncludedIgnoredUntracked(targetPath, ignorePlan, context));
  } else if (!view) {
    files.push(...collectIncludedFiles(targetPath, ignorePlan, roots));
  }

  const listed = [...new Set(files)].filter((file) => roots.some((root) => pathUnder(file, root)))
    .filter((file) => view || parsed.scope === "changed" || worktreeFile(targetPath, file));
  const omittedByFile = new Map();
  const selected = listed.filter((file) => {
    const choice = decide(file, ignorePlan.rules);
    const source = choice.rule?.source;
    const gitRule = !source || source === "defaults" || source === ".gitignore" ? gitIgnored.get(file) : null;
    const rule = choice.rule?.hard ? choice.rule : gitRule || (choice.ignored ? choice.rule : null);
    if (rule) omittedByFile.set(file, { path: file, source: rule.source, pattern: rule.pattern });
    return !rule;
  });
  const omitted = [...omittedByFile.values()].slice(0, 200);
  const requested = requestedPaths.map(({ value, root }) => {
    const targetFiles = root === null ? [] : listed.filter((file) => pathUnder(file, root));
    const included = targetFiles.filter((file) => !omittedByFile.has(file)).length;
    const exists = root !== null && (view
      ? root === "" || [...view.entries.keys()].some((file) => pathUnder(file, root))
      : fs.existsSync(path.join(targetPath, root)));
    const state = !exists ? "missing" : included ? "selected" : targetFiles.length ? "fully-excluded" : "empty";
    const omittedFile = targetFiles.find((file) => omittedByFile.has(file));
    return { path: value, state, listed: targetFiles.length, selected: included, excludedBy: omittedByFile.get(omittedFile) ?? null };
  });
  const missing = requested.find((entry) => entry.state === "missing");
  const emptyReason = missing ? "missing" : selected.length ? null : omitted.length ? "fully-excluded" :
    parsed.scope === "changed" ? "unchanged" : "empty";
  const resolution = {
    status: "available", requested, emptyReason, omitted,
    ...(pinned ? { baseSha: pinned.baseSha, headSha: pinned.headSha, notMaterialized: [], worktreeInputs: [] } : {})
  };
  const errorContext = { ...context, resolution, ignoredCount: omittedByFile.size, ignoreFiles: ignorePlan.files,
    ...(pinned ? { sourceCommit: pinned.headSha, mergeBase: pinned.mergeBase } : {}) };
  if (missing) {
    throw scopeError("SCOPE_TARGET_MISSING", scopeMessage(parsed, "SCOPE_TARGET_MISSING", missing), errorContext);
  }
  if (!selected.length && parsed.scope !== "changed") {
    const values = { path: requested.map((entry) => entry.path).join(", ") || targetPath };
    const code = omitted.length ? "SCOPE_TARGET_EXCLUDED" : "SCOPE_TARGET_EMPTY";
    throw scopeError(code, scopeMessage(parsed, code, { ...values, source: omitted[0]?.source, pattern: omitted[0]?.pattern }), errorContext);
  }

  const materializable = (file) => view ? view.isBlob(file) : worktreeFile(targetPath, file);
  const analyzed = selected.filter(materializable);
  const standard = parsed.scope === "full" || (parsed.scope === "changed" && selected.length)
    ? SUPPORT_FILES : parsed.scope === "paths" ? [".quality-gate-policy.json"] : [];
  const ignoreSupport = view && (selected.length || parsed.scope !== "changed") ? ignorePlan.files : [];
  const worktreeInputs = new Set();
  const explicit = inputSupportFiles(parsed.containerArgs, targetPath, view, worktreeInputs);
  const standardSupport = standard.filter((file) =>
    (view ? view.has(file) : worktreeFile(targetPath, file)) && !isIgnored(file, ignorePlan));
  const discoveredSupport = [...standardSupport, ...ignoreSupport]
    .filter((file) => !decide(file, ignorePlan.rules).rule?.hard);
  // Declared evidence may live under .quality even though source discovery excludes it.
  const explicitSupport = explicit.filter((file) => !matchesPattern(file, ".git"));
  const supportFiles = [...new Set([...discoveredSupport, ...explicitSupport])]
    .filter((file) => !selected.includes(file));
  const notMaterialized = view
    ? [...selected, ...supportFiles].filter((file) => view.has(file) && !view.isBlob(file)) : [];
  const projected = [...new Set([...analyzed, ...supportFiles])].sort();
  // A repository name must resolve to the same relative file on the host and in the sidecar.
  const invalidNames = projected.filter((file) => /[\x00-\x1f]/.test(file) ||
    file.includes("\\") || scopedRelativePath(targetPath, file) !== file ||
    (process.platform === "win32" && file.split("/").some((part) => /[:<>|?*"]|[. ]$|^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part))));
  if (notMaterialized.length || invalidNames.length) {
    throw unmaterializedError(parsed, errorContext, resolution, [...notMaterialized, ...invalidNames]);
  }
  if (view) {
    resolution.notMaterialized = listed.filter((file) => view.has(file) && !view.isBlob(file)).sort();
    resolution.worktreeInputs = [...worktreeInputs].filter((file) => supportFiles.includes(file)).sort();
  }

  const manifest = {
    schemaVersion: 1,
    scope: parsed.scope,
    base: context.base,
    head: context.head,
    ...(pinned ? { sourceCommit: pinned.headSha, mergeBase: pinned.mergeBase } : {}),
    files: projected,
    fileCount: projected.length,
    selectedFiles: selected.sort(),
    selectedFileCount: selected.length,
    analyzedFileCount: analyzed.length,
    supportFiles: supportFiles.sort(),
    ignoredCount: omittedByFile.size,
    ignoreFiles: ignorePlan.files,
    diff: collectDiffMetrics(targetPath, parsed, selected, pinned),
    history: collectHistoryMetrics(targetPath, parsed, selected, pinned),
    resolution,
    commands
  };
  Object.assign(snapshot, { view, context: errorContext, worktreeInputs: resolution.worktreeInputs || [] });
  // The public resolver exposes these diagnostics while the sidecar manifest keeps its strict key set.
  for (const [key, value] of Object.entries({ requested, emptyReason, omitted })) {
    Object.defineProperty(manifest, key, { value });
  }
  return manifest;
}

function validateGitRef(value, flag, scope = "changed") {
  if (value === undefined || value === null) return undefined;
  const validType = typeof value === "string" || typeof value === "number";
  const ref = validType ? String(value) : "";
  if (!validType || !ref || ref !== ref.trim() || ref.startsWith("-") || /[\x00-\x1f\x7f]/.test(ref)) {
    const error = new Error(`${flag} must be a non-empty Git revision without control characters and must not start with '-'.`);
    error.name = "ScopeResolutionError";
    error.code = "INVALID_GIT_REF";
    error.exitCode = OPERATIONAL_EXIT_CODE;
    error.details = { scope, base: null, head: null, commands: [] };
    throw error;
  }
  return ref;
}

function resolveGitRange(parsed = {}) {
  const env = parsed.gitEnv || process.env;
  if (parsed.base !== undefined || parsed.head !== undefined) {
    return {
      base: validateGitRef(parsed.base, "--base", parsed.scope),
      head: validateGitRef(parsed.head === undefined ? "HEAD" : parsed.head, "--head", parsed.scope)
    };
  }
  if (env.GITLAB_CI && env.CI_MERGE_REQUEST_DIFF_BASE_SHA) {
    return {
      base: validateGitRef(env.CI_MERGE_REQUEST_DIFF_BASE_SHA, "CI_MERGE_REQUEST_DIFF_BASE_SHA", parsed.scope),
      head: validateGitRef(env.CI_COMMIT_SHA || "HEAD", "CI_COMMIT_SHA", parsed.scope)
    };
  }
  if (env.GITLAB_CI && env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME) {
    return {
      base: validateGitRef(`origin/${env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME}`, "CI_MERGE_REQUEST_TARGET_BRANCH_NAME", parsed.scope),
      head: validateGitRef(env.CI_COMMIT_SHA || "HEAD", "CI_COMMIT_SHA", parsed.scope)
    };
  }
  if (env.GITHUB_BASE_REF) {
    return {
      base: validateGitRef(`origin/${env.GITHUB_BASE_REF}`, "GITHUB_BASE_REF", parsed.scope),
      head: validateGitRef(env.GITHUB_SHA || "HEAD", "GITHUB_SHA", parsed.scope)
    };
  }
  return {};
}

function mergeNumstat(text, selected, entries) {
  for (const { file, additions, deletions, binary } of parseNumstatZ(text)) {
    if (!selected.has(file)) continue;
    const previous = entries.get(file) || { additions: 0, deletions: 0, binary: false };
    if (binary) {
      previous.binary = true;
    } else {
      previous.additions += additions;
      previous.deletions += deletions;
    }
    entries.set(file, previous);
  }
}

function fileLineCount(filePath) {
  let handle;
  try {
    handle = fs.openSync(filePath, "r");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let lines = 0;
    let total = 0;
    let lastByte = null;
    while (true) {
      const bytesRead = fs.readSync(handle, buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      const chunk = buffer.subarray(0, bytesRead);
      if (total < 2048 && chunk.subarray(0, Math.min(bytesRead, 2048 - total)).includes(0)) return null;
      for (const byte of chunk) if (byte === 10) lines += 1;
      total += bytesRead;
      lastByte = chunk[bytesRead - 1];
    }
    return total ? lines + (lastByte === 10 ? 0 : 1) : 0;
  } catch {
    return null;
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

function patchSize(result) {
  if (result.status === 0 && Buffer.isBuffer(result.stdout)) return result.stdout.length;
  if (result.error?.code === "ENOBUFS") return LARGE_OUTPUT_LIMIT + 1;
  return 0;
}

function collectDiffMetrics(targetPath, parsed, selectedFiles, pinned) {
  const empty = { status: "not-applicable", fileCount: 0, additions: 0, deletions: 0, changedLines: 0, patchBytes: 0, binaryFiles: 0, files: {} };
  if (parsed.scope !== "changed") return empty;
  const range = resolveGitRange(parsed);
  const commands = [];
  const context = {
    scope: parsed.scope, base: range.base || null, head: range.head || null, commands,
    message: (key, values) => scopeMessage(parsed, key, values)
  };
  const revision = pinned === undefined && (range.base || range.head) ? pinRange(targetPath, range, context) : pinned;
  const entries = new Map();
  const selected = new Set(selectedFiles);
  let patchBytes = 0;
  const specs = revision ? [[revision.mergeBase, revision.headSha]] :
    runCaptured("git", ["rev-parse", "--verify", "HEAD"], targetPath).status === 0
      ? [["HEAD"]] : [["--cached"], []];
  for (const spec of specs) {
    const args = ["diff", "--relative", "--numstat", "-z", ...spec, "--"];
    const output = gitChecked(targetPath, args, "gitChangedMetrics", context);
    mergeNumstat(output, selected, entries);
    if (!selectedFiles.length) continue;
    const patchArgs = ["--literal-pathspecs", "diff", "--relative", "--binary", "--no-ext-diff", ...spec, "--", ...selectedFiles];
    const patch = runCapturedLarge("git", patchArgs, targetPath, null);
    commands.push(recordCommand("git", patchArgs, patch));
    assertGitCommandSucceeded(patch, patchArgs, "gitPatchBytes", context, { allowBufferLimit: true });
    patchBytes += patchSize(patch);
  }
  if (!revision && selected.size) {
    const tracked = new Set(splitNul(gitChecked(targetPath, ["ls-files", "-z", "--cached"], "gitUntracked", context)));
    for (const file of selected) {
      if (entries.has(file) || tracked.has(file) || !worktreeFile(targetPath, file)) continue;
      const absolute = path.join(targetPath, file);
      const lines = fileLineCount(absolute);
      entries.set(file, { additions: lines || 0, deletions: 0, binary: lines === null });
      patchBytes += fs.statSync(absolute).size;
    }
  }
  let additions = 0;
  let deletions = 0;
  let binaryFiles = 0;
  for (const entry of entries.values()) {
    additions += entry.additions;
    deletions += entry.deletions;
    if (entry.binary) binaryFiles += 1;
  }
  return {
    status: "available",
    base: context.base,
    head: context.head,
    fileCount: selectedFiles.length,
    additions,
    deletions,
    changedLines: additions + deletions,
    patchBytes,
    binaryFiles,
    files: Object.fromEntries(entries),
    commands
  };
}

function collectHistoryMetrics(targetPath, parsed, selectedFiles, pinned) {
  if (parsed.scope !== "changed") return { status: "not-applicable", commitLimit: 500, files: {} };
  const range = resolveGitRange(parsed);
  const revision = pinned === undefined && (range.base || range.head)
    ? pinRange(targetPath, range, { scope: parsed.scope }) : pinned;
  const fileLimit = 500;
  const historyFiles = [...selectedFiles].sort().slice(0, fileLimit);
  const truncated = selectedFiles.length > historyFiles.length;
  const collected = new Map(historyFiles.map((file) => [file, { commits: new Set(), additions: 0, deletions: 0 }]));
  let successful = 0;
  let attempted = 0;
  for (let offset = 0; offset < historyFiles.length; offset += 50) {
    const batch = historyFiles.slice(offset, offset + 50);
    const args = ["--literal-pathspecs", "log", "--relative", "-z", "--max-count=500",
      "--format=commit:%H", "--numstat", "--no-renames", ...(revision ? [revision.headSha] : []), "--", ...batch];
    const result = runCapturedLarge("git", args, targetPath);
    attempted += 1;
    if (result.status !== 0) continue;
    successful += 1;
    for (const { file, commit, additions, deletions, binary } of parseNumstatZ(result.stdout)) {
      const item = collected.get(file);
      if (!item || binary) continue;
      if (commit) item.commits.add(commit);
      item.additions += additions;
      item.deletions += deletions;
    }
  }
  const files = Object.fromEntries([...collected].map(([file, item]) => [file, {
    commits: item.commits.size, additions: item.additions, deletions: item.deletions, churn: item.additions + item.deletions
  }]));
  const status = !attempted ? "unavailable" : successful === attempted && !truncated ? "available" : successful ? "partial" : "unavailable";
  return { status, commitLimit: 500, fileLimit, truncatedFiles: selectedFiles.length - historyFiles.length, files };
}

function loadIgnorePlan(targetPath, parsed, view, context) {
  const rules = DEFAULT_IGNORES.map((pattern) => ({ pattern, include: false, source: "defaults" }));
  const files = [];
  const candidates = new Map([".gitignore", ".jgates.ignore", ".quality-gate.ignore"].map((file) => [file, null]));
  for (const value of parsed.ignoreFiles || []) {
    candidates.set(userScopePath(targetPath, value), value);
  }
  for (const [file, configured] of candidates) {
    const text = file ? readScopeText(targetPath, file, view) : null;
    if (text === null) {
      if (view?.has(file)) throw unmaterializedError(parsed, context, {}, [file]);
      if (configured !== null) {
        throw scopeError("SCOPE_IGNORE_FILE_MISSING",
          scopeMessage(parsed, "SCOPE_IGNORE_FILE_MISSING", { path: configured }), context);
      }
      continue;
    }
    files.push(file);
    // An editor may save the file with a UTF-8 byte order mark; it must not become part of the first rule.
    for (const rawLine of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
      const line = rawLine.replace(/(?<!\\) +$/, "");
      if (!line || line.startsWith("#")) continue;
      const include = line.startsWith("!");
      rules.push({ pattern: include ? line.slice(1) : line, include, source: file });
    }
  }
  for (const [source, patterns, include] of [["--exclude", parsed.excludes, false], ["--include", parsed.includes, true]]) {
    for (const pattern of patterns || []) {
      rules.push({ pattern, glob: pattern.replace(/\\/g, "/"), include, source });
    }
  }
  return { files, rules: compileRules(rules) };
}

function isIgnored(file, ignorePlan) {
  return decide(file, ignorePlan.rules).ignored;
}

// A git call goes through the guard (scope/git-guard.js) like every other git call of the gate.
function runCaptured(command, args, cwd, env = process.env) {
  const options = { encoding: "utf8", timeout: 30000 };
  if (command === "git") return guardedGitSync(args, cwd, options, env);
  return spawnSync(command, args, { ...options, cwd, env });
}

function walkFiles(root, includeDependencies) {
  if (!fs.existsSync(root)) {
    return [];
  }
  if (fs.statSync(root).isFile()) {
    return [root];
  }
  const files = [];
  const stack = [root];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if ([".git", ".quality"].includes(entry.name) || (!includeDependencies && entry.name === "node_modules")) {
          continue;
        }
        stack.push(full);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
  }
  return files;
}

function isDockerAvailable(env = process.env, runner = spawnSync) {
  const result = runner("docker", ["version", "--format", "{{.Server.Version}}"], {
    encoding: "utf8",
    errors: "replace",
    env,
    timeout: 15000
  });
  const stdout = (result.stdout || "").trim();
  const stderr = (result.stderr || "").trim();
  return !result.error && result.status === 0 && stdout.length > 0 && !/internal server error/i.test(stderr);
}

function sleepSync(ms) {
  if (ms <= 0) {
    return;
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function dockerDesktopCandidates(env = process.env) {
  const candidates = [];
  if (env.DOCKER_DESKTOP_PATH) {
    candidates.push({ command: env.DOCKER_DESKTOP_PATH, args: [] });
  }
  if (process.platform === "win32") {
    const programFiles = env.ProgramFiles || "C:\\Program Files";
    const localAppData = env.LOCALAPPDATA;
    const windowsCandidates = [
      path.join(programFiles, "Docker", "Docker", "Docker Desktop.exe"),
      localAppData ? path.join(localAppData, "Docker", "Docker Desktop.exe") : null
    ].filter(Boolean);
    for (const command of windowsCandidates) {
      if (fs.existsSync(command)) {
        candidates.push({ command, args: [] });
      }
    }
  } else if (process.platform === "darwin") {
    candidates.push({ command: "open", args: ["-a", "Docker"] });
  }
  candidates.push({ command: "docker", args: ["desktop", "start"] });
  return candidates;
}

function startDetachedProcess(command, args, env = process.env) {
  try {
    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env
    });
    child.unref();
    return { status: 0 };
  } catch (error) {
    return { error };
  }
}

function startDockerDaemon(env = process.env, starter = startDetachedProcess) {
  const failures = [];
  for (const candidate of dockerDesktopCandidates(env)) {
    const result = starter(candidate.command, candidate.args, env);
    if (!result.error && (result.status === undefined || result.status === 0)) {
      return {
        started: true,
        command: commandLine(candidate.command, candidate.args),
        failures
      };
    }
    failures.push({
      command: commandLine(candidate.command, candidate.args),
      message: result.error ? result.error.message : `exit ${result.status}`
    });
  }
  return { started: false, command: null, failures };
}

function waitForDocker(env = process.env, runner = spawnSync, timeoutMs = 120000, pollMs = 2000) {
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  do {
    if (isDockerAvailable(env, runner)) {
      return true;
    }
    if (Date.now() >= deadline) {
      break;
    }
    sleepSync(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  } while (Date.now() < deadline);
  return isDockerAvailable(env, runner);
}

function ensureDockerAvailable(parsed, env = process.env, runner = spawnSync, starter = startDetachedProcess) {
  if (isDockerAvailable(env, runner)) {
    return true;
  }
  if (!parsed.startDocker) {
    return false;
  }
  const started = startDockerDaemon(env, starter);
  if (!started.started) {
    console.error("Docker is not available and could not be started automatically.");
    for (const failure of started.failures) {
      console.error(`- ${failure.command}: ${failure.message}`);
    }
    return false;
  }
  console.error(`Docker is not available; started ${started.command} and waiting for the daemon...`);
  if (waitForDocker(env, runner, parsed.dockerStartTimeoutMs)) {
    console.error("Docker daemon is ready.");
    return true;
  }
  console.error(`Docker did not become ready within ${parsed.dockerStartTimeoutMs}ms.`);
  return false;
}

function imageExists(image, env = process.env, runner = spawnSync) {
  const result = runner("docker", ["image", "inspect", image], {
    encoding: "utf8",
    errors: "replace",
    env,
    timeout: 15000
  });
  return !result.error && result.status === 0;
}

function canBuildBundledImage(packageRoot = PACKAGE_ROOT) {
  return fs.existsSync(path.join(packageRoot, "Dockerfile")) &&
    fs.existsSync(path.join(packageRoot, "sidecar")) &&
    fs.existsSync(path.join(packageRoot, "docker", "entrypoint.sh"));
}

function buildBundledImage(image, env = process.env, runner = spawnSync, packageRoot = PACKAGE_ROOT) {
  if (!canBuildBundledImage(packageRoot)) {
    console.error(
      `Docker image ${image} was not found locally and this installation does not include the bundled sidecar build context. ` +
      "Run with --pull, pass --image <existing-image>, or install from the full repository/package."
    );
    return 3;
  }

  console.error(`Docker image ${image} was not found locally. Building the bundled quality-sidecar image...`);
  const result = runner("docker", ["build", "-t", image, packageRoot], {
    stdio: "inherit",
    env
  });
  if (result.error) {
    console.error(`Failed to execute docker build: ${result.error.message}`);
    return 3;
  }
  return result.status ?? 3;
}

// The data folder of JGates, resolved as jgates does (JGATES_HOME, then the folder of the platform).
function jgatesHome(env = process.env) {
  if (env.JGATES_HOME) return path.resolve(env.JGATES_HOME);
  const homedir = env.HOME || env.USERPROFILE || os.homedir();
  if (process.platform === "win32") return path.join(env.LOCALAPPDATA || path.join(homedir, "AppData", "Local"), "jgates");
  if (process.platform === "darwin") return path.join(homedir, "Library", "Application Support", "jgates");
  const state = env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : path.join(homedir, ".local", "state");
  return path.join(state, "jgates");
}

// The interpreter of the Python environment `jgates doctor --fix` creates, or null when it is not there.
function jgatesPythonEnv(env = process.env) {
  const bin = path.join(jgatesHome(env), "tools", "python", process.platform === "win32" ? "Scripts" : "bin");
  for (const name of process.platform === "win32" ? ["python.exe", "python"] : ["python"]) {
    const candidate = path.join(bin, name);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // not there
    }
  }
  return null;
}

// Same order as jgates: JGATES_PYTHON, then PYTHON (the wrapper's own variable), then the JGates environment, then the PATH.
function pythonCommand(env = process.env) {
  if (env.JGATES_PYTHON) {
    return env.JGATES_PYTHON;
  }
  if (env.PYTHON) {
    return env.PYTHON;
  }
  const own = jgatesPythonEnv(env);
  if (own) {
    return own;
  }
  return process.platform === "win32" ? "python" : "python3";
}

// The tools the local sidecar did not find (status "missing" in quality-report.json), by name.
function missingLocalTools(reportsPath) {
  try {
    const report = JSON.parse(fs.readFileSync(path.join(reportsPath, "quality-report.json"), "utf8"));
    return (report.tools || []).filter((tool) => tool && tool.status === "missing").map((tool) => String(tool.name));
  } catch {
    return [];
  }
}

function findOnPath(command, env = process.env) {
  const exts = process.platform === "win32" ? ["", ...(env.PATHEXT || ".EXE;.CMD;.BAT").split(";").filter(Boolean)] : [""];
  for (const dir of (env.PATH || env.Path || "").split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return null;
}

// One answer line from the terminal, read synchronously ("" at the end of the input).
function readLineSync(fd = 0) {
  const bytes = [];
  const one = Buffer.alloc(1);
  for (;;) {
    let n;
    try {
      n = fs.readSync(fd, one, 0, 1, null);
    } catch {
      break;
    }
    if (n === 0 || one[0] === 10) break;
    bytes.push(one[0]);
  }
  return Buffer.from(bytes).toString("utf8").replace(/\r$/, "");
}

// A person can answer: a terminal on stdin, and neither --ci, --no-interactive, CI nor QUALITY_GATE_NO_INTERACTIVE.
function canAsk(parsed, env = process.env) {
  return !parsed.ci && !parsed.noInteractive && !parsed.json && !env.CI && env.QUALITY_GATE_NO_INTERACTIVE !== "1" && process.stdin.isTTY === true;
}

const JGATES_HINT = "Install what is missing with: jgates doctor --fix (or run with Docker available).";

function localSidecarEnv(env = process.env, packageRoot = PACKAGE_ROOT) {
  const sidecarPath = path.join(packageRoot, "sidecar");
  return {
    ...env,
    PYTHONPATH: env.PYTHONPATH ? `${sidecarPath}${path.delimiter}${env.PYTHONPATH}` : sidecarPath
  };
}

function runLocalSidecar(parsed, scopedTarget, reportsPath, env = process.env, runner = spawnSync) {
  const args = buildLocalSidecarArgs(parsed, scopedTarget.effectiveTarget, reportsPath);
  const command = pythonCommand(env);
  const mode = sidecarMode(args) || "full";
  if (parsed.debugDocker) {
    console.log(commandLine(command, args));
  }
  console.error(
    `Docker is not available; running the bundled Quality Gate sidecar locally in ${mode} mode. ` +
    (mode === "full"
      ? "Unavailable required tools will fail the gate."
      : "This reduced mode was explicitly requested by the caller.")
  );
  const result = runner(command, args, {
    stdio: "inherit",
    env: {
      ...localSidecarEnv(env),
      QUALITY_GATE_SCOPE: parsed.scope
    }
  });
  if (result.error) {
    console.error(`Failed to run local quality sidecar: ${result.error.message}`);
    return 3;
  }
  return result.status ?? signalExitCodes[result.signal] ?? 3;
}

function packageVersion() {
  return JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")).version;
}

function helpText(parsed = {}) {
  return `quality-gate

Usage:
  quality-gate
  quality-gate --scope changed
  quality-gate --scope full
  quality-gate --scope paths --path apps/web --path packages/core
  quality-gate . --threshold 90 --format=json,md --output .quality/reports
  quality-gate --version
  quality-gate --help

Information commands (--help, --version) never touch Docker.

Scope flags:
  --scope changed|full|paths     changed is the default.
  --scope-only                   ${scopeMessage(parsed, "SCOPE_ONLY_HELP")}
  --base <ref> / --head <ref>    Explicit Git range; GitLab merge request variables are auto-detected.
  --path <path>                  Add a path for scope=paths; repeatable.
  --exclude <glob>               Exclude files using gitignore-style globs; repeatable.
  --include <glob>               Re-include a previously excluded file; repeatable.
  --ignore-file <path>           Add a custom gitignore-style ignore file; repeatable; supports !path re-inclusion.

  --keep-scope                   ${scopeMessage(parsed, "SCOPE_KEEP_HELP")}

Automation:
  --ci                           Headless CI mode.
  --json                         Request JSON report format.
  --no-interactive               Never prompt.

Docker wrapper flags:
  --image <image>
  --pull / --no-pull
  --start-docker / --no-start-docker
  --docker-start-timeout-ms <ms>
  --build / --no-build
  --docker-arg <arg>
  --debug-docker

Local fallback:
  When Docker is not available, the bundled Python sidecar keeps full mode by default.
  Pass --mode quick|offline explicitly to opt into a reduced-evidence scan.

Language-agnostic policy:
  --policy-file <path>           Budgets, change requirements, and evidence thresholds.
  --max-file-bytes <n>           Override a profile budget; 0 disables that budget.
  --max-file-lines <n>
  --max-changed-files <n>
  --max-changed-lines <n>
  --max-diff-bytes <n>
  --dependency-graph <path>      Normalized dependency graph JSON; repeatable.
  --evidence-report <path>       Normalized quality evidence JSON; repeatable.
  --test-report <path>           JUnit XML evidence; repeatable.

All remaining flags are passed to the sidecar check command.
`;
}

function emptyScopeMessage(parsed, scope) {
  const key = scope.resolution?.emptyReason === "fully-excluded" ? "SCOPE_CHANGED_EXCLUDED" : "SCOPE_CHANGED_UNCHANGED";
  return scopeMessage(parsed, key);
}

function writeEmptyQualityReport(reportsPath, scope, parsed) {
  const message = emptyScopeMessage(parsed, scope);
  fs.mkdirSync(reportsPath, { recursive: true });
  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    target: parsed.target,
    status: "APPROVED",
    exitCode: 0,
    profile: "standard",
    mode: "scoped",
    score: { value: 100, threshold: 0, max: 100 },
    scope,
    scoreAppliesTo: scoreAppliesToForScope(scope.scope),
    summary: {
      counts: { active: 0, allowed: 0, total: 0 },
      reasons: [message],
      toolErrors: []
    },
    stack: {},
    metrics: {
      scope: scope.scope,
      totals: { files: 0, bytes: 0, textFiles: 0, binaryFiles: 0, lines: 0 },
      change: scope.diff || { status: "unavailable", files: 0, additions: 0, deletions: 0, changedLines: 0, patchBytes: 0, binaryFiles: 0 },
      notEvaluated: message
    },
    tools: [],
    findings: []
  };
  fs.writeFileSync(path.join(reportsPath, "quality-report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  fs.writeFileSync(
    path.join(reportsPath, "quality-report.md"),
    `# Quality Gate Report\n\nStatus: APPROVED\nScope: ${scope.scope}\nFiles analyzed: 0\n\n${message}\n`,
    "utf8"
  );
}

function failedScopeManifest(parsed, error) {
  const details = error.details || {};
  return {
    schemaVersion: 1,
    scope: parsed.scope,
    base: details.base ?? null,
    head: details.head ?? null,
    ...(details.sourceCommit ? { sourceCommit: details.sourceCommit, mergeBase: details.mergeBase } : {}),
    files: [],
    fileCount: 0,
    selectedFiles: [],
    selectedFileCount: 0,
    analyzedFileCount: 0,
    supportFiles: [],
    ignoredCount: details.ignoredCount ?? 0,
    ignoreFiles: details.ignoreFiles ?? [],
    diff: {
      status: "error",
      base: details.base ?? null,
      head: details.head ?? null,
      fileCount: 0,
      additions: 0,
      deletions: 0,
      changedLines: 0,
      patchBytes: 0,
      binaryFiles: 0,
      files: {}
    },
    history: { status: "not-evaluated", files: {} },
    resolution: {
      ...details.resolution,
      status: "error",
      code: error.code || "SCOPE_RESOLUTION_FAILED",
      message: error.message,
      exitCode: error.exitCode || OPERATIONAL_EXIT_CODE
    },
    commands: Array.isArray(details.commands) ? details.commands : []
  };
}

function writeOperationalQualityReport(reportsPath, scope, parsed, error) {
  fs.mkdirSync(reportsPath, { recursive: true });
  const code = error.code || "SCOPE_RESOLUTION_FAILED";
  const exitCode = error.exitCode || OPERATIONAL_EXIT_CODE;
  const message = error.message || "The requested scope could not be resolved.";
  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    target: parsed.target,
    status: "ERROR",
    exitCode,
    profile: "standard",
    mode: "scoped",
    score: { value: null, threshold: null, max: 100 },
    scope,
    scoreAppliesTo: scoreAppliesToForScope(scope.scope),
    summary: {
      counts: { active: 0, allowed: 0, total: 0 },
      reasons: [message],
      toolErrors: code === "GIT_SCOPE_RESOLUTION_FAILED" ? ["git"] : []
    },
    error: { code, message, exitCode },
    stack: {},
    metrics: {
      scope: scope.scope,
      totals: { files: 0, bytes: 0, textFiles: 0, binaryFiles: 0, lines: 0 },
      change: scope.diff,
      notEvaluated: "Scope resolution failed; no quality decision was made."
    },
    tools: [],
    findings: []
  };
  fs.writeFileSync(path.join(reportsPath, "quality-report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  fs.writeFileSync(
    path.join(reportsPath, "quality-report.md"),
    `# Quality Gate Report\n\nStatus: ERROR\nExit code: ${exitCode}\nScope: ${scope.scope}\nError: ${code}\n\n${message}\n`,
    "utf8"
  );
}

function scoreAppliesToForScope(scope) {
  return scope === "full" ? "entire-project" : scope === "paths" ? "selected-paths" : "changed-files";
}

// The container may write the reports as another user (root on Linux), which leaves
// them read-only for the caller. Try an in-place write first, then replace the file
// (allowed by the directory ownership). Returns null on success or the error.
function rewriteReportFile(filePath, text) {
  try {
    fs.writeFileSync(filePath, text, "utf8");
    return null;
  } catch (firstError) {
    const temp = `${filePath}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temp, text, "utf8");
      fs.renameSync(temp, filePath);
      return null;
    } catch {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // Nothing else to clean up.
      }
      return firstError;
    }
  }
}

// Never throws: a report that cannot be augmented becomes a warning on stderr, so the
// exit code of the container stays the exit code of the wrapper.
function augmentQualityReports(reportsPath, scope) {
  const jsonPath = path.join(reportsPath, "quality-report.json");
  const markdownPath = path.join(reportsPath, "quality-report.md");
  const warnings = [];
  if (fs.existsSync(jsonPath)) {
    try {
      const report = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
      report.scope = scope;
      report.scoreAppliesTo = scoreAppliesToForScope(scope.scope);
      const failure = rewriteReportFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
      if (failure) warnings.push(`${jsonPath}: ${failure.message}`);
    } catch (error) {
      warnings.push(`${jsonPath}: ${error.message}`);
    }
  }
  if (fs.existsSync(markdownPath)) {
    try {
      const addition = [
        "",
        "## Scope",
        "",
        `Scope: ${scope.scope}`,
        `Files analyzed: ${scope.fileCount}`,
        `Ignored files: ${scope.ignoredCount}`,
        `Ignore files: ${scope.ignoreFiles.length ? scope.ignoreFiles.join(", ") : "(none)"}`,
        "",
      ].join("\n");
      const failure = rewriteReportFile(markdownPath, fs.readFileSync(markdownPath, "utf8") + addition);
      if (failure) warnings.push(`${markdownPath}: ${failure.message}`);
    } catch (error) {
      warnings.push(`${markdownPath}: ${error.message}`);
    }
  }
  for (const warning of warnings) {
    console.error(`Aviso: o escopo não foi anexado ao relatório (${warning}). O código de saída do container foi mantido.`);
  }
  return warnings;
}

function writeScopeManifest(reportsPath, scope) {
  fs.mkdirSync(reportsPath, { recursive: true });
  fs.writeFileSync(path.join(reportsPath, "quality-scope.json"), `${JSON.stringify(scope, null, 2)}\n`, "utf8");
}

// hooks (tests): { interactive: boolean, ask(question) => string, exit(status) }.
function runDockerWrapper(rawArgs, env = process.env, runner = spawnSync, starter = startDetachedProcess, hooks = {}) {
  let parsed;
  let targetPath;

  try {
    parsed = parseArgs(rawArgs, env);
    // Information commands answer here, before anything that could reach the container runtime.
    if (parsed.help) {
      console.log(helpText(parsed));
      return 0;
    }
    if (parsed.version) {
      console.log(packageVersion());
      return 0;
    }
    targetPath = ensureTarget(parsed.target);
    parsed.containerArgs = normalizeInputFileArgs(parsed.containerArgs, targetPath);
  } catch (error) {
    console.error(error.message);
    return 3;
  }

  let scopedTarget;
  const reportsPath = path.resolve(targetPath, parsed.output);
  try {
    scopedTarget = parsed.scopeOnly
      ? { scope: resolveScopeFiles(targetPath, parsed) }
      : resolveScopedTarget(targetPath, parsed, hooks);
  } catch (error) {
    if (!error.code) error.code = "SCOPE_RESOLUTION_FAILED";
    if (!error.exitCode) error.exitCode = OPERATIONAL_EXIT_CODE;
    const scope = failedScopeManifest(parsed, error);
    writeScopeManifest(reportsPath, scope);
    if (!parsed.scopeOnly) writeOperationalQualityReport(reportsPath, scope, parsed, error);
    console.error(`${error.code}: ${error.message}`);
    return error.exitCode;
  }
  if (parsed.scopeOnly) {
    writeScopeManifest(reportsPath, scopedTarget.scope);
    return 0;
  }
  try {
    return runResolvedScope(parsed, targetPath, scopedTarget, env, runner, starter, hooks);
  } finally {
    scopedTarget.dispose();
  }
}

function runResolvedScope(parsed, targetPath, scopedTarget, env, runner, starter, hooks) {
  const reportsPath = scopedTarget.reportsPath;
  writeScopeManifest(reportsPath, scopedTarget.scope);

  if (scopedTarget.scope.selectedFileCount === 0) {
    writeEmptyQualityReport(reportsPath, scopedTarget.scope, parsed);
    console.error(emptyScopeMessage(parsed, scopedTarget.scope));
    return 0;
  }

  if (!ensureDockerAvailable(parsed, env, runner, starter)) {
    let exitCode = runLocalSidecar(parsed, scopedTarget, reportsPath, env, runner);
    augmentQualityReports(reportsPath, scopedTarget.scope);
    const missing = exitCode === 0 ? [] : missingLocalTools(reportsPath);
    if (missing.length === 0) {
      return exitCode;
    }
    // The local sidecar ended without some tools: a person is offered to install them or to try Docker; anywhere
    // else the error stays as it was and only the hint is added. The exit code never changes because of the offer.
    const interactive = hooks.interactive === undefined ? canAsk(parsed, env) : hooks.interactive;
    console.error(`Tools not found by the local sidecar: ${missing.join(", ")}.`);
    if (!interactive) {
      console.error(JGATES_HINT);
      return exitCode;
    }
    const ask = hooks.ask || ((question) => {
      process.stderr.write(question);
      return readLineSync(0);
    });
    const jgates = findOnPath("jgates", env);
    const options = [jgates ? "i = install what is missing with jgates doctor --fix" : "(jgates is not on the PATH: install it to get the recipes)", "d = try Docker", "n = no"];
    const answer = String(ask(`${options.join("; ")}\nChoice [i/d/N]: `)).trim().toLowerCase();
    if (answer === "i" && jgates) {
      const doctor = runner(jgates, ["doctor", "--fix", "--cwd", targetPath], { stdio: "inherit", env });
      if (doctor.error || doctor.status !== 0) {
        console.error("The installation did not finish; the result stays as it was.");
        return exitCode;
      }
      exitCode = runLocalSidecar(parsed, scopedTarget, reportsPath, env, runner);
      augmentQualityReports(reportsPath, scopedTarget.scope);
      return exitCode;
    }
    if (answer === "d") {
      if (!ensureDockerAvailable({ ...parsed, startDocker: true }, env, runner, starter)) {
        console.error("Docker is still not available; the result stays as it was.");
        return exitCode;
      }
      // Docker answers now: go on to the container run below.
    } else {
      return exitCode;
    }
  }

  if (parsed.pull) {
    const pullResult = runner("docker", ["pull", parsed.image], { stdio: "inherit", env });
    if (pullResult.error) {
      console.error(`Falha ao executar docker pull: ${pullResult.error.message}`);
      return 3;
    }
    if (pullResult.status !== 0) {
      return pullResult.status ?? signalExitCodes[pullResult.signal] ?? 3;
    }
  }

  if ((parsed.build || parsed.noPull) && !imageExists(parsed.image, env, runner)) {
    if (parsed.noPull && (!parsed.build || !canBuildBundledImage())) {
      const key = parsed.build ? "DOCKER_IMAGE_NO_BUILD_CONTEXT_NO_PULL" : "DOCKER_IMAGE_NO_BUILD_NO_PULL";
      console.error(scopeMessage(parsed, key, { image: parsed.image }));
      return OPERATIONAL_EXIT_CODE;
    }
    const buildExitCode = buildBundledImage(parsed.image, env, runner);
    if (buildExitCode !== 0) {
      return buildExitCode;
    }
  }

  const dockerArgs = buildDockerArgs(parsed, scopedTarget.effectiveTarget, reportsPath);
  if (parsed.debugDocker) {
    console.log(commandLine("docker", dockerArgs));
  }

  const result = runner("docker", dockerArgs, { stdio: "inherit", env });
  if (result.error) {
    console.error(`Falha ao executar docker run: ${result.error.message}`);
    return 3;
  }

  augmentQualityReports(reportsPath, scopedTarget.scope);
  return result.status ?? signalExitCodes[result.signal] ?? 3;
}

if (require.main === module) {
  process.exit(runDockerWrapper(process.argv.slice(2)));
}

module.exports = {
  DEFAULT_IMAGE,
  PACKAGE_ROOT,
  parseArgs,
  ensureTarget,
  buildDockerArgs,
  quoteForDisplay,
  commandLine,
  isDockerAvailable,
  dockerDesktopCandidates,
  startDockerDaemon,
  waitForDocker,
  ensureDockerAvailable,
  imageExists,
  canBuildBundledImage,
  buildBundledImage,
  buildLocalSidecarArgs,
  sidecarMode,
  runLocalSidecar,
  pythonCommand,
  missingLocalTools,
  helpText,
  packageVersion,
  resolveScopeFiles,
  resolveScopedTarget,
  resolveGitRange,
  collectDiffMetrics,
  collectHistoryMetrics,
  normalizeInputFileArgs,
  inputSupportFiles,
  matchesPattern,
  augmentQualityReports,
  writeEmptyQualityReport,
  writeOperationalQualityReport,
  normalizeFormatValue,
  runDockerWrapper
};
