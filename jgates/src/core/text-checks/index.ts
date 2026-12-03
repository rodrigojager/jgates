// The text-check core every native text check uses (ADR-0004, ADR-0032, ADR-0033): it walks the project, classifies
// files, reads them within the limits, parses JSON, JSONC and TOML, answers Git facts, runs the enabled rules within the
// time budget and turns hits into findings. It knows no rule; each adapter brings its classifier, rules and texts.
import path from "node:path";
import { gitFactsFor } from "./git.js";
import { TEXT_CHECK_LIMITS } from "./limits.js";
import { projectFile, readBounded, type ReadOutcome } from "./read.js";
import { parseStructured } from "./structured.js";
import type { Classifier, RuleContext, TextCheckResult, TextFile, TextRule } from "./types.js";
import { walkProject } from "./walk.js";

export type * from "./types.js";
export { TEXT_CHECK_LIMITS } from "./limits.js";
export { maskValue, toFindings, TEXT_FINDING_FINGERPRINT_VERSION, type FindingInput } from "./finding.js";
export { gitFactsFor } from "./git.js";
export { CORE_SKIPPED_FOLDERS } from "./walk.js";

export interface TextCheckInput {
  root: string;
  classifier: Classifier;
  rules: readonly TextRule[];
  enabled: ReadonlySet<string>;
  options: Record<string, unknown>;
  /** `workspace.exclude` of the configuration, matched as path-or-parent globs. */
  exclude: readonly string[];
  signal?: AbortSignal;
  /** The environment Git runs with; the process's by default. */
  env?: NodeJS.ProcessEnv;
}

/** Runs the enabled rules on every classified file of the project, within the limits and the time budget. */
export function runTextCheck(input: TextCheckInput): TextCheckResult {
  const started = Date.now();
  const deadline = started + TEXT_CHECK_LIMITS.budgetMs;
  const root = path.resolve(input.root);
  const rules = input.rules.filter((r) => input.enabled.has(r.id));
  const result: TextCheckResult = { files: 0, checked: 0, rulesRun: rules.map((r) => r.id), hits: [], unassessed: [] };

  input.signal?.throwIfAborted();
  const walked = walkProject(root, input.classifier, input.exclude, deadline);
  result.files = walked.paths.length;
  result.unassessed.push(...walked.unassessed);
  if (rules.length === 0) return result;

  const kinds = new Set(rules.flatMap((r) => r.appliesTo));
  const targets = walked.paths.filter((p) => kinds.has(p.kind));
  const gitKinds = new Set(input.classifier.gitKinds ?? []);
  const git = gitFactsFor(root, input.env ?? process.env, targets.filter((p) => gitKinds.has(p.kind)).map((p) => p.path));
  const ctx: RuleContext = {
    options: Object.freeze({ ...input.options }),
    git,
    paths: walked.paths,
    readText(rel) {
      const abs = projectFile(root, rel);
      if (!abs) return null;
      const read = readBounded(abs);
      return read.ok ? read.text : null;
    },
  };

  for (let index = 0; index < targets.length; index++) {
    input.signal?.throwIfAborted();
    const target = targets[index] as (typeof targets)[number];
    if (Date.now() > deadline) {
      for (const rest of targets.slice(index)) result.unassessed.push({ path: rest.path, reason: "time-budget", detail: `${TEXT_CHECK_LIMITS.budgetMs} ms` });
      break;
    }
    const abs = projectFile(root, target.path);
    const read: ReadOutcome = abs ? readBounded(abs) : { ok: false, reason: "unreadable" };
    if (!read.ok) {
      result.unassessed.push({ path: target.path, reason: read.reason, ...(read.detail !== undefined ? { detail: read.detail } : {}) });
      continue;
    }
    const file: TextFile = { path: target.path, kind: target.kind, text: read.text, lines: read.lines };
    const format = input.classifier.structured(target.kind);
    if (format) {
      const parsed = parseStructured(format, read.text, read.lines);
      // A structured file the check cannot parse is not a finding: it is named as not assessed (ADR-0032), and only
      // the rules that read its text still run on it.
      if (parsed.ok) file.structured = parsed.doc;
      else result.unassessed.push({ path: target.path, reason: parsed.reason, ...(parsed.detail !== undefined ? { detail: parsed.detail } : {}) });
    }
    result.checked += 1;
    for (const rule of rules) {
      if (!rule.appliesTo.includes(target.kind)) continue;
      for (const hit of rule.evaluate(file, ctx)) result.hits.push({ ...hit, rule: rule.id, path: target.path });
    }
  }
  return result;
}
