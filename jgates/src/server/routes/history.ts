// History of the open workspace: its local runs with the filters of the screen, the comparison of two runs and the marks
// (baseline, preserved). It reads the data folder only; nothing here touches the project.
import { dirBytes, listRunHeads, listRuns, markRun, type RunHead } from "../../core/artifacts/index.js";
import { compareRuns, coverageOf, findingClass, readComparableResult } from "../../core/results/baseline.js";
import { isInformational } from "../../core/results/wording.js";
import type { ResultFinding, RunResult } from "../../core/run/types.js";
import { translator } from "../../i18n/index.js";
import { HttpError } from "../http.js";
import type { RouteDefinition, ServerContext } from "../types.js";
import { findingComponent } from "./finding-component.js";

const t = translator("history");
const RUN_ID = "^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$";
const LIST_CAP = 500;
const PAGE_QUERY = { type: "string", pattern: "^[0-9]{1,9}$" };
const COMPARE_GROUPS = ["new", "resolved", "kept", "newInformational", "keptInformational", "resolvedInformational", "newReview", "keptReview", "resolvedReview"] as const;

function pageOf(query: Record<string, string>, total: number) {
  const limit = Math.min(Number(query.limit) || LIST_CAP, LIST_CAP);
  const lastPage = Math.max(0, Math.ceil(total / limit) - 1) * limit;
  const requested = Number(query.offset) || 0;
  const offset = requested < total ? requested : lastPage;
  return { offset, limit, total };
}

const distinct = (values: Array<string | null | undefined>): string[] => [...new Set(values.filter((v): v is string => typeof v === "string" && v !== ""))].sort();

type IndexedRun = ReturnType<typeof listRunHeads>[number];

function filterValues(run: IndexedRun, projectDir: string, currentComponentOf: ReturnType<typeof findingComponent>) {
  const { facts, frozenPlan, recordedDir } = run.summary;
  const componentOf = frozenPlan ? findingComponent(projectDir, frozenPlan.components) : currentComponentOf;
  const resolved = facts.map(({ severity, category, component, path }) => ({
    severity,
    category,
    component: component ?? (path === null ? null : componentOf({ location: { path } }, recordedDir ?? undefined)),
  }));
  return {
    facts: resolved,
    severities: distinct(resolved.map((f) => f.severity)),
    categories: distinct(resolved.map((f) => f.category)),
    components: distinct(resolved.map((f) => f.component)),
  };
}

function matchesFinding(query: Record<string, string>, { facts, severities, categories, components }: ReturnType<typeof filterValues>) {
  if (!query.severity && !query.category && !query.component) return true;
  if (query.match === "any-finding") {
    return (!query.severity || severities.includes(query.severity)) &&
      (!query.category || categories.includes(query.category)) &&
      (!query.component || components.includes(query.component));
  }
  return facts.some((fact) =>
    (!query.severity || fact.severity === query.severity) &&
    (!query.category || fact.category === query.category) &&
    (!query.component || fact.component === query.component)
  );
}

function summary(run: IndexedRun, { severities, categories, components }: ReturnType<typeof filterValues>) {
  const { durationMs, approval, complete, profile, scope, commit, attribution, policyHash, findings } = run.summary;
  return {
    runId: run.runId,
    workspaceId: run.workspaceId,
    startedAt: run.startedAt,
    durationMs,
    decision: run.decision,
    approval,
    complete,
    // A reduced run is a partial round (not the full profile); an unfinished one has no final result.
    partial: run.partial || run.reduced,
    reduced: run.reduced,
    unfinished: run.partial,
    running: run.alive,
    bytes: dirBytes(run.dir),
    baseline: run.marks.baseline,
    preserved: run.marks.preserved,
    profile,
    scope,
    commit,
    attribution,
    policyHash,
    findings,
    severities,
    categories,
    components,
  };
}

function findRun(server: ServerContext, runId: string): RunHead {
  const run = listRunHeads(server.home, server.workspace.id).find((r) => r.runId === runId);
  if (!run) throw new HttpError(404, "RUN_NOT_FOUND", t("history_run_not_found", { runId }), t("history_run_not_found_fix"));
  return run;
}

const brief = (f: ResultFinding) => ({
  fingerprint: f.fingerprint ?? null,
  tool: f.tool,
  ruleId: f.ruleId,
  severity: f.normalizedSeverity,
  category: f.category ?? null,
  message: f.message,
  path: f.location?.path ?? null,
  line: f.location?.line ?? null,
  blocking: f.blocking,
  ...(f.review === true ? { review: true } : {}),
  ...(isInformational(f) ? { informational: true } : {}),
});

