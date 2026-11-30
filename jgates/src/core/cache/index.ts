// Cache of step results with demonstrable validity.
// A step is served from the cache only when everything it depends on is known and identical to the run that produced
// the result: the version of JGates, the content of the analyzed files (outputs, caches and reports are not part of
// it, so changing only them never invalidates anything), the step's own material (commands, tool versions, rules,
// scope, configuration, policy, templates, profile) and the files its configurations import. When any input is not
// identifiable (a dynamic import, the environment, the network, a tool that may change the code, a folder too big
// for the manifest) the step runs every time and the result says why. A reused stage carries `cache.status:
// "reused"` with the run and the date of the origin; nothing the cache holds ever makes a run pass by itself: the
// decision is computed again from the stages, fail-closed, as for any other run.
import fs from "node:fs";
import path from "node:path";
import { translator } from "../../i18n/index.js";
import { contentHash } from "../ids/index.js";
import type { AdapterOutput, ResultStage, StageCacheInfo } from "../run/types.js";
import { traceConfigs, type ConfigTrace, type Untraceable } from "./trace.js";

export * from "./trace.js";
export * from "./base-results.js";

export const CACHE_SCHEMA_VERSION = 1;
const MAX_ENTRIES = 500;
const INERT = new Set(["disabled", "not_applicable"]);
/** States whose result says something about the code; the others (error, blocked, cancelled...) never enter. */
const STORABLE = new Set(["completed", "not_applicable", "disabled"]);

/** What the caller knows about a step: the material of its key, its configurations and what blocks the cache. */
export interface CacheSubject {
  /** Everything that makes the step's result what it is, as plain data. */
  material: unknown;
  /** Configuration files (workspace-relative) whose imports are inputs of the step. */
  configs: string[];
  /** Reasons the caller already knows make the step not cacheable. */
  blockers: Array<{ code: string; message: string }>;
}

export interface CacheEntry {
  schemaVersion: 1;
  key: string;
  stepId: string;
  runId: string;
  createdAt: string;
  version: string;
  output: AdapterOutput;
}

export interface RunCacheOptions {
  home: string;
  workspaceId: string;
  runId: string;
  /** Folder of this run; the artifacts of a reused step are copied into it from the run that produced them. */
  runDir: string;
  /** Folder the steps read (the workspace or the snapshot of the commit). */
  root: string;
  /** Hash of the input manifest taken before the steps. */
  inputsHash: string;
  /** Whether the manifest traces every input. */
  inputsTraceable: boolean;
  inputsUntraceableCode?: "INPUTS_UNREADABLE" | "INPUTS_NOT_MATERIALIZED";
  version: string;
  now?: () => Date;
  /** false: nothing is read or written. */
  enabled?: boolean;
}

export const cacheDir = (home: string, workspaceId: string): string => path.join(home, "workspaces", workspaceId, "cache");

const stripStage = (s: ResultStage): ResultStage => {
  const { execution: _execution, cache: _cache, ...rest } = s;
  return rest;
};

export class RunCache {
  readonly enabled: boolean;
  private readonly pending: CacheEntry[] = [];
  private readonly dir: string;
  private readonly now: () => Date;

  constructor(private readonly opts: RunCacheOptions) {
    this.enabled = opts.enabled !== false;
    this.dir = cacheDir(opts.home, opts.workspaceId);
    this.now = opts.now ?? (() => new Date());
  }

  private file(key: string): string {
    return path.join(this.dir, key.replace(/[^a-z0-9]/gi, "_") + ".json");
  }

  lookup(key: string): CacheEntry | null {
    try {
      const entry = JSON.parse(fs.readFileSync(this.file(key), "utf8")) as CacheEntry;
      if (entry.schemaVersion !== CACHE_SCHEMA_VERSION || entry.key !== key || !Array.isArray(entry.output?.stages) || typeof entry.runId !== "string") return null;
      return entry;
    } catch {
      return null;
    }
  }

  /** The key of a step, from the inputs of the run and the step's material and traced imports. */
  keyOf(stepId: string, subject: CacheSubject, trace: ConfigTrace): string {
    return contentHash({
      v: CACHE_SCHEMA_VERSION,
      version: this.opts.version,
      inputs: this.opts.inputsHash,
      step: stepId,
      material: subject.material,
      imports: trace.files,
    });
  }

  private mark(output: AdapterOutput, info: StageCacheInfo): AdapterOutput {
    return { ...output, stages: output.stages.map((s) => (INERT.has(s.state) ? s : { ...s, cache: info })) };
  }

