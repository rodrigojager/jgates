// Storage (Preferences > Storage): where the data folder is, the space of each workspace and of the JGates images, the
// retention, and the workspaces whose path no longer exists (relink them, or delete their artifacts after a
// confirmation). Workspace artifact deletion stays inside <data folder>/workspaces.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dirBytes, planRetention, removeWorkspaceArtifacts, unplannedRunOutcome, workspaceEvidence } from "../../core/artifacts/index.js";
import { KEPT_CONFIG, applyCleanup, checkHome, effectiveRetention, engineContextFor, homeBytes, itemsJson, keyStoreFacts, planCleanup, removeHome, removeKeyStore, storageReport, type CleanScope } from "../../core/cleanup/index.js";
import { engineCommand, engineRuntime } from "../../core/engine/index.js";
import { invalidateEngineFacts, withEngineFacts } from "../../core/engine/facts.js";
import { RelinkError, readRegistry, relinkWorkspace, workspaceDir, workspaceLineage, type WorkspaceEntry } from "../../core/home/index.js";
import { translator } from "../../i18n/index.js";
import { HttpError } from "../http.js";
import type { RouteDefinition, ServerContext } from "../types.js";

const t = translator("history");
const storageText = translator("storage");
const ID = "^[A-Za-z0-9_.-]{1,128}$";
const IMAGE_LABEL = "org.jgates.dev=true";

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export { effectiveRetention };

/** Images built by the work on JGates (label org.jgates.dev); empty and `available: false` when no container runtime answers. */
async function readImages(env: NodeJS.ProcessEnv = process.env): Promise<{ available: boolean; items: Array<{ name: string; size: string }> }> {
  const r = await engineCommand(["image", "ls", "--filter", `label=${IMAGE_LABEL}`, "--format", "{{.Repository}}:{{.Tag}}\t{{.Size}}"], { runtime: engineRuntime(env), runnerOptions: { parentEnv: env } }, 4000);
  if (r.spawnError || r.exitCode !== 0) return { available: false, items: [] };
  const items = r.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [name = "", size = ""] = line.split("\t");
      return { name, size };
    });
  return { available: true, items };
}

function artifactInventory(home: string, ids: string[]) {
  const { folders, skipped, runs, reviews, evidence } = workspaceEvidence(home, ids);
  const marked = ({ marks }: { marks: { baseline: boolean; preserved: boolean } }) => marks.baseline || marks.preserved;
  const describe = (artifact: (typeof runs)[number] | (typeof reviews)[number]) => ({
    id: artifact.runId,
    workspaceId: artifact.workspaceId,
    marked: marked(artifact),
  });
  const counts = {
    runs: runs.length,
    marked: runs.filter(marked).length,
    reviews: reviews.length,
    markedReviews: reviews.filter(marked).length,
    bytes: evidence.reduce((sum, group) => sum + group.bytes, 0),
  };
  const active = evidence.some((group) => group.protected.some(({ reason }) => reason === "active"));
  return {
    counts, folders: folders.map(({ target }) => target), active, skipped, evidence,
    qualityRuns: runs.map(describe), aiReviews: reviews.map(describe),
  };
}

/** A registered workspace whose path is gone and that this server does not use: the only kind that can be relinked or deleted. */
function missingTarget(server: ServerContext, id: string): WorkspaceEntry {
  const entry = readRegistry(server.home).workspaces.find((w) => w.id === id && !w.relinkedTo);
  if (!entry) throw new HttpError(404, "WORKSPACE_NOT_FOUND", t("storage_workspace_not_found"), t("storage_workspace_not_found_fix"));
  if (entry.id === server.workspace.id || isDirectory(entry.path)) {
    throw new HttpError(409, "WORKSPACE_STILL_EXISTS", t("storage_workspace_exists", { path: entry.path }), t("storage_workspace_exists_fix"));
  }
  return entry;
}

/** The words that confirm an uninstall (the screen shows the one of its language). */
const UNINSTALL_WORDS = new Set(["uninstall", "desinstalar"]);
const CLEAN_WORD = "clean";
const itemKey = (item: { resource: string; id: string }): string => `${item.resource}:${item.id}`;
const runIdentity = (item: { startedAt?: string | null; directoryIdentity?: string }): string =>
  createHash("sha256").update(JSON.stringify([item.startedAt, item.directoryIdentity])).digest("hex");

