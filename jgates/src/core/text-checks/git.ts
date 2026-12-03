// Git facts for native text checks: which paths are tracked and which are ignored, asked of Git once per run through
// runGit (read-only, optional locks off). On a folder that is not a Git work tree, such as a base revision's tree,
// every answer is null and rules fall back to the root ignore file.
import { gitContext, runGit } from "../snapshot/git.js";
import type { GitFacts } from "./types.js";

/** Keeps each `git check-ignore` command line well under the Windows limit. */
const ARGS_CHARS = 16_000;

/** A path Git prints as it is, even with core.quotePath off: no control character, quote or backslash. */
function plainPath(p: string): boolean {
  for (let i = 0; i < p.length; i++) {
    const c = p.charCodeAt(i);
    if (c < 0x20 || c === 0x7f || c === 0x22 || c === 0x5c) return false;
  }
  return true;
}

const NO_REPOSITORY: GitFacts = { repository: false, isTracked: () => null, isIgnored: () => null };

/**
 * The Git facts of a project root. `candidates` (the classified paths whose rules ask whether they are ignored) are
 * asked of `git check-ignore` in batches; another path is asked on its own the first time a rule needs it.
 */
export function gitFactsFor(root: string, env: NodeJS.ProcessEnv, candidates: readonly string[] = []): GitFacts {
  const context = gitContext(root, env);
  if (!context.repository) return NO_REPOSITORY;
  const git = context.git;
  const listed = runGit(git, ["ls-files", "-z", "--cached"], root, env);
  if (listed.status !== 0) return NO_REPOSITORY;
  const tracked = new Set(listed.stdout.split("\0").filter((p) => p !== ""));
  const ignored = new Map<string, boolean | null>();

  /** One path on its own, read from the exit status: 0 ignored, 1 not, anything else unknown. */
  const askOne = (p: string): void => {
    const r = runGit(git, ["check-ignore", "-q", "--", p], root, env);
    ignored.set(p, r.status === 0 ? true : r.status === 1 ? false : null);
  };
  const askIgnored = (paths: readonly string[]): void => {
    let batch: string[] = [];
    let size = 0;
    const flush = (): void => {
      if (batch.length === 0) return;
      // `-z` needs --stdin, which runGit does not feed: the answer is one path per line, unquoted for the plain paths
      // a batch holds.
      const r = runGit(git, ["-c", "core.quotePath=false", "check-ignore", "--", ...batch], root, env);
      // 0: some are ignored, 1: none is. Anything else is an error of one path (one inside a submodule fails the whole
      // batch), so each path of the batch is asked on its own and only the failing one stays unknown.
      if (r.status === 0 || r.status === 1) {
        const hits = new Set(r.stdout.split("\n").map((p) => (p.endsWith("\r") ? p.slice(0, -1) : p)).filter((p) => p !== ""));
        for (const p of batch) ignored.set(p, hits.has(p));
      } else for (const p of batch) askOne(p);
      batch = [];
      size = 0;
    };
    for (const p of paths) {
      if (ignored.has(p)) continue;
      if (!plainPath(p)) {
        // Git would quote this path in its answer: ask for it alone and read the exit status instead.
        askOne(p);
        continue;
      }
      if (size + p.length > ARGS_CHARS) flush();
      batch.push(p);
      size += p.length + 1;
    }
    flush();
  };
  askIgnored(candidates);

  return {
    repository: true,
    isTracked: (p) => tracked.has(p),
    isIgnored: (p) => {
      if (!ignored.has(p)) askIgnored([p]);
      return ignored.get(p) ?? null;
    },
  };
}
