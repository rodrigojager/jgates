import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { cacheDir } from "./index.js";
import type { RevisionRef } from "../snapshot/revision.js";
import type { ResultFinding, ResultStage } from "../run/types.js";

export interface BaseResultEntry {
  schemaVersion: 1;
  key: string;
  createdAt: string;
  version: string;
  base: RevisionRef;
  tree: string;
  runId: string;
  targetRunId: string;
  steps: Array<{ stageId: string; state: ResultStage["state"]; interpreted: boolean; reason: string | null }>;
  findings: ResultFinding[];
}

const baseDir = (home: string, workspaceId: string): string => path.join(cacheDir(home, workspaceId), "base");
const fileName = (key: string): string => key.replace(/^sha256:/, "") + ".json";

function reusable(entry: BaseResultEntry): boolean {
  return Array.isArray(entry.steps) && entry.steps.length > 0 &&
    entry.steps.every((step) => step?.state === "completed" && step.interpreted === true && typeof step.stageId === "string") &&
    Array.isArray(entry.findings) && entry.findings.every((f) =>
      f && typeof f.stageId === "string" && typeof f.tool === "string" && typeof f.ruleId === "string" &&
      typeof f.fingerprint === "string" && typeof f.blocking === "boolean" &&
      (f.location?.path === undefined || typeof f.location.path === "string"));
}

export function readBaseResult(home: string, workspaceId: string, key: string): BaseResultEntry | null {
  if (!/^sha256:[a-f0-9]{64}$/.test(key)) return null;
  try {
    const entry = JSON.parse(fs.readFileSync(path.join(baseDir(home, workspaceId), fileName(key)), "utf8")) as BaseResultEntry;
    return entry.schemaVersion === 1 && entry.key === key && typeof entry.runId === "string" &&
      typeof entry.createdAt === "string" && Number.isFinite(Date.parse(entry.createdAt)) && reusable(entry) ? entry : null;
  } catch {
    return null;
  }
}

export function writeBaseResult(home: string, workspaceId: string, entry: BaseResultEntry): void {
  if (!/^sha256:[a-f0-9]{64}$/.test(entry.key) || !reusable(entry)) return;
  const dir = baseDir(home, workspaceId);
  const file = path.join(dir, fileName(entry.key));
  const pending = file + "." + randomUUID() + ".tmp";
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(pending, JSON.stringify(entry) + "\n", { mode: 0o600 });
    fs.renameSync(pending, file);
    const entries = fs.readdirSync(dir).filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
      .map((name) => ({ name, time: fs.statSync(path.join(dir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
      .sort((a, b) => b.time - a.time || a.name.localeCompare(b.name));
    for (const old of entries.slice(100)) fs.rmSync(path.join(dir, old.name), { force: true });
  } catch {
    try { fs.rmSync(pending, { force: true }); } catch { /* Cache writes are best effort. */ }
  }
}
