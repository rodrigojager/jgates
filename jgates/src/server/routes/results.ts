// Results of finished (or partial) runs of this workspace for the Resultado screen: the document, the run before it, the
// logs of the steps (paged), JSON/SARIF export, the safe context for an agent, and opening the run folder.
// Look up the run id in the same workspace lineage that History uses.
import { localizeResult } from "../../core/results/localize.js";
import { runMascots } from "../mascots.js";
import fs from "node:fs";
import path from "node:path";
import { buildAgentContext, scrub } from "../../core/agent-context/index.js";
import { workspaceDir, workspaceLineage } from "../../core/home/index.js";
import { listRunHeads } from "../../core/artifacts/index.js";
import { approvalWording, approvalWordingParams, compareWithPrevious, componentsOfPlan, toSarif } from "../../core/results/index.js";
import { classCountsOf } from "../../core/results/baseline.js";
import { readLogPage } from "../../core/results/log-page.js";
import { attemptedChecks, newChecks, toolsOfStages } from "../../core/results/new-checks.js";
import { RESULT_FILE } from "../../core/run/index.js";
import type { RunResult } from "../../core/run/types.js";
import { openInBrowser } from "../browser.js";
import { refuse } from "../http.js";
import { RUN_ID_PATTERN } from "../runs.js";
import type { RouteDefinition, ServerContext } from "../types.js";
import { findingComponent } from "./finding-component.js";

const MAX_LOG_PAGE = 64 * 1024;
const LOG_NAME = "^[A-Za-z0-9][A-Za-z0-9._#@-]{0,150}\\.log$";

const runParams = { type: "object", properties: { runId: { type: "string", pattern: RUN_ID_PATTERN } }, required: ["runId"], additionalProperties: false };

function runDirOf(server: ServerContext, runId: string): string {
  for (const id of workspaceLineage(server.home, server.workspace.id)) {
    const dir = path.join(workspaceDir(server.home, id), "runs", runId);
    try {
      if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return dir;
    } catch {
      // An unavailable folder at one workspace path must not hide runs at the other paths.
    }
  }
  throw refuse(404, "RUN_NOT_FOUND");
}

function readResult(server: ServerContext, runId: string): { dir: string; result: RunResult } {
  const dir = runDirOf(server, runId);
  try {
    const file = path.join(dir, RESULT_FILE);
    if (!fs.lstatSync(file).isFile()) throw new Error("not a file");
    return { dir, result: JSON.parse(fs.readFileSync(file, "utf8")) as RunResult };
  } catch {
    throw refuse(404, "RUN_NOT_FOUND");
  }
}

/** "Approved with N waivers" for the screens: the kind and its numbers, from the one function every surface uses (also for an old stored result). */
function approvalOf(result: RunResult): { kind: string; waivers: number; findings: number; more: number } {
  const wording = approvalWording(result);
  return { kind: wording.kind, ...approvalWordingParams(wording) };
}

/** The run before this one in the history of the workspace, and whether the policy (or anything else) differs. */
function previousOf(server: ServerContext, result: RunResult): Record<string, unknown> | null {
  const runs = listRunHeads(server.home, server.workspace.id);
  const index = runs.findIndex((r) => r.runId === result.runId);
  const before = index >= 0 ? runs.slice(index + 1).find((r) => !r.partial) : undefined;
  if (!before) return null;
  let other: RunResult | null = null;
  try {
    other = JSON.parse(fs.readFileSync(path.join(before.dir, RESULT_FILE), "utf8")) as RunResult;
  } catch {
    other = null;
  }
  if (!other) return null;
  // The hashes of the analysis and the waivers in force (core/results/previous.ts).
  const { comparable, changed, policyChanged, waiversChanged } = compareWithPrevious(result, other);
  // The checks this validation ran that the one before did not (named; the screen says "N checks are new").
  const previousTools = toolsOfStages(other.stages);
  return {
    runId: before.runId, startedAt: before.startedAt, decision: before.decision, comparable, changed, policyChanged, waiversChanged,
    newChecks: newChecks(attemptedChecks(result.stages), previousTools),
    newChecksBasis: previousTools === null ? "unavailable" : "known",
  };
}

