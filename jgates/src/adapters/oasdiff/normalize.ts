// Normalizes the JSON of `oasdiff breaking --format json` (fixtures of 1.36.0 in tests/fixtures/oasdiff/recorded) into
// result findings. Fail-closed: anything but a list of changes with an id, a text and a level proves nothing (an empty
// list is the compatible answer). The level of oasdiff is 1 (info), 2 (warn) or 3 (err); which levels block is the
// failOn setting of the instance.
import { contentHash } from "../../core/ids/index.js";
import type { NormalizedSeverity, ResultFinding } from "../../core/run/types.js";
import { translator } from "../../i18n/index.js";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

export const FAIL_ON_LEVELS = ["ERR", "WARN"] as const;
export type FailOn = (typeof FAIL_ON_LEVELS)[number];

export interface OasdiffParse {
  ok: boolean;
  findings: ResultFinding[];
  /** Why the output could not be interpreted. */
  problem?: string;
}

const LEVELS: Record<string, { native: string; normalized: NormalizedSeverity; rank: number }> = {
  "1": { native: "info", normalized: "info", rank: 1 },
  "2": { native: "warn", normalized: "medium", rank: 2 },
  "3": { native: "err", normalized: "high", rank: 3 },
  info: { native: "info", normalized: "info", rank: 1 },
  warn: { native: "warn", normalized: "medium", rank: 2 },
  warning: { native: "warn", normalized: "medium", rank: 2 },
  err: { native: "err", normalized: "high", rank: 3 },
  error: { native: "err", normalized: "high", rank: 3 },
};

type SourceSide = "base" | "target";

interface OasdiffParseOptions {
  stageId: string;
  version: string | null;
  specPath: string;
  failOn: FailOn;
  // Callers without workspace context keep the configured path.
  locate?: (file: string, side: SourceSide) => string;
  baseLabel?: string | null;
}

const coordinate = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;

function readOrigin(source: unknown, side: SourceSide, opts: OasdiffParseOptions) {
  if (!isRec(source)) return null;
  const file = str(source.file);
  return {
    path: file && opts.locate ? opts.locate(file, side) : opts.specPath,
    line: coordinate(source.line),
    column: coordinate(source.column),
    endLine: coordinate(source.endLine),
    endColumn: coordinate(source.endColumn),
  };
}

function formatPosition(line?: number, column?: number): string {
  return line === undefined ? "" : `:${line}${column === undefined ? "" : `:${column}`}`;
}

export function parseOasdiffOutput(stdout: string, opts: OasdiffParseOptions): OasdiffParse {
  const t = translator("oasdiff");
  let doc: unknown;
  try {
    doc = JSON.parse(stdout);
  } catch (error) {
    return { ok: false, findings: [], problem: error instanceof Error ? error.message : String(error) };
  }
  // Older and newer oasdiff print `null` for "no changes".
  if (doc === null) return { ok: true, findings: [] };
  if (!Array.isArray(doc)) return { ok: false, findings: [], problem: "the document is not a list of changes" };
  const threshold = opts.failOn === "WARN" ? 2 : 3;
  const findings: ResultFinding[] = [];
  for (const [index, entry] of doc.entries()) {
    const id = isRec(entry) ? str(entry.id) : null;
    const text = isRec(entry) ? str(entry.text) : null;
    const rawLevel = isRec(entry) ? entry.level : undefined;
    if (!isRec(entry) || !id || !text || (typeof rawLevel !== "number" && typeof rawLevel !== "string")) {
      return { ok: false, findings: [], problem: `change ${index} has no id, text or level` };
    }
    // An unknown level blocks: nothing the tool says it cannot qualify may count as favorable.
    const level = LEVELS[String(rawLevel).trim().toLowerCase()];
    const normalized: NormalizedSeverity = level?.normalized ?? "unknown";
    const blocking = level ? level.rank >= threshold : true;
    const operation = str(entry.operation);
    const apiPath = str(entry.path);
    const source = readOrigin(entry.source, "target", opts);
    const baseSource = readOrigin(entry.baseSource, "base", opts);
    const origin = source ?? baseSource;
    let message = `${text}${operation && apiPath ? ` (${operation} ${apiPath})` : ""}`;
    let evidence: string | undefined;
    if (baseSource) {
      const start = formatPosition(baseSource.line, baseSource.column);
      const end = formatPosition(baseSource.endLine, baseSource.endColumn);
      const range = start && end ? `${start}-${end.slice(1)}` : start;
      evidence = t("oasdiff_finding_base_side", {
        label: opts.baseLabel ? `${opts.baseLabel} ` : "",
        location: `${baseSource.path}${range}`,
      });
      if (!source) message += ` (${evidence})`;
    }
    const line = origin?.line;
    const column = origin?.column;
    findings.push({
      stageId: opts.stageId,
      tool: "oasdiff",
      ...(opts.version ? { toolVersion: opts.version } : {}),
      ruleId: id,
      category: "api-compatibility",
      severity: level?.native ?? String(rawLevel),
      normalizedSeverity: normalized,
      message,
      location: { path: origin?.path ?? opts.specPath, ...(line !== undefined ? { line } : {}), ...(column !== undefined ? { column } : {}) },
      ...(evidence !== undefined ? { evidence } : {}),
      fingerprint: contentHash({ tool: "oasdiff", rule: id, spec: opts.specPath, operation, path: apiPath, text }),
      origin: "oasdiff",
      blocking,
      ...(blocking ? { blockingReason: "blocking-tool" as const } : {}),
      waived: false,
    });
  }
  return { ok: true, findings };
}
