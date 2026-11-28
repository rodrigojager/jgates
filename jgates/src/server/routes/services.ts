// Configuração > Serviços (PLAN-guided-ux.md section 8): the compose files and services of the project with the role of
// each one (dependency, application under test, not used), the host effects they carry, the application under test, a
// preview of the `services:` section (and of the ZAP/Schemathesis targets) as a diff of jgates.yml, the save, and a
// start-up test in an isolated compose project with its own cleanup result. The section is written with the YAML patcher
// at its own keys only; a file that moved meanwhile is a conflict, never overwritten.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { hashBytes, patchYamlText, readRevision, writeFileAtomic, YamlPatchError, type YamlEdit } from "../../core/codecs/yaml/index.js";
import { ROOT_FILE, parseYamlText, validateDocument } from "../../core/config/load/index.js";
import { discoverCompose, HOST_EFFECT_KINDS, listComposeFiles, type ComposeDiscovery, type ComposeService, type HostEffect } from "../../core/discovery/compose.js";
import { writeBytesAtomic } from "../../core/documents/atomic.js";
import { unifiedDiff } from "../../core/documents/diff.js";
import { engineCommand, engineLabels, engineRuntime, inspectImageSync, runInEngine, type EngineContext } from "../../core/engine/index.js";
import { workspaceDir } from "../../core/home/index.js";
import { HEALTH_POLL, readServicesConfig, servicesOverride, servicesProjectName, DEFAULT_SERVICES_TIMEOUT_SECONDS, type ServicesConfig } from "../../core/services/index.js";
import { selectServiceRoles, type ServiceRole } from "../../core/services/compose-selection.js";
import { resolveToolBindings } from "../../core/tools/index.js";
import { toolsImageTarget } from "../../core/tools-image/index.js";
import { HttpError, refuseMsg } from "../http.js";
import type { RouteDefinition, ServerContext } from "../types.js";
import { assertReviewedRevisions } from "./reviewed-save.js";

export type { ServiceRole } from "../../core/services/compose-selection.js";
const ROLES: ServiceRole[] = ["dependency", "application", "unused"];
const SERVICE_NAME = "^[A-Za-z0-9][A-Za-z0-9_.-]*$";
/** The tools that take the application as their target (`tools.<id>.target` in jgates.yml). */
const TARGET_TOOLS = ["zap", "schemathesis"] as const;

interface SectionInput {
  compose: string[];
  automaticCompose: boolean;
  /** Undefined selects guided roles; null keeps automatic start. */
  start: string[] | null | undefined;
  roles: Record<string, ServiceRole>;
  target: { port: number; path?: string; health?: string } | null;
  build: "allow" | "forbid";
  writableBinds: string[];
  allowHostEffects: string[];
  timeoutSeconds: number;
  setTargets: boolean;
  /** The compose profiles to start (services.profiles); null: the screen leaves them as they are. */
  profiles: string[] | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const fail = (status: number, code: string, key: string, details: Record<string, unknown> = {}, params: Record<string, string> = {}): HttpError => refuseMsg(status, code, `route_${key}`, params, details);

const rootAbs = (server: ServerContext): string => path.join(server.projectDir, ROOT_FILE);
const ackFile = (server: ServerContext): string => path.join(workspaceDir(server.home, server.workspace.id), "services-ack.json");

function pathOf(value: string | undefined, fallback: string | null): string | null {
  if (value === undefined || value === "") return fallback;
  return value.startsWith("/") ? value : `/${value}`;
}

/** The role each service has now: the configuration says it, or (without `start`) the suggestion of the discovery. */
function currentRoles(discovery: ComposeDiscovery, config: ServicesConfig | null): Record<string, ServiceRole> {
  const application = config
    ? config.target?.service
    : discovery.services.find((s) => s.role === "application")?.name;
  return Object.fromEntries(discovery.services.map(({ name }) => [
    name,
    name === application ? "application" : config?.start && !config.start.includes(name) ? "unused" : "dependency",
  ]));
}

/** Ports an application can listen on, from what the compose file says (published target ports and `expose`). */
function portsOf(service: ComposeService): number[] {
  const all = [...service.ports.map((p) => p.target), ...service.expose].map((p) => Number.parseInt(p.split("/")[0] ?? "", 10)).filter((n) => Number.isInteger(n) && n >= 1 && n <= 65535);
  return [...new Set(all)].sort((a, b) => a - b);
}

function describe(discovery: ComposeDiscovery) {
  return {
    files: discovery.files,
    problems: discovery.problems,
    services: discovery.services.map((s) => ({
      name: s.name,
      file: s.file,
      image: s.image,
      build: s.build,
      ports: portsOf(s),
      healthcheck: s.healthcheck,
      dependsOn: s.dependsOn,
      profiles: s.profiles,
      role: s.role,
      hostEffects: s.hostEffects,
    })),
  };
}

/** The host effects of the services that start, as the user must acknowledge them (project bind mounts are read-only and need no word). */
function effectsOf(discovery: ComposeDiscovery, started: string[]): HostEffect[] {
  return discovery.services.filter((s) => started.includes(s.name)).flatMap((s) => s.hostEffects).filter((e) => !(e.kind === "bind-mount" && e.insideProject === true));
}

function effectsHash(compose: string[], effects: HostEffect[]): string {
  const rows = effects.map((e) => `${e.service}|${e.kind}|${e.detail}`).sort();
  return crypto.createHash("sha256").update(JSON.stringify({ compose, rows })).digest("hex").slice(0, 16);
}

function acknowledged(server: ServerContext): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(ackFile(server), "utf8")) as { hash?: unknown };
    return typeof parsed.hash === "string" ? parsed.hash : null;
  } catch {
    return null;
  }
}

