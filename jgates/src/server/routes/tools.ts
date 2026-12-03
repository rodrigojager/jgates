// Tool instances of the workspace with their bindings (the ids the document routes accept), the catalog of adapters,
// the capability-by-stack matrix with the per-unit applicability of the project,
// the area of a tool (effective configuration, rendered command), and the changes of tools.yml: create, rename and
// remove an instance, select the file of a binding, make a local override, template of a missing file.
import { toolCatalog, instanceAvailability } from "../../core/tools/catalog.js";
import { effectiveConfig } from "../../core/tools/effective.js";
import { renderExecution } from "../../core/tools/execution.js";
import { createInstance, createLocalOverride, InstanceError, removeInstance, renameInstance, setBindingPath, templateFor, type InstanceErrorCode } from "../../core/tools/instances.js";
import { DocumentError } from "../../core/documents/index.js";
import { resolveToolBindings } from "../../core/tools/index.js";
import { buildMatrix, unitApplicability, verifyMatrix } from "../../core/matrix/index.js";
import { discoverWorkspace } from "../../core/discovery/index.js";
import { refreshPath } from "../../core/env-refresh/index.js";
import { testTool } from "../../core/extension/test-tool.js";
import { createCoreCatalog, ruleLabel, type AdapterManifest } from "../../core/catalog/index.js";
import { CustomToolError, EXTENSION_DIR, EXTENSION_DOCKERFILE, INSTALL_METHODS, REPORT_FORMATS, TOOLS_FILE, extensionPaths, hasExtension, installLines, planCustomTool, writeCustomTool, type CustomToolErrorCode, type CustomToolPlan, type CustomToolRequest } from "../../core/extension/index.js";
import { patchYamlText, readRevision } from "../../core/codecs/yaml/index.js";
import { unifiedDiff } from "../../core/documents/diff.js";
import { engineCommand, engineRuntime, inspectImage, type EngineContext } from "../../core/engine/index.js";
import { imageToolCatalogue, NOT_IMAGE_TOOLS } from "../../core/tools-image/index.js";
import { loadLinters } from "../../adapters/linter/descriptor.js";
import { activatedFiles, fileCensus, requiredFilePresent } from "../../adapters/linter/census.js";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { fileDiagnostics, onlyFileProblems, projectInventory, projectResolveReadable } from "../../core/cache/project.js";
import type { ResolveResult } from "../../core/config/resolve/index.js";
import { resolveSelection } from "../../core/selection/index.js";
import { withEngineFacts } from "../../core/engine/facts.js";
import { buildPlan } from "../../core/plan/index.js";
import { workspaceDir } from "../../core/home/index.js";
import { HttpError, refuse, refuseMsg } from "../http.js";
import type { RouteDefinition, ServerContext } from "../types.js";
import { assertReviewedRevisions } from "./reviewed-save.js";
import { RULES as AGENT_CONFIG_RULES } from "../../adapters/agent-config/rules/index.js";
import { RULES as ENV_FILES_RULES } from "../../adapters/env-files/rules/index.js";
import { agentConfigManifest } from "../../adapters/agent-config/manifest.js";
import { envFilesManifest } from "../../adapters/env-files/manifest.js";
import { builtinManifests } from "../../adapters/manifests.js";
import type { TextRule } from "../../core/text-checks/index.js";
import { translator } from "../../i18n/index.js";

/** The project the rules of both native text checks were ported from (ADR-0032). */
const SAFE_ANYTHING = Object.freeze({ project: "safe-anything", version: "1.2.0", license: "MIT", url: "https://github.com/erkamyaman/safe-anything/tree/v1.2.0" });

/** The native text checks with their manifest, their rules and the project their rules came from. */
const TEXT_CHECKS: ReadonlyMap<string, { manifest: AdapterManifest; rules: readonly TextRule[]; portedFrom: typeof SAFE_ANYTHING }> = new Map([
  [agentConfigManifest.id, { manifest: agentConfigManifest, rules: AGENT_CONFIG_RULES, portedFrom: SAFE_ANYTHING }],
  [envFilesManifest.id, { manifest: envFilesManifest, rules: ENV_FILES_RULES, portedFrom: SAFE_ANYTHING }],
]);

/**
 * What the tool page shows of a native text check: what it reads, its rules with their labels and severities (read
 * only; a rule is switched in the profile editor), its license and the project its rules came from. Null for others.
 */
function textCheckView(adapter: string) {
  const check = TEXT_CHECKS.get(adapter);
  if (!check) return null;
  const key = `${adapter.replace(/-/g, "_")}_limitation`;
  const reads = translator(adapter)(key);
  return {
    reads: reads === key ? null : reads,
    license: check.manifest.license ?? null,
    portedFrom: check.portedFrom,
    rules: check.rules.map((r) => ({ id: r.id, label: ruleLabel(adapter, r), severity: r.severity, review: r.review === true })),
  };
}

