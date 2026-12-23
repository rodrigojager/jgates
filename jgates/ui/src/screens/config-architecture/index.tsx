import { useState } from "react";
import type { CoverageReason, CoverageStatus, UnresolvedDependency } from "../../../../src/core/architecture/types";
import { yamlHref } from "../../forms/derived/api";
import { DerivedForm } from "../../forms/derived/DerivedForm";
import { ApiError, api } from "../../api";
import { ErrorNotice, Loading, Pill, Updating, useAsync } from "../../components/common";
import { Icon } from "../../components/icons";
import { IconButton, PageHeader } from "../../components/page";
import { OriginLine, type OriginRef, type SaveTarget } from "../../components/origin";
import { useToast } from "../../components/Toast";
import { t, tOr } from "../../i18n";
import type { ScreenMeta } from "../../registry";
import { Switch } from "../config-profiles/switch";
import { ArchitectureEditor } from "./editor";
import "./config-architecture.css";

// Configuração > Arquitetura. The map drawn from .jgates/architecture.yml, the rules with toggle and "Bloqueia", the
// adapters that verify each rule, the dependencies the last run could not resolve and the generated native
// configuration (read only).
export const screen: ScreenMeta = { id: "config-architecture", path: "/config/architecture", area: "config", navLabel: "cfa_nav", navPath: "/config/architecture", order: 42, icon: "branch" };

interface Layer {
  id: string;
  label: string;
  paths: string[];
  modules: string[];
  component: string | null;
}

interface Rule {
  id: string;
  kind: string;
  enabled: boolean;
  blocking: boolean;
  severity: string | null;
  owner: string;
  message: string | null;
  from?: string | null;
  to?: string[];
  component?: string | null;
  allowed?: string[];
  within?: string | null;
  layer?: string | null;
  maxFanIn?: number | null;
  maxFanOut?: number | null;
  saveTo: SaveTarget;
  origin: OriginRef;
  coverage: {
    covered: boolean;
    by: string[];
    unable: Array<{ tool: string; code: string; detail: string | null }>;
    available: string[];
  };
}

type CoverageRow = {
  tool: string;
  instance: string;
  sample: UnresolvedDependency[];
  reasons: CoverageReason[];
} & (
  | { problem: null; shape: "current" | "envelope" | "legacy-flat"; status: CoverageStatus; nodes: number; edges: number; unresolved: number }
  | { problem: "missing" | "unreadable" | "malformed"; problemDetail: string; shape: null; status: null; nodes: null; edges: null; unresolved: null }
);

interface Evidence {
  runId: string | null;
  startedAt?: string | null;
  coverage: CoverageRow[];
  generated: Array<{ tool: string; instance: string; file: string; format: string; text: string; truncated: boolean }>;
}

interface View {
  mode: "local" | "governed";
  governed: { policy: string } | null;
  file: string;
  exists: boolean;
  revision: string | null;
  valid: boolean;
  problems: Array<{ code: string; path: string; message: string; line?: number }>;
  layers: Layer[];
  rules: Rule[];
  tools: Array<{ id: string; component: string | null; enabled: boolean }>;
  evidence: Evidence;
}

function ruleText(rule: Rule): string {
  switch (rule.kind) {
    case "forbidden-dependency":
      return t("cfa_rule_forbidden", { from: rule.from ?? "?", to: (rule.to ?? []).join(", ") });
    case "component-boundary":
      return t("cfa_rule_boundary", { component: rule.component ?? "?", allowed: (rule.allowed ?? []).join(", ") || t("cfa_rule_nothing") });
    case "no-cycles":
      return rule.within ? t("cfa_rule_cycles_in", { within: rule.within }) : t("cfa_rule_cycles");
    default:
      return t("cfa_rule_fan", { layer: rule.layer ?? t("cfa_rule_all"), fanIn: rule.maxFanIn ?? "-", fanOut: rule.maxFanOut ?? "-" });
  }
}

