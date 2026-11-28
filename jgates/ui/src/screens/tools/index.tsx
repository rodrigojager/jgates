import { useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import type { MascotDomain, MascotSnapshot } from "../../../../src/core/mascots/index";
import { categoryRank, sortCategories } from "../../components/categories";
import { api } from "../../api";
import { currentQuery } from "../../app/route";
import { useShell } from "../../app/shell-context";
import { ErrorNotice, Loading, Pill, Updating, useAsync } from "../../components/common";
import { Icon } from "../../components/icons";
import { IconButton, PageHeader } from "../../components/page";
import { MascotEcho, QualityMascotStrip } from "../../components/QualityMascotStrip";
import { adapterName, getLocale, t, tOr } from "../../i18n";
import type { ScreenMeta } from "../../registry";
import { ConfigDiagnostics, type ConfigDiagnostic } from "../config-profiles/diagnostics";
import { SemanticCard } from "./semantic/card";
import { CustomToolDialog } from "./custom-dialog";
import { CreateDialog, RemoveDialog, RenameDialog, type CatalogAdapter } from "./dialogs";
import { EditOwnTool } from "./edit-own";
import { OwnTest } from "./own-test";
import "./tools.css";

export const screen: ScreenMeta = { id: "tools", path: "/tools", area: "config", navLabel: "nav_tools", navPath: "/tools", order: 41.5, icon: "tools" };

const SUPPORT_TONE: Record<string, "green" | "gold" | "red" | "blue"> = {
  full: "green",
  assisted: "blue",
  "editable-file": "blue",
  unavailable: "gold",
  incompatible: "red",
};

/** Where a catalogue tool comes from, as the server decides it (originOf in srv/routes/tools.ts). */
interface ServerOrigin {
  kind: "image" | "own" | "customer" | "prepared" | "project";
  version: string | null;
  installRequired: boolean;
}

interface CatalogEntry extends CatalogAdapter {
  origin?: ServerOrigin;
  toolName: string;
  languages: string[];
  categories: string[];
  capabilities: string[];
  runners: string[];
  supportLevel: string;
  platformSupported: boolean;
  executesProjectCode: boolean;
  /** 0: for a language of the project; 1: for any language; 2: for other languages only. */
  relevance?: number;
  /** An engine tool (a descriptor) says where it belongs, what it is for and how far its tier reaches. */
  place?: { section: string; group: string; tier: "main" | "extended"; kind: string };
  purpose?: { en: string; "pt-BR": string };
  network?: boolean;
}

/** The sections of the catalogue, in the order the screen shows them. */
const SECTIONS = ["language", "format", "tooling", "other"] as const;

/** A tool the plan of the project runs (GET /api/tool-effective). */
interface EffectiveTool {
  tool: string;
  adapter: string | null;
  category: string | null;
  capabilities: string[];
  components: string[];
  languages: string[];
  required: boolean;
  via: string;
  declared: boolean;
}

interface EffectiveData {
  ok: boolean;
  languages: string[];
  tools: EffectiveTool[];
  error?: string;
  /** Problems of the configuration files (file, key, line) when there is no plan. */
  diagnostics?: ConfigDiagnostic[];
}

interface Distribution {
  mode: "shipped" | "prepared-from-authorized-source" | "customer-supplied";
  sourceUrl?: string;
  spdx?: string;
  acquisition?: string[];
  setup?: string[];
}

/** What /api/tool-matrix says about how an adapter's tool reaches the customer. */
interface MatrixInfo {
  toolVersionRange: string;
  distribution: Distribution | null;
}

interface Availability {
  status: string;
  reason: string | null;
  toolVersion: string | null;
}

/** What /api/tool-origins says: the version of the tools in the JGates image and the own tools already tested. */
interface Origins {
  image: { version: string | null; tools: Record<string, string> };
  tested: Record<string, string>;
  categories?: Array<{ id: string; label: string }>;
}

/** The origin row of a catalog entry or of an instance: JGates image (with the tool version), own tool or customer supplied. */
export function OriginRow({ kind, version, untested, spdx }: { kind: "shipped" | "own" | "customer" | "prepared" | "project" | "unknown"; version?: string | null; untested?: boolean; spdx?: string | null }) {
  const text =
    kind === "shipped"
      ? version
        ? t("tools_origin_shipped_version", { version })
        : t("tools_origin_shipped")
      : kind === "own"
        ? t("tools_origin_own")
        : kind === "customer"
          ? t("tools_origin_customer")
          : kind === "project"
            ? t("tools_origin_project")
            : kind === "unknown"
              ? t("tools_origin_unknown")
              : t("tools_origin_prepared");
  return (
    <div className="row wrap" data-testid="origin-row" data-origin={kind}>
      <span className="small">{t("tools_origin_label")}</span>
      {/* The text wraps inside the pill: "Incluída nas ferramentas do JGates (versão x)" is wider than a card at 375 px. */}
      <Pill tone={kind === "customer" || kind === "unknown" ? "gold" : kind === "own" || kind === "project" ? "blue" : "green"}>
        <span style={{ whiteSpace: "normal", overflowWrap: "anywhere" }}>{text}</span>
      </Pill>
      {untested ? <Pill tone="gold">{t("tools_origin_untested")}</Pill> : null}
      {spdx ? <span className="small muted">{t("tools_origin_license", { spdx })}</span> : null}
    </div>
  );
}

const AVAILABILITY_TONE: Record<string, "green" | "gold"> = { available: "green", unavailable: "gold" };

/** javascript and typescript are one toolchain for the tools that serve them. */
const languageKey = (l: string): string => (/^(javascript|js|ts)$/i.test(l) ? "typescript" : l.toLowerCase());

function matches(haystack: string[], query: string): boolean {
  const q = query.trim().toLowerCase();
  return q === "" || haystack.some((h) => h.toLowerCase().includes(q));
}

/** How well a catalogue entry answers a search: the name first (exact, prefix, inside), then language, then the rest. */
function rank(a: CatalogEntry, query: string): number {
  const q = query.trim().toLowerCase();
  if (q === "") return 0;
  const names = [adapterName(a.adapter, a.displayName), a.displayName, a.toolName, a.adapter].map((n) => n.toLowerCase());
  if (names.some((n) => n === q)) return 0;
  if (names.some((n) => n.startsWith(q))) return 1;
  if (names.some((n) => n.includes(q))) return 2;
  if (a.languages.some((l) => l.toLowerCase().includes(q))) return 3;
  return 4;
}

/** Only web links are rendered as links; anything else a manifest might carry is shown as text. */
function isWebLink(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

function LinkList({ title, links }: { title: string; links: string[] }) {
  if (links.length === 0) return null;
  return (
    <div className="stack tight">
      <span className="small">{title}</span>
      <ul className="file-sub link-list">
        {links.map((link) => (
          <li key={link}>
            {isWebLink(link) ? (
              <a href={link} target="_blank" rel="noopener noreferrer">
                {link}
              </a>
            ) : (
              <code>{link}</code>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Where a catalog tool comes from, said once: the state (with the version of the tool in the JGates image), the licence,
 * the source and, for a customer-supplied one, the official setup guidance.
 */
export function DistributionInfo({ info, version }: { info: MatrixInfo | undefined; version?: string | null }) {
  const d = info?.distribution;
  if (!d) return null;
  return (
    <div className="stack tight" data-testid="catalog-distribution" data-mode={d.mode}>
      <div className="row wrap">
        <span className="small">{t("tools_dist_label")}</span>
        <Pill tone={d.mode === "customer-supplied" ? "gold" : "green"}>
          <span style={{ whiteSpace: "normal", overflowWrap: "anywhere" }}>{t(`tools_dist_${d.mode}`)}</span>
        </Pill>
        {d.mode === "shipped" && version ? <span className="small muted">{t("tools_availability_version", { version })}</span> : null}
        {d.spdx ? <span className="small muted">{t("tools_dist_license", { spdx: d.spdx })}</span> : null}
        {d.sourceUrl && isWebLink(d.sourceUrl) ? (
          <a className="small" href={d.sourceUrl} target="_blank" rel="noopener noreferrer">
            {t("tools_dist_source")}
          </a>
        ) : null}
      </div>
      {d.mode === "customer-supplied" ? (
        <div className="notice" data-testid="catalog-setup-guidance">
          <Icon name="alert" />
          <div className="stack tight">
            <p className="small">{t("tools_dist_customer_note", { range: info?.toolVersionRange ?? "" })}</p>
            <LinkList title={t("tools_dist_acquire")} links={d.acquisition ?? []} />
            <LinkList title={t("tools_dist_setup")} links={d.setup ?? []} />
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** `failed`: the request itself failed, which is not "still checking" (the pill says it is unknown and offers a retry). */
export function AvailabilityPill({ value, failed, onRetry }: { value: Availability | undefined; failed?: boolean; onRetry?: () => void }) {
  if (!value && failed) {
    return (
      <span className="row wrap" data-testid="availability-failed">
        <Pill tone="gold">{t("tools_availability_unknown")}</Pill>
        {onRetry ? (
          <button type="button" className="btn" onClick={onRetry}>
            <Icon name="refresh" />
            {t("retry")}
          </button>
        ) : null}
      </span>
    );
  }
  if (!value) return <Pill>{t("tools_availability_checking")}</Pill>;
  return (
    <span className="row wrap">
      <Pill tone={AVAILABILITY_TONE[value.status]}>{t(`tools_availability_${value.status}`)}</Pill>
      {value.toolVersion ? <span className="small muted">{t("tools_availability_version", { version: value.toolVersion })}</span> : null}
    </span>
  );
}

function InstanceOrigin({ instance, origin, entry, origins, onTested }: { instance: any; origin: ServerOrigin | undefined; entry: MatrixInfo | undefined; origins: Origins | null; onTested: () => void }) {
  if (instance.adapter === "generic-command") {
    const untested = origins !== null && !(instance.id in origins.tested);
    return (
      <div className="stack tight">
        <OriginRow kind="own" untested={untested} />
        {untested ? <OwnTest id={instance.id} onTested={onTested} /> : null}
      </div>
    );
  }
  return <CatalogOrigin origin={origin} info={entry} />;
}

/**
 * Where a catalogue tool comes from. The server decides it (GET /api/tool-catalog `origin`: image, the project's own
 * toolchain, supplied by the customer, prepared); the distribution record of the matrix only adds licence and links.
 * Without the server's answer nothing is claimed.
 */
function CatalogOrigin({ origin, info }: { origin: ServerOrigin | undefined; info: MatrixInfo | undefined }) {
  if (!origin) return <OriginRow kind="unknown" />;
  const spdx = info?.distribution?.spdx ?? null;
  switch (origin.kind) {
    case "own":
      return <OriginRow kind="own" />;
    case "project":
      return <OriginRow kind="project" />;
    case "customer":
      return <OriginRow kind="customer" spdx={spdx} />;
    case "prepared":
      return <OriginRow kind="prepared" spdx={spdx} />;
    default:
      return <OriginRow kind="shipped" version={origin.version} spdx={spdx} />;
  }
}

/** The six categories of the project's own profile, as small cards that are also the category filter of the lists. */
function CategoryStrip({ selected, onSelect }: { selected: string; onSelect: (domain: MascotDomain) => void }) {
  const loaded = useAsync(() => api<{ mascots?: MascotSnapshot | null }>("GET", "/api/config/profile/plan"), "project-mascots");
  const domains = loaded.data?.mascots?.domains.map((d) => d.domain as string) ?? [];
  return <QualityMascotStrip variant="compact" echoes snapshot={loaded.data?.mascots ?? null} loading={loaded.loading} selected={domains.includes(selected) ? (selected as MascotDomain) : null} onSelect={onSelect} />;
}

/** The category a row shows the mascot of: the first of the tool's categories, in the order the product lists them. */
const mainCategory = (categories: string[] | undefined): string | null => [...(categories ?? [])].sort((a, b) => categoryRank(a) - categoryRank(b))[0] ?? null;

type ListId = "effective" | "instances" | "catalog";

/** The three lists of the screen as tabs, each with how many tools it shows now (after the search and the filters). */
function ListTabs({ tabs, selected, onSelect }: { tabs: Array<{ id: ListId; label: string; count: number | null }>; selected: ListId; onSelect: (id: ListId) => void }) {
  const onKey = (e: KeyboardEvent, index: number) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    const next = tabs[(index + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
    if (next) {
      onSelect(next.id);
      document.getElementById(`tools-tab-${next.id}`)?.focus();
    }
  };
  return (
    <div className="tabs tools-tabs" role="tablist" aria-label={t("tools_tabs_label")}>
      {tabs.map((tab, i) => (
        <button
          key={tab.id}
          type="button"
          className="tab"
          role="tab"
          id={`tools-tab-${tab.id}`}
          data-testid={`tools-tab-${tab.id}`}
          aria-selected={selected === tab.id}
          {...(selected === tab.id ? { "aria-controls": `tools-panel-${tab.id}` } : {})}
          tabIndex={selected === tab.id ? 0 : -1}
          onClick={() => onSelect(tab.id)}
          onKeyDown={(e) => onKey(e, i)}
        >
          {tab.label}
          {tab.count !== null ? (
            <>
              {" "}
              <span className="tools-tab-count">{tab.count}</span>
            </>
          ) : null}
        </button>
      ))}
    </div>
  );
}

function ListPanel({ id, children }: { id: ListId; children: ReactNode }) {
  return (
    <div role="tabpanel" id={`tools-panel-${id}`} aria-labelledby={`tools-tab-${id}`} className="stack tools-panel" tabIndex={0}>
      {children}
    </div>
  );
}

/** The state of an instance in words with its icon: on (check) or off (power). */
function EnabledPill({ enabled }: { enabled: boolean }) {
  return (
    <Pill tone={enabled ? "green" : "gold"}>
      <Icon name={enabled ? "check" : "power"} />
      {enabled ? t("tools_enabled") : t("tools_disabled")}
    </Pill>
  );
}

export default function ToolsScreen() {
  const tools = useAsync(() => api("GET", "/api/tools"), "tools");
  const catalog = useAsync(() => api<{ adapters: CatalogEntry[] }>("GET", "/api/tool-catalog"), "tool-catalog");
  const discovery = useAsync(() => api<{ inventory: { classifications: Array<{ id: string }> } }>("GET", "/api/workspace/discovery").catch(() => null), "tools-discovery");
  // These three are not swallowed: a failed request must show as failed, not as "Checking" or as a guessed origin.
  const availability = useAsync(() => api<{ availability: Record<string, Availability> }>("GET", "/api/tool-availability"), "tool-availability");
  const matrix = useAsync(() => api<{ matrix: { adapters: Array<{ id: string } & MatrixInfo> } }>("GET", "/api/tool-matrix"), "tool-matrix");
  const origins = useAsync(() => api<Origins>("GET", "/api/tool-origins"), "tool-origins");
  const effective = useAsync(() => api<EffectiveData>("GET", "/api/tool-effective"), "tool-effective");
  const matrixOf = useMemo(() => new Map((matrix.data?.matrix.adapters ?? []).map((m) => [m.id, m])), [matrix.data]);
  const shell = useShell();
  const governed = shell.info?.mode === "governed";

  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const [component, setComponent] = useState("");
  const [scope, setScope] = useState<"project" | "all">("project");
  // `#/tools?add=<adapter>` (the "Adicionar" action of a check that does not apply yet) opens the creation for that adapter.
  const [dialog, setDialog] = useState<{ kind: "create"; adapter: string | null } | { kind: "custom"; component: string | null } | { kind: "rename"; id: string } | { kind: "remove"; id: string } | { kind: "edit"; id: string } | null>(() => {
    const query = currentQuery();
    // `#/tools?custom=1[&component=<id>]` (the own-tool action of a check without a tool, the unsupported-language offer) opens the own-tool dialog.
    if (query.get("custom")) return { kind: "custom", component: query.get("component") };
    const add = query.get("add");
    return add ? { kind: "create", adapter: add } : null;
  });
  const [notice, setNotice] = useState<{ text: string; tool: string; references: string[]; updated: string[]; renamedTo: string | null } | null>(null);
  const [list, setList] = useState<ListId>("effective");

  const instances: any[] = (tools.data as any)?.instances ?? [];
  const catalogData = catalog.data as { adapters: CatalogEntry[]; projectLanguages?: string[] } | null;
  // What the plan runs counts as "of this project" whatever the languages say; then the project's languages first.
  const inUse = useMemo(() => new Set((effective.data?.tools ?? []).map((e) => e.adapter).filter((a): a is string => a !== null)), [effective.data]);
  const adapters = useMemo(
    () =>
      (catalogData?.adapters ?? [])
        .map((a) => ({ ...a, relevance: inUse.has(a.adapter) ? 0 : (a.relevance ?? 1) }))
        .sort((a, b) => (a.relevance ?? 1) - (b.relevance ?? 1) || adapterName(a.adapter, a.displayName).localeCompare(adapterName(b.adapter, b.displayName))),
    [catalogData, inUse],
  );
  const projectLanguages = catalogData?.projectLanguages ?? [];
  const names = useMemo(() => new Map(adapters.map((a) => [a.adapter, a])), [adapters]);
  const components = useMemo(() => {
    const ids = new Set<string>(discovery.data?.inventory.classifications.map((c) => c.id) ?? []);
    for (const i of instances) if (i.component) ids.add(i.component);
    return [...ids].sort();
  }, [discovery.data, instances]);
  const categories = useMemo(() => sortCategories([...new Set(adapters.flatMap((a) => a.categories))]), [adapters]);

  // Only the first load replaces the screen: a reload after a change keeps the buttons (and the focus) where they are.
  if ((tools.loading && !tools.data) || (catalog.loading && !catalog.data)) return <Loading />;
  if (tools.error) return <ErrorNotice error={tools.error} onRetry={tools.reload} />;
  if (catalog.error) return <ErrorNotice error={catalog.error} onRetry={catalog.reload} />;
  const data = tools.data as any;
  const diagnostics: any[] = data.diagnostics ?? [];

  const adapterOf = (instance: any): CatalogEntry | undefined => names.get(instance.adapter);
  const visibleInstances = instances.filter((i) => {
    const entry = adapterOf(i);
    const text = [i.id, i.adapter, entry?.displayName ?? "", ...(entry?.languages ?? []), ...(entry?.categories ?? [])];
    return matches(text, query) && (category === "" || entry?.categories.includes(category)) && (component === "" || i.component === component);
  });
  const searching = query.trim() !== "";
  const matching = adapters.filter((a) => matches([a.adapter, a.displayName, adapterName(a.adapter, a.displayName), a.toolName, ...a.languages, ...a.categories, ...a.capabilities], query) && (category === "" || a.categories.includes(category)));
  // "Deste projeto" by default; a search looks through everything, best name match first.
  const visibleCatalog = searching
    ? matching.map((a, i) => ({ a, i })).sort((x, y) => rank(x.a, query) - rank(y.a, query) || x.i - y.i).map((x) => x.a)
    : scope === "project"
      ? matching.filter((a) => (a.relevance ?? 1) < 2)
      : matching;
  const hiddenByScope = !searching && scope === "project" ? matching.length - visibleCatalog.length : 0;
  const categoryLabel = (c: string) => tOr(`tools_category_${c}`, origins.data?.categories?.find((x) => x.id === c)?.label ?? c);
  const effectiveTools = (effective.data?.tools ?? []).filter((e) => {
    const entry = e.adapter ? names.get(e.adapter) : undefined;
    const text = [e.tool, e.adapter ?? "", entry?.displayName ?? "", ...e.capabilities, ...e.languages, ...(e.category ? [e.category] : [])];
    return matches(text, query) && (category === "" || (e.category ?? "") === category || (entry?.categories.includes(category) ?? false)) && (component === "" || e.components.includes(component));
  });
  const effectiveGroups = [...new Set(effectiveTools.map((e) => e.category ?? ""))].sort((a, b) => categoryRank(a) - categoryRank(b) || categoryLabel(a).localeCompare(categoryLabel(b))).map((c) => ({ category: c, items: effectiveTools.filter((e) => (e.category ?? "") === c) }));

  // A search or a category filter is looking for something: the groups open. Otherwise they are closed and counted.
  const filtering = searching || category !== "";
  // An engine tool sits where its descriptor puts it (section and group); the others by their first language, as before.
  const sectionOf = (a: CatalogEntry): string => a.place?.section ?? (a.languages[0] ? "language" : "other");
  const catalogGroupId = (a: CatalogEntry): string => a.place?.group ?? (a.languages[0] ? languageKey(a.languages[0]) : "");
  const languageLabel = (id: string) => (id === "" ? t("lang_any") : tOr(`lang_${id}`, id));
  const catalogSections = SECTIONS.map((section) => {
    const inSection = visibleCatalog.filter((a) => sectionOf(a) === section);
    const groups = [...new Set(inSection.map(catalogGroupId))]
      .map((id) => ({ id, items: inSection.filter((a) => catalogGroupId(a) === id) }))
      .sort((x, y) => (x.id === "" ? 1 : y.id === "" ? -1 : languageLabel(x.id).localeCompare(languageLabel(y.id))));
    return { section, groups, count: inSection.length };
  }).filter((s) => s.count > 0);
  const catalogCard = (a: CatalogEntry) => (
      <li key={a.adapter} className="card flat stack" data-testid="catalog-card" data-adapter={a.adapter}>
        <div className="between wrap">
          <h3 className="tools-row-name">
            <MascotEcho domain={mainCategory(a.categories)} />
            {adapterName(a.adapter, a.displayName)}
          </h3>
          <div className="row wrap">
            <Pill tone={SUPPORT_TONE[a.supportLevel] ?? "blue"}>{tOr(`support_${a.supportLevel}`, a.supportLevel)}</Pill>
            {a.platformSupported ? null : <Pill tone="red">{t("tools_card_platform")}</Pill>}
            {a.executesProjectCode ? (
              <Pill tone="gold">
                <Icon name="alert" />
                {t("tools_card_runs_code")}
              </Pill>
            ) : null}
          </div>
        </div>
        <p className="small">{a.languages.length > 0 ? t("tools_card_languages", { languages: a.languages.join(", ") }) : t("tools_card_languages_none")}</p>
        <p className="small">{a.categories.map((c) => tOr(`tools_category_${c}`, c)).join(", ")}</p>
        {a.purpose ? (
          <p className="small" data-testid="catalog-purpose">
            {getLocale() === "pt-BR" ? a.purpose["pt-BR"] : a.purpose.en}
          </p>
        ) : null}
        {a.place ? (
          <div className="row wrap">
            <Pill tone={a.place.tier === "main" ? "green" : "blue"}>
              <span data-testid="catalog-tier" data-tier={a.place.tier}>
                {t(`tools_tier_${a.place.tier}`)}
              </span>
            </Pill>
            {a.network ? <Pill tone="gold">{t("tools_card_network")}</Pill> : null}
          </div>
        ) : null}
        {/* Where it comes from, said once: the distribution carries the state, version, licence and source. */}
        {matrixOf.get(a.adapter)?.distribution && a.origin && a.origin.kind !== "project" && a.origin.kind !== "own" ? <DistributionInfo info={matrixOf.get(a.adapter)} version={a.origin.version} /> : <CatalogOrigin origin={a.origin} info={matrixOf.get(a.adapter)} />}
        {a.instantiable ? (
          <div>
            <button type="button" className="btn" disabled={governed} aria-label={t("tools_card_use", { tool: adapterName(a.adapter, a.displayName) })} onClick={() => setDialog({ kind: "create", adapter: a.adapter })}>
              <Icon name="plus" />
              {t("tools_card_create")}
            </button>
          </div>
        ) : null}
      </li>
  );

  const refresh = () => {
    tools.reload();
    origins.reload();
    availability.reload();
    effective.reload();
  };
  // A change to an instance (own tool created or edited, renamed, removed): the list of the person's tools shows the result.
  const done = (text: string, tool: string, references: string[] = [], renamed: { to: string; updated: string[] } | null = null) => {
    setDialog(null);
    setNotice({ text, tool, references, updated: renamed?.updated ?? [], renamedTo: renamed?.to ?? null });
    setList("instances");
    refresh();
  };

  return (
    <div className="stack">
      <PageHeader
        icon="tools"
        title={t("tools_title")}
        purpose={t("tools_lead")}
        actions={
          <button type="button" className="btn primary" disabled={governed} onClick={() => setDialog({ kind: "create", adapter: null })}>
            <Icon name="plus" />
            {t("tools_new")}
          </button>
        }
      />

      <Updating active={tools.reloading || catalog.reloading || effective.reloading} />
      {governed ? (
        <div className="notice" role="status" data-testid="tools-governed">
          <Icon name="lock" />
          <p>{t("tools_governed")}</p>
        </div>
      ) : null}
      {notice ? (
        <div className="notice ok" role="status" data-testid="tools-notice">
          <Icon name="check" />
          <div className="stack tight">
            <p>{notice.text}</p>
            {notice.updated.length > 0 && notice.renamedTo ? <p className="small" data-testid="tools-notice-updated">{t("tools_dialog_updated", { from: notice.tool, to: notice.renamedTo, files: notice.updated.join(", ") })}</p> : null}
            {notice.references.length > 0 ? <p className="small">{t("tools_dialog_refs", { tool: notice.tool, files: notice.references.join(", ") })}</p> : null}
          </div>
        </div>
      ) : null}
      {matrix.error || origins.error ? (
        <div className="notice warn" role="status" data-testid="tools-side-failed">
          <Icon name="alert" />
          <div className="stack tight">
            <p>{t("tools_side_failed")}</p>
            <div>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  matrix.reload();
                  origins.reload();
                }}
              >
                <Icon name="refresh" />
                {t("retry")}
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {diagnostics.length > 0 ? (
        <div className="notice warn" role="status">
          <Icon name="alert" />
          <div>
            <strong>{t("diagnostics_title")}</strong>
            <ul>
              {diagnostics.map((d, i) => (
                <li key={i}>{d.message}</li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}

      {/* The search first: the name of a tool or a language finds it in every list. */}
      <div className="card flat row wrap tools-search" role="search">
        <label className="stack tight grow tools-search-field">
          <span className="small">{t("tools_search_label")}</span>
          <span className="tools-search-box">
            <Icon name="search" />
            <input type="search" className="input search" value={query} placeholder={t("tools_search_placeholder")} onChange={(e) => setQuery(e.target.value)} />
          </span>
        </label>
        <label className="stack tight">
          <span className="small">{t("tools_filter_category")}</span>
          <select className="input" value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="">{t("tools_filter_all")}</option>
            {categories.map((c) => (
              <option key={c} value={c}>
                {categoryLabel(c)}
              </option>
            ))}
          </select>
        </label>
        <label className="stack tight">
          <span className="small">{t("tools_filter_component")}</span>
          <select className="input" value={component} onChange={(e) => setComponent(e.target.value)}>
            <option value="">{t("tools_filter_all_components")}</option>
            {components.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
      </div>

      {/* The six categories are also the filter: a click on one lists the tools of its category. */}
      <CategoryStrip selected={category} onSelect={(domain) => setCategory((c) => (c === domain || !categories.includes(domain) ? "" : domain))} />

      <div className="card pad stack tools-lists">
        <ListTabs
          selected={list}
          onSelect={setList}
          tabs={[
            { id: "effective", label: t("tools_tab_effective"), count: effective.data ? effectiveTools.length : null },
            { id: "instances", label: t("tools_tab_instances"), count: visibleInstances.length },
            { id: "catalog", label: t("tools_tab_catalog"), count: visibleCatalog.length },
          ]}
        />
        {list === "effective" ? (
          <ListPanel id="effective">
            <section className="stack" aria-labelledby="tools-effective-title" aria-busy={effective.loading ? true : undefined} data-testid="tools-effective">
              <div>
                <h2 id="tools-effective-title">{t("tools_effective_title")}</h2>
                <p className="small">{t("tools_effective_lead")}</p>
              </div>
              {effective.loading && !effective.data ? (
                <p className="spinner-text" role="status">
                  {t("tools_effective_loading")}
                </p>
              ) : effective.error ? (
                <ErrorNotice error={effective.error} onRetry={effective.reload} />
              ) : effective.data && !effective.data.ok && effectiveTools.length === 0 ? (
                <>
                  <div className="notice warn" role="status">
                    <Icon name="alert" />
                    <p>{t("tools_effective_failed", { error: effective.data.error ?? "" })}</p>
                  </div>
                  {(effective.data.diagnostics ?? []).length > 0 ? <ConfigDiagnostics readable diagnostics={effective.data.diagnostics ?? []} onRetry={effective.reload} /> : null}
                </>
              ) : effectiveTools.length === 0 ? (
                <p>{(effective.data?.tools.length ?? 0) === 0 ? t("tools_effective_none") : t("tools_no_match")}</p>
              ) : (
                <>
                {/* No plan (a key written by hand that the schema refuses): the tools are those the files declare. */}
                {effective.data && !effective.data.ok ? (
                  <>
                    <div className="notice warn" role="status">
                      <Icon name="alert" />
                      <p>{t("tools_effective_failed", { error: effective.data.error ?? "" })}</p>
                    </div>
                    {(effective.data.diagnostics ?? []).length > 0 ? <ConfigDiagnostics readable diagnostics={effective.data.diagnostics ?? []} onRetry={effective.reload} /> : null}
                  </>
                ) : null}
                {effectiveGroups.map((g) => (
                  <div key={g.category} className="stack tight" data-testid="effective-group" data-category={g.category}>
                    <h3>
                      {g.category ? categoryLabel(g.category) : t("tools_category_other")} <span className="small muted">{t("tools_effective_count", { count: g.items.length })}</span>
                    </h3>
                    <ul className="tool-cards stack" style={{ listStyle: "none", padding: 0 }}>
                      {g.items.map((e) => {
                        const entry = e.adapter ? names.get(e.adapter) : undefined;
                        const label = e.adapter ? adapterName(e.adapter, entry?.displayName ?? e.adapter) : e.tool;
                        return (
                          <li key={e.tool} className="card flat stack tight" data-testid="effective-tool" data-tool={e.tool} data-via={e.declared ? "instance" : e.via}>
                            <div className="between wrap">
                              <h4 className="tools-row-name">
                                <MascotEcho domain={g.category} />
                                <a href={`#/tools/${encodeURIComponent(e.tool)}`} aria-label={t("tools_effective_open", { tool: label })}>
                                  {label}
                                </a>{" "}
                                {label !== e.tool ? <code className="small muted">{e.tool}</code> : null}
                              </h4>
                              <div className="row wrap tools-row-side">
                                {/* Without a plan nothing says the tool will run: the rows come from the files, so they are only "configured". */}
                                {effective.data?.ok === false ? (
                                  <Pill>{t("tools_state_configured")}</Pill>
                                ) : (
                                  <Pill tone="green">
                                    <Icon name="check" />
                                    {t("tools_state_in_use")}
                                  </Pill>
                                )}
                                <Pill tone={e.declared ? "blue" : undefined}>{e.declared ? t("tools_effective_via_instance") : e.via === "template" ? t("tools_effective_via_template") : t("tools_effective_via_default")}</Pill>
                                {e.required ? <Pill>{t("tools_required")}</Pill> : null}
                                <a className="btn" href={`#/tools/${encodeURIComponent(e.tool)}`} aria-label={t("tools_adjust_label", { tool: label })}>
                                  <Icon name="sliders" />
                                  {t("tools_adjust")}
                                </a>
                              </div>
                            </div>
                            {e.capabilities.length > 0 ? <p className="small">{t("tools_effective_caps", { capabilities: e.capabilities.join(", ") })}</p> : null}
                            {e.components.length > 0 ? <p className="small muted">{t("tools_effective_in", { components: e.components.join(", ") })}</p> : null}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
                </>
              )}
            </section>
          </ListPanel>
        ) : null}

        {list === "instances" ? (
          <ListPanel id="instances">
            <section className="stack" aria-labelledby="tools-instances-title" data-testid="tools-instances">
              <h2 id="tools-instances-title">{t("tools_instances_title")}</h2>
              {instances.length === 0 ? <p>{t("tools_empty")}</p> : visibleInstances.length === 0 ? <p>{t("tools_no_match")}</p> : null}
              <ul className="tool-cards stack" style={{ listStyle: "none", padding: 0 }}>
                {visibleInstances.map((i) => {
                  const entry = adapterOf(i);
                  const a = availability.data?.availability[i.id];
                  return (
                    <li key={i.id} className="card flat stack" data-testid="tool-card" data-instance={i.id}>
                      <div className="between wrap">
                        <h3 className="tools-row-name">
                          <MascotEcho domain={mainCategory(entry?.categories)} />
                          <a href={`#/tools/${encodeURIComponent(i.id)}`} aria-label={t("tools_open", { tool: i.id })}>
                            {i.id}
                          </a>
                        </h3>
                        <div className="row wrap tools-row-side">
                          <EnabledPill enabled={i.enabled === true} />
                          <Pill tone={SUPPORT_TONE[i.supportLevel] ?? "blue"}>{tOr(`support_${i.supportLevel}`, i.supportLevel)}</Pill>
                          {i.required ? <Pill>{t("tools_required")}</Pill> : null}
                          <a className="btn" href={`#/tools/${encodeURIComponent(i.id)}`} aria-label={t("tools_adjust_label", { tool: i.id })}>
                            <Icon name="sliders" />
                            {t("tools_adjust")}
                          </a>
                          {i.adapter === "generic-command" ? <IconButton icon="terminal" label={t("tools_card_edit_own", { tool: i.id })} disabled={governed} onClick={() => setDialog({ kind: "edit", id: i.id })} /> : null}
                          <IconButton icon="edit" label={t("tools_rename_label", { tool: i.id })} disabled={governed} onClick={() => setDialog({ kind: "rename", id: i.id })} />
                          <IconButton icon="trash" tone="danger" label={t("tools_remove_label", { tool: i.id })} disabled={governed} onClick={() => setDialog({ kind: "remove", id: i.id })} />
                        </div>
                      </div>
                      {(entry?.categories ?? []).length > 0 ? (
                        <p className="small muted" data-testid="tool-category">
                          {t("tools_row_category", { category: (entry?.categories ?? []).map(categoryLabel).join(", ") })}
                        </p>
                      ) : null}
                      <dl className="kv">
                        <dt>{t("tools_dialog_adapter")}</dt>
                        <dd>{adapterName(i.adapter, entry?.displayName ?? i.adapter)}</dd>
                        <dt>{t("tools_dialog_component")}</dt>
                        <dd>{i.component ?? t("tools_workspace_wide")}</dd>
                        <dt>{t("tools_card_runner")}</dt>
                        <dd>{i.runner === "container" ? t("tools_card_runner_container") : t("tools_card_runner_local")}</dd>
                        <dt>{t("tools_origin_label")}</dt>
                        <dd>
                          <InstanceOrigin instance={i} origin={entry?.origin} entry={matrixOf.get(i.adapter)} origins={origins.data} onTested={() => origins.reload()} />
                        </dd>
                        <dt>{t("tools_card_availability")}</dt>
                        <dd data-testid="tool-availability">
                          <AvailabilityPill value={a} failed={availability.error !== null && !availability.loading} onRetry={availability.reload} />
                        </dd>
                        <dt>{t("tools_card_files")}</dt>
                        <dd>
                          {(i.bindings as any[]).length === 0 ? (
                            <span className="muted">{t("tools_card_no_files")}</span>
                          ) : (
                            <ul className="file-sub">
                              {(i.bindings as any[]).map((b) => (
                                <li key={b.id}>
                                  <code>{b.relPath ?? b.declared}</code>
                                </li>
                              ))}
                            </ul>
                          )}
                        </dd>
                      </dl>
                    </li>
                  );
                })}
              </ul>
            </section>
          </ListPanel>
        ) : null}

        {list === "catalog" ? (
          <ListPanel id="catalog">
            <section className="stack" aria-labelledby="tools-catalog-title" data-testid="tools-catalog">
              <div>
                <h2 id="tools-catalog-title">{t("tools_catalog_title")}</h2>
                <p className="small">{t("tools_catalog_lead")}</p>
              </div>
              <fieldset className="row wrap" data-testid="tools-scope">
                <legend className="small">{t("tools_scope_legend")}</legend>
                <label className="row">
                  <input type="radio" name="tools-scope" value="project" checked={scope === "project"} onChange={() => setScope("project")} />
                  <span>{t("tools_scope_project")}</span>
                </label>
                <label className="row">
                  <input type="radio" name="tools-scope" value="all" checked={scope === "all"} onChange={() => setScope("all")} />
                  <span>{t("tools_scope_all")}</span>
                </label>
              </fieldset>
              <p className="small muted">{projectLanguages.length > 0 ? t("tools_scope_note", { languages: projectLanguages.join(", ") }) : t("tools_scope_note_none")}</p>
              {!filtering ? <p className="small muted">{t("tools_group_hint")}</p> : null}
              {visibleCatalog.length === 0 ? <p>{t("tools_no_match")}</p> : null}
              {catalogSections.map((s) => (
                <div key={s.section} className="stack tight" data-testid="catalog-section" data-section={s.section}>
                  <h3>
                    {t(`tools_section_${s.section}`)} <span className="small muted">{t("tools_group_count", { count: s.count })}</span>
                  </h3>
                  {s.groups.map((g) => (
                    <details key={g.id || "any"} className="card pad tools-group" data-group={g.id || "any"} data-testid="catalog-group" open={filtering}>
                      <summary>
                        <strong>{languageLabel(g.id)}</strong> <span className="small muted">{t("tools_group_count", { count: g.items.length })}</span>
                      </summary>
                      <ul className="tool-cards stack" style={{ listStyle: "none", padding: 0 }}>
                        {g.items.map(catalogCard)}
                      </ul>
                    </details>
                  ))}
                </div>
              ))}
              {hiddenByScope > 0 ? (
                <p className="small muted" data-testid="tools-scope-hidden">
                  {t("tools_scope_hidden", { count: hiddenByScope })}
                </p>
              ) : null}
            </section>
          </ListPanel>
        ) : null}
      </div>

      <SemanticCard />

      {dialog?.kind === "create" ? (
        <CreateDialog
          adapters={adapters}
          components={components}
          initialAdapter={dialog.adapter}
          existing={instances.map((i) => i.id)}
          onClose={() => setDialog(null)}
          onOwn={() => setDialog({ kind: "custom", component: null })}
          onDone={(id) => {
            // The flow goes on into the new instance's settings; from a "not applicable here" action
            // (#/tools?add=<adapter>&focus=<settings>) with the settings the check still needs focused.
            const focus = currentQuery().get("add") ? currentQuery().get("focus") : null;
            window.location.hash = `#/tools/${encodeURIComponent(id)}${focus ? `?focus=${encodeURIComponent(focus)}` : ""}`;
          }}
        />
      ) : null}
      {dialog?.kind === "custom" ? (
        <CustomToolDialog
          components={components}
          existing={instances.map((i) => i.id)}
          preselect={dialog.component}
          onClose={(saved) => {
            if (saved) done(t("tools_done_created", { tool: saved }), saved);
            else setDialog(null);
          }}
        />
      ) : null}
      {dialog?.kind === "edit" ? <EditOwnTool id={dialog.id} onClose={(saved) => (saved ? done(t("tools_done_updated", { tool: saved }), saved) : setDialog(null))} /> : null}
      {dialog?.kind === "rename" ? <RenameDialog id={dialog.id} onClose={() => setDialog(null)} onDone={(to, refs, updated) => done(t("tools_done_renamed", { tool: to }), dialog.id, refs, { to, updated })} /> : null}
      {dialog?.kind === "remove" ? <RemoveDialog id={dialog.id} onClose={() => setDialog(null)} onDone={(refs) => done(t("tools_done_removed", { tool: dialog.id }), dialog.id, refs)} /> : null}
    </div>
  );
}
