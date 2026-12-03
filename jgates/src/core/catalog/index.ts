import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020Module from "ajv/dist/2020.js";
import { linterById, linterTexts } from "../../adapters/linter/descriptor.js";
import { linterGroups, linterTemplateText } from "../../adapters/linter/derived.js";
import { getLocale, translator } from "../../i18n/index.js";

export interface CatalogEntry {
  id: string;
  label: string;
  description: string;
  /** Capabilities only: the category the capability belongs to. */
  category?: string;
  unit?: string;
  proves?: string;
  observes?: string[];
  limits?: string[];
}

export interface Subcheck {
  id: string;
  label: string;
  description?: string;
  capabilities: string[];
  modes: Array<"quick" | "offline" | "full">;
  conditions?: string[];
  limitations?: string[];
}

/**
 * A folder of the run folder that takes the place of a workspace write:
 * `path` is relative to the run folder; the runner creates it and sets every variable in `env` to its absolute path.
 */
export interface OutputPath {
  path: string;
  purpose: "cache" | "home" | "output" | "report";
  env?: string[];
}

/**
 * Support state of one capability of an adapter on one stack (a language id of the discovery, or "any" for a check
 * that does not depend on the language):
 * - validated: a JGates test (cited in core/matrix/evidence.ts) proves the combination end to end;
 * - customer-setup-required: the adapter handles the combination once the customer supplies what the prerequisites
 *   name (tool, rules, image, account), but no JGates test proves it;
 * - unsupported: the adapter does not handle this stack;
 * - not-applicable: the capability has no meaning for this stack.
 */
export type StackSupportState = "validated" | "customer-setup-required" | "unsupported" | "not-applicable";

export const STACK_SUPPORT_STATES: readonly StackSupportState[] = ["validated", "customer-setup-required", "unsupported", "not-applicable"];

/** The stack id of a check that does not depend on the language of the code it reads. */
export const ANY_STACK = "any";

/** One row of the capability-by-stack support an adapter declares. */
export interface StackSupport {
  capability: string;
  /** A discovery language id (python, typescript, javascript, go, rust, csharp...) or "any". */
  stack: string;
  state: StackSupportState;
  /** What must exist outside JGates for the combination to run (tool, configuration, image...). */
  prerequisites?: string[];
  /** Supported tool versions for this combination; default: the manifest's toolVersionRange. */
  toolVersions?: string;
  /** What the combination does not cover; required for a state other than validated. */
  limitations?: string[];
}

/**
 * How the external tool (or material) an adapter drives reaches the customer:
 * - shipped: JGates distributes it, with its terms satisfied (SPDX and notices recorded);
 * - prepared-from-authorized-source: an explicit user step (tools prepare, setup) fetches it from its official source;
 * - customer-supplied: the customer obtains the tool, rules, account and entitlement; JGates ships only the adapter.
 */
export type DistributionMode = "shipped" | "prepared-from-authorized-source" | "customer-supplied";

export const DISTRIBUTION_MODES: readonly DistributionMode[] = ["shipped", "prepared-from-authorized-source", "customer-supplied"];

export interface ToolDistribution {
  mode: DistributionMode;
  /** Official source of the tool or material (repository or project page). */
  sourceUrl?: string;
  /** Pinned revision of what is shipped or prepared (tag, commit or digest). */
  revision?: string;
  /** SPDX license expression of the tool or material. */
  spdx?: string;
  /** Notice files or texts that must travel with what is shipped. */
  notices?: string[];
  /** Official acquisition, download or installation links. */
  acquisition?: string[];
  /** Official setup and configuration links. */
  setup?: string[];
}

