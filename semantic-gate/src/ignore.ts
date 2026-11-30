import type { ExcludingRule } from "./types.js";

export interface IgnoreRule extends ExcludingRule {
  include: boolean;
}

interface IgnoreDecision {
  ignored: boolean;
  rule?: ExcludingRule;
}

export function compileIgnore(rules: IgnoreRule[]): { decide: (file: string) => IgnoreDecision } {
  const compiled = rules.filter(({ pattern }) => pattern !== "").map(({ pattern, source, include }) => ({
    include, rule: { pattern, source }, matches: compilePattern(pattern),
  }));
  return {
    decide(file) {
      if (file.split("/").includes(".git")) {
        return { ignored: true, rule: { source: "fixed exclusions", pattern: ".git/" } };
      }
      for (let index = compiled.length - 1; index >= 0; index--) {
        const entry = compiled[index]!;
        if (entry.matches.test(file)) return { ignored: !entry.include, rule: entry.rule };
      }
      return { ignored: false };
    },
  };
}

export function parseIgnoreFile(text: string, source: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    let end = rawLine.length;
    while (end > 0 && rawLine[end - 1] === " ") {
      let beforeSpace = end - 2;
      while (beforeSpace >= 0 && rawLine[beforeSpace] === "\\") beforeSpace--;
      if ((end - 2 - beforeSpace) % 2) break;
      end--;
    }
    const line = rawLine.slice(0, end);
    if (!line || line.startsWith("#")) continue;
    const include = line.startsWith("!");
    rules.push({ pattern: include ? line.slice(1) : line, include, source });
  }
  return rules;
}

function compilePattern(pattern: string): RegExp {
  const directoryOnly = pattern.endsWith("/");
  const glob = pattern.replace(/^\//, "").replace(/\/$/, "");
  const anchored = pattern.startsWith("/") || glob.includes("/");
  const prefix = anchored ? "^" : "(?:^|/)";
  const suffix = directoryOnly ? "/" : "(?:/|$)";
  return new RegExp(prefix + globBody(glob) + suffix, "s");
}

function globBody(glob: string): string {
  let body = "";
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index]!;
    if (char === "\\" && index + 1 < glob.length) {
      body += escapeRegex(glob[++index]!);
    } else if (char === "*") {
      let end = index + 1;
      while (glob[end] === "*") end++;
      const wholeSegment = end - index === 2 && (index === 0 || glob[index - 1] === "/");
      if (wholeSegment && glob[end] === "/") {
        body += "(?:[^/]+/)*";
        end++;
      } else {
        body += wholeSegment && end === glob.length ? ".*" : "[^/]*";
      }
      index = end - 1;
    } else if (char === "?") {
      body += "[^/]";
    } else if (char === "[") {
      const characterClass = /^\[(?:[!^]?\])?(?:\\.|[^\]\\])+\]/.exec(glob.slice(index))?.[0];
      if (!characterClass) {
        body += "\\[";
        continue;
      }
      const expression = "(?!/)" + characterClass.replace(/^\[!/, "[^").replace(/^\[(\^?)\]/, "[$1\\]");
      try {
        new RegExp(expression);
        body += expression;
      } catch {
        body += escapeRegex(characterClass);
      }
      index += characterClass.length - 1;
    } else {
      body += escapeRegex(char);
    }
  }
  return body;
}

function escapeRegex(value: string): string {
  return value.replace(/[|\\{}()[\]^$+*?.]/g, "\\$&");
}
