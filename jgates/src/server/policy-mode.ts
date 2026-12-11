// The two policy-related modes of the local server.
//  - Governed: the CI policy lives in a folder outside the project (JGATES_POLICY_DIR in the environment of the server).
//    The configuration of the project is then read-only: every route that writes it answers 403.
//  - Policy editing (`jgates ui --policy <folder>`): the server edits the policy folder itself, with the same editors as
//    a project. Nothing here is "governed": the folder is the working area. The screens that validate a project are
//    unavailable, because the folder is not a project.
// This file imports nothing from the server, so the server entry and the route modules can both use it.
import path from "node:path";
import { HttpError } from "./http.js";
import { translator } from "../i18n/index.js";

const t = translator("policy");

export const POLICY_DIR_ENV = "JGATES_POLICY_DIR";
export const POLICY_SHA_ENV = "JGATES_POLICY_SHA256";

// One server edits the policy per process (`jgates ui --policy` serves nothing else), so a module flag is enough.
let editing: string | null = null;

/** Marks this process as the editor of the policy folder `dir` (null clears it). */
export function setPolicyEditing(dir: string | null): void {
  editing = dir;
}

/** The policy folder this process edits, or null. */
export function policyEditingDir(): string | null {
  return editing;
}

export type ModeInfo = { mode: "local" | "governed"; governed: { policy: string; shaPinned: boolean } | null };

export function modeOf(env: NodeJS.ProcessEnv = process.env): ModeInfo {
  if (editing !== null) return { mode: "local", governed: null };
  const dir = env[POLICY_DIR_ENV];
  if (dir === undefined || dir.trim() === "") return { mode: "local", governed: null };
  // Only the folder name goes to the browser: the full path is not needed to explain the lock.
  return { mode: "governed", governed: { policy: path.basename(path.resolve(dir.trim())), shaPinned: (env[POLICY_SHA_ENV] ?? "").trim() !== "" } };
}

/**
 * What a mutating route writes. Only "project-config" is locked in governed mode; the other kinds say, for the person who
 * reads this list, why the route is consciously left open:
 *  - project-config: jgates.yml, .jgates/** or a configuration file of a tool in the project;
 *  - preview: computes and answers (a diff, a check, a plan, a test against the files); writes nothing;
 *  - data-folder: only the user's data folder (runs, drafts, marks, the wizard's state, records of a test);
 *  - user-settings: the user's own settings and keys (providers.ts has its own lock for those);
 *  - machine: the container engine, the tools image, the host (jobs, builds, prerequisites, updates, opening a folder);
 *  - session: the server's own session, the CLI control channel, opening another server.
 */
export type MutationKind = "project-config" | "preview" | "data-folder" | "user-settings" | "machine" | "session";

/**
 * Every POST, PUT and DELETE route of the server (`<METHOD> <path pattern>`, as written in its route definition) and
 * what it writes. The governed lock is derived from this list, so the route files carry no flag: a route that is not
 * listed is treated as a write of the project configuration (locked in governed mode), and
 * tests/server-mode-classification.test.js fails until it is listed, so a new route is locked or consciously exempted.
 */
