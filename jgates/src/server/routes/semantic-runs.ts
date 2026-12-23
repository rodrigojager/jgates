// Independent Semantic runs through the API: the plan, the history, one run (state, result, identity), its ordered
// events by cursor, starting one and cancelling it. They drive the same service as `jgates semantic` (core/semantic):
// a run started here is the CLI (`jgates semantic run --run-id <sem_...> --json`) in a child process, as the Quality
// runs are, and a cancel is the same cancel request the CLI writes (the running process stops its own children and
// keeps its partial evidence). The Quality routes (/api/runs) never list, start or cancel a Semantic run.
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readEvents } from "../../core/events/index.js";
import { newGateRunId } from "../../core/gates/ids.js";
import { forceStop } from "../../core/runner/tree.js";
import {
  MAX_SELECTED_METHODS,
  METHOD_ID_PATTERN,
  SEMANTIC_EVENTS_FILE,
  SEMANTIC_RUN_ID_PATTERN,
  buildSemanticPlan,
  findSelection,
  findSemanticRun,
  listSemanticRuns,
  newSelection,
  queuePlanOf,
  selectionView,
  writeSelection,
  readSemanticRun,
  reproductionOf,
  requestSemanticCancel,
  resumeAvailability,
  runFinalReport,
  selectionFinalReport,
  withReproduction,
  FINDING_ID_PATTERN,
} from "../../core/semantic/index.js";
import { semanticChoiceArgs, type ScopeRequest, type SemanticPurpose, type SemanticRigor } from "../../core/semantic-scope/index.js";
import { getLocale, translator } from "../../i18n/index.js";
import { HttpError } from "../http.js";
import type { RouteDefinition, ServerContext } from "../types.js";
import { choiceProperties } from "./semantic-scope.js";

const t = translator("semantic");
const MAX_WAIT_MS = 25_000;
/** After a cancel request, the child gets this long to stop by itself before it is killed. */
const CANCEL_GRACE_MS = 15_000;
const QUALITY_REF = "^(latest|run_[0-9]{8}T[0-9]{6}Z_[0-9a-f]{8})$";
/** A comma-separated list of method IDs (METHOD_ID_PATTERN each). */
const METHOD_LIST = `^${METHOD_ID_PATTERN.slice(1, -1)}(,${METHOD_ID_PATTERN.slice(1, -1)}){0,${MAX_SELECTED_METHODS - 1}}$`;

const fail = (status: number, code: string, params: Record<string, string> = {}, details: Record<string, unknown> = {}): HttpError => {
  const key = `semantic_api_${code.toLowerCase()}`;
  const fix = t(`${key}_fix`, params);
  return new HttpError(status, code, t(key, params), fix === `${key}_fix` ? null : fix, details);
};

const idParams = {
  type: "object",
  properties: { id: { type: "string", pattern: SEMANTIC_RUN_ID_PATTERN } },
  required: ["id"],
  additionalProperties: false,
};

/** The children of this server that run Semantic runs, by run ID (kept per server, released when they exit). */
const children = new WeakMap<ServerContext, Map<string, ChildProcess>>();

function childrenOf(server: ServerContext): Map<string, ChildProcess> {
  let map = children.get(server);
  if (!map) {
    map = new Map();
    children.set(server, map);
  }
  return map;
}

function cliMain(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "cli", "main.js");
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The history entry without the internal ordering field. */
function publicRun<T extends { time: number }>(run: T): Omit<T, "time"> {
  const { time: _time, ...rest } = run;
  return rest;
}

const queues = new WeakMap<ServerContext, Map<string, string | null>>();

/**
 * The queue a run belongs to, or null. A queue is written before its first run starts and never changes its runs, so
 * the answer for a run that exists is kept: the run screen asks it on every refresh.
 */
function queueOf(server: ServerContext, runId: string): string | null {
  let known = queues.get(server);
  if (!known) {
    known = new Map();
    queues.set(server, known);
  }
  const kept = known.get(runId);
  if (kept !== undefined) return kept;
  const queue = findSelection(server.home, server.workspace.id, runId)?.selectionId ?? null;
  known.set(runId, queue);
  return queue;
}

