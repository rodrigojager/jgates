// Plans: built by the core exactly as `jgates plan` does (with the switch-offs of this run only), kept by hash.
import { projectMascots } from "../../core/mascots/index.js";
import fs from "node:fs";
import path from "node:path";
import { BuiltinError } from "../../builtin/index.js";
import { listRuns } from "../../core/artifacts/index.js";
import { patchYamlFile, patchYamlText, readRevision, type YamlEdit } from "../../core/codecs/yaml/index.js";
import { loadProjectConfig, validateDocument } from "../../core/config/load/index.js";
import { parseYamlText } from "../../core/config/load/yaml.js";
import { encodePointer, resolveConfig, type CallOverride } from "../../core/config/resolve/index.js";
import { projectInventory } from "../../core/cache/project.js";
import { ClientGone, withEngineFacts } from "../../core/engine/facts.js";
import { buildPlan, readLastPlan, savedTargetDefault, saveLastPlan, PLAN_SCOPES, type Plan, type PlanScopeKind } from "../../core/plan/index.js";
import { createProfile, listProfiles, ProfileError, PROFILES_FILE } from "../../core/profiles/index.js";
import { createCoreCatalog } from "../../core/catalog/index.js";
import { parseSkipList, resolveSelection, skipOverrides, type SelectionResult } from "../../core/selection/index.js";
import { readSemanticState } from "../../adapters/semantic-gate/index.js";
import { ROOT_FILE } from "../../core/config/load/index.js";
import { translator } from "../../i18n/index.js";
import { assertWritable, patchConfigFile } from "./templates.js";
import { assertReviewedRevisions } from "./reviewed-save.js";
import { reviewItemsOf, type EnvironmentFacts, type ReviewItems } from "../../core/plan/review-items.js";
import { HttpError, refuse, refuseMsg, routeText } from "../http.js";
import type { RouteDefinition, ServerContext } from "../types.js";
import { cachedEnvironmentState } from "./environment.js";
import { waiverListing } from "./waivers.js";

export const PLAN_HASH_PATTERN = "^sha256:[0-9a-f]{64}$";

const text = { type: "string", minLength: 1, maxLength: 512 };
const list = { type: "array", items: text, maxItems: 200 };

/** A plan this server knows by hash: built here, or the last plan of the workspace. */
export function findPlan(server: ServerContext, hash: string): Plan | null {
  const known = server.plans.get(hash);
  if (known) return known;
  const last = readLastPlan(server.home, server.workspace.id);
  return last && last.planHash === hash ? last : null;
}

/** A request that may carry the switch-offs of one run (what the "Personalizar esta validação" panel sends). */
interface PlanBody {
  profile?: string;
  scope?: PlanScopeKind;
  paths?: string[];
  base?: string;
  head?: string;
  skip?: string[];
  only?: string[];
  templates?: string[];
  preview?: boolean;
}

export interface ReviewTie {
  selector: string;
  kind: string;
  decision: { selector: string; value: boolean | string; layer: string; source: string; file: string | null; path: string | null } | null;
  overridden: Array<{ selector: string; value: boolean | string; layer: string; source: string; file: string | null; path: string | null }>;
}

const brief = (d: { selector: string; value: boolean | string; layer: string; source: string; file: string | null; path: string | null }) => ({
  selector: d.selector,
  value: d.value,
  layer: d.layer,
  source: d.source,
  file: d.file,
  path: d.path,
});

/**
 * Every capability of the catalog with what the selection decided for it (on, "when available" or off, and where that
 * was decided), so the review can show the ones the profile leaves off too, not only what the plan carries.
 */
export interface ReviewCatalog {
  categories: Array<{ id: string; label: string }>;
  capabilities: Array<{ id: string; label: string; description: string; category: string; enabled: boolean; when: string | null; reason: string; decision: ReturnType<typeof brief> | null }>;
}

function reviewCatalog(selection: SelectionResult): ReviewCatalog {
  const catalog = createCoreCatalog().toDocument();
  const byKey = new Map(selection.items.map((i) => [i.selector, i]));
  return {
    categories: catalog.categories.map((c) => ({ id: c.id, label: c.label })),
    capabilities: catalog.capabilities.map((c) => {
      const item = byKey.get(`capability:${c.id}`);
      return {
        id: c.id,
        label: c.label,
        description: c.description,
        category: String(c.category ?? ""),
        enabled: item?.enabled ?? false,
        when: item?.when ?? null,
        reason: item?.reason ?? "NOT_SELECTED",
        decision: item?.decision ? brief(item.decision) : null,
      };
    }),
  };
}