interface CleanupBody {
  mode: "clean" | "uninstall";
  scope?: CleanScope;
  dryRun?: boolean;
  items?: string[];
  runIdentities?: Record<string, string>;
  confirm?: string;
  keepConfigNotes?: boolean;
  includeKeyStore?: boolean;
}

export const routes: RouteDefinition[] = [
  {
    // Without `dryRun: false` it only lists what a clean or an uninstall would remove (labelled objects only, sizes, the
    // ones "in use" skipped). With `dryRun: false` the body must carry `items` (the keys the person saw) and the
    // confirmation: only the listed objects that are still removable are removed. An uninstall also needs the typed word.
    method: "POST",
    path: "/api/storage/cleanup",
    // Up to 5000 keys, each with the path of what it names.
    maxBody: 8_000_000,
    body: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["clean", "uninstall"] },
        scope: {
          type: "object",
          properties: {
            images: { type: "boolean" },
            toolsVersion: { type: "string", minLength: 1, maxLength: 256 },
            data: { type: "boolean" },
            toolchains: { type: "boolean" },
            caches: { type: "boolean" },
            workspace: { type: "string", pattern: "^ws_[0-9a-f]{16}$" },
            orphans: { type: "boolean" },
            runs: { type: "boolean" },
          },
          additionalProperties: false,
        },
        dryRun: { type: "boolean" },
        items: { type: "array", items: { type: "string", maxLength: 600 }, maxItems: 5000 },
        runIdentities: { type: "object", maxProperties: 5000, additionalProperties: { type: "string", pattern: "^[a-f0-9]{64}$" } },
        confirm: { type: "string", maxLength: 64 },
        keepConfigNotes: { type: "boolean" },
        includeKeyStore: { type: "boolean" },
      },
      required: ["mode"],
      additionalProperties: false,
    },
    timeoutMs: 600_000,
    async handler({ body, server }) {
      const input = body as CleanupBody;
      const uninstall = input.mode === "uninstall";
      if (uninstall && input.scope) throw new HttpError(400, "SCOPE_NOT_ALLOWED", t("storage_confirm_required"), t("storage_confirm_required_fix"));
      const home = server.home;
      const plan = await planCleanup({ version: server.version, home, mode: input.mode, ...(input.scope ? { scope: input.scope } : {}) });
      const keep = input.keepConfigNotes === true ? KEPT_CONFIG : [];
      const keyStore = keyStoreFacts();
      const preview = {
        mode: input.mode,
        engine: plan.engine,
        items: itemsJson(plan.items).map(({ directoryIdentity, ...i }) => ({
          ...i, key: itemKey(i),
          ...(i.resource === "run" && directoryIdentity ? { identity: runIdentity({ ...i, directoryIdentity }) } : {}),
        })),
        unmanaged: plan.unmanaged,
        totals: plan.totals,
        ...(uninstall ? { home: { path: home, sizeBytes: homeBytes(home), removable: checkHome(home).ok, keeps: keep }, keyStore: { path: keyStore.path, exists: keyStore.exists } } : {}),
      };
      if (input.dryRun !== false) return { status: 200, json: { schemaVersion: 1, status: "OK", dryRun: true, ...preview } };

      const wanted = new Set(input.items ?? []);
      const confirmed = uninstall ? UNINSTALL_WORDS.has((input.confirm ?? "").trim().toLowerCase()) : input.confirm === CLEAN_WORD;
      if (!confirmed || (wanted.size === 0 && !uninstall)) throw new HttpError(400, "CONFIRMATION_REQUIRED", t("storage_confirm_required"), t("storage_confirm_required_fix"));
      // Only what the person saw and is still removable now; nothing else.
      const currentRuns = new Map(plan.items.filter((i) => i.resource === "run").map((i) => [itemKey(i), i]));
      const unavailableRuns = plan.retention ? [...wanted].filter((key) => {
        if (!key.startsWith("run:")) return false;
        const current = currentRuns.get(key);
        const expected = input.runIdentities?.[key];
        return !current || (expected !== undefined && expected !== runIdentity(current));
      }) : [];
      const unavailableKeys = new Set(unavailableRuns);
      const items = plan.items.map((i) => wanted.has(itemKey(i)) && !unavailableKeys.has(itemKey(i)) ? i : { ...i, action: "skip" as const });
      let applied: Awaited<ReturnType<typeof applyCleanup>>;
      try {
        applied = await applyCleanup({ ...plan, items, retention: plan.retention ? { ...plan.retention, missingWorkspaces: [] } : null }, home, engineContextFor(process.env));
      } finally {
        // Objects were removed: the next reads ask the engine again.
        invalidateEngineFacts();
      }
      server.log(`cleanup ${input.mode} removed=${applied.removed} inUse=${applied.inUse} failed=${applied.failed}`);
      let homeRemoved = false;
      let keyRemoved = false;
      const all = plan.items.every((i) => i.action === "remove" && wanted.has(itemKey(i)));
      if (uninstall && all && applied.inUse + applied.failed === 0) {
        if (input.includeKeyStore === true && keyStore.exists) keyRemoved = removeKeyStore().removed;
        homeRemoved = removeHome(home, keep).removed;
      }
      const noLongerEligible = unavailableRuns.map((key) => {
        const id = key.slice("run:".length);
        const reason = unplannedRunOutcome(home, id);
        const item = { resource: "run", id, name: path.basename(id), freedBytes: 0 };
        return reason === "absent" ? { ...item, outcome: "absent" } : { ...item, outcome: "refused", reason };
      });
      return {
        status: 200,
        json: {
          schemaVersion: 1,
          status: "OK",
          dryRun: false,
          ...preview,
          applied: {
            removed: applied.removed,
            absent: applied.absent + noLongerEligible.filter((l) => l.outcome === "absent").length,
            refused: applied.refused + noLongerEligible.filter((l) => l.outcome === "refused").length,
            inUse: applied.inUse,
            failed: applied.failed,
            freedBytes: applied.freedBytes,
            homeRemoved,
            keyStoreRemoved: keyRemoved,
            lines: [
              ...applied.lines.map((l) => ({ resource: l.item.resource, id: l.item.id, name: l.item.name, outcome: l.outcome, freedBytes: l.freedBytes, ...(l.reason ? { reason: l.reason } : {}) })),
              ...noLongerEligible,
            ],
          },
        },
      };
    },
  },
  {
    method: "GET",
    path: "/api/storage",
    query: { type: "object", properties: { fresh: { type: "string", enum: ["1"] } }, additionalProperties: false },
    async handler({ query, server }) {
      const entries = readRegistry(server.home).workspaces.filter((w) => !w.relinkedTo);
      // The engine's listings and sizes come from the cached facts (a clean invalidates them); never a blocking call.
      const { report, images } = await withEngineFacts(async () => ({ report: await storageReport(process.env, engineContextFor(process.env)), images: await readImages() }), { fresh: query?.fresh === "1" });
      const workspaces = entries
        .map((w) => {
          const lineage = workspaceLineage(server.home, w.id);
          const ids = new Set(lineage);
          const inventory = artifactInventory(server.home, lineage);
          const volumes = report.workspaces.filter((v) => ids.has(v.workspace)).flatMap((v) => v.volumes);
          return {
            id: w.id, name: w.name, path: w.path, exists: isDirectory(w.path), current: ids.has(server.workspace.id),
            lastAccess: w.lastAccess, folder: workspaceDir(server.home, w.id), ...inventory.counts, evidence: inventory.evidence,
            engine: { bytes: volumes.reduce((n, v) => n + v.sizeBytes, 0), volumes },
          };
        })
        .sort((a, b) => Number(b.current) - Number(a.current) || (a.lastAccess < b.lastAccess ? 1 : -1));
      const { policy, fromEnvironment } = effectiveRetention();
      const plan = planRetention(server.home, policy);
      return {
        status: 200,
        json: {
          schemaVersion: 1,
          status: "OK",
          home: server.home,
          totalBytes: dirBytes(server.home),
          workspaces,
          retention: { ...policy, fromEnvironment, wouldRemoveRuns: plan.runs.length, wouldFreeBytes: plan.freedBytes },
          images,
          // Engine objects by category, from the JGates labels; shared image layers are counted once.
          categories: {
            engine: report.engine,
            tools: report.tools,
            extensions: report.extensions,
            data: report.data,
            toolchains: report.toolchains,
            caches: report.caches,
            workspaces: report.workspaces,
            other: report.other,
            images: report.images,
            volumesBytes: report.volumesBytes,
            totalBytes: report.totalBytes,
          },
        },
      };
    },
  },
  {
    method: "POST",
    path: "/api/storage/relink",
    body: {
      type: "object",
      properties: { id: { type: "string", pattern: ID }, path: { type: "string", minLength: 1, maxLength: 4096 } },
      required: ["id", "path"],
      additionalProperties: false,
    },
    handler({ body, server }) {
      const input = body as { id: string; path: string };
      const entry = missingTarget(server, input.id);
      if (!isDirectory(input.path)) throw new HttpError(400, "WORKSPACE_NOT_DIRECTORY", t("storage_not_directory", { path: input.path }), t("storage_not_directory_fix"));
      try {
        const target = relinkWorkspace(entry.id, input.path, { home: server.home });
        server.log(`relink ${entry.id} -> ${target.id}`);
        return { status: 200, json: { schemaVersion: 1, status: "OK", from: entry.id, to: { id: target.id, name: target.name, path: target.path } } };
      } catch (error) {
        if (error instanceof RelinkError) {
          const key = error.code === "RELINK_SAME_WORKSPACE" ? "storage_relink_same" : error.code === "RELINK_CYCLE" ? "storage_relink_cycle" : "storage_workspace_not_found";
          throw new HttpError(error.code === "WORKSPACE_NOT_FOUND" ? 404 : 409, error.code, t(key), t(`${key}_fix`));
        }
        throw error;
      }
    },
  },
  {
    // Apply requires explicit confirmation of the current inventory and lineage.
    method: "POST",
    path: "/api/storage/delete-artifacts",
    body: {
      type: "object",
      properties: {
        id: { type: "string", pattern: ID }, dryRun: { type: "boolean" }, confirm: { type: "string", maxLength: 128 },
        revision: { type: "string", pattern: "^[a-f0-9]{64}$" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    timeoutMs: 120_000,
    handler({ body, server }) {
      const input = body as { id: string; dryRun?: boolean; confirm?: string; revision?: string };
      const entry = missingTarget(server, input.id);
      const ids = workspaceLineage(server.home, entry.id);
      const inventory = artifactInventory(server.home, ids);
      if (inventory.skipped.length > 0) throw new HttpError(409, "DELETE_REFUSED", t("storage_delete_refused"), t("storage_delete_refused_fix"), { skipped: inventory.skipped });
      const summary = {
        id: entry.id, path: entry.path, ...inventory.counts, folders: inventory.folders,
        qualityRuns: inventory.qualityRuns, aiReviews: inventory.aiReviews,
        inUse: ids.includes(server.workspace.id) || inventory.active,
      };
      const revision = createHash("sha256").update(JSON.stringify({ ids, summary })).digest("hex");
      const preview = { ...summary, revision };
      if (input.dryRun !== false) return { status: 200, json: { schemaVersion: 1, status: "OK", dryRun: true, preview } };
      if (input.confirm !== entry.id || !input.revision) throw new HttpError(400, "CONFIRMATION_REQUIRED", t("storage_confirm_required"), t("storage_confirm_required_fix"));
      if (summary.inUse) throw new HttpError(409, "ARTIFACTS_IN_USE", storageText("storage_delete_in_use"), storageText("storage_delete_in_use_fix"));
      if (input.revision !== revision) throw new HttpError(409, "ARTIFACTS_CHANGED", storageText("storage_delete_changed"), storageText("storage_delete_changed_fix"));
      const applied = removeWorkspaceArtifacts(server.home, ids);
      server.log(`delete-artifacts ${entry.id} removed=${applied.removedFolders.length} skipped=${applied.skipped.length}`);
      if (applied.removedFolders.length === 0 && applied.skipped.length > 0) throw new HttpError(409, "DELETE_REFUSED", t("storage_delete_refused"), t("storage_delete_refused_fix"), { skipped: applied.skipped });
      return { status: 200, json: { schemaVersion: 1, status: "OK", dryRun: false, preview, ...applied } };
    },
  },
];