/** The methods each child of this server runs, in order, by the ID of its first run. */
const selections = new WeakMap<ServerContext, Map<string, string[]>>();

/**
 * What this server is running now, for a person who asks for something else meanwhile: a selection of methods runs
 * one after the other, each as its own run, so the run that is going is rarely the first one. Null when nothing runs.
 */
export function activeSemanticWork(server: ServerContext): { first: string; runId: string; method: string | null; position: number; total: number } | null {
  const first = [...childrenOf(server).keys()][0];
  if (!first) return null;
  const methods = selections.get(server)?.get(first) ?? [];
  const live = listSemanticRuns(server.home, server.workspace.id).find((r) => r.live);
  const method = live?.methods[0] ?? null;
  // A series runs one method more than once: the place of the live run in its queue, found by its run ID, comes first.
  const queued = live && methods.length > 1 ? (findSelection(server.home, server.workspace.id, first)?.methods.findIndex((m) => m.runId === live.runId) ?? -1) : -1;
  const at = queued >= 0 ? queued : method ? methods.indexOf(method) : -1;
  return { first, runId: live?.runId ?? first, method, position: at >= 0 ? at + 1 : 1, total: Math.max(methods.length, 1) };
}

/** The refusal of a start while this server runs something: which method is going, where it is in its selection, and its run. */
function activeRefusal(server: ServerContext): HttpError | null {
  const active = activeSemanticWork(server);
  if (!active) return null;
  return fail(409, "SEMANTIC_RUN_ACTIVE", { runId: active.runId, method: active.method ?? "-", position: String(active.position), total: String(active.total) }, { ...active });
}