export const MUTATING_ROUTES: Readonly<Record<string, MutationKind>> = {
  // Configuration screens (jgates.yml and .jgates/**).
  "POST /api/config/architecture/preview": "preview",
  "PUT /api/config/architecture": "project-config",
  "PUT /api/config/architecture/rules/:id": "project-config",
  "PUT /api/config/selection": "project-config",
  "PUT /api/config/policy": "project-config",
  "POST /api/config/execution/preview": "preview",
  "PUT /api/config/execution": "project-config",
  "PUT /api/config/semantic": "project-config",
  "PUT /api/config/semantic/provider": "project-config",
  // The project's own instructions of the AI review methods (.jgates/ai-review).
  "PUT /api/config/semantic/instructions": "project-config",
  "DELETE /api/config/semantic/instructions": "project-config",
  "POST /api/config/templates": "project-config",
  "POST /api/config/template-preview": "preview",
  "PUT /api/config/templates/:id": "project-config",
  "DELETE /api/config/templates/:id": "project-config",
  "POST /api/config/templates/:id/adopt": "project-config",
  "PUT /api/config/templates/:id/enabled": "project-config",
  "POST /api/config/yaml/create": "project-config",
  "POST /api/config/yaml/check": "preview",
  // The YAML editor's draft is kept in the data folder until it is saved.
  "PUT /api/config/yaml/draft": "data-folder",
  "DELETE /api/config/yaml/draft": "data-folder",
  "PUT /api/config/yaml/file": "project-config",
  "POST /api/profiles": "project-config",
  "PUT /api/profiles/:id/default": "project-config",
  "PUT /api/profiles/:id/rename": "project-config",
  "DELETE /api/profiles/:id": "project-config",
  // "Save as profile" and the project default chosen while preparing a validation write .jgates/profiles.yml / jgates.yml.
  "PUT /api/validations/selection": "project-config",
  "POST /api/validations/profile": "project-config",
  // The services section of jgates.yml and the ZAP and Schemathesis targets in tools.yml; discovery, preview and the
  // reachability test only read.
  "POST /api/services/discover": "preview",
  "POST /api/services/preview": "preview",
  "PUT /api/services": "project-config",
  "POST /api/services/test": "preview",
  "PUT /api/pii": "project-config",
  "PUT /api/workspace/settings": "project-config",
  "POST /api/workspace/discovery/run": "preview",
  "POST /api/workspace/preview": "preview",
  "POST /api/coverage/asvs/decisions": "project-config",
  "POST /api/coverage/asvs/undo": "project-config",
  "POST /api/waivers": "project-config",
  "POST /api/waivers/undo": "project-config",
  "DELETE /api/waivers/:id": "project-config",
  // Writes jgates.yml and profiles.yml when the project has none (kept for `jgates api`; the wizard uses /api/setup).
  "POST /api/init": "project-config",

  // Tools and their files.
  "POST /api/tools": "project-config",
  "POST /api/tools/custom/check-image": "machine",
  "POST /api/tools/custom/install-lines": "preview",
  "POST /api/tools/custom/preview": "preview",
  "POST /api/tools/custom/save": "project-config",
  // "Test now" builds the extension image when needed, runs the tool on a synced copy and records the test in the data
  // folder: nothing of the project changes, so a governed project may test the own tools its policy declares.
  "POST /api/tools/custom/test": "machine",
  "PUT /api/tools/:instance": "project-config",
  "DELETE /api/tools/:instance": "project-config",
  "PUT /api/tools/:instance/bindings/:binding": "project-config",
  "POST /api/tools/:instance/bindings/:binding/override": "project-config",
  "POST /api/forms/derived/key/preview": "preview",
  "PUT /api/forms/derived/key": "project-config",
  "POST /api/forms/:instance/preview": "preview",
  "PUT /api/forms/:instance": "project-config",
  "POST /api/documents/:instance/:binding/validate": "preview",
  "POST /api/documents/:instance/:binding/preview": "preview",
  "PUT /api/documents/:instance/:binding": "project-config",
  // A document's draft lives in the data folder; its save writes the project file.
  "PUT /api/drafts/:instance/:binding": "data-folder",
  "DELETE /api/drafts/:instance/:binding": "data-folder",
  "POST /api/drafts/:instance/:binding/save": "project-config",
  "POST /api/rules/:instance/rename": "project-config",

  // The first-run wizard: its state and its draft live in the data folder; "advance" writes the draft and the component
  // corrections into the project on the steps that finish, so the whole route is locked in governed mode.
  "PUT /api/setup": "data-folder",
  "POST /api/setup/advance": "project-config",
  "POST /api/setup/downloads": "machine",
  "PUT /api/setup/profile/choice": "data-folder",
  "PUT /api/setup/profile/selection": "data-folder",
  "POST /api/setup/profile": "data-folder",
  "DELETE /api/setup/profile/draft": "data-folder",
  "POST /api/setup/config/preview": "preview",
  "POST /api/setup/dependencies": "machine",
  "POST /api/setup/reopen": "data-folder",
  "PUT /api/setup/runtime": "user-settings",
  "POST /api/setup/runtime/test": "machine",
  "POST /api/setup/close": "data-folder",

  // Validations, AI reviews, sequences and their records.
  "POST /api/plans": "data-folder",
  "POST /api/runs": "data-folder",
  "POST /api/runs/:id/cancel": "data-folder",
  "POST /api/semantic/runs": "data-folder",
  "POST /api/semantic/runs/:id/cancel": "data-folder",
  "POST /api/semantic/scope/preview": "preview",
  "POST /api/sequence/plan": "preview",
  "POST /api/sequences": "data-folder",
  "POST /api/sequences/:id/cancel": "data-folder",
  "POST /api/sequences/:id/advance": "data-folder",
  "POST /api/history/:runId/marks": "data-folder",
  "POST /api/storage/cleanup": "data-folder",
  "POST /api/storage/relink": "data-folder",
  "POST /api/storage/delete-artifacts": "data-folder",
  "POST /api/policy/test": "preview",

  // The user's settings and keys.
  "PUT /api/preferences": "user-settings",
  "POST /api/providers": "user-settings",
  "PUT /api/providers/:name": "user-settings",
  "DELETE /api/providers/:name": "user-settings",
  "POST /api/providers/:name/login": "user-settings",
  "POST /api/providers/:name/test": "user-settings",
  "PUT /api/secrets/:name": "user-settings",
  "DELETE /api/secrets/:name": "user-settings",
  "POST /api/secrets/:name/test": "user-settings",

  // The machine.
  "POST /api/environment/jobs": "machine",
  "POST /api/environment/prepare": "machine",
  "POST /api/extension/build": "machine",
  "POST /api/prerequisites/fix": "machine",
  "POST /api/results/:runId/open-folder": "machine",
  "POST /api/update/check": "machine",
  "POST /api/update/install": "machine",

  // The server itself.
  "POST /control/bootstrap": "session",
  "DELETE /api/session": "session",
  "POST /api/workspaces/open": "session",
};