/** Adapter manifest; validated against schemas/catalog/adapter-manifest.schema.json. */
export interface AdapterManifest {
  schemaVersion: 1;
  id: string;
  displayName: string;
  adapterVersion: string;
  apiRange: string;
  toolName: string;
  toolVersionRange: string;
  runtimes?: string[];
  platforms: string[];
  cpuArchitectures?: string[];
  categories: string[];
  capabilities: string[];
  languages?: string[];
  frameworks?: string[];
  compatibleManifests?: string[];
  granularity: Array<"workspace" | "component" | "file" | "diff">;
  minimumContext?: string[];
  configFiles: Array<{ format: string; discovery: string; precedence?: string; ownedSelector?: string }>;
  editing: { implemented: string[]; tested: string[] };
  exitCodes: { codes: Array<{ code: number; meaning: string }>; reportRequired: boolean };
  effects: Record<string, boolean>;
  /** Step container resources; the defaults are 4096 MB and 2 CPUs (tmpfs size per engine defaults). */
  resources?: { memoryMb?: number; cpus?: number; tmpfsMb?: number };
  redirection?: { flags?: string[]; env?: string[]; outputPaths?: OutputPath[]; unavoidableWorkspaceWrites?: string[]; workspaceWriteNotes?: Record<string, string> };
  toggles?: { togglable?: string[]; perRunByFlag?: boolean };
  relativeCost: "low" | "medium" | "high";
  origin: string;
  integrity?: string;
  license: string;
  kind?: "tool" | "composite";
  subchecks?: Subcheck[];
  /** Rules a person can switch per instance (`rule:<instance>/<id>`); the label is the English fallback. */
  selectableRules?: Array<{ id: string; label: string }>;
  limitations?: string[];
  /** Capability-by-stack support; every capability needs at least one row (checked by verifyMatrix). */
  stackSupport?: StackSupport[];
  /** How the external tool reaches the customer (checked by the distribution check). */
  distribution?: ToolDistribution;
  [key: string]: unknown;
}

/** Core ids are lowercase kebab-case; extension ids carry a namespace: x-<vendor>:<name>. */
export const ID_PATTERN = /^([a-z][a-z0-9-]*|x-[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9._-]*)$/;

export function isExtensionId(id: string): boolean {
  return id.startsWith("x-");
}

const schemaDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "schemas", "catalog");

function readSchema(name: string): object {
  return JSON.parse(fs.readFileSync(path.join(schemaDir, name), "utf8")) as object;
}

type AjvCtor = new (opts: object) => {
  compile(schema: object): ((data: unknown) => boolean) & { errors?: Array<{ instancePath: string; message?: string }> | null };
};
const Ajv = ((Ajv2020Module as unknown as { default?: AjvCtor }).default ?? (Ajv2020Module as unknown as AjvCtor)) as AjvCtor;

let validators: { manifest: ReturnType<InstanceType<AjvCtor>["compile"]>; entry: ReturnType<InstanceType<AjvCtor>["compile"]> } | undefined;

function getValidators() {
  if (!validators) {
    const ajv = new Ajv({ allErrors: true, strict: false });
    validators = {
      manifest: ajv.compile(readSchema("adapter-manifest.schema.json")),
      entry: ajv.compile(readSchema("catalog-entry.schema.json")),
    };
  }
  return validators;
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
}

