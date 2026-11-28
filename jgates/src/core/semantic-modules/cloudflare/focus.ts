// What a security audit examines, as a rule on the files of the scope (the executor's `focus` and `inFocus`). The
// audit must read the code, the configuration, the dependency manifests and the build and deployment files; a file
// outside that subject does not make the audit incomplete when nobody read it, and is reported as outside what the
// method examines. A file a context did read counts as read whatever this rule says.
//
// The rule looks at the path and, for the last case, at the content. It names kinds of file by what they are, never a
// project's own names. In doubt a file stays in the focus: the coverage pass reads it.
//
// Outside the focus:
//   - version-control housekeeping: ignore rules, path attributes, empty-folder placeholders;
//   - spelling dictionaries and the data settings of spell checkers;
//   - documentation: Markdown, reStructuredText, AsciiDoc and the usual prose files (README, LICENSE, CHANGELOG...),
//     except the instruction files of coding agents, which are input a tool acts on;
//   - a file with nothing in it, and a source file that holds only comments, docstrings and blank lines.

export const SECURITY_AUDIT_FOCUS = "the code, the configuration, the dependency manifests and the build and deployment files";

const baseName = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
const extension = (name: string): string => {
  const at = name.lastIndexOf(".");
  return at > 0 ? name.slice(at + 1).toLowerCase() : "";
};

/** Ignore rules, path attributes and placeholders of version-control systems. */
const VERSION_CONTROL = new Set([".gitignore", ".gitattributes", ".gitkeep", ".git-blame-ignore-revs", ".hgignore", ".bzrignore", ".cvsignore", ".p4ignore"]);

/** Spell checkers: cspell, codespell, typos, pyspelling and the plain word list `.spelling`. */
const SPELLING_NAMES = new Set([".codespellrc", ".codespellignore", "typos.toml", ".typos.toml", "_typos.toml", ".spelling", ".pyspelling.yml", ".pyspelling.yaml"]);
/** A cspell settings file in a data format; one written in JavaScript is code and stays in the focus. */
const CSPELL_FILE = /^\.?cspell(\.config)?\.(json|jsonc|ya?ml|toml)$/i;
const CODE_EXTENSIONS = new Set(["js", "cjs", "mjs", "ts", "cts", "mts"]);

function isSpelling(path: string, name: string): boolean {
  if (SPELLING_NAMES.has(name.toLowerCase()) || CSPELL_FILE.test(name)) return true;
  // The dictionaries cspell keeps in its own folder, and any other `.cspell*` file that is not code.
  const inCspellFolder = path.split("/").slice(0, -1).some((part) => part.toLowerCase() === ".cspell");
  return (inCspellFolder || name.toLowerCase().startsWith(".cspell")) && !CODE_EXTENSIONS.has(extension(name));
}

const DOC_EXTENSIONS = new Set(["md", "markdown", "mdown", "mkd", "rst", "adoc", "asciidoc"]);
/** Prose files known by name, with `.txt` or (in upper case) with no extension. */
const PROSE_NAMES = new Set(["readme", "changelog", "changes", "history", "news", "authors", "contributors", "contributing", "code_of_conduct", "license", "licence", "copying", "notice", "thanks", "todo"]);
/** Instructions a coding agent acts on: a model reads them as orders, so they are part of the audit. */
const AGENT_FILES = new Set(["agents.md", "claude.md", "gemini.md", "skill.md", "copilot-instructions.md"]);
const AGENT_FOLDERS = new Set([".claude", ".agents", ".codex", ".cursor", ".gemini", ".opencode"]);
const GITHUB_AGENT_FOLDERS = new Set(["instructions", "prompts", "agents", "chatmodes"]);

function isAgentInstructions(path: string, name: string): boolean {
  if (AGENT_FILES.has(name.toLowerCase())) return true;
  const folders = path.split("/").slice(0, -1).map((part) => part.toLowerCase());
  if (folders.some((part) => AGENT_FOLDERS.has(part))) return true;
  const github = folders.indexOf(".github");
  return github >= 0 && GITHUB_AGENT_FOLDERS.has(folders[github + 1] ?? "");
}

function isDocumentation(path: string, name: string): boolean {
  const ext = extension(name);
  if (DOC_EXTENSIONS.has(ext)) return !isAgentInstructions(path, name);
  if (ext === "txt") return PROSE_NAMES.has(name.slice(0, -4).toLowerCase());
  // Without an extension only the conventional upper-case name counts (README, LICENSE): `history` may be a script.
  return ext === "" && name === name.toUpperCase() && PROSE_NAMES.has(name.toLowerCase());
}

// ---- files with no code ---------------------------------------------------------------------------------------------

/** Languages whose comments are `//` to the end of the line and `/* ... *\/`. */
const SLASH_COMMENTS = new Set(["js", "cjs", "mjs", "jsx", "ts", "cts", "mts", "tsx", "java", "kt", "kts", "go", "rs", "c", "h", "cc", "cpp", "cxx", "hpp", "cs", "swift", "scala", "dart"]);
/** Languages whose comments are `#` to the end of the line. */
const HASH_COMMENTS = new Set(["py", "pyi", "rb", "sh", "bash", "zsh"]);
const PYTHON = new Set(["py", "pyi"]);

/**
 * Whether a source text is only comments, docstrings and blank lines. `hash` and `slash` say which comments the
 * language has; `docstrings` accepts string literals that stand alone as statements (Python: a docstring does
 * nothing). Anything else, an unterminated comment or string included, is code.
 */
export function hasNoCode(text: string, syntax: { hash: boolean; slash: boolean; docstrings: boolean }): boolean {
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i] as string;
    if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === "\f" || c === "﻿") {
      i++;
      continue;
    }
    if (syntax.hash && c === "#") {
      const end = text.indexOf("\n", i);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (syntax.slash && c === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (syntax.slash && c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) return false;
      i = end + 2;
      continue;
    }
    if (syntax.docstrings) {
      // A raw or unicode prefix is still a plain string; a formatted string runs code and is never a docstring.
      const start = /^[rRuU]?("""|'''|"|')/.exec(text.slice(i, i + 4));
      if (start) {
        const quote = start[1] as string;
        let j = i + start[0].length;
        let closed = false;
        while (j < n) {
          if (text[j] === "\\") {
            j += 2;
            continue;
          }
          // A one-line string ends at its line.
          if (quote.length === 1 && text[j] === "\n") break;
          if (text.startsWith(quote, j)) {
            closed = true;
            j += quote.length;
            break;
          }
          j++;
        }
        if (!closed) return false;
        i = j;
        continue;
      }
    }
    return false;
  }
  return true;
}

function isWithoutCode(name: string, readFile: () => string | null): boolean {
  const ext = extension(name);
  const source = SLASH_COMMENTS.has(ext) || HASH_COMMENTS.has(ext);
  const text = readFile();
  // A file that cannot be read stays in the focus: nothing is known about it.
  if (text === null) return false;
  if (text.trim() === "") return true;
  if (!source) return false;
  return hasNoCode(text, { hash: HASH_COMMENTS.has(ext), slash: SLASH_COMMENTS.has(ext), docstrings: PYTHON.has(ext) });
}

/** Whether a security audit must read this subject of the scope. */
export function inAuditFocus(subject: { path: string; readFile(): string | null }): boolean {
  const name = baseName(subject.path);
  if (VERSION_CONTROL.has(name.toLowerCase())) return false;
  if (isSpelling(subject.path, name)) return false;
  if (isDocumentation(subject.path, name)) return false;
  return !isWithoutCode(name, subject.readFile);
}