function checkInput(discovery: ComposeDiscovery, input: SectionInput): { application: string | null } {
  const names = new Set(discovery.services.map((s) => s.name));
  for (const name of Object.keys(input.roles)) if (!names.has(name)) throw fail(422, "SERVICE_UNKNOWN", "service_unknown", { service: name }, { name });
  const applications = Object.entries(input.roles).filter(([, r]) => r === "application").map(([n]) => n);
  if (applications.length > 1) throw fail(422, "APPLICATION_MANY", "application_many", { services: applications });
  const application = applications[0] ?? null;
  if (application && !input.target) throw fail(422, "TARGET_PORT_REQUIRED", "target_port_required", { service: application });
  for (const w of input.writableBinds) if (!names.has(w)) throw fail(422, "SERVICE_UNKNOWN", "service_unknown", { service: w }, { name: w });
  return { application };
}

/** The `services:` mapping this input produces (defaults are left out so the file stays short). */
function sectionOf(input: SectionInput, roots: string[], application: string | null): Record<string, unknown> {
  const section: Record<string, unknown> = {};
  if (!input.automaticCompose) section.compose = input.compose;
  if (input.start !== null) section.start = input.start ?? roots;
  if (application && input.target) {
    const target: Record<string, unknown> = { service: application, port: input.target.port };
    const base = pathOf(input.target.path, null);
    const health = pathOf(input.target.health, null);
    if (base && base !== "/") target.path = base;
    if (health) target.health = health;
    section.target = target;
  }
  if (input.build === "allow") section.build = "allow";
  if (input.writableBinds.length > 0) section.writableBinds = [...input.writableBinds].sort();
  const allow = HOST_EFFECT_KINDS.filter((k) => input.allowHostEffects.includes(k));
  if (allow.length > 0) section.allowHostEffects = allow;
  if (input.timeoutSeconds !== DEFAULT_SERVICES_TIMEOUT_SECONDS) section.timeoutSeconds = input.timeoutSeconds;
  if (input.profiles && input.profiles.length > 0) section.profiles = input.profiles;
  return section;
}

/** The keys of `services:` this screen owns; every other key (profiles, hand-written ones) and its comments are never touched. */
const OWNED_KEYS = ["compose", "start", "target", "build", "writableBinds", "allowHostEffects", "timeoutSeconds"];

/**
 * Key-by-key edits that turn the current `services:` value into the section, leaving the keys the screen does not own
 * (`profiles` is owned only when the request carries it).
 */
function servicesEdits(current: unknown, section: Record<string, unknown>, owned: readonly string[] = OWNED_KEYS): YamlEdit[] {
  if (!isRecord(current)) return [{ op: "set", path: ["services"], value: section }];
  const edits: YamlEdit[] = [];
  for (const [key, value] of Object.entries(section)) if (JSON.stringify(current[key]) !== JSON.stringify(value)) edits.push({ op: "set", path: ["services", key], value });
  for (const key of owned) if (key in current && !(key in section)) edits.push({ op: "delete", path: ["services", key] });
  return edits;
}