/**
 * What the review shows besides the plan: the ties of the selection (decisions of the same layer and specificity that
 * disagreed and were settled in favour of "enabled") and the execution settings. Neither is part of the plan hash, so
 * they are read again from the same request the plan was built from.
 */
export function selectionReview(projectDir: string, b: PlanBody): { ties: ReviewTie[]; execution: { concurrency: number | null; network: string | null }; catalog: ReviewCatalog | null } {
  const none = { ties: [] as ReviewTie[], execution: { concurrency: null as number | null, network: null as string | null }, catalog: null };
  try {
    const inventory = projectInventory(projectDir);
    const overrides: CallOverride[] = [
      ...(b.only ?? []).map((selector) => ({ pointer: encodePointer(["checks", selector, "enabled"]), value: true, source: "--only" })),
      ...skipOverrides(b.skip ?? []),
    ];
    const resolved = resolveConfig(projectDir, {
      inventory,
      ...(b.profile !== undefined ? { profile: b.profile } : {}),
      ...((b.templates ?? []).length > 0 ? { templates: b.templates } : {}),
      ...(overrides.length > 0 ? { overrides } : {}),
    });
    if (!resolved.ok) return none;
    const execution = (resolved.config as { execution?: { concurrency?: unknown; network?: unknown } }).execution ?? {};
    const selection = resolveSelection(resolved, { inventory });
    return {
      ties: selection.items
        .filter((i) => i.tie === true)
        .map((i) => ({ selector: i.selector, kind: i.kind, decision: i.decision ? brief(i.decision) : null, overridden: i.overridden.map(brief) })),
      execution: { concurrency: typeof execution.concurrency === "number" ? execution.concurrency : null, network: typeof execution.network === "string" ? execution.network : null },
      catalog: reviewCatalog(selection),
    };
  } catch {
    return none;
  }
}

/**
 * The checks that will not run, as items with their reason and actions, and the preparations still pending. The
 * preparations read the environment from the cached engine facts (never a blocking call); a preview (the plans of the
 * "Personalizar" panel and of the mascots) leaves them out, and a failure to read them leaves the list empty.
 */
async function itemsOf(server: ServerContext, plan: Plan, preview: boolean): Promise<ReviewItems> {
  const labels = new Map(createCoreCatalog().toDocument().capabilities.map((c) => [c.id, c.label]));
  let facts: EnvironmentFacts | null = null;
  if (!preview) {
    try {
      facts = (await cachedEnvironmentState(server)) as EnvironmentFacts & Record<string, unknown>;
    } catch {
      facts = null;
    }
  }
  return reviewItemsOf(plan, facts, labels);
}

/** Median duration of the last finished runs of the workspace; null without history (the review shows no estimate then). */
export function estimateMs(server: ServerContext): { ms: number; runs: number } | null {
  const durations: number[] = [];
  for (const run of listRuns(server.home, server.workspace.id).slice(0, 12)) {
    if (run.partial || run.decision === null) continue;
    try {
      const result = JSON.parse(fs.readFileSync(path.join(run.dir, "result.json"), "utf8")) as { startedAt?: string; finishedAt?: string };
      const ms = Date.parse(result.finishedAt ?? "") - Date.parse(result.startedAt ?? "");
      if (Number.isFinite(ms) && ms > 0) durations.push(ms);
    } catch {
      // A result that cannot be read does not count.
    }
    if (durations.length >= 5) break;
  }
  if (durations.length === 0) return null;
  durations.sort((a, b) => a - b);
  return { ms: durations[Math.floor(durations.length / 2)] as number, runs: durations.length };
}

function profileFailure(error: ProfileError): HttpError {
  const status = error.code === "REVISION_CONFLICT" || error.code === "PROFILE_EXISTS" ? 409 : 422;
  return new HttpError(status, error.code, error.message, error.fix, error.details);
}

const PROFILE_ID = "^[a-z0-9][a-z0-9._-]*$";

