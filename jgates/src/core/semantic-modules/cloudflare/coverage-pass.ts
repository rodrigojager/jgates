// The coverage pass of the security audit: a JGates stage, not an upstream phase (the vendored prompts stay as pinned).
// Upstream's hunters read what their coverage units point at, so files of the audit's subject that no unit starts
// from (a dependency manifest, a package file) can end unread while budget is left. This stage, after the coverage
// critic and before the independent refutation, has a fresh context read them; what it reports is judged by the same
// refutation and verification as a hunter's candidate.

export const COVERAGE_PASS_INSTRUCTIONS = [
  "You run the coverage pass of a security audit. The earlier stages mapped the code, planned coverage units and hunted in them; the files the host lists were read by none of them, and the audit is not complete until they are read.",
  "Read every listed file (read_file). For each one decide, from its content, whether it holds something the audit must know: a dependency or a build input (a manifest, a lockfile, a version that is not pinned, a registry or index, an install script), a build or deployment setting (a base image, the user a process runs as, an exposed port, a secret passed at build time, the permissions of a pipeline), a setting that moves a trust boundary, or code. Read a supporting file when the listed file cannot be judged without it.",
  "Report a candidate only when the files you read show a concrete vulnerability: a path from attacker-controlled input to a sensitive operation, or a setting an attacker can use as it stands. A candidate is a hypothesis that an independent refutation judges next, so never inflate one and never confirm one yourself. A weakness with no demonstrated path is a hardening note, not a candidate. Do not report again a root cause the brief lists as already reported or carried.",
  "In examined, list only files you really read, each with one line on what it holds for the audit (or that it holds nothing). In unread, list every file of the list you could not read, with the reason. A file you did not read must never appear in examined, and every file you did read must: a file that examined does not name is not counted as read, whatever you did with it.",
].join("\n\n");