  /**
   * Runs a step through the cache: a hit returns the stored output without running anything; a miss or a step that
   * can not be cached runs `execute`, and every stage says which of the two happened and why.
   */
  async wrap(stepId: string, subject: CacheSubject | undefined, execute: () => Promise<AdapterOutput>): Promise<AdapterOutput> {
    if (!this.enabled || !subject) return execute();
    const t = translator("cache");
    const trace = traceConfigs(this.opts.root, subject.configs);
    const reasons: Array<{ code: string; message: string }> = [...subject.blockers];
    if (!this.opts.inputsTraceable) {
      const code = this.opts.inputsUntraceableCode ?? "INPUTS_TRUNCATED";
      reasons.push({ code, message: t(`cache_reason_${code.toLowerCase()}`) });
    }
    for (const u of trace.untraceable) reasons.push({ code: u.code, message: t(`cache_reason_${u.code.toLowerCase()}`, { file: u.file }) });
    if (reasons.length > 0) {
      const output = await execute();
      return this.mark(output, { status: "uncacheable", code: reasons[0]!.code, reason: reasons.map((r) => r.message).join(" ") });
    }
    const key = this.keyOf(stepId, subject, trace);
    const hit = this.lookup(key);
    if (hit) {
      const { output, missing } = this.inherit(stepId, hit);
      if (missing.length === 0) {
        return this.mark(output, {
          status: "reused",
          runId: hit.runId,
          at: hit.createdAt,
          key,
          reason: t("cache_reused", { runId: hit.runId, at: hit.createdAt }),
        });
      }
    }
    const output = await execute();
    const marked = this.mark(output, hit
      ? { status: "executed", key, code: "EVIDENCE_LOST", reason: t("cache_reason_evidence_lost", { runId: hit.runId }) }
      : { status: "executed", key, reason: t("cache_executed") });
    if (output.stages.length > 0 && output.stages.every((s) => STORABLE.has(s.state) && s.interpreted !== false)) {
      this.pending.push({
        schemaVersion: CACHE_SCHEMA_VERSION,
        key,
        stepId,
        runId: this.opts.runId,
        createdAt: "",
        version: this.opts.version,
        output: { ...output, stages: output.stages.map(stripStage) },
      });
    }
    return marked;
  }

  /**
   * Check all promised evidence before copying it. A step's own outputs directory may also contain supporting
   * files that aren't listed individually.
   */
  private inherit(stepId: string, hit: CacheEntry): { output: AdapterOutput; missing: string[] } {
    const { output } = hit;
    const runDir = path.resolve(this.opts.runDir);
    const runsDir = path.dirname(runDir);
    const originDir = path.resolve(runsDir, hit.runId);
    if (path.dirname(originDir) !== runsDir) return { output, missing: ["."] };
    try {
      if (!fs.statSync(originDir).isDirectory()) return { output, missing: ["."] };
    } catch {
      return { output, missing: ["."] };
    }

    const stepOutputs = path.join("outputs", stepId);
    const artifacts = new Set([...output.logs, ...output.outputs].map((rel) => path.normalize(rel)));
    if (fs.existsSync(path.join(originDir, stepOutputs))) artifacts.add(stepOutputs);
    const missing = [...artifacts].filter((rel) => {
      const from = path.resolve(originDir, rel);
      const to = path.resolve(runDir, rel);
      if (!from.startsWith(originDir + path.sep) || !to.startsWith(runDir + path.sep)) return true;
      try {
        fs.accessSync(from, fs.constants.R_OK);
        return false;
      } catch {
        return true;
      }
    });
    if (missing.length > 0) return { output, missing };

    const created = new Set<string>();
    for (const rel of artifacts) {
      const to = path.resolve(runDir, rel);
      try {
        const parent = path.dirname(to);
        const firstCreated = fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
        if (firstCreated !== undefined) {
          // On Windows, mkdir can return a namespaced spelling of the same path.
          const fromFirst = path.relative(path.toNamespacedPath(firstCreated), path.toNamespacedPath(parent));
          const dirs = [parent];
          for (const part of fromFirst.split(path.sep)) {
            if (part) dirs.push(path.dirname(dirs[dirs.length - 1]!));
          }
          for (const dir of dirs.reverse()) created.add(dir);
        }
        fs.cpSync(path.resolve(originDir, rel), to, {
          recursive: true,
          force: false,
          errorOnExist: false,
          filter: (_source, target) => {
            const existing = fs.lstatSync(target, { throwIfNoEntry: false });
            if (!existing) created.add(target);
            return !existing?.isSymbolicLink();
          },
        });
        fs.accessSync(to, fs.constants.R_OK);
      } catch {
        // Retention or an I/O failure can interrupt a copy after the preflight.
        for (const target of [...created].reverse()) {
          try {
            const stat = fs.lstatSync(target, { throwIfNoEntry: false });
            if (stat?.isDirectory()) fs.rmdirSync(target);
            else if (stat) fs.unlinkSync(target);
          } catch {
            /* Best effort cleanup of paths created by this hit. */
          }
        }
        return { output, missing: [rel] };
      }
    }
    return { output, missing: [] };
  }

  /** Writes what the run produced. Called only when the analyzed inputs did not change during the run. */
  commit(): number {
    if (!this.enabled || this.pending.length === 0) return 0;
    let written = 0;
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const createdAt = this.now().toISOString();
      for (const entry of this.pending) {
        const file = this.file(entry.key);
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ ...entry, createdAt }) + "\n", { mode: 0o600 });
        fs.renameSync(tmp, file);
        written += 1;
      }
      this.prune();
    } catch {
      /* the cache is an optimization: a store that fails costs a re-run, never a wrong answer */
    }
    this.pending.length = 0;
    return written;
  }

  /** Drops the pending entries (the run was cancelled or its inputs changed while it ran). */
  discard(): void {
    this.pending.length = 0;
  }

  private prune(): void {
    const files = fs
      .readdirSync(this.dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => ({ f, t: fs.statSync(path.join(this.dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const old of files.slice(MAX_ENTRIES)) fs.rmSync(path.join(this.dir, old.f), { force: true });
  }
}

export type { Untraceable };