/** The own tools whose test ran and could read the report (per workspace, in the data folder: never in the project). */
const testedFile = (server: ServerContext): string => path.join(workspaceDir(server.home, server.workspace.id), "own-tools-tested.json");
function readTested(server: ServerContext): Record<string, string> {
  try {
    const parsed = JSON.parse(fs.readFileSync(testedFile(server), "utf8")) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch {
    return {};
  }
}
function writeTested(server: ServerContext, next: Record<string, string>): void {
  fs.mkdirSync(path.dirname(testedFile(server)), { recursive: true });
  fs.writeFileSync(testedFile(server), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
}

/** Adapters that are not catalogue entries: the quality bridge was retired with the Python sidecar. */
const RETIRED_ADAPTERS: ReadonlySet<string> = new Set(["quality-bridge"]);

const PROJECT_TOOLS: ReadonlySet<string> = new Set(["compiler", "formatter", "jest", "playwright", "migration-tool", "benchmark"]);

interface Origin {
  kind: "image" | "own" | "customer" | "prepared" | "project";
  /** The version of the tool in the image (kind image). */
  version: string | null;
  /** True only for a tool the customer has to install: an image tool never has an install instruction. */
  installRequired: boolean;
}

/** Where a catalogue tool comes from, derived from the image tool list (not from the distribution records). */
function originOf(adapter: string, toolName: string, imageTools: Record<string, string>, mode: string | null): Origin {
  if (adapter === "generic-command") return { kind: "own", version: null, installRequired: false };
  if (toolName in imageTools && !NOT_IMAGE_TOOLS.has(toolName)) return { kind: "image", version: imageTools[toolName] ?? null, installRequired: false };
  // The project's own toolchain (compiler, formatter, Jest, Playwright, its migration and benchmark tools) is the project's.
  if (PROJECT_TOOLS.has(toolName)) return { kind: "project", version: null, installRequired: false };
  if (mode === "customer-supplied") return { kind: "customer", version: null, installRequired: true };
  if (mode === "prepared-from-authorized-source") return { kind: "prepared", version: null, installRequired: false };
  // A check that is part of JGates itself (the lockfile provenance, the file size, the personal data detector) comes with
  // it: nothing of the project's toolchain is used and nothing is installed.
  if (mode === "shipped") return { kind: "image", version: null, installRequired: false };
  return { kind: "project", version: null, installRequired: false };
}

/** The tool instances of a configuration that has no plan (a file the schema refuses), from what the files hold. */
function unplannedTools(resolved: ResolveResult, inventory: ReturnType<typeof projectInventory>, declared: Set<string>) {
  const universe = resolveSelection(resolved, { inventory }).universe;
  const parents = new Set(universe.parents);
  const categoryOf = new Map(universe.capabilities.map((c) => [c.id, c.category]));
  const config = (resolved.config.tools ?? {}) as Record<string, { adapter?: unknown; enabled?: unknown; required?: unknown } | undefined>;
  return universe.tools
    .filter((t) => !parents.has(t.id) && config[t.id]?.enabled !== false)
    .map((t) => ({
      tool: t.id,
      adapter: typeof config[t.id]?.adapter === "string" ? (config[t.id]?.adapter as string) : null,
      category: t.capabilities.map((c) => categoryOf.get(c)).find((c): c is string => typeof c === "string") ?? null,
      capabilities: [...t.capabilities].sort(),
      components: t.component ? [t.component] : [],
      languages: [] as string[],
      required: config[t.id]?.required === true,
      via: declared.has(t.id) ? "instance" : "template",
      declared: declared.has(t.id),
    }))
    .sort((a, b) => a.tool.localeCompare(b.tool));
}

const CUSTOM_STATUS: Record<CustomToolErrorCode, number> = {
  ID_INVALID: 422,
  ID_EXISTS: 409,
  COMMAND_REQUIRED: 422,
  CAPABILITY_REQUIRED: 422,
  REPORT_INVALID: 422,
  INSTALL_INVALID: 422,
  IMAGE_AND_INSTALL: 422,
  TOOLS_FILE_INVALID: 422,
  TIMEOUT_INVALID: 422,
};

function customGuarded<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof CustomToolError) throw new HttpError(CUSTOM_STATUS[error.code] ?? 422, error.code, error.message, null, { params: error.params });
    throw error;
  }
}

