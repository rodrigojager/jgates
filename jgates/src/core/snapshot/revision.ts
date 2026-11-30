import fs from "node:fs";
import path from "node:path";
import { resolveCommit, runGit, type GitContext } from "./git.js";
import { materializeCommit, SnapshotError, type CommitSnapshot } from "./materialize.js";

export type RevisionRef = { kind: "commit"; commit: string } | { kind: "empty-tree"; tree: string };
type RepoContext = Extract<GitContext, { repository: true }>;

const EMPTY_TREES = {
  sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
};

export function emptyTreeId(context: RepoContext, dir: string, env: NodeJS.ProcessEnv = process.env): string {
  const format = runGit(context.git, ["rev-parse", "--show-object-format"], dir, env);
  const name = format.stdout.trim();
  if (format.status === 0 && (name === "sha1" || name === "sha256")) return EMPTY_TREES[name];
  throw new SnapshotError("SNAPSHOT_FAILED", format.stderr.trim() || name);
}

export function resolveComparisonBase(context: GitContext, dir: string, ref: string, env: NodeJS.ProcessEnv = process.env):
  { ok: true; revision: RevisionRef } | { ok: false; code: "REF_UNKNOWN" | "BASE_PARENT_NOT_FETCHED"; ref: string; commit: string | null } {
  const commit = resolveCommit(context, dir, ref, env);
  if (commit) return { ok: true, revision: { kind: "commit", commit } };
  // An archived root-commit comparison pins the empty tree by object ID.
  if (context.repository && Object.values(EMPTY_TREES).includes(ref) && emptyTreeId(context, dir, env) === ref) {
    return { ok: true, revision: { kind: "empty-tree", tree: ref } };
  }
  const unknown = { ok: false, code: "REF_UNKNOWN", ref, commit: null } as const;
  const parent = /^(.+)(?:~1?|\^1?)$/.exec(ref);
  if (!context.repository || !parent?.[1]) return unknown;
  const anchor = resolveCommit(context, dir, parent[1], env);
  if (!anchor) return unknown;

  // The shallow boundary can hide parents from revision walking.
  const shallow = runGit(context.git, ["rev-parse", "--path-format=absolute", "--git-path", "shallow"], dir, env);
  if (shallow.status !== 0) return unknown;
  try {
    const listed = fs.readFileSync(shallow.stdout.trimEnd(), "utf8").split(/\r?\n/);
    if (listed.includes(anchor)) return { ok: false, code: "BASE_PARENT_NOT_FETCHED", ref, commit: anchor };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return unknown;
  }
  const object = runGit(context.git, ["cat-file", "commit", anchor], dir, env);
  const headers = object.stdout.split(/\r?\n\r?\n/, 1)[0] ?? "";
  if (object.status !== 0 || !headers.startsWith("tree ") || /^parent /m.test(headers)) return unknown;
  return { ok: true, revision: { kind: "empty-tree", tree: emptyTreeId(context, dir, env) } };
}

/** The tree of the workspace folder in the selected revision. */
export function revisionTree(context: GitContext, revision: RevisionRef, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!context.repository) return null;
  if (revision.kind === "empty-tree") return revision.tree;
  const sub = context.prefix.replace(/\/+$/, "");
  const treeish = sub === "" ? `${revision.commit}^{tree}` : `${revision.commit}:${sub}`;
  const type = runGit(context.git, ["cat-file", "-t", "--", treeish], context.toplevel, env);
  if (type.status !== 0 || type.stdout.trim() !== "tree") return null;
  const tree = runGit(context.git, ["rev-parse", "--verify", "--quiet", "--end-of-options", treeish], context.toplevel, env);
  return tree.status === 0 ? tree.stdout.trim() || null : null;
}

export function materializeRevision(context: GitContext, revision: RevisionRef, dest: string, env: NodeJS.ProcessEnv = process.env): CommitSnapshot {
  if (revision.kind === "commit") return materializeCommit(context, revision.commit, dest, env);
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  fs.mkdirSync(dest, { mode: 0o700 });
  return { kind: "git-commit", path: dest, commit: revision.tree, tree: revision.tree, revision, notMaterialized: [] };
}