/** The workspace-relative tools file (where the instances of zap and schemathesis live). */
function toolsFileOf(server: ServerContext): string {
  return resolveToolBindings(server.projectDir, { skipInventory: true }).configFile ?? ".jgates/tools.yml";
}

/** The current target of every zap and schemathesis instance of the tools file (null when it has none). */
function instanceTargets(server: ServerContext): Array<{ tool: string; target: string | null }> {
  const file = toolsFileOf(server);
  const rev = readRevision(path.join(server.projectDir, file));
  if (!rev.exists) return [];
  const parsed = parseYamlText(rev.text.charCodeAt(0) === 0xfeff ? rev.text.slice(1) : rev.text, file).value;
  const tools = isRecord(parsed) && isRecord(parsed.tools) ? parsed.tools : {};
  return Object.entries(tools)
    .filter(([, body]) => isRecord(body) && (TARGET_TOOLS as readonly string[]).includes(String(body.adapter)))
    .map(([tool, body]) => ({ tool, target: typeof (body as Record<string, unknown>).target === "string" ? ((body as Record<string, unknown>).target as string) : null }));
}

function targetText(application: string, target: { port: number; path?: string }): string {
  const base = pathOf(target.path, "") ?? "";
  return `service:${application}:${target.port}${base === "/" ? "" : base}`;
}

interface Preview {
  section: Record<string, unknown>;
  before: string;
  after: string;
  /** The tools file to write too, when "usar como alvo" changes instances. */
  tools: { absolute: string; after: string } | null;
  diff: string;
  revisions: Record<string, string | null>;
  targets: Array<{ tool: string; before: string | null; after: string }>;
  effects: HostEffect[];
  hash: string;
  confirmed: boolean;
}

function reviewSources(server: ServerContext, input: SectionInput) {
  checkAutomaticComposeFiles(server, input);
  const compose = composePaths(server, input.compose);
  const binding = input.setTargets && input.target && Object.values(input.roles).includes("application")
    ? resolveToolBindings(server.projectDir, { skipInventory: true })
    : null;
  const tools = binding ? binding.configFile ?? ".jgates/tools.yml" : null;
  const files = { ...compose, [ROOT_FILE]: rootAbs(server), ...(tools ? { [tools]: path.join(server.projectDir, tools) } : {}) };
  return { compose, binding, tools, files };
}