export const routes: RouteDefinition[] = [
  {
    method: "POST",
    path: "/api/plans",
    body: {
      type: "object",
      properties: {
        profile: text,
        scope: { enum: [...PLAN_SCOPES] },
        paths: list,
        base: text,
        head: text,
        skip: list,
        only: list,
        templates: list,
        // A preview is the plan of the "Personalizar" panel: built the same way, but not kept as the last plan.
        preview: { type: "boolean" },
      },
      additionalProperties: false,
    },
    timeoutMs: 120_000,
    async handler({ body, server, signal }) {
      if (signal?.aborted) throw new ClientGone();
      const b = body as PlanBody;
      let result;
      try {
        // The engine and Git answers come from their cached facts (never a blocking call); the discovery from the
        // project cache (a plan of another commit discovers its snapshot itself).
        const inventory = projectInventory(server.projectDir);
        const compute = () =>
          buildPlan(server.projectDir, {
            ...(b.profile !== undefined ? { profile: b.profile } : {}),
            ...(b.scope !== undefined ? { scope: b.scope } : {}),
            ...(b.base !== undefined ? { base: b.base } : {}),
            ...(b.head !== undefined ? { head: b.head } : {}),
            paths: b.paths ?? [],
            skip: b.skip ?? [],
            only: b.only ?? [],
            templates: b.templates ?? [],
            version: server.version,
            home: server.home,
            inventory,
          });
        // A plan of another commit (head) writes its snapshot: it runs once, outside the facts' repeated rounds, as before.
        if (signal?.aborted) throw new ClientGone();
        result = b.head === undefined ? await withEngineFacts(compute, { prime: { version: server.version, gitDir: server.projectDir }, ...(signal ? { signal } : {}) }) : compute();
        // Let the server observe a disconnect that occurred during synchronous snapshot planning.
        if (b.head !== undefined && signal) await new Promise<void>((resolve) => setImmediate(resolve));
      } catch (error) {
        if (error instanceof BuiltinError) throw new HttpError(500, "BUILTIN_INVALID", error.message);
        throw error;
      }
      if (signal?.aborted) throw new ClientGone();
      if (!result.ok) {
        const { code, message, fix } = result.error;
        throw new HttpError(422, code, message, fix ?? null, { errors: result.errors, diagnostics: result.diagnostics });
      }
      const plan = result.plan;
      if (b.preview !== true) saveLastPlan(plan, server.home);
      server.plans.set(plan.planHash, plan);
      while (server.plans.size > 20) server.plans.delete(server.plans.keys().next().value as string);
      if (signal?.aborted) throw new ClientGone();
      const items = await itemsOf(server, plan, b.preview === true);
      if (signal?.aborted) throw new ClientGone();
      return { status: 201, json: { schemaVersion: 1, status: plan.blocked ? "BLOCKED" : "OK", planHash: plan.planHash, approvable: plan.approvable, blocked: plan.blocked, plan, mascots: projectMascots({ plan }), review: { ...selectionReview(server.projectDir, b), estimate: estimateMs(server), waivers: waiverListing(server), ...items } } };
    },
  },
  {
    // Escolher: the profiles of the project as cards and the summary of the criteria (policy.yml) in force.
    method: "GET",
    path: "/api/validations/choose",
    handler({ server }) {
      const revision = readRevision(path.join(server.projectDir, ROOT_FILE)).hash;
      let list;
      try {
        list = listProfiles(server.projectDir);
      } catch (error) {
        if (error instanceof ProfileError) throw profileFailure(error);
        throw error;
      }
      const loaded = loadProjectConfig(server.projectDir);
      const policy = loaded.byKind.policy as { value?: Record<string, unknown> } | undefined;
      const rules = (policy?.value?.rules ?? {}) as Record<string, { enabled?: boolean; severity?: string; locked?: boolean; threshold?: number }>;
      const evidence = Array.isArray(policy?.value?.requiredEvidence) ? (policy?.value?.requiredEvidence as unknown[]).length : 0;
      const exceptions = Array.isArray(policy?.value?.exceptions) ? (policy?.value?.exceptions as unknown[]).length : 0;
      const t = translator("plan-review");
      const semantic = readSemanticState(server.projectDir);
      const resolved = (() => {
        try {
          return resolveConfig(server.projectDir);
        } catch {
          return null;
        }
      })();
      const saved = (key: string): unknown => (resolved && resolved.ok ? resolved.fields[encodePointer(["selection", key])]?.value : undefined);
      const savedGates = Array.isArray(saved("gates")) ? (saved("gates") as unknown[]).filter((g) => g === "quality" || g === "semantic") : [];
      const target = resolved ? savedTargetDefault(server.projectDir, {}, resolved) : null;
      return {
        status: 200,
        json: {
          schemaVersion: 1,
          status: "OK",
          // The gates: Semantic needs a provider; while it has none it is offered disabled, with the reason and the way out.
          gates: {
            semantic: {
              configured: semantic.state === "configured",
              state: semantic.state,
              reason: semantic.state === "configured" ? null : { code: semantic.state === "off" ? "SEMANTIC_NOT_CONFIGURED" : "SEMANTIC_SETTINGS_INVALID", message: t(semantic.state === "off" ? "plan_review_semantic_off" : "plan_review_semantic_invalid", { problems: semantic.problems.join("; ") }) },
              action: semantic.state === "configured" ? null : { type: "configure", route: "semantic/setup?step=provider", label: t("plan_review_semantic_action") },
            },
          },
          // What the project saved as its default choice (jgates.yml > selection), or null where it saved nothing.
          saved: {
            gates: savedGates.length > 0 ? savedGates : null,
            scope: target?.scope ?? null,
            paths: target?.paths ?? [],
            base: target?.base ?? null,
            revision,
          },
          default: list.default,
          profiles: list.profiles.map((p) => ({ id: p.id, ref: p.ref, origin: p.origin, label: p.label, description: p.description, extends: p.extends, isDefault: p.isDefault, checks: p.checks })),
          criteria: {
            present: policy !== undefined,
            rules: Object.entries(rules).map(([rule, v]) => ({ rule, threshold: v.threshold ?? null, severity: v.severity ?? null, locked: v.locked === true, enabled: v.enabled !== false })),
            requiredEvidence: evidence,
            exceptions,
          },
        },
      };
    },
  },
  {
    // The "use as project default" control: the chosen gates and target are saved in jgates.yml > selection.
    // An explicit click only. A target that names commits (last commit, comparison, pull request) is not a default.
    method: "PUT",
    path: "/api/validations/selection",
    body: {
      type: "object",
      properties: {
        gates: { type: "array", minItems: 1, maxItems: 2, uniqueItems: true, items: { enum: ["quality", "semantic"] } },
        scope: { enum: ["changed", "full", "paths"] },
        base: text,
        expectedRevision: { type: "string", pattern: "^[0-9a-f]{64}$" },
        paths: { type: "array", items: { type: "string", minLength: 1, maxLength: 500, pattern: "^[^\\u0000-\\u001f\\u007f]+$" }, maxItems: 200 },
      },
      required: ["gates", "scope"],
      additionalProperties: false,
    },
    handler({ body, server }) {
      assertWritable();
      const b = body as { gates: string[]; scope: PlanScopeKind; paths?: string[]; base?: string; expectedRevision?: string };
      const paths = b.scope === "paths" ? (b.paths ?? []) : [];
      const tp = translator("plan");
      if (b.scope === "paths" && paths.length === 0) throw new HttpError(422, "PATHS_REQUIRED", tp("plan_paths_required"), tp("plan_paths_required_fix"));
      if (b.scope !== "changed" && b.base !== undefined) throw new HttpError(422, "REFS_NOT_ALLOWED", tp("plan_refs_not_allowed", { scope: b.scope }), tp("plan_refs_not_allowed_fix"));
      const gates = b.gates.includes("quality") ? (b.gates.includes("semantic") ? ["quality", "semantic"] : ["quality"]) : ["semantic"];
      const file = path.join(server.projectDir, ROOT_FILE);
      if (b.expectedRevision !== undefined) assertReviewedRevisions({ [ROOT_FILE]: b.expectedRevision }, { [ROOT_FILE]: file });
      const rev = readRevision(file);
      if (!rev.exists) throw refuseMsg(404, "FILE_MISSING", "route_file_missing", { file: ROOT_FILE }, { file: ROOT_FILE });
      const current = parseYamlText(rev.text.charCodeAt(0) === 0xfeff ? rev.text.slice(1) : rev.text, ROOT_FILE).value as { selection?: { paths?: unknown; base?: unknown } } | undefined;
      const edits: YamlEdit[] = [
        { op: "set", path: ["selection", "gates"], value: gates },
        { op: "set", path: ["selection", "scope"], value: b.scope },
      ];
      // The folders replace the old ones; a scope that is not "paths" leaves none behind (and a key that is not there is nothing to delete).
      if (paths.length > 0) edits.push({ op: "set", path: ["selection", "paths"], value: paths });
      else if (current?.selection?.paths !== undefined) edits.push({ op: "delete", path: ["selection", "paths"] });
      if (b.base !== undefined) edits.push({ op: "set", path: ["selection", "base"], value: b.base });
      else if (current?.selection?.base !== undefined) edits.push({ op: "delete", path: ["selection", "base"] });
      const { revision } = patchConfigFile(server, ROOT_FILE, "root", edits, b.expectedRevision ?? rev.hash);
      server.log(`validation selection saved: ${gates.join("+")} ${b.scope}`);
      return { status: 200, json: { schemaVersion: 1, status: "OK", saved: { gates, scope: b.scope, paths, base: b.base ?? null, revision } } };
    },
  },
  {
    // "Salvar como perfil" (create) and "Salvar no perfil atual" (update): the only writes of the panel, always an explicit click.
    method: "POST",
    path: "/api/validations/profile",
    body: {
      type: "object",
      properties: {
        mode: { enum: ["create", "update"] },
        id: { type: "string", pattern: PROFILE_ID, maxLength: 64 },
        from: text,
        label: { type: "string", maxLength: 120 },
        skip: list,
      },
      required: ["mode", "id", "skip"],
      additionalProperties: false,
    },
    handler({ body, server }) {
      // Both modes write .jgates/profiles.yml: a project governed by a CI policy refuses them, as the selection route does.
      assertWritable();
      const b = body as { mode: "create" | "update"; id: string; from?: string; label?: string; skip: string[] };
      try {
        if (b.mode === "create") {
          const result = createProfile(server.projectDir, b.id, { from: b.from ?? "standard", skip: b.skip, ...(b.label ? { label: b.label } : {}) });
          return { status: 201, json: { schemaVersion: 1, status: "OK", id: result.id, extends: result.extends, file: result.file, checks: result.checks } };
        }
        const list = listProfiles(server.projectDir);
        const current = list.profiles.find((p) => p.origin === "project" && p.id === b.id);
        if (!current) throw new ProfileError("PROFILE_NOT_FOUND", routeText("route_profile_not_project", { id: String(b.id) }), routeText("route_profile_not_project_fix"));
        const selectors = parseSkipList(b.skip);
        const edits = selectors.map((selector) => ({ op: "set" as const, path: ["profiles", b.id, "checks", selector, "enabled"], value: false }));
        const file = current.file ?? PROFILES_FILE;
        const abs = path.join(server.projectDir, file);
        const rev = readRevision(abs);
        const preview = patchYamlText(rev.text, edits);
        const parsed = parseYamlText(preview.text.charCodeAt(0) === 0xfeff ? preview.text.slice(1) : preview.text, file);
        const diagnostics = [...parsed.diagnostics, ...(parsed.diagnostics.length === 0 ? validateDocument("profiles", parsed.value, file, { doc: parsed.doc, lineCounter: parsed.lineCounter }) : [])];
        if (diagnostics.length > 0) throw new ProfileError("PATCH_FAILED", routeText("route_invalid_after", { file, message: diagnostics[0]?.message ?? "" }), null);
        const written = patchYamlFile(abs, edits, { expectedHash: rev.hash });
        return { status: 200, json: { schemaVersion: 1, status: "OK", id: b.id, file, changed: written.changed, checks: Object.fromEntries(selectors.map((s) => [s, { enabled: false }])) } };
      } catch (error) {
        if (error instanceof ProfileError) throw profileFailure(error);
        throw error;
      }
    },
  },
  {
    method: "GET",
    path: "/api/plans/last",
    handler({ server }) {
      const plan = readLastPlan(server.home, server.workspace.id);
      if (!plan) throw refuse(404, "PLAN_NOT_FOUND");
      return { status: 200, json: { schemaVersion: 1, status: "OK", planHash: plan.planHash, plan } };
    },
  },
  {
    method: "GET",
    path: "/api/plans/:hash",
    params: { type: "object", properties: { hash: { type: "string", pattern: PLAN_HASH_PATTERN } }, required: ["hash"], additionalProperties: false },
    handler({ params, server }) {
      const plan = findPlan(server, params.hash as string);
      if (!plan) throw refuse(404, "PLAN_NOT_FOUND");
      return { status: 200, json: { schemaVersion: 1, status: "OK", planHash: plan.planHash, plan } };
    },
  },
];
