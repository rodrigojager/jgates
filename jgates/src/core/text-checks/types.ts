// Types of the text-check core (ADR-0004, ADR-0032, ADR-0033): what a native check that reads project text is made of.
// The core walks, classifies, reads within limits, parses and runs rules; it knows no rule. Each adapter brings its
// classifier, its rules and its texts.

export type TextSeverity = "high" | "medium" | "low";

/** A regular expression a check runs on project text; the ReDoS test analyses `regex.source` with `regex.flags`. */
export interface DeclaredPattern {
  id: string;
  regex: RegExp;
}

/** What the classifier says a file is; each adapter defines its own labels. */
export type FileKind = string;

export interface StructuredDoc {
  format: "json" | "jsonc" | "toml";
  value: unknown;
  /** 1-based line of the value at a key path, when the reader knows it. */
  lineOf(keyPath: ReadonlyArray<string | number>): number | null;
}

export interface TextFile {
  /** Workspace-relative, POSIX. */
  path: string;
  kind: FileKind;
  /** Decoded (UTF-8, or UTF-16 with a byte order mark), byte order mark removed. */
  text: string;
  lines: readonly string[];
  /** Present when the classifier asked for it and the read succeeded. */
  structured?: StructuredDoc;
}

export interface GitFacts {
  repository: boolean;
  /** null: not a Git work tree. */
  isTracked(path: string): boolean | null;
  isIgnored(path: string): boolean | null;
}

export interface RuleContext {
  options: Readonly<Record<string, unknown>>;
  git: GitFacts;
  /** Every classified path of the walk with its kind, for rules that look across files. */
  paths: ReadonlyArray<{ path: string; kind: FileKind }>;
  /** Reads another project file within the limits (for example the root .gitignore). */
  readText(path: string): string | null;
}

export interface RuleHit {
  line: number | null;
  column?: number;
  /** Message parameters; never a secret's value. */
  params: Record<string, string | number>;
  /** What the fingerprint hashes after tool, rule and path; never a secret's value. */
  basis: string;
  /** Masked text shown as the finding's evidence; never a secret's value. */
  evidence?: string;
}

export interface TextRule {
  /** The name after the tool: "bypass-permissions". */
  id: string;
  /** English fallback; the catalog of the adapter has both languages. */
  label: string;
  severity: TextSeverity;
  /** A Review finding (ADR-0016): never blocks unless a policy raises it. */
  review?: true;
  appliesTo: readonly FileKind[];
  evaluate(file: TextFile, ctx: RuleContext): RuleHit[];
}

export type UnassessedReason =
  | "too-large"
  | "line-too-long"
  | "too-deep"
  | "unreadable"
  | "unparseable"
  | "encoding"
  | "time-budget";

export interface Unassessed {
  path: string;
  reason: UnassessedReason;
  detail?: string;
}

export interface TextCheckResult {
  /** Classified files seen. */
  files: number;
  /** Files read and evaluated. */
  checked: number;
  rulesRun: string[];
  hits: Array<RuleHit & { rule: string; path: string }>;
  unassessed: Unassessed[];
}

export interface Classifier {
  /** null: not read. */
  classify(path: string): FileKind | null;
  structured(kind: FileKind): "json" | "jsonc" | "toml" | null;
  /** The adapter's skips, on top of the core's. */
  enterFolder(name: string, path: string): boolean;
  /**
   * Whether to enter a folder the core would skip by its name (CORE_SKIPPED_FOLDERS, such as `build` or `dist`) because
   * the adapter knows it holds its files (`.claude/skills/build/`). Never asked for the folders the core always skips
   * (NEVER_ENTERED_FOLDERS: version control, `.jgates` and `node_modules`). Absent: the core's skips stand.
   */
  keepFolder?(path: string): boolean;
  /**
   * The kinds whose rules ask Git whether a file is ignored: only their paths are asked of `git check-ignore` up front.
   * Absent or empty: none is, and another path is asked on its own only when a rule needs it.
   */
  gitKinds?: readonly FileKind[];
}
