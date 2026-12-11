// The README an export of the default instructions carries, in the language of the person who exports.
import { translator, type Translator } from "../../i18n/index.js";
import type { InstructionMethod } from "./catalog.js";
import { INSTRUCTIONS_FOLDER, MAX_INSTRUCTION_BYTES } from "./files.js";

/** Explains the layout, replacing against adding, what cannot be changed and why, and lists the methods exported. */
export function instructionsReadme(methods: readonly InstructionMethod[], options: { version: string; t?: Translator }): string {
  const t = options.t ?? translator("semantic-instructions");
  const params = { folder: INSTRUCTIONS_FOLDER, limit: MAX_INSTRUCTION_BYTES, version: options.version };
  const section = (name: string): string[] => [t(`instructions_readme_${name}_title`), t(`instructions_readme_${name}`, params)];
  const code = (ids: string[]): string => ids.map((id) => `\`${id}\``).join(", ");
  const lines: string[] = [];
  for (const method of methods) {
    const module = method.module;
    if (!module) continue;
    const given = module.criteria !== undefined ? module.stages.filter((stage) => stage.receivesCriteria).map((stage) => stage.id) : [];
    lines.push(
      t("instructions_readme_method_line", {
        id: method.id,
        title: method.title,
        stages: code(module.stages.map((stage) => stage.id)),
        criteria: given.length > 0 ? t("instructions_readme_method_criteria", { stages: code(given) }) : "",
      }),
    );
  }
  return `${[t("instructions_readme_title"), t("instructions_readme_intro", params), ...section("layout"), ...section("modes"), ...section("fixed"), ...section("rules"), t("instructions_readme_methods_title"), lines.join("\n")].join("\n\n")}\n`;
}