function buildPreview(server: ServerContext, input: SectionInput, sources: ReturnType<typeof reviewSources>): Preview {
  const root = readRevision(rootAbs(server));
  if (!root.exists) throw fail(409, "CONFIG_MISSING", "config_missing");
  const revisions: Preview["revisions"] = Object.fromEntries(Object.entries(sources.compose).map(([file, absolute]) => [file, readRevision(absolute).hash]));
  revisions[ROOT_FILE] = root.hash;
  const discovery = discoverCompose(server.projectDir, input.compose);
  if (input.compose.length > 0 && discovery.services.length === 0) throw fail(422, "COMPOSE_EMPTY", "compose_empty", { problems: discovery.problems });
  const { application } = checkInput(discovery, input);
  const profiles = input.profiles ?? readServicesConfig(server.projectDir)?.profiles ?? [];
  const { roots, started } = selectServiceRoles(discovery.services, input.roles, profiles, input.start);
  const section = sectionOf(input, roots, application);
  const parsedRoot = parseYamlText(root.text.charCodeAt(0) === 0xfeff ? root.text.slice(1) : root.text, ROOT_FILE).value;
  const edits = servicesEdits(isRecord(parsedRoot) ? parsedRoot.services : undefined, section, input.profiles === null ? OWNED_KEYS : [...OWNED_KEYS, "profiles"]);
  // "usar como alvo": the existing instances of zap and schemathesis (tools.yml, under the ids the user gave them) get the target.
  const targets: Preview["targets"] = [];
  const toolsEdits: YamlEdit[] = [];
  const binding = sources.binding;
  const toolsFile = sources.tools ?? ".jgates/tools.yml";
  const toolsAbs = path.join(server.projectDir, toolsFile);
  const toolsRev = sources.tools ? readRevision(toolsAbs) : null;
  if (toolsRev) revisions[toolsFile] = toolsRev.hash;
  if (application && input.target && binding && toolsRev?.exists) {
    const parsed = parseYamlText(toolsRev.text.charCodeAt(0) === 0xfeff ? toolsRev.text.slice(1) : toolsRev.text, toolsFile).value;
    const tools = isRecord(parsed) && isRecord(parsed.tools) ? parsed.tools : {};
    const value = targetText(application, input.target);
    for (const instance of binding.instances) {
      if (!(TARGET_TOOLS as readonly string[]).includes(instance.adapter)) continue;
      const body = tools[instance.id];
      if (!isRecord(body)) continue;
      const before = typeof body.target === "string" ? body.target : null;
      if (before === value) continue;
      toolsEdits.push({ op: "set", path: ["tools", instance.id, "target"], value });
      targets.push({ tool: instance.id, before, after: value });
    }
  }
  let after: string;
  const toolsBefore = toolsRev?.text ?? "";
  let toolsAfter = toolsBefore;
  try {
    after = patchYamlText(root.text, edits).text;
    if (toolsEdits.length > 0) toolsAfter = patchYamlText(toolsBefore, toolsEdits).text;
  } catch (error) {
    if (error instanceof YamlPatchError) throw fail(422, "CONFIG_INVALID", error.message);
    throw error;
  }
  const checkText = (kind: "root" | "tools", text: string, file: string): void => {
    const checked = parseYamlText(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text, file);
    const problems = [...checked.diagnostics, ...(checked.value === undefined ? [] : validateDocument(kind, checked.value, file, { doc: checked.doc, lineCounter: checked.lineCounter }))];
    if (problems.length > 0) throw fail(422, "CONFIG_INVALID", problems[0]?.message ?? "invalid configuration");
  };
  checkText("root", after, ROOT_FILE);
  if (toolsEdits.length > 0) checkText("tools", toolsAfter, toolsFile);
  const effects = effectsOf(discovery, started);
  const hash = effectsHash(input.compose, effects);
  return {
    section,
    before: root.text,
    after,
    tools: toolsBefore !== toolsAfter ? { absolute: toolsAbs, after: toolsAfter } : null,
    diff: [
      unifiedDiff(root.text, after, { oldLabel: `a/${ROOT_FILE}`, newLabel: `b/${ROOT_FILE}` }),
      ...(toolsBefore !== toolsAfter ? [unifiedDiff(toolsBefore, toolsAfter, { oldLabel: `a/${toolsFile}`, newLabel: `b/${toolsFile}` })] : []),
    ]
      .filter((d) => d !== "")
      .join("\n"),
    revisions,
    targets,
    effects,
    hash,
    confirmed: effects.length === 0 || acknowledged(server) === hash,
  };
}

const inputSchema = {
  type: "object",
  properties: {
    compose: { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 512 } },
    automaticCompose: { type: "boolean" },
    start: { anyOf: [{ type: "null" }, { type: "array", maxItems: 256, uniqueItems: true, items: { type: "string", pattern: SERVICE_NAME } }] },
    roles: { type: "object", maxProperties: 256, additionalProperties: { type: "string", enum: ROLES }, propertyNames: { pattern: SERVICE_NAME } },
    target: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          properties: { port: { type: "integer", minimum: 1, maximum: 65535 }, path: { type: "string", maxLength: 512, pattern: "^[^\\s?#]*$" }, health: { type: "string", maxLength: 512, pattern: "^[^\\s?#]*$" } },
          required: ["port"],
          additionalProperties: false,
        },
      ],
    },
    build: { type: "string", enum: ["allow", "forbid"] },
    writableBinds: { type: "array", maxItems: 256, uniqueItems: true, items: { type: "string", pattern: SERVICE_NAME } },
    allowHostEffects: { type: "array", maxItems: 16, items: { type: "string", enum: [...HOST_EFFECT_KINDS] } },
    timeoutSeconds: { type: "integer", minimum: 5, maximum: 3600 },
    setTargets: { type: "boolean" },
    profiles: { type: "array", maxItems: 64, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 128 } },
  },
  required: ["compose", "roles"],
  additionalProperties: false,
};

const revisionSchema = { anyOf: [{ type: "string", maxLength: 128 }, { type: "null" }] };