const customBody = {
  type: "object",
  properties: {
    id: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{0,127}$" },
    image: { type: "string", minLength: 1, maxLength: 512 },
    install: { type: "array", maxItems: 16, items: { type: "string", minLength: 1, maxLength: 1024 } },
    command: { type: "string", minLength: 1, maxLength: 512 },
    args: { type: "array", maxItems: 64, items: { type: "string", maxLength: 1024 } },
    report: {
      type: "object",
      properties: { format: { type: "string", enum: [...REPORT_FORMATS] }, file: { type: "string", maxLength: 256 } },
      required: ["format"],
      additionalProperties: false,
    },
    capabilities: { type: "array", maxItems: 32, items: { type: "string", pattern: "^([a-z][a-z0-9-]*|x-[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9._-]*)$" } },
    component: { type: "string", minLength: 1, maxLength: 256 },
    network: { type: "boolean" },
    timeoutSeconds: { type: "integer", minimum: 1, maximum: 86_400 },
    replace: { type: "boolean" },
    // The id the dialog saved this tool under before the person renamed it: that entry leaves in the same write.
    supersedes: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{0,127}$" },
  },
  required: ["id", "command", "report", "capabilities"],
  additionalProperties: false,
};

/** What a save sends on top of the reviewed request: the revision of every file the preview was built from. */
const customSaveBody = {
  ...customBody,
  properties: {
    ...customBody.properties,
    revisions: { type: "object", maxProperties: 2, additionalProperties: { anyOf: [{ type: "string", pattern: "^[0-9a-f]{64}$" }, { type: "null" }] } },
  },
  required: [...customBody.required, "revisions"],
};

function customRequest(body: unknown): CustomToolRequest {
  const b = body as Partial<CustomToolRequest> & { id: string; command: string; report: CustomToolRequest["report"]; capabilities: string[] };
  return {
    id: b.id,
    ...(b.image !== undefined ? { image: b.image } : {}),
    install: b.install ?? [],
    command: b.command,
    args: b.args ?? [],
    report: b.report,
    capabilities: b.capabilities,
    ...(b.component !== undefined ? { component: b.component } : {}),
    network: b.network === true,
    ...(b.timeoutSeconds !== undefined ? { timeoutSeconds: b.timeoutSeconds } : {}),
    ...(b.replace === true ? { replace: true } : {}),
  };
}

/**
 * The files the plan of an own tool is built from, by the name the diff shows: tools.yml always, and the Dockerfile of
 * the extension image when the request installs something (planCustomTool reads it only then, even when it ends up
 * with nothing to add to it). A file that does not exist yet is part of the map: its revision is null.
 */
function customSources(projectDir: string, request: CustomToolRequest): Record<string, string> {
  const root = path.resolve(projectDir);
  return {
    [TOOLS_FILE]: path.join(root, ...TOOLS_FILE.split("/")),
    ...(request.install.length > 0 ? { [`${EXTENSION_DIR}/${EXTENSION_DOCKERFILE}`]: extensionPaths(root).dockerfile } : {}),
  };
}

/**
 * A tool the dialog saved and the person then renamed: the entry under the old name leaves in the same write as the
 * new one arrives, so the diff of the review shows both and no second, unreviewed request has to remove it. Only an
 * own tool is removed this way; an entry that is gone, or that someone turned into another adapter by hand, is left
 * alone (the diff then shows no removal).
 */
function supersede(plan: CustomToolPlan, old: string | undefined): { plan: CustomToolPlan; superseded: string | null } {
  const change = plan.changes.find((c) => c.file === TOOLS_FILE);
  if (old === undefined || old === plan.id || !change) return { plan, superseded: null };
  const after = customGuarded(() => {
    try {
      const doc = parseYaml(change.after) as { tools?: Record<string, { adapter?: unknown } | undefined> } | null;
      if (doc?.tools?.[old]?.adapter !== "generic-command") return null;
      return patchYamlText(change.after, [{ op: "delete", path: ["tools", old] }]).text;
    } catch (error) {
      throw new CustomToolError("TOOLS_FILE_INVALID", (error as Error).message, { file: TOOLS_FILE, detail: (error as Error).message });
    }
  });
  if (after === null) return { plan, superseded: null };
  const diff = unifiedDiff(change.before ?? "", after, { oldLabel: change.before === null ? "/dev/null" : `a/${TOOLS_FILE}`, newLabel: `b/${TOOLS_FILE}` });
  return { plan: { ...plan, changes: plan.changes.map((c) => (c === change ? { ...c, after, diff } : c)) }, superseded: old };
}

/**
 * The plan of an own tool bound to the revision of every file it was built from (the reviewed-save contract). The
 * preview calls it without `expected` and answers the revisions it read; the save passes the revisions of the review,
 * and each changed file is checked again just before replacement.
 */
function reviewedCustomPlan(projectDir: string, body: unknown, expected?: Record<string, string | null>) {
  const request = customRequest(body);
  const files = customSources(projectDir, request);
  // First of all on a save: a file that moved since the review is reported as that, not as whatever planning over the
  // new content would refuse (a name that exists now, for one).
  if (expected) assertReviewedRevisions(expected, files);
  const revisions = expected ?? Object.fromEntries(Object.entries(files).map(([file, absolute]) => [file, readRevision(absolute).hash]));
  const planned = supersede(customGuarded(() => planCustomTool(projectDir, request)), (body as { supersedes?: string }).supersedes);
  // planCustomTool reads the files itself. They have to be at these revisions still: on a preview so the diff and the
  // revisions answered describe the same content, on a save before any file is staged for replacement.
  assertReviewedRevisions(revisions, files);
  return { ...planned, revisions, files };
}

