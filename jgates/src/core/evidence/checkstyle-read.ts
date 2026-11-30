// Checkstyle XML reader (`<checkstyle><file name=".."><error line= column= severity= message= source=/></file>`).
// Fail-closed: a document without a <checkstyle> root is "not ok".
import { translator, type Locale } from "../../i18n/index.js";
import { attributes, tags } from "./xml.js";

export interface CheckstyleFinding {
  file: string;
  line?: number;
  column?: number;
  /** The severity as the report writes it (error, warning, info, ignore...). */
  severity: string;
  message: string;
  /** The rule: the `source` attribute (a checker class or a rule name). */
  source: string;
}

export interface CheckstyleReport {
  ok: boolean;
  problem?: string;
  findings: CheckstyleFinding[];
}

const posInt = (v: string | undefined): number | undefined => {
  const n = v === undefined ? Number.NaN : Number(v);
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

export function readCheckstyle(xml: string, locale: Locale = "en"): CheckstyleReport {
  const t = translator("generic-command", locale);
  const invalid = (key: string): CheckstyleReport => ({ ok: false, problem: t(key), findings: [] });
  const findings: CheckstyleFinding[] = [];
  const elements: string[] = [];
  let seenRoot = false;
  let file: string | null = null;
  for (const tag of tags(xml)) {
    if (elements.length === 0) {
      if (seenRoot || tag.closing || tag.name !== "checkstyle") return invalid("generic_checkstyle_invalid");
      seenRoot = true;
    }
    if (tag.closing) {
      if (elements.pop() !== tag.name) return invalid("generic_checkstyle_unfinished");
    } else if (!tag.selfClosing) {
      elements.push(tag.name);
    }

    if (tag.name === "file") {
      if (!tag.closing && file !== null) return invalid("generic_checkstyle_invalid");
      file = tag.closing || tag.selfClosing ? null : (attributes(tag.attrs).name ?? "");
      continue;
    }
    if (tag.name !== "error" || tag.closing || file === null) continue;
    const a = attributes(tag.attrs);
    const line = posInt(a.line);
    const column = posInt(a.column);
    findings.push({
      file,
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
      severity: (a.severity ?? "").toLowerCase() || "error",
      message: a.message ?? "",
      source: a.source ?? "checkstyle",
    });
  }
  if (!seenRoot) return invalid("generic_checkstyle_no_root");
  if (elements.length > 0) return invalid("generic_checkstyle_unfinished");
  return { ok: true, findings };
}