export const routes: RouteDefinition[] = [
  {
    method: "GET",
    path: "/api/results/:runId",
    params: runParams,
    handler({ params, server }) {
      const { dir, result } = readResult(server, params.runId as string);
      const frozen = componentsOfPlan(dir);
      const componentOf = findingComponent(server.projectDir, frozen);
      let usedCurrentLayout = false;
      const findings = (result.findings ?? []).map((finding) => {
        const component = componentOf(finding, result.workspace?.path);
        if (!component || component === finding.component) return finding;
        if (frozen === null) usedCurrentLayout = true;
        return { ...finding, component };
      });
      const baseline = result.baseline ? { ...result.baseline, classes: classCountsOf(result.baseline) } : undefined;
      return { status: 200, json: { schemaVersion: 1, status: "OK", result: { ...localizeResult(result), findings, approval: approvalOf(result), ...(baseline ? { baseline } : {}) }, mascots: runMascots(server, result.runId, result, { orphan: result.partial === true, runDir: dir }), previous: previousOf(server, result), ...(usedCurrentLayout ? { componentBasis: "current-layout" } : {}) } };
    },
  },
  {
    method: "GET",
    path: "/api/results/:runId/agent-context",
    params: runParams,
    handler({ params, server }) {
      const { result } = readResult(server, params.runId as string);
      return { status: 200, json: { schemaVersion: 1, status: "OK", agentContext: buildAgentContext(result) } };
    },
  },
  {
    method: "GET",
    path: "/api/results/:runId/export",
    params: runParams,
    query: { type: "object", properties: { format: { enum: ["json", "sarif"] } }, additionalProperties: false },
    handler({ params, query, server }) {
      const { result } = readResult(server, params.runId as string);
      const format = query.format === "sarif" ? "sarif" : "json";
      return { status: 200, json: { schemaVersion: 1, status: "OK", format, filename: `${result.runId}.${format === "sarif" ? "sarif" : "json"}`, document: format === "sarif" ? toSarif(result) : result } };
    },
  },
  {
    method: "GET",
    path: "/api/results/:runId/logs",
    params: runParams,
    handler({ params, server }) {
      const dir = path.join(runDirOf(server, params.runId as string), "logs");
      let names: string[] = [];
      try {
        names = fs.readdirSync(dir).filter((n) => new RegExp(LOG_NAME).test(n));
      } catch {
        names = [];
      }
      const logs = names.sort().flatMap((name) => {
        try {
          const st = fs.lstatSync(path.join(dir, name));
          return st.isFile() ? [{ name, bytes: st.size }] : [];
        } catch {
          return [];
        }
      });
      return { status: 200, json: { schemaVersion: 1, status: "OK", logs } };
    },
  },
  {
    method: "GET",
    path: "/api/results/:runId/logs/:name",
    params: { type: "object", properties: { runId: { type: "string", pattern: RUN_ID_PATTERN }, name: { type: "string", pattern: LOG_NAME } }, required: ["runId", "name"], additionalProperties: false },
    query: { type: "object", properties: { offset: { type: "string", pattern: "^[0-9]{1,12}$" }, limit: { type: "string", pattern: "^[0-9]{1,6}$" } }, additionalProperties: false },
    handler({ params, query, server }) {
      const file = path.join(runDirOf(server, params.runId as string), "logs", params.name as string);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(file);
      } catch {
        throw refuse(404, "RUN_NOT_FOUND");
      }
      if (!st.isFile()) throw refuse(404, "RUN_NOT_FOUND");
      const offset = Number(query.offset ?? "0");
      const limit = Math.min(Number(query.limit ?? String(MAX_LOG_PAGE)) || MAX_LOG_PAGE, MAX_LOG_PAGE);
      const page = readLogPage(file, offset, limit);
      // Tool output can carry secrets or personal data, so scrub every page.
      return { status: 200, json: { schemaVersion: 1, status: "OK", name: params.name, ...page, text: scrub(page.text) } };
    },
  },
  {
    method: "POST",
    path: "/api/results/:runId/open-folder",
    params: runParams,
    handler({ params, server }) {
      const dir = runDirOf(server, params.runId as string);
      const opened = openInBrowser(dir);
      return { status: 200, json: { schemaVersion: 1, status: "OK", opened, path: dir } };
    },
  },
];
