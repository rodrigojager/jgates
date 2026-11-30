/** The plan fields accepted as CLI flags, shared with the browser. */
export interface RequestFlags {
  profile?: string | null;
  scope?: string;
  paths?: readonly string[];
  base?: string | null;
  head?: string | null;
  skip?: readonly string[];
  only?: readonly string[];
  templates?: readonly string[];
}

/** Fields a result summary alone cannot recover. */
export const LEGACY_REQUEST_FIELDS = ["paths", "base", "head", "skip", "only", "templates"] as const;

export function requestFlags(request: RequestFlags): string[] {
  const args: string[] = [];
  const flag = (name: string, value: string | null | undefined) => {
    if (value == null) return;
    const option = "--" + name;
    if (value.startsWith("-")) args.push(option + "=" + value);
    else args.push(option, value);
  };
  flag("profile", request.profile);
  flag("scope", request.scope);
  for (const value of request.paths ?? []) flag("path", value);
  flag("base", request.base);
  flag("head", request.head);
  for (const value of request.skip ?? []) flag("skip", value);
  for (const value of request.only ?? []) flag("only", value);
  for (const value of request.templates ?? []) flag("template", value);
  return args;
}

const POSIX_UNSAFE = /[^A-Za-z0-9_@%+=:,./-]/;
const WINDOWS_UNSAFE = /[^A-Za-z0-9_@+=:,./\\-]/;

/** The argument as typed in a terminal, quoted only when it needs it. */
export function quoteArg(value: string, windows: boolean): string {
  if (windows) {
    if (value !== "" && !value.startsWith("@") && !WINDOWS_UNSAFE.test(value)) return value;
    // Use a PowerShell literal when double quotes would interpolate or require shell-specific escaping. PowerShell
    // reads the typographic quotes as quotes too (U+201C-U+201E double, U+2018-U+201B single), so each one must be
    // treated like its ASCII form or it would end the string and let the rest run as code.
    if (/[$\x60"\u201c\u201d\u201e]/.test(value) || value.endsWith("\\")) {
      return "'" + value.replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&") + "'";
    }
    return '"' + value + '"';
  }
  return value !== "" && !POSIX_UNSAFE.test(value) ? value : "'" + value.replace(/'/g, "'\\''") + "'";
}

export function commandLine(tokens: readonly string[], windows: boolean): string {
  return tokens.map((token) => quoteArg(token, windows)).join(" ");
}
