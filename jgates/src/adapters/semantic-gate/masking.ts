// The configurable part of the masking: extensions.semantic-gate.masking (entities, patterns, tools, onMatch) and
// include, validated with the path of each field.
import { COUNT_LABEL, readMaskTools, type MaskToolDefinition, type MaskToolOutcome } from "../../core/mask-tools/index.js";
import { DEFAULT_MASK_ENTITIES, MASK_ENTITIES, type MaskEntity, type MaskPattern, type MaskRules } from "./mask.js";

export type OnMatch = "mask" | "block";

export interface MaskingSettings extends MaskRules {
  tools: MaskToolDefinition[];
  onMatch: OnMatch;
}

const isRec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const PATTERN_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const FLAGS = /^[imsu]*$/;

/**
 * Reads `masking` (and validates `include`) of the block. `prefix` is the field path of the block
 * (extensions.semantic-gate); `configDir` is where .jgates/pii.yml is read from (the project, or the policy).
 */
export function parseMasking(raw: unknown, prefix: string, configDir: string, problems: string[]): MaskingSettings {
  const out: MaskingSettings = { entities: { ...DEFAULT_MASK_ENTITIES }, patterns: [], tools: [], onMatch: "mask" };
  const at = `${prefix}.masking`;
  if (raw === undefined || raw === null) return out;
  if (!isRec(raw)) {
    problems.push(`${at} must be a mapping`);
    return out;
  }
  for (const key of Object.keys(raw)) if (!["pii", "patterns", "tools", "onMatch"].includes(key)) problems.push(`${at}.${key} is not a known option`);

  if (raw.pii !== undefined) {
    if (!isRec(raw.pii)) problems.push(`${at}.pii must be a mapping of entity: true|false`);
    else
      for (const [entity, on] of Object.entries(raw.pii)) {
        if (!(MASK_ENTITIES as readonly string[]).includes(entity)) problems.push(`${at}.pii.${entity} is not a known entity (${MASK_ENTITIES.join(", ")})`);
        else if (typeof on !== "boolean") problems.push(`${at}.pii.${entity} must be true or false`);
        else out.entities[entity as MaskEntity] = on;
      }
  }

  if (raw.patterns !== undefined) {
    if (!Array.isArray(raw.patterns)) problems.push(`${at}.patterns must be a list`);
    else {
      const seen = new Set<string>();
      raw.patterns.forEach((p: unknown, i: number) => {
        const where = `${at}.patterns[${i}]`;
        if (!isRec(p)) return void problems.push(`${where} must be a mapping with id, regex and label`);
        for (const key of Object.keys(p)) if (!["id", "regex", "label", "flags"].includes(key)) problems.push(`${where}.${key} is not a known option`);
        const id = typeof p.id === "string" ? p.id : "";
        if (!PATTERN_ID.test(id)) return void problems.push(`${where}.id must be a lowercase id (letters, digits, ".", "_" and "-")`);
        if (seen.has(id)) return void problems.push(`${where}.id repeats the id "${id}"`);
        seen.add(id);
        const label = p.label === undefined ? id : p.label;
        if (typeof label !== "string" || !COUNT_LABEL.test(label)) return void problems.push(`${where}.label must be letters, digits, ".", "_" or "-" (up to 64)`);
        const flags = p.flags === undefined ? "" : p.flags;
        if (typeof flags !== "string" || !FLAGS.test(flags)) return void problems.push(`${where}.flags may hold only i, m, s and u`);
        if (typeof p.regex !== "string" || p.regex === "") return void problems.push(`${where}.regex must be a non-empty string`);
        let regex: RegExp;
        try {
          regex = new RegExp(p.regex, `${[...new Set(flags)].join("")}g`);
        } catch (error) {
          return void problems.push(`${where}.regex is not a valid regular expression (${error instanceof Error ? error.message : String(error)})`);
        }
        if (regex.test("")) return void problems.push(`${where}.regex matches an empty text`);
        regex.lastIndex = 0;
        out.patterns.push({ id, label, regex } satisfies MaskPattern);
      });
    }
  }

  if (raw.tools !== undefined) {
    if (!Array.isArray(raw.tools)) problems.push(`${at}.tools must be a list of tool ids of .jgates/pii.yml`);
    else if (raw.tools.length > 0) {
      const file = readMaskTools(configDir);
      problems.push(...file.problems);
      const seen = new Set<string>();
      raw.tools.forEach((id: unknown, i: number) => {
        const where = `${at}.tools[${i}]`;
        if (typeof id !== "string" || id === "") return void problems.push(`${where} must be a tool id`);
        if (seen.has(id)) return void problems.push(`${where} repeats the tool "${id}"`);
        seen.add(id);
        const tool = file.tools.get(id);
        if (!tool) return void problems.push(`${where}: the tool "${id}" is not defined in .jgates/pii.yml (tools)`);
        out.tools.push(tool);
      });
    }
  }

  if (raw.onMatch !== undefined) {
    if (raw.onMatch === "mask" || raw.onMatch === "block") out.onMatch = raw.onMatch;
    else problems.push(`${at}.onMatch must be mask or block`);
  }
  return out;
}

/** `include`: the allow list of paths. Absent or empty: every path of the scope. */
export function parseInclude(raw: unknown, prefix: string, problems: string[]): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.some((g) => typeof g !== "string" || g.trim() === "")) {
    problems.push(`${prefix}.include must be a list of path globs`);
    return [];
  }
  return raw as string[];
}

/** What a result shows of each external tool run: never the text, only the flags, the counts per label and the code. */
export const toolSummary = (outcomes: readonly MaskToolOutcome[]): Array<Record<string, unknown>> =>
  outcomes.map((o) => ({
    id: o.tool,
    ok: o.ok,
    detected: o.status?.detected ?? null,
    changed: o.status?.changed ?? null,
    counts: o.status?.counts ?? {},
    durationMs: o.durationMs,
    ...(o.ok ? {} : { code: o.code }),
  }));
