// Which project files agent-config reads, and what each one is (ADR-0032): the MCP server lists, agent settings, hooks,
// skills, commands and instruction files of Claude Code, Codex, Cursor, VS Code and Copilot, Gemini CLI, OpenCode,
// Windsurf, Cline, Roo Code, Kiro and Zed, from safe-anything v1.2.0's agent setups, plus the project's own patterns
// (the instructionFiles option). A name matches anywhere in the tree, so a component's own agent files are read too, and
// file names are compared in lower case, as the source's is_agent_file, is_mcp_config and claude_settings do. Paths are
// matched with string operations and the core's globs, never with a regular expression built here (ADR-0033).
import { compilePathGlobs } from "../../core/text-checks/glob.js";
import type { Classifier, FileKind } from "../../core/text-checks/index.js";

export const AGENT_FILE_KINDS = ["mcp-config", "claude-settings", "codex-config", "zed-settings", "instructions", "skill"] as const;
export type AgentFileKind = (typeof AGENT_FILE_KINDS)[number];

/** The kinds the core parses before the rules read them; a file of these kinds that does not parse is not assessed. */
export const STRUCTURED_KINDS: Readonly<Record<string, "jsonc" | "toml">> = {
  "mcp-config": "jsonc",
  "claude-settings": "jsonc",
  "codex-config": "toml",
  "zed-settings": "jsonc",
};

/** MCP server lists known by their file name alone, in lower case (`mcp.json` covers Cursor's and VS Code's). */
const MCP_NAMES = new Set([".mcp.json", "mcp.json", "claude_desktop_config.json", "mcp_config.json", "cline_mcp_settings.json", "opencode.json", "opencode.jsonc"]);
/** Instruction files known by their file name alone, in lower case. */
const INSTRUCTION_NAMES = new Set(["claude.md", "agents.md", "gemini.md", ".cursorrules", ".windsurfrules", ".clinerules", "copilot-instructions.md"]);
/** Folders whose every text file is an agent instruction, command or hook. */
const INSTRUCTION_TREES = [".claude/commands", ".claude/agents", ".claude/hooks", ".cursor/rules", ".gemini/commands", ".windsurf/rules", ".clinerules", ".roo/rules", ".kiro/steering"];
/** Folders whose every text file belongs to a skill. */
const SKILL_TREES = [".claude/skills", ".agents/skills", ".hermes/skills"];
/** Extensions of files that are never agent text, inside the folders above (images, archives, fonts, binaries). */
const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".svgz", ".pdf", ".zip", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".tar",
  ".woff", ".woff2", ".ttf", ".otf", ".eot", ".mp3", ".mp4", ".wav", ".mov", ".exe", ".dll", ".so", ".dylib", ".class", ".jar", ".wasm", ".bin",
  ".docx", ".xlsx", ".pptx", ".avif", ".sqlite", ".db", ".psd", ".webm", ".pyc", ".onnx",
]);

/**
 * The folders of the agent trees above (and of `.codex`, `.github` and `.zed`): a folder below one of them is entered
 * even when its name is one the core skips (`.claude/skills/build/`, `.claude/commands/dist/`).
 */
const AGENT_ROOTS: ReadonlySet<string> = new Set([
  ...[...INSTRUCTION_TREES, ...SKILL_TREES].map((tree) => tree.slice(0, tree.includes("/") ? tree.indexOf("/") : tree.length)),
  ".agents", ".codex", ".gemini", ".cursor", ".hermes", ".github", ".zed",
]);

/** Whether a folder sits below an agent tree, at any depth (`pkg/.claude/skills/build`). */
export function insideAgentTree(rel: string): boolean {
  const parts = rel.split("/");
  return parts.slice(0, -1).some((part) => AGENT_ROOTS.has(part));
}

const extensionOf =(name: string): string => {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
};

/** The path is `suffix` at the root or below any folder. */
const endsWithPath = (rel: string, suffix: string): boolean => rel === suffix || rel.endsWith(`/${suffix}`);

/** The path is inside `tree` (a folder path) at the root or below any folder. */
const insideTree = (rel: string, tree: string): boolean => rel.startsWith(`${tree}/`) || rel.includes(`/${tree}/`);

/** What an agent file is, or null when agent-config does not read it; `instructionFiles` may be prepared once. */
export function agentFileKind(rel: string, instructionFiles: readonly string[] | ((rel: string) => boolean) = []): AgentFileKind | null {
  const slash = rel.lastIndexOf("/");
  const name = rel.slice(slash + 1).toLowerCase();
  const parent = slash < 0 ? "" : rel.slice(rel.lastIndexOf("/", slash - 1) + 1, slash);
  const settingsJson = name.startsWith("settings") && name.endsWith(".json");
  if (MCP_NAMES.has(name) || (parent === ".gemini" && settingsJson)) return "mcp-config";
  if (parent === ".claude" && settingsJson) return "claude-settings";
  if (insideTree(rel, ".codex") && name.endsWith(".toml")) return "codex-config";
  if (endsWithPath(rel, ".zed/settings.json")) return "zed-settings";
  const text = !BINARY_EXTENSIONS.has(extensionOf(name));
  if (name === "skill.md" || (text && SKILL_TREES.some((tree) => insideTree(rel, tree)))) return "skill";
  if (INSTRUCTION_NAMES.has(name)) return "instructions";
  if (parent === "instructions" && endsWithPath(rel.slice(0, slash), ".github/instructions") && name.endsWith(".instructions.md")) return "instructions";
  if (parent === "prompts" && endsWithPath(rel.slice(0, slash), ".github/prompts") && name.endsWith(".prompt.md")) return "instructions";
  if (text && INSTRUCTION_TREES.some((tree) => insideTree(rel, tree))) return "instructions";
  const selected = typeof instructionFiles === "function" ? instructionFiles : compilePathGlobs(instructionFiles);
  if (text && selected(rel)) return "instructions";
  return null;
}

export function agentConfigClassifier(instructionFiles: readonly string[]): Classifier {
  // The instructionFiles patterns are prepared once per run.
  const selected = compilePathGlobs(instructionFiles);
  return {
    classify: (rel: string): FileKind | null => agentFileKind(rel, selected),
    structured: (kind: FileKind) => STRUCTURED_KINDS[kind] ?? null,
    // Every folder the core does not skip may hold agent files (dot folders included).
    enterFolder: () => true,
    // A skill or command folder may be named like build output (`.claude/skills/build/`).
    keepFolder: insideAgentTree,
  };
}