export const routes: RouteDefinition[] = [
  {
    method: "GET",
    path: "/api/history",
    query: {
      type: "object",
      properties: {
        offset: PAGE_QUERY, limit: PAGE_QUERY, result: { enum: ["all", "passed", "pending"] },
        severity: { type: "string" }, category: { type: "string" }, component: { type: "string" },
        match: { enum: ["same-finding", "any-finding"] },
      },
      additionalProperties: false,
    },
    handler({ query, server }) {
      const currentComponentOf = findingComponent(server.projectDir);
      const runs = listRunHeads(server.home, server.workspace.id)
        .map((run) => ({ run, values: filterValues(run, server.projectDir, currentComponentOf) }));
      const filtered = runs.filter(({ run, values }) => (
        (query.result !== "passed" || run.decision === "passed") &&
        (query.result !== "pending" || run.decision !== "passed") &&
        matchesFinding(query, values)
      ));
      const page = pageOf(query, filtered.length);
      return {
        status: 200,
        json: {
          schemaVersion: 1,
          status: "OK",
          workspace: server.workspace,
          runs: filtered.slice(page.offset, page.offset + page.limit).map(({ run, values }) => summary(run, values)),
          page: { ...page, unfilteredTotal: runs.length },
          filters: {
            severities: distinct(runs.flatMap(({ values }) => values.severities)),
            categories: distinct(runs.flatMap(({ values }) => values.categories)),
            components: distinct(runs.flatMap(({ values }) => values.components)),
          },
        },
      };
    },
  },
  {
    // The run `head` against the run `base`: new, resolved and kept findings, with the warnings that say when the two
    // are not a like-for-like comparison (policy, rules or scope changed, a reduced or partial run).
    method: "GET",
    path: "/api/history/compare",
    query: {
      type: "object",
      properties: {
        base: { type: "string", pattern: RUN_ID }, head: { type: "string", pattern: RUN_ID },
        group: { enum: [...COMPARE_GROUPS, "unverified"] }, offset: PAGE_QUERY, limit: PAGE_QUERY,
      },
      required: ["base", "head"],
      additionalProperties: false,
    },
    handler({ query, server }) {
      if (query.base === query.head) throw new HttpError(400, "COMPARE_SAME_RUN", t("history_compare_same"), t("history_compare_same_fix"));
      const baseRun = findRun(server, query.base as string);
      const headRun = findRun(server, query.head as string);
      const readFinished = (run: RunHead): RunResult => {
        const result = readComparableResult(run.dir);
        if (!result || coverageOf(result) === "unfinished") {
          throw new HttpError(422, "RUN_UNFINISHED", t("history_run_unfinished", { runId: run.runId }), t("history_run_unfinished_fix"));
        }
        return result;
      };
      const { summary: cmp, added, kept, resolved, unverified } = compareRuns(readFinished(baseRun), readFinished(headRun));
      const blocking = (finding: ResultFinding) => findingClass(finding) === "blocking";
      const informational = (finding: ResultFinding) => findingClass(finding) === "informational";
      const review = (finding: ResultFinding) => findingClass(finding) === "review";
      const lists = {
        new: added.filter(blocking), kept: kept.filter(blocking), resolved: resolved.filter(blocking),
        newInformational: added.filter(informational), keptInformational: kept.filter(informational), resolvedInformational: resolved.filter(informational),
        newReview: added.filter(review), keptReview: kept.filter(review), resolvedReview: resolved.filter(review),
        unverified,
      };
      if (query.group) {
        const list = lists[query.group as keyof typeof lists];
        const page = pageOf(query, list.length);
        return { status: 200, json: { schemaVersion: 1, status: "OK", page, items: list.slice(page.offset, page.offset + page.limit).map(brief) } };
      }
      const limit = pageOf(query, 0).limit;
      return {
        status: 200,
        json: {
          schemaVersion: 1,
          status: "OK",
          base: baseRun.runId,
          head: headRun.runId,
          comparable: cmp.comparable,
          warnings: cmp.warnings,
          dimensions: cmp.dimensions,
          classes: cmp.classes,
          unverifiedCount: cmp.unverifiedCount,
          unverified: unverified.slice(0, limit).map(brief),
          counts: Object.fromEntries(COMPARE_GROUPS.map((group) => [group, lists[group].length])),
          ...Object.fromEntries(COMPARE_GROUPS.map((group) => [group, lists[group].slice(0, limit).map(brief)])),
        },
      };
    },
  },
  {
    // baseline is one per workspace (setting it clears the other); preserved keeps a run out of the retention.
    method: "POST",
    path: "/api/history/:runId/marks",
    params: { type: "object", properties: { runId: { type: "string", pattern: RUN_ID } }, required: ["runId"] },
    body: {
      type: "object",
      properties: { baseline: { type: "boolean" }, preserved: { type: "boolean" } },
      additionalProperties: false,
      minProperties: 1,
    },
    handler({ params, body, server }) {
      const patch = body as { baseline?: boolean; preserved?: boolean };
      const run = findRun(server, params.runId as string);
      if (patch.baseline === true && run.partial) throw new HttpError(422, "RUN_UNFINISHED", t("history_run_unfinished", { runId: run.runId }), t("history_run_unfinished_fix"));
      if (patch.baseline === true) {
        for (const other of listRuns(server.home, server.workspace.id)) {
          if (other.marks.baseline && other.runId !== run.runId) markRun(server.home, other.workspaceId, other.runId, { baseline: false });
        }
      }
      const marks = markRun(server.home, run.workspaceId, run.runId, patch);
      server.log(`marks ${run.runId} baseline=${marks.baseline} preserved=${marks.preserved}`);
      return { status: 200, json: { schemaVersion: 1, status: "OK", runId: run.runId, baseline: marks.baseline, preserved: marks.preserved } };
    },
  },
];
