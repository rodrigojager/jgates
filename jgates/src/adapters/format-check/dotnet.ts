import fs from "node:fs";
import path from "node:path";

export interface DotnetCoverage {
  file: string | null;
  coverage: "full" | "whitespace";
  members: string[];
  unrestored: string[];
  reason: string | null;
}

const SOLUTION = /\.(?:sln|slnx)$/i;
const PROJECT = /\.(?:csproj|vbproj)$/i;

function slnMembers(source: string): string[] | null {
  const lines = source.trimStart().split(/\r?\n/);
  if (!/^Microsoft Visual Studio Solution File, Format Version \d+\.\d+\s*$/.test(lines[0] ?? "")) return null;
  const members: string[] = [];
  let inProject = false;
  for (const line of lines.slice(1)) {
    if (/^\s*Project\b/.test(line)) {
      const match = /^\s*Project\("\{[\da-f-]+\}"\)\s*=\s*"[^"]*",\s*"([^"]+)",\s*"\{[\da-f-]+\}"\s*$/i.exec(line);
      if (!match?.[1] || inProject) return null;
      members.push(match[1]);
      inProject = true;
    } else if (/^\s*EndProject\s*$/.test(line)) {
      if (!inProject) return null;
      inProject = false;
    }
  }
  return inProject ? null : members;
}

const XML_ENTITIES: Record<string, string> = { amp: "&", apos: "'", gt: ">", lt: "<", quot: "\"" };

function decodeXmlAttribute(value: string): string {
  return value.replace(/&(#x[\da-fA-F]+|#\d+|amp|apos|gt|lt|quot);|(&)/g, (_, entity: string | undefined) => {
    if (!entity) throw new Error("Invalid XML entity");
    if (!entity.startsWith("#")) return XML_ENTITIES[entity] as string;
    const hex = entity.startsWith("#x");
    const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
    if (code === 0 || (code >= 0xd800 && code <= 0xdfff)) throw new Error("Invalid XML character");
    return String.fromCodePoint(code);
  });
}

/** Reads the element-only solution XML and rejects malformed markup before trusting any member list. */
function slnxMembers(source: string): string[] | null {
  const token = /\s+|<!--(?:(?!--)[\s\S])*-->|<\?xml\s+[^?]+\?>|<\/([A-Za-z][\w.-]*)\s*>|<([A-Za-z][\w.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/gy;
  const stack: string[] = [];
  const members: string[] = [];
  let hasRoot = false;
  let hasDeclaration = false;
  for (let offset = 0; offset < source.length;) {
    const match = token.exec(source);
    if (!match) return null;
    offset = token.lastIndex;
    const [markup, closing, opening, attributes = "", selfClosing] = match;
    if (closing) {
      if (stack.pop() !== closing) return null;
    } else if (opening) {
      if (stack.length === 0) {
        if (hasRoot || opening !== "Solution") return null;
        hasRoot = true;
      }
      const values = new Map<string, string>();
      for (const [, name, doubleQuoted, singleQuoted] of attributes.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        if (!name || values.has(name)) return null;
        values.set(name, decodeXmlAttribute(doubleQuoted ?? singleQuoted ?? ""));
      }
      if (opening === "Project") {
        const member = values.get("Path");
        if (!member?.trim()) return null;
        members.push(member);
      }
      if (!selfClosing) stack.push(opening);
    } else if (markup.startsWith("<?xml")) {
      if (hasRoot || hasDeclaration) return null;
      hasDeclaration = true;
    }
  }
  return hasRoot && stack.length === 0 ? members : null;
}

/** Selects the same target as the formatter plan and checks restore evidence beside each member. */
export function dotnetCoverage(scanDir: string): DotnetCoverage {
  const partial: DotnetCoverage = { file: null, coverage: "whitespace", members: [], unrestored: [], reason: "no_target" };
  try {
    const names = fs.readdirSync(scanDir).sort();
    const solution = names.find((name) => SOLUTION.test(name));
    const file = solution ?? names.find((name) => PROJECT.test(name));
    if (!file) return partial;
    partial.file = file;

    let references: string[] | null = [file];
    if (solution) {
      partial.reason = "unreadable_solution";
      const source = fs.readFileSync(path.join(scanDir, solution), "utf8");
      references = /\.slnx$/i.test(solution) ? slnxMembers(source) : slnMembers(source);
    }
    if (!references) return partial;

    partial.members = [...new Set(references.filter((name) => PROJECT.test(name)).map((name) => path.posix.normalize(name.replaceAll("\\", "/"))))];
    if (partial.members.length === 0) return { ...partial, reason: "no_members" };

    partial.unrestored = partial.members.filter((member) => {
      const assets = path.resolve(scanDir, path.dirname(member), "obj", "project.assets.json");
      try {
        return !fs.statSync(assets).isFile();
      } catch {
        return true;
      }
    });
    if (partial.unrestored.length > 0) return { ...partial, reason: "unrestored" };
    return { ...partial, coverage: "full", reason: null };
  } catch {
    return partial;
  }
}