/** What the six-step dialog needs to edit an own tool: its entry of tools.yml in the dialog's terms. */
function ownToolOf(projectDir: string, configFile: string | null, id: string): Record<string, unknown> | null {
  let doc: { tools?: Record<string, unknown> } | null;
  try {
    doc = parseYaml(fs.readFileSync(path.resolve(projectDir, configFile ?? ".jgates/tools.yml"), "utf8")) as { tools?: Record<string, unknown> } | null;
  } catch {
    return null;
  }
  const entry = doc?.tools?.[id];
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
  const e = entry as Record<string, unknown>;
  if (e.adapter !== "generic-command") return null;
  const config = (typeof e.config === "object" && e.config !== null ? e.config : {}) as { effects?: { usesNetwork?: unknown }; evidence?: { kind?: unknown; file?: unknown } };
  const kind = typeof config.evidence?.kind === "string" ? config.evidence.kind : "exit-code";
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return {
    id,
    image: typeof e.image === "string" ? e.image : null,
    command: typeof e.command === "string" ? e.command : "",
    args: strings(e.args).map((a) => a.split("{outputDir}").join("{output}").split("{componentRoot}").join("{component}")),
    report: kind === "exit-code" ? { format: "exit-code" } : { format: kind, file: typeof config.evidence?.file === "string" ? config.evidence.file : "" },
    capabilities: strings(e.capabilities),
    component: typeof e.component === "string" ? e.component : null,
    network: config.effects?.usesNetwork === true,
    timeoutSeconds: typeof e.timeoutSeconds === "number" ? e.timeoutSeconds : null,
  };
}

export const ID_PATTERN = "^[a-z0-9][a-z0-9._-]{0,127}$";

/** Every instance has a settings form derived from its adapter's schema (ADR-0009): the UI shows it by this flag. */
const withForm = <T extends object>(instance: T): T & { hasForm: true } => ({ ...instance, hasForm: true });

/** javascript and typescript are one toolchain for the tools that serve them. */
const languageKey = (language: string): string => {
  const l = language.toLowerCase();
  return l === "javascript" || l === "ts" || l === "js" ? "typescript" : l;
};

/** The languages of the project's components, from the cached discovery. */
function projectLanguages(projectDir: string): Set<string> {
  return new Set(discoveredLanguages(projectDir).map(languageKey));
}

function discoveredLanguages(projectDir: string): string[] {
  try {
    const inventory = projectInventory(projectDir);
    const names = new Set(inventory.languages.map((language) => language.toLowerCase()));
    for (const c of inventory.classifications) if (c.language) names.add(c.language.toLowerCase());
    return [...names].sort();
  } catch {
    // A project that cannot be discovered has no languages: the catalogue is then shown whole.
    return [];
  }
}

const STATUS: Record<InstanceErrorCode, number> = {
  INSTANCE_ID_INVALID: 400,
  INSTANCE_EXISTS: 409,
  INSTANCE_NOT_FOUND: 404,
  ADAPTER_UNKNOWN: 422,
  COMPONENT_UNKNOWN: 422,
  BINDING_NOT_FOUND: 404,
  BINDING_PATH_INVALID: 422,
  TOOLS_FILE_CONFLICT: 409,
  TOOLS_FILE_INVALID: 422,
  OVERRIDE_NOT_NEEDED: 409,
  OVERRIDE_EXISTS: 409,
  OVERRIDE_UNREADABLE: 422,
};

function guarded<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof InstanceError) throw new HttpError(STATUS[error.code] ?? 400, error.code, error.message, null, { details: error.details });
    // openDocument refuses an unknown instance or binding, or a link out of the root, with a DocumentError: never a 500.
    if (error instanceof DocumentError) throw new HttpError(error.code.endsWith("_NOT_FOUND") ? 404 : error.code === "BINDING_REFUSED" ? 403 : 422, error.code, error.message, error.fix, { details: error.details });
    throw error;
  }
}

const instanceParams = {
  type: "object",
  properties: { instance: { type: "string", pattern: ID_PATTERN } },
  required: ["instance"],
  additionalProperties: false,
};
const bindingParams = {
  type: "object",
  properties: { instance: { type: "string", pattern: ID_PATTERN }, binding: { type: "string", pattern: ID_PATTERN } },
  required: ["instance", "binding"],
  additionalProperties: false,
};
const relPath = { type: "string", minLength: 1, maxLength: 1024 };

