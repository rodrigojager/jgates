// Reads what `dotnet test` writes: the TRX test results (the trx logger) and the Cobertura coverage report of coverlet's
// "XPlat Code Coverage" data collector. Pure functions over the texts: no process, no file access.
import path from "node:path";
import { attributes, tags, textBetween, type XmlTag } from "../../core/evidence/xml.js";
import { validateRatioCounts } from "../../core/results/metrics.js";
import { translator } from "../../i18n/index.js";
import type { CoverageReading, TestCase, TestReading } from "../test-common/index.js";
import { firstLine } from "../test-common/index.js";

export function decodeXml(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** `in /path/File.cs:line 12` of a .NET stack trace (the first frame with a source file). */
const FRAME = /\bin\s+(\S.*?\.(?:cs|fs|vb)):line\s+(\d+)/;

const TRX_STATUS = new Map<string, TestCase["status"]>([
  ["passed", "passed"],
  ["failed", "failed"], ["error", "failed"], ["timeout", "failed"], ["aborted", "failed"],
  ["notexecuted", "skipped"], ["notrunnable", "skipped"], ["inconclusive", "skipped"], ["pending", "skipped"],
]);

/**
 * The tests of one or more TRX files. `place` maps the source path a stack trace names to the workspace-relative path
 * (null outside the workspace). An empty TestRun provides zero executed cases.
 */
export function parseTrx(texts: string[], place: (printed: string) => string | null): TestReading {
  const t = translator("test-stacks");
  if (texts.length === 0) return { ok: false, problem: t("test_trx_missing"), cases: [] };
  const cases: TestCase[] = [];
  for (const text of texts) {
    const elements = tags(text);
    const root = elements.next().value;
    if (root?.name !== "TestRun" || root.closing) return { ok: false, problem: t("test_trx_root"), cases: [] };
    let pending: XmlTag | undefined;
    let last = root;
    for (const tag of elements) {
      last = tag;
      if (tag.name !== "UnitTestResult") continue;
      const index = cases.length + 1;
      if (tag.closing ? !pending : pending !== undefined) return { ok: false, problem: t("test_trx_element", { index }), cases: [] };
      if (!tag.closing && !tag.selfClosing) {
        pending = tag;
        continue;
      }
      const body = pending ? text.slice(pending.end, tag.start) : "";
      const { testName: name, outcome } = attributes((pending ?? tag).attrs);
      pending = undefined;
      const status = TRX_STATUS.get(outcome?.toLowerCase() ?? "");
      if (!name?.trim() || !status) {
        return { ok: false, problem: t("test_trx_attributes", { index, outcome: outcome || "-", name: name || "-" }), cases: [] };
      }
      const message = decodeXml(/<Message>([\s\S]*?)<\/Message>/.exec(body)?.[1] ?? "");
      const stack = decodeXml(/<StackTrace>([\s\S]*?)<\/StackTrace>/.exec(body)?.[1] ?? "");
      const frame = FRAME.exec(stack);
      cases.push({ name, file: frame ? place(frame[1] as string) : null, line: frame ? Number(frame[2]) : null, status, message: status === "failed" ? firstLine(message) : "" });
    }
    if (pending) return { ok: false, problem: t("test_trx_element", { index: cases.length + 1 }), cases: [] };
    if (root.selfClosing ? last !== root : last.name !== "TestRun" || !last.closing) {
      return { ok: false, problem: t("test_trx_root"), cases: [] };
    }
  }
  return { ok: true, cases };
}

/** Merge Coverlet hits for each executable line shared by reports of the same assembly. */
export function parseCobertura(texts: string[]): CoverageReading {
  const t = translator("test-stacks");
  if (texts.length === 0) return { ok: false, problem: t("test_cobertura_missing") };
  const reports: { text: string; elements: XmlTag[]; fileIndex: number; validLines: number }[] = [];
  for (const [index, text] of texts.entries()) {
    const fileIndex = index + 1;
    const elements = [...tags(text)];
    const root = elements[0];
    const attrs = root?.name === "coverage" && !root.closing ? attributes(root.attrs) : {};
    const c = attrs["lines-covered"] ?? "";
    const v = attrs["lines-valid"] ?? "";
    if (!/^\d+$/.test(c) || !/^\d+$/.test(v)) return { ok: false, problem: t("test_cobertura_counts", { index: fileIndex }) };
    const problem = validateRatioCounts(Number(c), Number(v));
    if (problem !== null) return { ok: false, problem: t("test_cobertura_ratio", { index: fileIndex, covered: c, total: v }) };
    reports.push({ text, elements, fileIndex, validLines: Number(v) });
  }

  const lines = new Map<string, boolean>();
  for (const { text, elements, fileIndex, validLines } of reports) {
    let source = "";
    const sourceIndex = elements.findIndex((tag, i) => tag.name === "source" && !tag.closing && elements[i - 1]?.name === "sources" && !elements[i - 1]?.closing);
    const sourceTag = elements[sourceIndex];
    const sourceEnd = elements[sourceIndex + 1];
    if (sourceTag && !sourceTag.selfClosing && sourceEnd?.closing && sourceEnd.name === "source") {
      source = textBetween(text, sourceTag.end, sourceEnd.start).trim().replace(/\\/g, "/");
    }

    let assembly: string | undefined;
    let file: string | undefined;
    let hasLines = false;
    for (const tag of elements) {
      if (tag.name === "package") {
        assembly = tag.closing || tag.selfClosing ? undefined : attributes(tag.attrs).name;
        file = undefined;
      } else if (tag.name === "class") {
        const filename = tag.closing || tag.selfClosing ? undefined : attributes(tag.attrs).filename?.replace(/\\/g, "/");
        file = filename?.trim() ? filename : undefined;
        if (file) {
          file = path.posix.isAbsolute(file) || /^[a-z]:\//i.test(file) ? path.posix.normalize(file) : path.posix.join(source, file);
        }
      } else if (tag.name === "line" && !tag.closing) {
        const { number, hits } = attributes(tag.attrs);
        const line = Number(number);
        const hitCount = Number(hits);
        if (!assembly?.trim() || !file?.trim() || !/^\d+$/.test(number ?? "") || !Number.isSafeInteger(line) || line === 0 ||
            !/^\d+$/.test(hits ?? "") || !Number.isSafeInteger(hitCount)) {
          return { ok: false, problem: t("test_cobertura_line", { index: fileIndex }) };
        }
        hasLines = true;
        const key = JSON.stringify([assembly, file, line]);
        lines.set(key, hitCount > 0 || lines.get(key) === true);
      }
    }
    if (validLines > 0 && !hasLines) return { ok: false, problem: t("test_cobertura_no_lines", { index: fileIndex }) };
    const root = elements[0];
    const last = elements.at(-1);
    if (root?.selfClosing ? last !== root : last?.name !== "coverage" || !last.closing) {
      return { ok: false, problem: t("test_cobertura_root", { index: fileIndex }) };
    }
  }
  let covered = 0;
  for (const hit of lines.values()) if (hit) covered++;
  return { ok: true, covered, total: lines.size, basis: "lines", format: "cobertura (coverlet)" };
}
