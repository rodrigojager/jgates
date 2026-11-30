"use strict";

function escapeRegex(char) {
  return char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compilePattern(pattern) {
  const clean = pattern.replace(/^\.\//, "");
  const directory = clean.endsWith("/");
  const body = clean.replace(/^\/+|\/+$/g, "");
  if (!body) return null;
  let regex = clean.startsWith("/") || body.includes("/") ? "^" : "(?:^|/)";
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char === "\\" && index + 1 < body.length) {
      regex += escapeRegex(body[++index]);
    } else if (char === "*") {
      const end = index + /^\*+/.exec(body.slice(index))[0].length;
      const recursive = end - index === 2 && (index === 0 || body[index - 1] === "/");
      if (recursive && body[end] === "/") {
        regex += "(?:[^/]+/)*";
        index = end;
      } else {
        regex += recursive && end === body.length ? "[\\s\\S]*" : "[^/]*";
        index = end - 1;
      }
    } else if (char === "?") {
      regex += "[^/]";
    } else if (char === "[") {
      const close = body.indexOf("]", index + 1);
      const bracket = close > index + 1 ? body.slice(index + 1, close) : "";
      if (bracket && !bracket.includes("/")) {
        const expression = `[${bracket.replace(/^!/, "^")}]`;
        try {
          new RegExp(expression);
          regex += "(?!/)" + expression;
          index = close;
          continue;
        } catch {
          // An invalid range is treated as literal text.
        }
      }
      regex += "\\[";
    } else {
      regex += escapeRegex(char);
    }
  }
  return new RegExp(regex + (directory ? "/" : "(?:/|$)"));
}

function compileRules(rules) {
  return rules.map((rule) => {
    const hard = rule.source === "defaults" && [".git/", ".quality/"].includes(rule.pattern);
    return { ...rule, matcher: compilePattern(hard ? rule.pattern.slice(0, -1) : rule.glob ?? rule.pattern), hard };
  });
}

function decide(file, plan) {
  let rule = null;
  for (const candidate of plan) {
    if (!candidate.matcher?.test(file)) continue;
    if (candidate.hard) return { ignored: true, rule: candidate };
    rule = candidate;
  }
  return { ignored: Boolean(rule && !rule.include), rule };
}

function matchesPattern(file, pattern) {
  return compilePattern(String(pattern))?.test(String(file).replace(/^\.\//, "")) ?? false;
}

module.exports = { compileRules, decide, matchesPattern };