export const routes: RouteDefinition[] = [
  {
    method: "GET",
    path: "/api/tools",
    handler({ server }) {
      const r = resolveToolBindings(server.projectDir);
      return {
        status: 200,
        json: { schemaVersion: 1, status: "OK", ok: r.ok, configFile: r.configFile, externalRoots: r.externalRoots, instances: r.instances.map(withForm), documents: r.documents, diagnostics: r.diagnostics },
      };
    },
  },
  {
    method: "GET",
    path: "/api/tool-catalog",
    handler({ server }) {
      const image = imageToolCatalogue(process.env);
      // The retired quality bridge is not a catalogue entry; what ships in the image says so, with its version.
      const modes = new Map(buildMatrix().adapters.map((a) => [a.id, a.distribution?.mode ?? null]));
      const displayLanguages = discoveredLanguages(server.projectDir);
      const languages = new Set(displayLanguages.map(languageKey));
      // The engine's tools say where they belong (section, group, tier, what they are for) and what they are for in both
      // languages; "this project" for them is the file census (a PHP project sees the PHP tools), not the languages.
      const engine = new Map(loadLinters().map((l) => [l.descriptor.id, l.descriptor]));
      const census = engine.size > 0 ? fileCensus(server.projectDir) : null;
      const adapters = toolCatalog()
        .filter((a) => !RETIRED_ADAPTERS.has(a.adapter))
        .map((a) => {
          const d = engine.get(a.adapter);
          const base = {
            ...a,
            origin: originOf(a.adapter, a.toolName, image?.tools ?? {}, modes.get(a.adapter) ?? null),
            // 0: for a language of this project; 1: for any language; 2: for other languages only.
            relevance: a.languages.length === 0 ? 1 : a.languages.some((l) => languages.has(languageKey(l))) ? 0 : 2,
          };
          if (!d || !census) return base;
          const needs = d.activation.requires ?? [];
          const here = (needs.length === 0 || requiredFilePresent(census, needs) !== null) && (d.activation.project === true || activatedFiles(census, d.activation).length > 0);
          return {
            ...base,
            relevance: here ? 0 : 2,
            place: { section: d.place.section, group: d.place.group, tier: d.place.tier, kind: d.place.kind },
            purpose: { en: d.text.en.purpose, "pt-BR": d.text["pt-BR"].purpose },
            network: d.run.network,
          };
        });
      return { status: 200, json: { schemaVersion: 1, status: "OK", projectLanguages: displayLanguages, adapters } };
    },
  },
  {
    // The tools the plan of the project really runs (the ones the templates bring and the project's own instances),
    // grouped by the caller by category; `declared` says whether the tool has an instance of its own in tools.yml.
    method: "GET",
    path: "/api/tool-effective",
    timeoutMs: 120_000,
    async handler({ server }) {
      const declared = new Set(resolveToolBindings(server.projectDir, { skipInventory: true }).instances.map((i) => i.id));
      const inventory = projectInventory(server.projectDir);
      const languages = projectLanguages(server.projectDir);
      const result = await withEngineFacts(
        () => buildPlan(server.projectDir, { paths: [], skip: [], only: [], templates: [], version: server.version, home: server.home, inventory, compare: false }),
        { prime: { version: server.version, gitDir: server.projectDir } },
      );
      if (!result.ok) {
        // No plan. When only a file the schema refuses stands in the way (a key written by hand), the tools are still
        // listed from what the files hold (planned: false), with the diagnostics that say file, key and line.
        const readable = projectResolveReadable(server.projectDir);
        const tools = onlyFileProblems(readable) ? unplannedTools(readable, inventory, declared) : [];
        return { status: 200, json: { schemaVersion: 1, status: "OK", ok: false, planned: false, languages: [...languages].sort(), tools, error: result.error.message, diagnostics: fileDiagnostics(readable) } };
      }
      const byTool = new Map<string, { tool: string; adapter: string | null; category: string | null; capabilities: Set<string>; components: Set<string>; languages: Set<string>; required: boolean; via: string }>();
      for (const item of result.plan.groups.willRun) {
        const known = byTool.get(item.tool) ?? { tool: item.tool, adapter: item.adapter, category: item.category, capabilities: new Set<string>(), components: new Set<string>(), languages: new Set<string>(), required: false, via: item.includedBy[0]?.kind ?? "adapter" };
        for (const c of item.capabilities) known.capabilities.add(c);
        for (const c of item.components) known.components.add(c.id);
        for (const l of item.languages) known.languages.add(l);
        if (item.requirement === "required") known.required = true;
        byTool.set(item.tool, known);
      }
      const tools = [...byTool.values()]
        .map((k) => ({ tool: k.tool, adapter: k.adapter, category: k.category, capabilities: [...k.capabilities].sort(), components: [...k.components].sort(), languages: [...k.languages].sort(), required: k.required, via: k.via, declared: declared.has(k.tool) }))
        .sort((a, b) => a.tool.localeCompare(b.tool));
      return { status: 200, json: { schemaVersion: 1, status: "OK", ok: true, languages: [...languages].sort(), tools } };
    },
  },
  {
    // The capability-by-stack matrix (same document as `jgates tools matrix --json`) and the per-unit applicability
    // of the served project.
    method: "GET",
    path: "/api/tool-matrix",
    timeoutMs: 30_000,
    handler({ server }) {
      const matrix = buildMatrix();
      const applicability = unitApplicability(discoverWorkspace(server.projectDir).inventory, matrix);
      // What the image ships is "shipped" for the screen, whatever the release record of the adapter still says
      // (the records are release work); only what the customer really supplies stays customer-supplied.
      const image = imageToolCatalogue(process.env)?.tools ?? {};
      const shown = {
        ...matrix,
        adapters: matrix.adapters
          .filter((a) => !RETIRED_ADAPTERS.has(a.id))
          .map((a) => (a.distribution && a.tool in image && !NOT_IMAGE_TOOLS.has(a.tool) ? { ...a, distribution: { mode: "shipped" as const, ...(a.distribution.spdx ? { spdx: a.distribution.spdx } : {}), ...(a.distribution.sourceUrl ? { sourceUrl: a.distribution.sourceUrl } : {}) } } : a)),
      };
      return { status: 200, json: { schemaVersion: 1, status: "OK", matrix: shown, problems: verifyMatrix(matrix), applicability } };
    },
  },
  {
    method: "GET",
    path: "/api/tool-availability",
    timeoutMs: 60_000,
    handler({ server }) {
      if (!server.policyMode) refreshPath();
      return { status: 200, json: { schemaVersion: 1, status: "OK", availability: instanceAvailability(server.projectDir) } };
    },
  },
  {
    method: "POST",
    path: "/api/tools",
    body: {
      type: "object",
      properties: { id: { type: "string", pattern: ID_PATTERN }, adapter: { type: "string", minLength: 1, maxLength: 128 }, component: { anyOf: [{ type: "string", minLength: 1, maxLength: 256 }, { type: "null" }] } },
      required: ["id", "adapter"],
      additionalProperties: false,
    },
    handler({ body, server }) {
      const b = body as { id: string; adapter: string; component?: string | null };
      const created = guarded(() => createInstance(server.projectDir, { id: b.id, adapter: b.adapter, component: b.component ?? null }));
      server.log(`tool created ${b.id}`);
      return { status: 201, json: { schemaVersion: 1, status: "OK", created } };
    },
  },
  {
    // The rules of a native text check for its tool page (an instance of tools.yml or one a template declares); null
    // for any other adapter, so an ordinary tool page asks without a failed request.
    method: "GET",
    path: "/api/tool-rules/:adapter",
    params: { type: "object", properties: { adapter: { type: "string", pattern: ID_PATTERN } }, required: ["adapter"], additionalProperties: false },
    handler({ params }) {
      const adapter = params.adapter as string;
      // A built-in adapter that is not a text check has no rules to show (null); a name no adapter has is refused.
      if (!TEXT_CHECKS.has(adapter) && !builtinManifests().some((m) => m.id === adapter)) throw refuse(404, "ADAPTER_NOT_FOUND", { name: adapter });
      return { status: 200, json: { schemaVersion: 1, status: "OK", check: textCheckView(adapter) } };
    },
  },
  {
    // What the catalog rows and the own-tool dialog need: the version of every tool of the JGates image, the install
    // methods, the report formats, and the capabilities of the catalog grouped by category.
    method: "GET",
    path: "/api/tool-origins",
    handler({ server }) {
      const image = imageToolCatalogue(process.env);
      const catalog = createCoreCatalog().toDocument();
      return {
        status: 200,
        json: {
          schemaVersion: 1,
          status: "OK",
          image: { version: image?.imageVersion ?? null, tools: image?.tools ?? {} },
          installMethods: INSTALL_METHODS,
          reportFormats: REPORT_FORMATS,
          categories: catalog.categories.map((c) => ({ id: c.id, label: c.label })),
          capabilities: catalog.capabilities.map((c) => ({ id: c.id, category: c.category ?? "custom", label: c.label, description: c.description })),
          hasExtension: hasExtension(server.projectDir),
          tested: readTested(server),
        },
      };
    },
  },
  {
    // The own-tool dialog's first step with a ready image: does the engine have it, and for which architecture.
    method: "POST",
    path: "/api/tools/custom/check-image",
    timeoutMs: 60_000,
    body: { type: "object", properties: { image: { type: "string", minLength: 1, maxLength: 512, pattern: "^[A-Za-z0-9][A-Za-z0-9._\\-/:@]*$" } }, required: ["image"], additionalProperties: false },
    async handler({ body }) {
      const reference = (body as { image: string }).image;
      const context: EngineContext = { runtime: engineRuntime(process.env), runnerOptions: { parentEnv: process.env } };
      const facts = await inspectImage(reference, context).catch(() => null);
      if (!facts) return { status: 200, json: { schemaVersion: 1, status: "OK", exists: false, architecture: null, matches: null } };
      const arch = await engineCommand(["image", "inspect", "--format", "{{.Architecture}}", reference], context, 20_000).catch(() => null);
      const found = arch && arch.exitCode === 0 ? (/\b(amd64|x86_64|arm64|aarch64|arm)\b/.exec(arch.stdout)?.[1] ?? null) : null;
      return { status: 200, json: { schemaVersion: 1, status: "OK", exists: true, architecture: found, matches: found === null ? null : found === "amd64" || found === "x86_64" } };
    },
  },
  {
    // The Dockerfile lines of install requests (`pip:bandit==1.8.0`), from the same code as `jgates tools add-custom`.
    method: "POST",
    path: "/api/tools/custom/install-lines",
    body: { type: "object", properties: { install: { type: "array", maxItems: 16, items: { type: "string", minLength: 1, maxLength: 1024 } } }, required: ["install"], additionalProperties: false },
    handler({ body }) {
      const lines = customGuarded(() => (body as { install: string[] }).install.flatMap(installLines));
      return { status: 200, json: { schemaVersion: 1, status: "OK", lines } };
    },
  },
  {
    // The exact files an own tool would write, as a diff (the same plan as `jgates tools add-custom --dry-run`), with
    // the revision of every file the diff was built from: the save sends them back and is refused when one moved.
    method: "POST",
    path: "/api/tools/custom/preview",
    timeoutMs: 30_000,
    body: customBody,
    handler({ body, server }) {
      const { plan, superseded, revisions } = reviewedCustomPlan(server.projectDir, body);
      return {
        status: 200,
        json: {
          schemaVersion: 1,
          status: "OK",
          plan: { id: plan.id, image: plan.image, entry: plan.entry, dockerfileLines: plan.dockerfileLines, needsBuild: plan.needsBuild, superseded, changes: plan.changes.map((c) => ({ file: c.file, existed: c.before !== null, diff: c.diff, after: c.after })) },
          revisions,
        },
      };
    },
  },
  {
    // Writes the own tool ("Salvar"): the request of the preview plus the `revisions` that preview answered. Not
    // `POST /api/tools/custom`: that path is also `GET /api/tools/:instance`, so a GET of it would reach the instance
    // lookup instead of being refused as a read of a mutation-only route.
    method: "POST",
    path: "/api/tools/custom/save",
    timeoutMs: 30_000,
    body: customSaveBody,
    handler({ body, server }) {
      // The body schema requires `revisions`; a caller that reaches the handler without them (the routes are also
      // called in process) is refused like one whose files moved, never written unreviewed.
      const { plan, superseded, revisions, files } = reviewedCustomPlan(server.projectDir, body, (body as { revisions?: Record<string, string | null> }).revisions ?? {});
      const written = writeCustomTool(server.projectDir, plan, {
        verify: ({ file }) => {
          const absolute = files[file];
          if (absolute === undefined) throw refuseMsg(409, "REVISION_CONFLICT", "route_revision_conflict", { file });
          assertReviewedRevisions({ [file]: revisions[file] ?? null }, { [file]: absolute });
        },
      });
      // The saved tool was not tested as it is now, and a superseded name must not leave a record behind.
      const tested = readTested(server);
      const stale = [plan.id, ...(superseded ? [superseded] : [])].filter((id) => id in tested);
      if (stale.length > 0) {
        for (const id of stale) delete tested[id];
        writeTested(server, tested);
      }
      server.log(`own tool created ${plan.id}`);
      return { status: 201, json: { schemaVersion: 1, status: "OK", created: { id: plan.id, image: plan.image, needsBuild: plan.needsBuild, superseded, written } } };
    },
  },
  {
    // "Testar agora": builds the extension image when it is out of date and runs the one tool once on the synced copy.
    method: "POST",
    path: "/api/tools/custom/test",
    timeoutMs: 1_800_000,
    body: { type: "object", properties: { instance: { type: "string", pattern: ID_PATTERN } }, required: ["instance"], additionalProperties: false },
    async handler({ body, server }) {
      const instance = (body as { instance: string }).instance;
      const result = await testTool({ projectDir: server.projectDir, instance, version: server.version, env: process.env });
      if (result.state === "ok" || result.state === "findings") writeTested(server, { ...readTested(server), [instance]: new Date().toISOString() });
      return { status: 200, json: { schemaVersion: 1, status: "OK", result: { ...result, build: result.build ? { ok: result.build.ok, built: result.build.built, error: result.build.error ?? null } : null } } };
    },
  },
  {
    method: "GET",
    path: "/api/tools/:instance",
    params: instanceParams,
    handler({ params, server }) {
      const r = resolveToolBindings(server.projectDir);
      const instance = r.instances.find((i) => i.id === params.instance);
      if (!instance) throw refuse(404, "INSTANCE_NOT_FOUND", { name: params.instance as string });
      return { status: 200, json: { schemaVersion: 1, status: "OK", instance: withForm(instance), diagnostics: r.diagnostics } };
    },
  },
  {
    // The own tool in the dialog's terms, for the six steps of the edit.
    method: "GET",
    path: "/api/tools/:instance/own",
    params: instanceParams,
    handler({ params, server }) {
      const r = resolveToolBindings(server.projectDir, { skipInventory: true });
      const own = ownToolOf(server.projectDir, r.configFile, params.instance as string);
      if (!own) throw refuse(404, "INSTANCE_NOT_FOUND", { name: params.instance as string });
      return { status: 200, json: { schemaVersion: 1, status: "OK", own } };
    },
  },
  {
    method: "PUT",
    path: "/api/tools/:instance",
    params: instanceParams,
    body: { type: "object", properties: { name: { type: "string", pattern: ID_PATTERN } }, required: ["name"], additionalProperties: false },
    handler({ params, body, server }) {
      const renamed = guarded(() => renameInstance(server.projectDir, params.instance as string, (body as { name: string }).name));
      // The "tested" record follows the tool: the renamed tool keeps its state and the old id leaves nothing behind.
      const tested = readTested(server);
      const oldId = params.instance as string;
      if (oldId in tested) {
        const stamp = tested[oldId] as string;
        delete tested[oldId];
        tested[renamed.id] = stamp;
        writeTested(server, tested);
      }
      server.log(`tool renamed ${params.instance as string}`);
      return { status: 200, json: { schemaVersion: 1, status: "OK", renamed } };
    },
  },
  {
    method: "DELETE",
    path: "/api/tools/:instance",
    params: instanceParams,
    handler({ params, server }) {
      const removed = guarded(() => removeInstance(server.projectDir, params.instance as string));
      // A tool created later with the same id must not show as tested.
      const tested = readTested(server);
      if ((params.instance as string) in tested) {
        delete tested[params.instance as string];
        writeTested(server, tested);
      }
      server.log(`tool removed ${params.instance as string}`);
      return { status: 200, json: { schemaVersion: 1, status: "OK", removed } };
    },
  },
  {
    method: "GET",
    path: "/api/tools/:instance/execution",
    params: instanceParams,
    timeoutMs: 30_000,
    handler({ params, server }) {
      const execution = renderExecution(server.projectDir, params.instance as string);
      if (!execution) throw refuse(404, "INSTANCE_NOT_FOUND", { name: params.instance as string });
      return { status: 200, json: { schemaVersion: 1, status: "OK", execution } };
    },
  },
  {
    method: "GET",
    path: "/api/tools/:instance/effective",
    params: instanceParams,
    timeoutMs: 30_000,
    async handler({ params, server }) {
      const effective = await effectiveConfig(server.projectDir, params.instance as string);
      if (!effective) throw refuse(404, "INSTANCE_NOT_FOUND", { name: params.instance as string });
      return { status: 200, json: { schemaVersion: 1, status: "OK", effective } };
    },
  },
  {
    method: "GET",
    path: "/api/tools/:instance/bindings/:binding/template",
    params: bindingParams,
    handler({ params, server }) {
      const r = resolveToolBindings(server.projectDir, { skipInventory: true });
      const instance = r.instances.find((i) => i.id === params.instance);
      if (!instance) throw refuse(404, "INSTANCE_NOT_FOUND", { name: params.instance as string });
      const binding = instance.bindings.find((b) => b.id === params.binding);
      if (!binding || binding.kind !== "file") throw refuseMsg(404, "BINDING_NOT_FOUND", "route_binding_not_found", { instance: instance.id, binding: params.binding as string });
      return { status: 200, json: { schemaVersion: 1, status: "OK", template: templateFor(instance.adapter, binding.declared) } };
    },
  },
  {
    method: "PUT",
    path: "/api/tools/:instance/bindings/:binding",
    params: bindingParams,
    body: { type: "object", properties: { path: relPath }, required: ["path"], additionalProperties: false },
    handler({ params, body, server }) {
      const changed = guarded(() => setBindingPath(server.projectDir, params.instance as string, params.binding as string, (body as { path: string }).path));
      server.log(`binding selected ${params.instance as string}/${params.binding as string}`);
      return { status: 200, json: { schemaVersion: 1, status: "OK", binding: changed } };
    },
  },
  {
    method: "POST",
    path: "/api/tools/:instance/bindings/:binding/override",
    params: bindingParams,
    body: { type: "object", properties: { path: relPath }, additionalProperties: false },
    handler({ params, body, server }) {
      const requested = (body as { path?: string }).path;
      const override = guarded(() => createLocalOverride(server.projectDir, params.instance as string, params.binding as string, requested));
      server.log(`local override ${params.instance as string}/${params.binding as string}`);
      return { status: 201, json: { schemaVersion: 1, status: "OK", override } };
    },
  },
];