function inputOf(body: unknown): SectionInput {
  const b = body as Partial<SectionInput>;
  return {
    compose: b.compose ?? [],
    automaticCompose: b.automaticCompose === true,
    start: b.start,
    roles: b.roles ?? {},
    target: b.target ?? null,
    build: b.build ?? "forbid",
    writableBinds: b.writableBinds ?? [],
    allowHostEffects: b.allowHostEffects ?? [],
    timeoutSeconds: b.timeoutSeconds ?? DEFAULT_SERVICES_TIMEOUT_SECONDS,
    setTargets: b.setTargets === true,
    profiles: Array.isArray(b.profiles) ? b.profiles : null,
  };
}

/** Paths are project-relative and stay inside the project. */
function composePaths(server: ServerContext, files: string[]): Record<string, string> {
  const root = path.resolve(server.projectDir);
  return Object.fromEntries(files.map((file) => {
    const abs = path.resolve(root, file);
    const rel = path.relative(root, abs);
    if (path.isAbsolute(file) || rel.startsWith("..") || path.isAbsolute(rel)) throw fail(422, "COMPOSE_PATH_INVALID", `${file} is not inside the project.`, { file });
    return [file, abs];
  }));
}

function checkAutomaticComposeFiles(server: ServerContext, input: SectionInput): void {
  if (input.automaticCompose && JSON.stringify(listComposeFiles(server.projectDir)) !== JSON.stringify(input.compose)) {
    throw refuseMsg(409, "REVISION_CONFLICT", "route_revision_conflict", { file: ROOT_FILE });
  }
}

function checkFiles(compose: Record<string, string>): void {
  for (const [file, abs] of Object.entries(compose)) {
    let isFile = false;
    try {
      isFile = fs.statSync(abs).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) throw fail(422, "COMPOSE_FILE_MISSING", `${file} does not exist in the project.`, { file });
  }
}