function run(validate: ReturnType<InstanceType<AjvCtor>["compile"]>, data: unknown): ValidationResult {
  const ok = validate(data) as boolean;
  const errors = ok ? [] : (validate.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`);
  return { ok, errors };
}

export function validateManifest(manifest: unknown): ValidationResult {
  return run(getValidators().manifest, manifest);
}

export function validateEntry(entry: unknown): ValidationResult {
  return run(getValidators().entry, entry);
}

/** Registry of categories, capabilities and adapters. Open: extensions register by namespaced id, no core change. */
export class Catalog {
  private readonly categories = new Map<string, CatalogEntry>();
  private readonly capabilities = new Map<string, CatalogEntry>();
  private readonly adapters = new Map<string, AdapterManifest>();

  addCategory(entry: CatalogEntry): void {
    this.add(this.categories, entry, "category");
  }

  addCapability(entry: CatalogEntry): void {
    this.add(this.capabilities, entry, "capability");
  }

  private add(map: Map<string, CatalogEntry>, entry: CatalogEntry, kind: string): void {
    const v = validateEntry(entry);
    if (!v.ok) throw new Error(`invalid ${kind} ${JSON.stringify(entry?.id)}: ${v.errors.join("; ")}`);
    if (map.has(entry.id)) throw new Error(`duplicate ${kind} id: ${entry.id}`);
    map.set(entry.id, entry);
  }

  /** Registers an adapter after validating the manifest and that every category and capability it names is known. */
  addAdapter(manifest: AdapterManifest): void {
    const v = validateManifest(manifest);
    if (!v.ok) throw new Error(`invalid manifest ${JSON.stringify(manifest?.id)}: ${v.errors.join("; ")}`);
    if (this.adapters.has(manifest.id)) throw new Error(`duplicate adapter id: ${manifest.id}`);
    for (const c of manifest.categories) if (!this.categories.has(c)) throw new Error(`unknown category: ${c}`);
    const caps = [...manifest.capabilities, ...(manifest.subchecks ?? []).flatMap((s) => s.capabilities)];
    for (const c of caps) if (!this.capabilities.has(c)) throw new Error(`unknown capability: ${c}`);
    this.adapters.set(manifest.id, manifest);
  }

  hasCategory(id: string): boolean {
    return this.categories.has(id);
  }

  hasCapability(id: string): boolean {
    return this.capabilities.has(id);
  }

  toDocument() {
    return {
      categories: [...this.categories.values()],
      capabilities: [...this.capabilities.values()],
      adapters: [...this.adapters.values()],
    };
  }
}

export const CORE_CATEGORIES: CatalogEntry[] = [
  { id: "quality", label: "Qualidade", description: "Estilo, lint, duplicação e saúde geral do código." },
  { id: "security", label: "Segurança", description: "Vulnerabilidades, segredos e dados pessoais." },
  { id: "tests", label: "Testes", description: "Execução de testes e cobertura." },
  { id: "architecture", label: "Arquitetura", description: "Contratos de dependência e estrutura." },
  { id: "dependencies", label: "Dependências", description: "Vulnerabilidades, licenças e integridade de dependências." },
  { id: "infrastructure", label: "Infraestrutura", description: "Infraestrutura como código e configuração de ambiente." },
  { id: "custom", label: "Verificações próprias", description: "Verificações definidas pelo projeto ou por extensões." },
];

function cap(id: string, category: string, label: string, description: string, extra: Partial<CatalogEntry> = {}): CatalogEntry {
  return { id, category, label, description, ...extra };
}

export const CORE_CAPABILITIES: CatalogEntry[] = [
  cap("lint", "quality", "Lint", "Análise estática de estilo e erros comuns."),
  cap("format-check", "quality", "Verificação de formato", "Confere a formatação sem alterar arquivos."),
  cap("duplication", "quality", "Duplicação", "Detecta código duplicado."),
  cap("secrets", "security", "Segredos", "Procura credenciais e chaves no código."),
  cap("agent-config", "security", "Configuração de agentes", "O que os agentes de código podem fazer no projeto: servidores MCP, permissões, hooks, skills e arquivos de instruções."),
  cap("secrets-history", "security", "Segredos no histórico Git", "Procura credenciais e chaves nos commits do histórico Git, não só na árvore atual."),
  cap("pii", "security", "Dados pessoais", "Procura dados pessoais em código e dados."),
  cap("sast", "security", "SAST", "Análise estática de segurança do código."),
  cap("dataflow", "security", "Fluxo de dados", "Análise de fluxo de dados entre arquivos e funções para achar caminhos de entrada não confiável até operações perigosas."),
  cap("dependencies", "dependencies", "Dependências", "Vulnerabilidades conhecidas em dependências."),
  cap("licenses", "dependencies", "Licenças", "Licenças das dependências e do código distribuído."),
  cap("unit", "tests", "Testes unitários", "Executa os testes unitários."),
  cap("integration", "tests", "Testes de integração", "Executa os testes de integração."),
  cap("e2e", "tests", "Testes ponta a ponta", "Executa os testes ponta a ponta."),
  cap("coverage", "tests", "Cobertura", "Mede a cobertura dos testes.", { unit: "percent" }),
  cap("mutation", "tests", "Mutação", "Mede a força dos testes por mutação.", { unit: "percent" }),
  cap("tests", "tests", "Testes", "Executa os testes do projeto com o executor da própria linguagem e conta os que falham."),
  cap("properties", "tests", "Testes de propriedade", "Testes baseados em propriedades do projeto (proptest, Hypothesis, fast-check): entradas geradas, com a entrada mínima que falha."),
  cap("architecture", "architecture", "Arquitetura", "Satisfação dos contratos de arquitetura configurados."),
  cap("api-compatibility", "architecture", "Compatibilidade de API", "Compatibilidade de contratos de API entre versões."),
  cap("typecheck", "quality", "Tipos e build", "O compilador ou verificador de tipos do próprio projeto: erros de tipo e falhas de build, localizados no código."),
  cap("migration", "infrastructure", "Migrações", "Segurança e ordem de migrações."),
  cap("performance", "quality", "Desempenho", "Orçamentos e regressões de desempenho."),
  cap("iac", "infrastructure", "Infraestrutura como código", "Más configurações em Terraform, Kubernetes e similares."),
  cap("ci-cd", "infrastructure", "Segurança de CI/CD", "Más configurações e injeções em pipelines de CI/CD, como os workflows do GitHub Actions."),
  cap("api-contract", "tests", "Contrato de API em execução", "Testes de propriedade gerados da especificação OpenAPI contra um alvo em execução configurado: respostas fora do contrato, erros de servidor."),
  cap("supply-chain", "dependencies", "Cadeia de suprimentos", "Procedência e execução de pacotes nos lockfiles: scripts de instalação, hashes de integridade ausentes, registros não públicos ou não fixados, fontes git sem commit fixo e pacotes descontinuados. O que exige rede fica desconhecido, nunca limpo."),
  cap("dast", "security", "Segurança em execução (DAST)", "Evidência de segurança obtida de um alvo em execução configurado: varredura passiva por padrão, ativa só quando permitida explicitamente."),
  cap("file-size", "quality", "Tamanho de arquivo", "Limite de linhas por arquivo.", { unit: "lines" }),
  cap("spelling", "quality", "Ortografia e redação", "Erros de ortografia em código, comentários e documentos, e estilo de redação em documentos."),
  cap("links", "quality", "Links quebrados", "Links em documentos e código que apontam para uma página ou um arquivo que não existe."),
  cap("sbom", "dependencies", "Lista de materiais (SBOM)", "A lista de materiais do projeto: os pacotes de que ele depende, com suas versões, produzida como um documento padrão."),
];

/** The label and description of a core entry in the current language; the text above is the fallback. */
function localized(kind: "category" | "capability", entry: CatalogEntry): CatalogEntry {
  const t = translator("catalog");
  const text = (key: string, fallback: string) => {
    const value = t(key);
    return value === key ? fallback : value;
  };
  return {
    ...entry,
    label: text(`${kind}_${entry.id}_label`, entry.label),
    description: text(`${kind}_${entry.id}_description`, entry.description),
  };
}

/** The name of a built-in adapter from its descriptor or the catalogue in the current language. */
export function localizedAdapterName(id: string, fallback: string): string {
  const linter = linterById(id);
  if (linter) return linterTexts(linter.descriptor, getLocale()).label;
  const key = `adapter_${id}_name`;
  const value = translator("catalog")(key);
  return value === key ? fallback : value;
}

/** The label of an adapter's subcheck in the current language (built-in subchecks), or the one in its manifest. */
export function subcheckLabel(adapterId: string, sub: { id: string; label: string }): string {
  const key = `subcheck_${adapterId}_${sub.id}_label`;
  const value = translator("catalog")(key);
  return value === key ? sub.label : value;
}

/** The label of an adapter's selectable rule in the current language (its own catalog), or the one in its manifest. */
export function ruleLabel(adapterId: string, rule: { id: string; label: string }): string {
  const key = `rule_${rule.id}_label`;
  const value = translator(adapterId)(key);
  return value === key ? rule.label : value;
}

/**
 * The localized text of a generated or file-based built-in template. A project's own templates keep their file text.
 */
export function builtinTemplateText(source: string, value: { label?: unknown; description?: unknown }): { label: string | null; description: string | null } {
  const own = { label: typeof value.label === "string" ? value.label : null, description: typeof value.description === "string" ? value.description : null };
  if (!source.startsWith("builtin:")) return own;
  const id = source.slice("builtin:".length);
  const group = linterGroups().find((item) => item.templateId === id);
  if (group) return linterTemplateText(group, getLocale());
  const t = translator("catalog");
  const text = (key: string, fallback: string | null) => {
    const v = t(key);
    return v === key ? fallback : v;
  };
  return { label: text(`template_${id}_label`, own.label), description: text(`template_${id}_description`, own.description) };
}

/** Builds a catalog with the core categories and capabilities (no adapters), in the current language. */
export function createCoreCatalog(): Catalog {
  const catalog = new Catalog();
  for (const c of CORE_CATEGORIES) catalog.addCategory(localized("category", c));
  for (const c of CORE_CAPABILITIES) catalog.addCapability(localized("capability", c));
  return catalog;
}