/** What a route writes, or null for a read and for a mutation that is not classified yet. */
export function mutationKindOf(method: string, routePath: string): MutationKind | null {
  if (method === "GET" || method === "HEAD") return null;
  return MUTATING_ROUTES[`${method} ${routePath}`] ?? null;
}

/** True when the route (method and path pattern) writes the project configuration; an unclassified mutation counts as one. */
export function writesProjectConfig(method: string, routePath: string): boolean {
  if (method === "GET" || method === "HEAD") return false;
  return (mutationKindOf(method, routePath) ?? "project-config") === "project-config";
}

/** Routes that make no sense when the folder is a policy and not a project: runs, plans of the project, workspaces. */
const PROJECT_ONLY = [/^\/api\/runs(\/|$)/, /^\/api\/plans$/, /^\/api\/validations\/profile$/, /^\/api\/environment\/prepare$/, /^\/api\/workspaces\/open$/];

export function isProjectOnly(method: string, routePath: string): boolean {
  return method !== "GET" && method !== "HEAD" && PROJECT_ONLY.some((re) => re.test(routePath));
}

/** The refusal for a route the current mode does not allow, or null when the route may run. */
export function modeRefusal(method: string, routePath: string): HttpError | null {
  if (editing !== null) {
    if (isProjectOnly(method, routePath)) return new HttpError(409, "POLICY_MODE_UNAVAILABLE", t("policy_mode_unavailable"), t("policy_mode_unavailable_fix"));
    return null;
  }
  const { mode, governed } = modeOf();
  if (mode === "governed" && writesProjectConfig(method, routePath)) {
    return new HttpError(403, "GOVERNED_LOCKED", t("policy_governed_locked", { policy: governed?.policy ?? "" }), t("policy_governed_locked_fix"));
  }
  return null;
}