export const routes: RouteDefinition[] = [
  {
    method: "GET",
    path: "/api/services",
    timeoutMs: 30_000,
    handler({ server }) {
      const config = readServicesConfig(server.projectDir);
      const found = listComposeFiles(server.projectDir);
      const selected = !config || config.automaticCompose ? found : config.compose;
      const discovery = discoverCompose(server.projectDir, selected);
      const roles = currentRoles(discovery, config);
      const root = readRevision(rootAbs(server));
      const { started } = selectServiceRoles(discovery.services, roles, config?.profiles ?? [], config?.start);
      const effects = effectsOf(discovery, started);
      return {
        status: 200,
        json: {
          schemaVersion: 1,
          status: "OK",
          configured: config !== null,
          configFile: root.exists,
          revision: root.hash,
          found,
          selected,
          config,
          roles,
          discovery: describe(discovery),
          acknowledged: effects.length === 0 || acknowledged(server) === effectsHash(selected, effects),
          tools: TARGET_TOOLS,
          // The targets the instances of those tools have now: "usar como alvo" starts unchecked when it would replace
          // one written by hand (a URL), so saving the other settings never rewrites it unasked.
          instanceTargets: instanceTargets(server),
        },
      };
    },
  },
  {
    // The files of a selection: services, roles suggested and host effects, without touching the configuration.
    method: "POST",
    path: "/api/services/discover",
    timeoutMs: 30_000,
    body: { type: "object", properties: { compose: inputSchema.properties.compose }, required: ["compose"], additionalProperties: false },
    handler({ body, server }) {
      const compose = (body as { compose: string[] }).compose;
      checkFiles(composePaths(server, compose));
      const discovery = discoverCompose(server.projectDir, compose);
      const roles = currentRoles(discovery, null);
      return { status: 200, json: { schemaVersion: 1, status: "OK", roles, discovery: describe(discovery) } };
    },
  },
  {
    method: "POST",
    path: "/api/services/preview",
    timeoutMs: 30_000,
    body: inputSchema,
    handler({ body, server }) {
      const input = inputOf(body);
      const sources = reviewSources(server, input);
      checkFiles(sources.compose);
      const p = buildPreview(server, input, sources);
      return {
        status: 200,
        json: { schemaVersion: 1, status: "OK", section: p.section, diff: p.diff, revision: p.revisions[ROOT_FILE], revisions: p.revisions, targets: p.targets, effects: p.effects, confirmed: p.confirmed, changed: p.before !== p.after || p.tools !== null },
      };
    },
  },
  {
    method: "PUT",
    path: "/api/services",
    timeoutMs: 30_000,
    body: { ...inputSchema, properties: { ...inputSchema.properties, revision: revisionSchema, revisions: { type: "object", maxProperties: 34, additionalProperties: revisionSchema }, acknowledged: { type: "boolean" } } },
    handler({ body, server }) {
      const input = inputOf(body);
      const b = body as { revisions?: Record<string, string | null>; revision?: string | null; acknowledged?: boolean };
      // Report a changed root even if it no longer parses or routes the tools file the same way.
      const root = { [ROOT_FILE]: rootAbs(server) };
      const expected = b.revisions ?? (b.revision !== undefined ? { [ROOT_FILE]: b.revision } : {});
      assertReviewedRevisions(Object.hasOwn(expected, ROOT_FILE) ? { [ROOT_FILE]: expected[ROOT_FILE] ?? null } : {}, root);
      const sources = reviewSources(server, input);
      // The previous single-file contract remains usable for callers that do not request tool targets.
      const reviewedFiles = b.revisions || sources.tools ? sources.files : root;
      assertReviewedRevisions(expected, reviewedFiles);
      checkFiles(sources.compose);
      const p = buildPreview(server, input, sources);
      let committedRevisions = expected;
      const verify = () => {
        checkAutomaticComposeFiles(server, input);
        assertReviewedRevisions(committedRevisions, reviewedFiles);
      };
      verify();
      if (!p.confirmed && b.acknowledged !== true) throw fail(409, "ACK_REQUIRED", "ack_required", { effects: p.effects });
      const rootPath = root[ROOT_FILE];
      const rootChange = p.before !== p.after ? { mode: fs.statSync(rootPath).mode & 0o777, hash: hashBytes(p.after) } : null;
      if (rootChange) {
        writeBytesAtomic(rootPath, Buffer.from(p.after, "utf8"), { mode: rootChange.mode, verify });
        committedRevisions = { ...expected, [ROOT_FILE]: rootChange.hash };
      }
      try {
        if (p.tools) {
          const mode = fs.statSync(p.tools.absolute).mode & 0o777;
          writeBytesAtomic(p.tools.absolute, Buffer.from(p.tools.after, "utf8"), { mode, verify });
        }
      } catch (error) {
        if (rootChange && readRevision(rootPath).hash === rootChange.hash) {
          writeBytesAtomic(rootPath, Buffer.from(p.before, "utf8"), {
            mode: rootChange.mode,
            verify: () => assertReviewedRevisions({ [ROOT_FILE]: rootChange.hash }, root),
          });
        }
        throw error;
      }
      if (!p.confirmed) {
        fs.mkdirSync(path.dirname(ackFile(server)), { recursive: true });
        writeFileAtomic(ackFile(server), `${JSON.stringify({ schemaVersion: 1, hash: p.hash })}\n`);
      }
      server.log("services saved");
      return { status: 200, json: { schemaVersion: 1, status: "OK", section: p.section, targets: p.targets, revision: readRevision(rootAbs(server)).hash } };
    },
  },
  {
    // "Testar subida": starts the services in an isolated compose project, waits for the healthchecks and for the health
    // path of the application, returns the states and the logs, and attempts to take the project down.
    method: "POST",
    path: "/api/services/test",
    timeoutMs: 900_000,
    body: { ...inputSchema, properties: { ...inputSchema.properties, expectedServices: { type: "array", maxItems: 256, uniqueItems: true, items: { type: "string", pattern: SERVICE_NAME } } } },
    async handler({ body, server }) {
      const input = inputOf(body);
      checkAutomaticComposeFiles(server, input);
      checkFiles(composePaths(server, input.compose));
      const discovery = discoverCompose(server.projectDir, input.compose);
      if (input.compose.length > 0 && discovery.services.length === 0) throw fail(422, "COMPOSE_EMPTY", "compose_empty", { problems: discovery.problems });
      const { application } = checkInput(discovery, input);
      const profiles = input.profiles ?? readServicesConfig(server.projectDir)?.profiles ?? [];
      const { started } = selectServiceRoles(discovery.services, input.roles, profiles, input.start);
      const { expectedServices } = body as { expectedServices?: string[] };
      if (expectedServices && JSON.stringify(expectedServices) !== JSON.stringify(started)) {
        throw refuseMsg(409, "REVISION_CONFLICT", "route_revision_conflict", { file: input.compose.join(", ") });
      }
      if (started.length === 0) throw fail(422, "SERVICES_NONE", "services_none");
      const env = process.env;
      const engine: EngineContext = { runtime: engineRuntime(env), runnerOptions: { parentEnv: env } };
      const attempt = `test-${crypto.randomBytes(10).toString("hex")}`;
      const project = servicesProjectName(server.workspace.id, attempt);
      const labels = engineLabels({ kind: "services", version: server.version, workspace: server.workspace.id, run: attempt });
      const dir = path.join(server.serverDir, "services-test");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const overrideFile = path.join(dir, `${attempt}.compose.yml`);
      fs.writeFileSync(overrideFile, servicesOverride({ discovery, services: started, labels, writable: input.writableBinds }), { mode: 0o600, flag: "wx" });
      const files = [...discovery.files.map((f) => path.resolve(server.projectDir, f)), overrideFile];
      const base = ["compose", "--project-name", project, ...files.flatMap((f) => ["-f", f]), ...profiles.flatMap((profile) => ["--profile", profile])];
      const log: string[] = [];
      const record = (args: string[], r: { stdout: string; stderr: string; exitCode: number | null }): void => {
        log.push(`$ docker ${args.join(" ")}\n${r.stdout}${r.stderr}[exit ${r.exitCode ?? "-"}]`);
      };
      const timeout = input.timeoutSeconds;
      let state: "ready" | "not-ready" = "ready";
      let failed: string | null = null;
      let states: unknown = [];
      let stopped = false;
      try {
        const up = ["up", "--detach", "--wait", "--wait-timeout", String(timeout), "--pull", "missing", "--quiet-pull", ...(input.build === "allow" ? [] : ["--no-build"]), ...started];
        const upArgs = [...base, ...up];
        const upResult = await engineCommand(upArgs, engine, timeout * 1000 + 600_000);
        record(upArgs, upResult);
        if (upResult.spawnError || upResult.exitCode !== 0) {
          state = "not-ready";
          failed = application ?? started[0] ?? null;
        } else if (application && input.target?.health) {
          const health = `http://${application}:${input.target.port}${pathOf(input.target.health, "/")}`;
          const reference = env.JGATES_TOOLS_IMAGE?.trim() || toolsImageTarget(env).reference;
          const image = inspectImageSync(reference, engine);
          const poll = image
            ? await runInEngine(
                {
                  image: image.id,
                  command: ["python3", "-c", HEALTH_POLL, health, String(timeout)],
                  labels: engineLabels({ kind: "helper", version: server.version, workspace: server.workspace.id, run: attempt }),
                  network: `${project}_default`,
                  resources: { memoryMb: 128, cpus: 1, pids: 32 },
                  timeoutMs: (timeout + 30) * 1000,
                },
                engine,
              )
            : null;
          log.push(poll ? `$ health ${health}\n${poll.stdout}${poll.stderr}[exit ${poll.exitCode ?? "-"}]` : `$ health ${health}\nthe tools image ${reference} is not available`);
          if (!poll || poll.exitCode !== 0) {
            state = "not-ready";
            failed = application;
          }
        }
        const psArgs = [...base, "ps", "--all", "--format", "json"];
        const ps = await engineCommand(psArgs, engine, 60_000).catch(() => null);
        if (ps) {
          record(psArgs, ps);
          states = ps.stdout
            .split(/\r?\n/)
            .filter((l) => l.trim().startsWith("{"))
            .map((l) => {
              try {
                const row = JSON.parse(l) as Record<string, unknown>;
                return { service: String(row.Service ?? row.Name ?? ""), state: String(row.State ?? ""), health: String(row.Health ?? "") };
              } catch {
                return null;
              }
            })
            .filter((x) => x !== null);
        }
        const logsArgs = [...base, "logs", "--no-color", "--timestamps", "--tail", "200"];
        const logs = await engineCommand(logsArgs, engine, 120_000).catch(() => null);
        if (logs) record(logsArgs, logs);
      } finally {
        try {
          const args = [...base, "down", "--volumes", "--remove-orphans", "--timeout", "10"];
          const down = await engineCommand(args, engine, 180_000);
          record(args, down);
          stopped = !down.spawnError && down.exitCode === 0;
          if (down.spawnError) log.push(`compose down failed: ${down.spawnError.message}`);
        } catch (error) {
          log.push(`compose down failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (stopped) {
        try {
          fs.unlinkSync(overrideFile);
        } catch (error) {
          log.push(`override cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return { status: 200, json: { schemaVersion: 1, status: "OK", result: { state, failed, services: started, states, log: log.join("\n\n").slice(-60_000), stopped } } };
    },
  },
];