/** Starts `jgates semantic run` for a run ID as a child of this server, which keeps it until it exits. */
function launchRun(server: ServerContext, runId: string, runArgs: string[], methods: string[]): void {
  const args = [cliMain(), "semantic", "run", "--cwd", server.workspace.path, "--run-id", runId, "--json", "--no-interactive", "--locale", getLocale(), ...runArgs];
  const child = spawn(process.execPath, args, {
    cwd: server.workspace.path,
    env: process.env,
    stdio: ["ignore", "ignore", "ignore"],
    // Own process group on POSIX, so a forced stop reaches the tools the run started too (by pid, never by name).
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  trackSemanticChild(server, runId, child, methods);
}

/**
 * Keeps the child that runs a review, or a queue of them under the ID of the first, until it exits. launchRun is its
 * only caller in the product; the cancel tests use it to stand a child in for a queue without starting the CLI.
 */
export function trackSemanticChild(server: ServerContext, runId: string, child: ChildProcess, methods: string[]): void {
  const known = selections.get(server) ?? new Map<string, string[]>();
  selections.set(server, known);
  known.set(runId, methods);
  const map = childrenOf(server);
  map.set(runId, child);
  const release = (): void => {
    map.delete(runId);
    known.delete(runId);
  };
  child.once("exit", release);
  child.once("error", release);
}

/**
 * Continues an earlier run in a new one (as `--resume`): refused before anything starts when the run is unknown, still
 * going, complete, or left nothing to continue from. Whether its completed stages still apply (same method, provider,
 * model and files) is decided by the new run itself, which then sends nothing and says what changed.
 */
function startResumed(server: ServerContext, resume: string, others: string[]): { status: number; json: unknown } {
  if (server.policyMode) throw fail(409, "SEMANTIC_POLICY_MODE");
  if (others.length > 0) throw fail(422, "RESUME_WITH_CHOICES", { option: others[0] as string });
  const busy = activeRefusal(server);
  if (busy) throw busy;
  const availability = resumeAvailability(server.home, server.workspace.id, resume);
  if (!availability.available) throw fail(availability.code === "RESUME_RUN_NOT_FOUND" ? 404 : 409, availability.code, { runId: resume }, { runId: resume });
  // The child rebuilds the plan from the kept choices and refuses it before writing any record when it is no longer
  // ready (the provider was switched off, the Quality run is gone...). The same plan is built here first, so the
  // refusal reaches the result screen with its blockers instead of a run ID that never comes to exist.
  const request = availability.request;
  const plan = buildSemanticPlan({
    workspacePath: server.workspace.path,
    home: server.home,
    quality: request.quality,
    ...(request.purpose ? { purpose: request.purpose } : {}),
    ...(request.rigor ? { rigor: request.rigor } : {}),
    ...(request.budget ? { budget: request.budget } : {}),
    scope: request.scope,
    methods: [request.method],
    reproduction: null,
    ...(request.options ? { options: request.options } : {}),
  });
  if (!plan.ready) throw fail(422, "SEMANTIC_NOT_READY", { detail: plan.blockers.map((b) => b.message).join(" ") }, { blockers: plan.blockers, runId: resume });
  const runId = newGateRunId("semantic");
  launchRun(server, runId, ["--resume", resume], [availability.request.method]);
  server.log(`semantic run ${runId} started (resumes ${resume})`);
  return {
    status: 202,
    json: {
      schemaVersion: 1,
      status: "OK",
      gate: "semantic",
      run: { runId, lifecycle: "running", resumes: resume },
      methods: [{ id: availability.request.method }],
      resume: { from: resume, completed: availability.completed, remaining: availability.remaining },
    },
  };
}

/** The grace period is injectable so forced cancellation can be exercised without a 15-second wait. */
export function semanticRunRoutes({ cancelGraceMs = CANCEL_GRACE_MS } = {}): RouteDefinition[] {
  return [
  {
    method: "GET",
    path: "/api/semantic/plan",
    query: {
      type: "object",
      // methods: comma-separated method IDs (the purpose's methods when absent).
      // from, finding: the earlier run (and one finding) confirm-by-reproduction would start from: the plan then carries what it would cost.
      properties: {
        quality: { type: "string", pattern: QUALITY_REF },
        methods: { type: "string", pattern: METHOD_LIST },
        from: { type: "string", pattern: SEMANTIC_RUN_ID_PATTERN },
        finding: { type: "string", pattern: FINDING_ID_PATTERN },
      },
      additionalProperties: false,
    },
    handler({ query, server }) {
      const methods = typeof query.methods === "string" ? query.methods.split(",") : [];
      const from = typeof query.from === "string" ? query.from : null;
      const finding = typeof query.finding === "string" ? query.finding : null;
      const plan = buildSemanticPlan({
        workspacePath: server.workspace.path,
        home: server.home,
        quality: query.quality ?? null,
        methods,
        ...(from || finding ? { reproduction: { from, findings: finding ? [finding] : [] } } : {}),
      });
      return { status: 200, json: { schemaVersion: 1, status: "OK", gate: "semantic", plan } };
    },
  },
  {
    // What this server is running now (null when nothing): the screens show it and hold their own start actions
    // until it ends, instead of letting a person ask and be refused.
    method: "GET",
    path: "/api/semantic/active",
    headless: "persistent",
    handler({ server }) {
      return { status: 200, json: { schemaVersion: 1, status: "OK", gate: "semantic", active: activeSemanticWork(server) } };
    },
  },
  {
    // The queue a run belongs to, by the ID of any of its runs: every method with the state of its own run, the one
    // going now and how many ended. 404 for a run started on its own (the screen then shows that run alone).
    method: "GET",
    path: "/api/semantic/selections/:id",
    params: idParams,
    handler({ params, server }) {
      const selection = findSelection(server.home, server.workspace.id, params.id as string);
      if (!selection) throw fail(404, "SELECTION_NOT_FOUND", { runId: params.id as string });
      // The queue is being worked on while this server holds the process that runs it.
      const working = childrenOf(server).has(selection.selectionId);
      return { status: 200, json: { schemaVersion: 1, status: "OK", gate: "semantic", selection: selectionView(server.home, server.workspace.id, selection, working) } };
    },
  },
  {
    // The final report of a queue: every finding of every method in one list (the same problem found by more than one
    // method once), what did not conclude and why, and what it cost. Computed from the runs each time.
    method: "GET",
    path: "/api/semantic/selections/:id/final-report",
    params: idParams,
    handler({ params, server }) {
      const selection = findSelection(server.home, server.workspace.id, params.id as string);
      if (!selection) throw fail(404, "SELECTION_NOT_FOUND", { runId: params.id as string });
      const working = childrenOf(server).has(selection.selectionId);
      return { status: 200, json: { schemaVersion: 1, status: "OK", gate: "semantic", report: selectionFinalReport(server.home, server.workspace.id, selection, working) } };
    },
  },
  {
    // The same report for one run on its own, so its result offers the same hand-over as a queue's.
    method: "GET",
    path: "/api/semantic/runs/:id/final-report",
    params: idParams,
    handler({ params, server }) {
      const report = runFinalReport(server.home, server.workspace.id, params.id as string);
      if (!report) throw fail(404, "RUN_NOT_FOUND", { runId: params.id as string });
      return { status: 200, json: { schemaVersion: 1, status: "OK", gate: "semantic", report } };
    },
  },
  {
    method: "GET",
    path: "/api/semantic/runs",
    // limit and offset page the history (newest first), so a screen can reach every retained review as the CLI's
    // `semantic history --limit` does; total says how many there are, so a list can say it shows only part of them.
    query: { type: "object", properties: { limit: { type: "string", pattern: "^[1-9][0-9]{0,3}$" }, offset: { type: "string", pattern: "^[0-9]{1,6}$" } }, additionalProperties: false },
    handler({ query, server }) {
      const limit = Number(query.limit ?? "50");
      const offset = Number(query.offset ?? "0");
      const all = listSemanticRuns(server.home, server.workspace.id);
      // Each run with the reproduction state of its findings (read from the reproduction runs that name it) and the
      // queue it belongs to (null for a run started on its own), so a finished queue stays reachable from the history.
      const runs = withReproduction(server.home, server.workspace.id, all.slice(offset, offset + limit)).map((r) => ({ ...publicRun(r), selection: queueOf(server, r.runId) }));
      const next = offset + runs.length;
      return { status: 200, json: { schemaVersion: 1, status: "OK", gate: "semantic", runs, total: all.length, offset, nextOffset: next < all.length ? next : null } };
    },
  },
  {
    method: "POST",
    path: "/api/semantic/runs",
    headless: "persistent",
    // The same choices as `jgates semantic run`: the Quality evidence, the purpose, rigor and budget, and the scope.
    // reproduction: the earlier run (and one finding) confirm-by-reproduction starts from, as --from and --finding.
    body: {
      type: "object",
      properties: {
        quality: { type: "string", pattern: QUALITY_REF },
        ...choiceProperties,
        reproduction: { type: "object", properties: { from: { type: "string", pattern: SEMANTIC_RUN_ID_PATTERN }, finding: { type: "string", pattern: FINDING_ID_PATTERN } }, additionalProperties: false },
        // resume: an earlier run to continue, as --resume. It brings its own choices, so it comes alone.
        resume: { type: "string", pattern: SEMANTIC_RUN_ID_PATTERN },
      },
      additionalProperties: false,
    },
    handler({ body, server }) {
      const choices = (body ?? {}) as { quality?: string; purpose?: SemanticPurpose; methods?: string[]; rigor?: SemanticRigor; budget?: { maxCalls?: number; maxTokens?: number }; scope?: ScopeRequest; options?: Record<string, string>; reproduction?: { from?: string; finding?: string }; resume?: string };
      if (choices.resume !== undefined) return startResumed(server, choices.resume, Object.keys(choices).filter((k) => k !== "resume"));
      const { quality } = choices;
      const asked = choices.reproduction && (choices.reproduction.from || choices.reproduction.finding) ? choices.reproduction : null;
      // A policy folder being edited is not a project: there is nothing to review.
      if (server.policyMode) throw fail(409, "SEMANTIC_POLICY_MODE");
      const busy = activeRefusal(server);
      if (busy) throw busy;
      const plan = buildSemanticPlan({
        workspacePath: server.workspace.path,
        home: server.home,
        quality: quality ?? null,
        ...(choices.purpose ? { purpose: choices.purpose } : {}),
        ...(choices.rigor ? { rigor: choices.rigor } : {}),
        ...(choices.budget ? { budget: choices.budget } : {}),
        ...(choices.methods ? { methods: choices.methods } : {}),
        ...(asked ? { reproduction: { from: asked.from ?? null, findings: asked.finding ? [asked.finding] : [] } } : {}),
        ...(choices.options ? { options: choices.options } : {}),
        scope: choices.scope ?? null,
      });
      if (!plan.ready) throw fail(422, "SEMANTIC_NOT_READY", { detail: plan.blockers.map((b) => b.message).join(" ") }, { blockers: plan.blockers, plan });
      // More than one cell is a queue (several methods, or a series, also of one method): it is written here, before
      // the answer, so the screen the start lands on finds it at once (the child that runs it takes a moment to start,
      // and works on this same record).
      const cells = queuePlanOf(plan);
      const queue = cells.cells.length > 1 ? newSelection(cells.cells, undefined, new Date(), cells.series) : null;
      if (queue) writeSelection(server.home, server.workspace.id, queue);
      const runId = queue?.selectionId ?? newGateRunId("semantic");
      // A series reaches the child as the commits resolved here, never as the names again: a branch that moves before
      // the child starts changes nothing of what runs.
      const series = plan.scope.resolution.series;
      const scope = series && choices.scope ? { ...choices.scope, base: series.base, series: series.commits.map((c) => c.commit) } : (choices.scope ?? null);
      launchRun(server, runId, [
        ...(quality ? ["--quality", quality] : []),
        // The overrides, and the hash of this plan: the child resolves again under the same policy and refuses to start
        // (SEMANTIC_PLAN_CHANGED) when its own plan differs from the one answered here.
        ...semanticChoiceArgs({ ...choices, scope, expectPlan: plan.planHash }),
        // Several methods: the child runs them in order, one Semantic run each; runId names the first one.
        ...(plan.methodSelection === "explicit" ? [`--method=${plan.methods.map((m) => m.id).join(",")}`] : []),
        ...(asked?.from ? ["--from", asked.from] : []),
        ...(asked?.finding ? ["--finding", asked.finding] : []),
      ], cells.cells.map((c) => c.method));
      server.log(`semantic run ${runId} started`);
      return {
        status: 202,
        json: {
          schemaVersion: 1,
          status: "OK",
          gate: "semantic",
          run: { runId, lifecycle: "running", planHash: plan.planHash, scopeHash: plan.scope.resolution.scopeHash },
          // More than one cell is a queue, named by its first run: the screen of the queue follows all of them.
          selection: queue ? runId : null,
          // The methods in the order they run.
          methods: plan.methods.map((m) => ({ id: m.id, applicability: m.applicability })),
        },
      };
    },
  },
  {
    method: "GET",
    path: "/api/semantic/runs/:id",
    params: idParams,
    handler({ params, server }) {
      const id = params.id as string;
      const view = readSemanticRun(server.home, server.workspace.id, id);
      if (!view) {
        // Started here a moment ago: the child has not written its folder yet.
        if (childrenOf(server).has(id)) return { status: 200, json: { schemaVersion: 1, status: "OK", gate: "semantic", run: { runId: id, lifecycle: "running", live: true, result: null, selection: queueOf(server, id) } } };
        throw fail(404, "RUN_NOT_FOUND", { runId: id });
      }
      // selection: the queue this run belongs to (its screen shows the run among the others), null for a run on its own.
      return { status: 200, json: { schemaVersion: 1, status: "OK", gate: "semantic", run: { ...publicRun(view), reproduction: reproductionOf(server.home, server.workspace.id, view), selection: queueOf(server, id) } } };
    },
  },
  {
    // The events of a run (events.jsonl) after the cursor the caller has; with `wait`, holds the request until a new
    // event arrives or the run settles. A reload asks again from 0 or from its own cursor and gets each event once.
    method: "GET",
    path: "/api/semantic/runs/:id/events",
    params: idParams,
    query: {
      type: "object",
      properties: { cursor: { type: "string", pattern: "^[0-9]{1,9}$" }, wait: { type: "string", pattern: "^[0-9]{1,6}$" } },
      additionalProperties: false,
    },
    timeoutMs: MAX_WAIT_MS + 5_000,
    async handler({ params, query, server }) {
      const id = params.id as string;
      const cursor = Number(query.cursor ?? "0");
      const deadline = Date.now() + Math.min(Number(query.wait ?? "0"), MAX_WAIT_MS);
      for (;;) {
        const run = findSemanticRun(server.home, server.workspace.id, id);
        const starting = !run && childrenOf(server).has(id);
        if (!run && !starting) throw fail(404, "RUN_NOT_FOUND", { runId: id });
        const read = run ? readEvents(path.join(run.dir, SEMANTIC_EVENTS_FILE), { after: cursor, runId: id }) : { events: [], cursor };
        const live = starting || run?.lifecycle === "running";
        if (read.events.length > 0 || !live || Date.now() >= deadline) {
          const events = read.events.slice(0, 500);
          const next = events.length > 0 ? (events[events.length - 1]?.sequence ?? cursor) : cursor;
          const more = read.events.length > events.length;
          return {
            status: 200,
            json: { schemaVersion: 1, status: "OK", gate: "semantic", runId: id, lifecycle: run?.lifecycle ?? "running", live, events, cursor: next, done: !more && !live },
          };
        }
        await sleep(150);
      }
    },
  },
  {
    method: "POST",
    path: "/api/semantic/runs/:id/cancel",
    headless: "persistent",
    params: idParams,
    handler({ params, server }) {
      const id = params.id as string;
      const own = childrenOf(server).get(id);
      const outcome = requestSemanticCancel(server.home, server.workspace.id, id, { reason: "cancel requested (local server)" });
      if (outcome.status === "not-found" && !own) throw fail(404, "RUN_NOT_FOUND", { runId: id });
      if (outcome.status === "not-active") throw fail(409, "RUN_NOT_ACTIVE", { runId: id });
      // One child runs every review of a queue, kept under the ID of the first one.
      const queue = queueOf(server, id);
      const child = own ?? (queue ? childrenOf(server).get(queue) : undefined);
      // A review of a queue that ended by itself is not what keeps the child going: the queue is then on its next one. One
      // that had stopped beating was settled above, and its child is stuck.
      const endedAlone = (): boolean => outcome.status === "requested" && queue !== null && findSemanticRun(server.home, server.workspace.id, id)?.lifecycle === "settled";
      if (child) {
        // Wait for exit before settling: SIGKILL is asynchronous and the last heartbeat can still be live until then.
        const settle = (): void => {
          requestSemanticCancel(server.home, server.workspace.id, id, { reason: "cancel requested (local server)" });
        };
        child.once("exit", settle);
        // The run stops by itself on the request; a child that does not is stopped (only that child: it is ours).
        const hard = setTimeout(() => {
          if (!endedAlone()) forceStop(child);
        }, outcome.status === "not-found" ? 0 : cancelGraceMs);
        child.once("exit", () => clearTimeout(hard));
        hard.unref();
      }
      server.log(`semantic run ${id} cancel requested`);
      return { status: 202, json: { schemaVersion: 1, status: "OK", gate: "semantic", runId: id, cancel: outcome.status === "not-found" ? "requested" : outcome.status, message: t("semantic_cancel_requested", { runId: id }) } };
    },
  },
  ];
}

export const routes: RouteDefinition[] = semanticRunRoutes();