function Arrow({ blocked }: { blocked: boolean }) {
  return (
    <svg className={`arch-arrow${blocked ? " blocked" : ""}`} viewBox="0 0 48 16" width="48" height="16" aria-hidden="true">
      <line x1="2" y1="8" x2="38" y2="8" stroke="currentColor" strokeWidth="1.7" strokeDasharray={blocked ? "4 3" : undefined} />
      <path d="M36 3l8 5-8 5" stroke="currentColor" strokeWidth="1.7" fill="none" />
      {blocked ? <path d="M18 3l8 10M26 3l-8 10" stroke="currentColor" strokeWidth="1.7" fill="none" /> : null}
    </svg>
  );
}

function LayerMap({ layers, rules }: { layers: Layer[]; rules: Rule[] }) {
  const forbidden = rules.flatMap((r) => {
    const from = r.from;
    return r.kind === "forbidden-dependency" && r.enabled && from
      ? (r.to ?? []).map((to) => ({ rule: r.id, from, to }))
      : [];
  });
  const labels = new Map(layers.map((layer) => [layer.id, layer.label]));
  if (layers.length === 0) return <p className="small muted">{t("cfa_map_empty")}</p>;
  return (
    <div className="stack" data-testid="arch-map">
      <div className="arch-map">
        {layers.map((layer, i) => {
          const next = layers[i + 1]?.id;
          const restricted = forbidden.some(({ from, to }) => (from === layer.id && to === next) || (to === layer.id && from === next));
          return (
            <div className="arch-step" key={layer.id}>
              <div className="arch-layer" data-layer={layer.id}>
                <strong>{layer.label}</strong>
                <code className="small">{[...layer.paths, ...layer.modules].join(", ")}</code>
              </div>
              {next && !restricted ? <span role="img" aria-label={t("cfa_arrow_allowed")}><Arrow blocked={false} /></span> : null}
            </div>
          );
        })}
      </div>
      {forbidden.length > 0 ? (
        <ul className="arch-rules">
          {forbidden.map(({ rule, from, to }) => (
            <li className="row wrap" key={JSON.stringify([rule, from, to])} data-from={from} data-to={to}>
              <Arrow blocked />
              <span>{t("cfa_rule_forbidden", { from: labels.get(from) ?? from, to: labels.get(to) ?? to })}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export default function ConfigArchitectureScreen() {
  const toast = useToast();
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [editing, setEditing] = useState(false);
  const view = useAsync<View>(() => api("GET", "/api/config/architecture"), `architecture:${revision}`);

  // The file moved since it was read: reading it again is the way out of the refusal.
  const conflict = error instanceof ApiError && error.code === "REVISION_CONFLICT";

  if (view.error) return <ErrorNotice error={view.error} onRetry={view.reload} />;
  if (!view.data) return <Loading />;
  const v = view.data;
  const governedReason = v.mode === "governed" ? t("cfa_governed_reason", { policy: v.governed?.policy ?? "" }) : null;

  const toggle = async (rule: Rule, enabled: boolean) => {
    setBusy(rule.id);
    setError(null);
    try {
      // The answer is the same payload as the GET: the screen takes it instead of asking again.
      const answer = await api<View>("PUT", `/api/config/architecture/rules/${encodeURIComponent(rule.id)}`, { enabled, expectedRevision: v.revision });
      toast(t(enabled ? "cfa_rule_on" : "cfa_rule_off", { id: rule.id }), "ok");
      if (answer?.rules) view.prime(answer);
      else setRevision((n) => n + 1);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="stack" aria-busy={view.reloading}>
      <PageHeader
        icon="layers"
        title={t("cfa_title")}
        purpose={t("cfa_lead")}
        actions={
          <>
            <IconButton icon="back" label={t("nav_rules")} href="#/config" />
            <a className="btn" href={yamlHref(v.file, "")} data-testid="edit-yaml">
              <Icon name="doc" /> {t("cfa_edit_yaml")}
            </a>
            {v.exists ? (
              <button type="button" className="btn primary" data-testid="edit-guided" disabled={governedReason !== null || v.problems.length > 0} onClick={() => setEditing(true)}>
                <Icon name="edit" /> {t("cfa_edit_guided")}
              </button>
            ) : null}
          </>
        }
      >
        <Updating active={view.reloading} />
      </PageHeader>
      {governedReason ? (
        <div className="notice warn" role="status" data-testid="governed-note">
          <Icon name="lock" />
          <p className="small">{governedReason}</p>
        </div>
      ) : null}
      {error ? (
        <ErrorNotice
          error={error}
          {...(conflict
            ? {
                retryLabel: t("cfa_reload"),
                onRetry: () => {
                  setError(null);
                  setRevision((n) => n + 1);
                },
              }
            : {})}
        />
      ) : null}

      {!v.exists ? (
        <div className="notice" role="status" data-testid="arch-missing">
          <Icon name="info" />
          <div className="stack tight grow">
            <p>{t("cfa_missing", { file: v.file })}</p>
            <div>
              <button type="button" className="btn primary" disabled={governedReason !== null} onClick={() => setEditing(true)}>
                <Icon name="file" />
                {t("cfa_create")}
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {v.problems.length > 0 ? (
        <div className="notice error" role="alert" data-testid="arch-problems">
          <Icon name="alert" />
          <div>
            <strong>{t("cfa_invalid", { file: v.file })}</strong>
            <ul>
              {v.problems.map((p, i) => (
                <li key={i}>
                  <code>{p.path || "-"}</code> {p.message}
                  {p.line ? <span className="small muted"> {t("cfa_line", { line: p.line })}</span> : null}
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}

      <section className="card pad stack" aria-labelledby="cfa-map-title">
        <h2 id="cfa-map-title">{t("cfa_map_title")}</h2>
        <p className="small muted">{t("cfa_map_lead")}</p>
        <LayerMap layers={v.layers} rules={v.rules} />
        <p className="small muted">
          {t("cfa_source")} <code>{v.file}</code>
        </p>
      </section>

      <section className="stack" aria-labelledby="cfa-rules-title">
        <h2 id="cfa-rules-title">{t("cfa_rules_title")}</h2>
        {v.rules.length === 0 && v.exists && v.problems.length === 0 ? <p className="small muted">{t("cfa_rules_none")}</p> : null}
        <ul className="arch-rules" data-testid="arch-rules">
          {v.rules.map((rule) => (
            <li key={rule.id} className="card pad" data-rule={rule.id} data-enabled={rule.enabled}>
              <div className="between wrap">
                <div className="stack tight">
                  <div className="row wrap">
                    <h3>{rule.id}</h3>
                    <Pill>{tOr(`cfa_kind_${rule.kind}`, rule.kind)}</Pill>
                    {rule.blocking ? <Pill tone="red">{t("cfa_blocks")}</Pill> : <Pill>{t("cfa_warns")}</Pill>}
                    <Pill tone={rule.owner === "generated" ? "blue" : undefined}>{t(rule.owner === "generated" ? "cfa_owner_generated" : "cfa_owner_source")}</Pill>
                    {!rule.enabled ? <Pill>{t("cfa_disabled")}</Pill> : null}
                  </div>
                  <p>{rule.message ?? ruleText(rule)}</p>
                  <p className="small" data-testid="rule-coverage">
                    {!rule.enabled
                      ? t("cfa_cov_disabled")
                      : rule.coverage.covered
                        ? t("cfa_cov_by", { tools: rule.coverage.by.join(", ") })
                        : t("cfa_cov_nobody")}
                  </p>
                  {rule.enabled && !rule.coverage.covered && rule.coverage.unable.length === 0 && rule.coverage.available.length > 0
                    ? <p className="small muted">{t("cfa_cov_off", { tools: rule.coverage.available.join(", ") })}</p>
                    : null}
                  {rule.coverage.unable.map(({ tool, code, detail }) => (
                    <p className="small muted" key={tool}>
                      {t(`cfa_unable_${code}`, { tool, detail: detail ?? "" })}
                    </p>
                  ))}
                  <OriginLine origin={rule.origin} saveTo={rule.saveTo} />
                </div>
                <div className="stack tight arch-switch">
                  <Switch checked={rule.enabled} label={t("cfa_toggle_aria", { id: rule.id })} disabled={governedReason !== null || busy !== null} pending={busy === rule.id} onChange={(next) => toggle(rule, next)} testId={`toggle-${rule.id}`} />
                  {governedReason ? <span className="small muted">{governedReason}</span> : null}
                </div>
              </div>
            </li>
          ))}
        </ul>
      </section>

      {/* Every key of the file (labels, severities, messages, fan limits...), including those written by hand, each with
          its control and written one at a time; the guided editor above draws the layers and the dependency rules. */}
      {v.exists && v.problems.length === 0 ? (
        <section className="card pad stack" aria-labelledby="cfa-keys-title" data-testid="arch-keys">
          <h2 id="cfa-keys-title">{t("cfa_keys_title")}</h2>
          <p className="small muted">{t("cfa_keys_lead", { file: v.file })}</p>
          <DerivedForm refreshKey={v.revision} source={{ file: v.file }} include={(f) => f.path[0] !== "schemaVersion"} readOnly={governedReason !== null} onWrite={() => setRevision((n) => n + 1)} />
        </section>
      ) : null}

      <section className="card pad stack" aria-labelledby="cfa-unres-title" data-testid="arch-evidence">
        <h2 id="cfa-unres-title">{t("cfa_unresolved_title")}</h2>
        {v.evidence.runId === null ? (
          <p className="small muted">{t("cfa_unresolved_none")}</p>
        ) : (
          <>
            <p className="small muted">{t("cfa_unresolved_run", { run: v.evidence.runId })}</p>
            {v.evidence.coverage.map((c) => (
              <div key={`${c.tool}/${c.instance}`} className="stack tight" data-coverage={c.tool}>
                <p>
                  <strong>{c.tool}</strong> <code>{c.instance}</code>{" "}
                  {c.problem === null
                    ? t("cfa_cov_graph", { status: tOr(`cfa_graph_${c.status}`, c.status), nodes: c.nodes, edges: c.edges, unresolved: c.unresolved })
                    : t(`cfa_cov_problem_${c.problem}`, { detail: c.problemDetail })}
                </p>
                {c.shape === "legacy-flat" ? <p className="small muted">{t("cfa_cov_legacy")}</p> : null}
                {c.reasons.length > 0 ? (
                  <ul className="small">
                    {c.reasons.map((reason, i) => <li key={i}>{reason.message}</li>)}
                  </ul>
                ) : null}
                {c.sample.length > 0 ? (
                  <ul className="small">
                    {c.sample.map((s, i) => (
                      <li key={i}>
                        <code>{s.from}</code> {t("cfa_imports")} <code>{s.specifier}</code>
                        {s.reason ? <span className="muted"> ({s.reason})</span> : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ))}
          </>
        )}
      </section>

      <section className="card pad stack" aria-labelledby="cfa-gen-title">
        <h2 id="cfa-gen-title">{t("cfa_generated_title")}</h2>
        <p className="small muted">{t("cfa_generated_lead")}</p>
        {v.evidence.generated.length === 0 ? <p className="small muted">{t("cfa_generated_none")}</p> : null}
        {v.evidence.generated.map((g) => (
          <details key={`${g.tool}/${g.instance}`}>
            <summary>
              {t("cfa_generated_label", { tool: g.tool, instance: g.instance })} <code className="small">{g.file}</code> <Pill>{t("cfa_read_only")}</Pill>
            </summary>
            <pre className="arch-native" tabIndex={0} aria-label={t("cfa_generated_label", { tool: g.tool, instance: g.instance })}>
              {g.text}
            </pre>
          </details>
        ))}
      </section>
      {editing ? (
        <ArchitectureEditor
          view={v}
          onClose={() => setEditing(false)}
          onReload={() => setRevision((n) => n + 1)}
          onSaved={() => {
            setEditing(false);
            toast(t("cfa_ed_saved", { file: v.file }), "ok");
            setRevision((n) => n + 1);
          }}
        />
      ) : null}
    </div>
  );
}
