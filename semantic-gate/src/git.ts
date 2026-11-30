import fs from "node:fs";
import path from "node:path";
import { SemanticGateError } from "./errors.js";
import { commandLine, runCommand } from "./shell.js";
import type { CommandRecord, ExcludingRule, ScopeRevision, SemanticGateConfig } from "./types.js";

const gitRedirects = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE",
];

export async function gitChecked(
  cwd: string, args: string[], purpose: string, commands: CommandRecord[],
  options: { input?: string; attributeSource?: string } = {},
): Promise<string> {
  const command = commandLine("git", args);
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1" };
  for (const name of gitRedirects) delete env[name];
  if (options.attributeSource) env.GIT_ATTR_SOURCE = options.attributeSource;
  const result = await runCommand("git", args, {
    cwd, env, timeoutMs: 30_000, ...(options.input === undefined ? {} : { input: options.input }),
  }).catch((error: unknown) => ({ code: null, stdout: "", stderr: String(error) }));
  commands.push({ command, purpose, result: result.code === 0 ? "ok" : "Git command failed" });
  if (result.code !== 0) {
    throw new SemanticGateError("Failed to " + purpose + " (" + command + ").", "context", {
      command, exitCode: result.code, stderr: result.stderr,
    });
  }
  return result.stdout;
}

export function splitNul(text: string): string[] {
  return text.split("\0").filter((entry) => entry !== "");
}

export async function resolveRevision(
  repoRoot: string, config: SemanticGateConfig, commands: CommandRecord[],
): Promise<ScopeRevision | undefined> {
  if (config.scope !== "changed" || (config.base === undefined && config.head === undefined)) return;
  const headRef = config.head ?? "HEAD";
  const resolve = async (ref: string, role: string) => {
    if (!ref || /^-|[\x00-\x1f\x7f]/.test(ref)) {
      throw new SemanticGateError("Invalid " + role + " revision " + JSON.stringify(ref) + ".", "context");
    }
    return (await gitChecked(repoRoot, ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"],
      "resolve " + role + " revision", commands)).trim();
  };
  const headSha = await resolve(headRef, "head");
  // Like the integrated planner, only a head compares that head with its parent. A root commit has no
  // parent, so resolving the base fails as an unresolved revision.
  const baseRef = config.base ?? headSha + "~1";
  const baseSha = baseRef === headRef ? headSha : await resolve(baseRef, "base");
  const mergeBase = (await gitChecked(repoRoot, ["merge-base", baseSha, headSha],
    "resolve comparison merge base", commands)).trim();
  return { baseRef, headRef, baseSha, headSha, mergeBase };
}

type SourceRead =
  | { kind: "missing" }
  | { kind: "non-regular" }
  | { kind: "too-large"; size: number }
  | { kind: "text"; text: string };

export function isWithin(root: string, absolute: string): boolean {
  const relative = path.relative(root, absolute);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

export class SourceView {
  readonly kind: "worktree" | "revision";
  private readonly tree = new Map<string, string>();

  constructor(
    private readonly root: string, private readonly commands: CommandRecord[], private readonly headSha?: string,
  ) {
    this.kind = headSha ? "revision" : "worktree";
  }

  async listFiles(scope: SemanticGateConfig["scope"], includeUntracked: boolean): Promise<string[]> {
    if (this.headSha) {
      const records = splitNul(await this.git(["ls-tree", "-r", "-z", "--full-tree", this.headSha], "list revision files"));
      for (const record of records) {
        const separator = record.indexOf("\t");
        this.tree.set(record.slice(separator + 1), record.slice(0, separator).split(" ")[1]!);
      }
      return [...this.tree.keys()].filter((file) => this.tree.get(file) === "blob");
    }
    const files = scope === "changed" ? [] : splitNul(await this.git(["ls-files", "-z", "--cached"], "list tracked files"));
    if (includeUntracked) {
      files.push(...splitNul(await this.git(["ls-files", "-z", "--others", "--exclude-standard"], "list untracked files")));
    }
    return files;
  }

  async listIgnoredUntracked(paths: string[]): Promise<string[]> {
    return splitNul(await this.git(
      ["--literal-pathspecs", "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ...paths],
      "list Git-ignored untracked files"));
  }

  async ignoredRules(files: string[]): Promise<Map<string, ExcludingRule>> {
    if (!files.length) return new Map();
    const input = files.map((file) => "./" + file).join("\0") + "\0";
    const output = await gitChecked(this.root, ["check-ignore", "-v", "-z", "--stdin"],
      "identify Git ignore rules", this.commands, { input });
    const records = output.split("\0");
    const rules = new Map<string, ExcludingRule>();
    for (let index = 0; index + 3 < records.length; index += 4) {
      const [source, , pattern, file] = records.slice(index, index + 4);
      rules.set(file!.replace(/^\.\//, ""), { source: source!, pattern: pattern! });
    }
    return rules;
  }

  async read(relative: string, maxBytes: number): Promise<SourceRead> {
    if (!this.headSha) return readWorktreeFile(path.resolve(this.root, relative), this.root, maxBytes);
    const type = this.tree.get(relative);
    if (!type) return { kind: "missing" };
    if (type !== "blob") return { kind: "non-regular" };
    const object = this.headSha + ":" + relative;
    const size = Number((await this.git(["cat-file", "-s", object], "size " + relative + " at the head revision")).trim());
    if (size > maxBytes) return { kind: "too-large", size };
    return { kind: "text", text: await this.git(["cat-file", "blob", object], "read " + relative + " at the head revision") };
  }

  private git(args: string[], purpose: string): Promise<string> {
    return gitChecked(this.root, args, purpose, this.commands);
  }
}

export function readWorktreeFile(absolute: string, root: string | undefined, maxBytes: number): SourceRead {
  try {
    const resolved = fs.realpathSync(absolute);
    if (root && !isWithin(root, resolved)) return { kind: "non-regular" };
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return { kind: "non-regular" };
    if (stat.size > maxBytes) return { kind: "too-large", size: stat.size };
    const descriptor = fs.openSync(resolved, "r");
    try {
      // Bound the read even if the file grows after stat.
      const buffer = Buffer.alloc(Math.floor(Math.min(maxBytes, stat.size)) + 1);
      let length = 0;
      while (length < buffer.length) {
        const read = fs.readSync(descriptor, buffer, length, buffer.length - length, null);
        if (read === 0) break;
        length += read;
      }
      if (length > maxBytes) return { kind: "too-large", size: length };
      if (length > stat.size) {
        throw new SemanticGateError("Source file changed size while being read: " + absolute, "context");
      }
      return { kind: "text", text: buffer.toString("utf8", 0, length) };
    } finally {
      fs.closeSync(descriptor);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    if (error instanceof SemanticGateError) throw error;
    throw new SemanticGateError("Failed to read source file " + absolute + ".", "context", String(error));
  }
}
