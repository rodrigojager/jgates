import { useState } from "react";
import { api } from "../../api";
import { Dialog, ErrorNotice, Pill, Spinner, useAsync } from "../../components/common";
import { Icon } from "../../components/icons";
import { IconButton } from "../../components/page";
import { loadForm } from "../../forms/derived/api";
import { useToast } from "../../components/Toast";
import { t, tOr } from "../../i18n";
import { ComponentFields } from "./component-fields";
import { DeclareDialog, type Vocabulary } from "./declare-dialog";
import { lockedControl } from "./lock";

export interface Classification {
  id: string;
  componentRoot: string;
  language: string | null;
  framework: string | null;
  packageManager: string | null;
  kind: string | null;
  detectedBy: string;
  detectorVersion: string;
  evidencePaths: string[];
  reasonCode: string;
  classificationStatus: "explicit" | "detected" | "ambiguous" | "unsupported" | "ignored";
  approvable: boolean;
}

export interface Declared {
  id: string;
  path: string;
  language?: string;
  framework?: string;
  /** Not edited by the dialog; still accepted in the file and kept when a correction is saved. */
  kind?: string;
  enabled?: boolean;
  include?: string[];
  exclude?: string[];
}

const TONE: Record<string, "green" | "gold" | "red" | "blue"> = { explicit: "blue", detected: "green", ambiguous: "gold", unsupported: "red", ignored: "gold" };

export const reasonText = (code: string): string => tOr(`ws_reason_${code}`, code);

function StatusBadge({ status }: { status: string }) {
  return (
    <Pill tone={TONE[status] ?? "blue"}>
      <span data-testid="status-badge">{t(`ws_status_${status}`)}</span>
    </Pill>
  );
}

function WhyDialog({ item, templates, onClose }: { item: Classification; templates: string[]; onClose: () => void }) {
  return (
    <Dialog title={t("ws_why_title", { name: item.id })} onClose={onClose}>
      <div className="stack" data-testid="why-dialog">
        <dl className="kv">
          <dt>{t("ws_why_status")}</dt>
          <dd>
            <StatusBadge status={item.classificationStatus} />
          </dd>
          <dt>{t("ws_why_reason")}</dt>
          <dd>
            <span data-testid="why-reason">{reasonText(item.reasonCode)}</span>
          </dd>
          <dt>{t("ws_why_detector")}</dt>
          <dd>
            <code>{item.detectedBy}</code> <code>{item.detectorVersion}</code>
          </dd>
          <dt>{t("ws_why_template")}</dt>
          <dd>{templates.length > 0 ? templates.map((x) => <code key={x}>{x} </code>) : t("ws_why_no_template")}</dd>
        </dl>
        <div>
          <strong>{t("ws_why_files")}</strong>
          <ul data-testid="why-evidence">
            {item.evidencePaths.map((p) => (
              <li key={p}>
                <code>{p}</code>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </Dialog>
  );
}

function Tree({ items, configFile }: { items: Classification[]; configFile: string | null }) {
  const roots = [...new Set(items.filter((c) => ["explicit", "detected", "ambiguous"].includes(c.classificationStatus)).map((c) => c.componentRoot))].sort();
  return (
    <section className="stack" aria-labelledby="ws-tree-title">
      <h2 id="ws-tree-title">{t("ws_tree_title")}</h2>
      <ul className="ws-tree" data-testid="ws-tree">
        <li>
          <Icon name="folder" /> <code>./</code> <span className="muted">{t("ws_tree_root")}</span>
          <ul>
            {configFile ? (
              <li>
                <Icon name="file" /> <code>{configFile}</code> <span className="muted">{t("ws_tree_config")}</span>
              </li>
            ) : null}
            <li>
              <Icon name="folder" /> <code>.jgates/</code> <span className="muted">{t("ws_tree_dir")}</span>
            </li>
            {roots
              .filter((r) => r !== ".")
              .map((r) => (
                <li key={r}>
                  <Icon name="folder" /> <code>{r}/</code>
                </li>
              ))}
          </ul>
        </li>
      </ul>
      <p className="small">{t("ws_tree_note")}</p>
    </section>
  );
}

export function ComponentsTab({
  classifications,
  templates,
  settings,
  configFile,
  locked,
  onChanged,
}: {
  classifications: Classification[];
  templates: Record<string, string[]>;
  settings: { revision: string | null; components: Declared[] };
  configFile: string | null;
  /** The governed mode: declaring, correcting and removing write .jgates/workspace.yml, which the server refuses. */
  locked: boolean;
  onChanged: () => void;
}) {
  const toast = useToast();
  // Each button that ends in a write of the file: disabled, and described by the notice at the top of the screen. The
  // "more fields" of a declared component are a derived form, which locks itself and gives the policy as the reason.
  const lock = lockedControl(locked);
  const [why, setWhy] = useState<Classification | null>(null);
  const [declare, setDeclare] = useState<{ title: string; initial: Declared } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const components = classifications.filter((c) => ["explicit", "detected", "ambiguous"].includes(c.classificationStatus));
  // Readable names of languages and frameworks (the ids stay in the files), and the templates jgates.yml really uses.
  const vocabulary = useAsync(() => api("GET", "/api/workspace/vocabulary") as Promise<Vocabulary>, "ws-vocabulary");
  const templateRows = useAsync(() => api("GET", "/api/config/templates") as Promise<{ templates: Array<{ id: string; source: string; declared: boolean; enabled: boolean }> }>, `ws-templates-${classifications.length}-${settings.revision ?? ""}`);
  // The workspace.yml as a derived form: the keys of a declared component the dialog does not edit. It is read again
  // whenever the file changes (its revision is part of the key).
  const form = useAsync(() => loadForm({ file: ".jgates/workspace.yml" }), `ws-form:${settings.revision ?? ""}`);
  const inUse = templateRows.data ? new Set(templateRows.data.templates.filter((r) => r.declared && r.enabled).map((r) => r.source.replace(/^builtin:/, ""))) : null;
  const languageOf = (id: string | null) => (id ? (vocabulary.data?.languages.find((l) => l.id === id) ?? null) : null);
  const languageName = (id: string | null) => {
    const l = languageOf(id);
    if (!id) return t("ws_card_none");
    if (!l) return id;
    return l.supported ? l.label : t("ws_language_unsupported_option", { name: l.label });
  };
  const frameworkName = (lang: string | null, id: string | null) => {
    if (!id) return t("ws_card_none");
    const all = vocabulary.data?.languages.flatMap((l) => (l.id === lang ? l.frameworks : [])) ?? [];
    return (all.find((f) => f.id === id) ?? vocabulary.data?.languages.flatMap((l) => l.frameworks).find((f) => f.id === id))?.label ?? id;
  };
  const ignored =classifications.filter((c) => c.classificationStatus === "ignored" || c.classificationStatus === "unsupported");

  const remove = async (c: Classification) => {
    setError(null);
    setRemoving(c.id);
    try {
      await api("PUT", "/api/workspace/settings", { expectedRevision: settings.revision, components: settings.components.filter((d) => d.id !== c.id) });
      toast(t("ws_saved_toast"), "ok");
      onChanged();
    } catch (e) {
      setError(e);
    } finally {
      setRemoving(null);
    }
  };

  const fromCard = (c: Classification): Declared => ({
    id: c.classificationStatus === "explicit" ? c.id : c.id.replace(/[^a-z0-9._-]/g, "-"),
    path: c.componentRoot,
    ...(c.language ? { language: c.language } : {}),
    ...(c.framework ? { framework: c.framework } : {}),
    ...(c.kind ? { kind: c.kind } : {}),
  });

  return (
    <div className="stack">
      <div className="between">
        <h2>{t("ws_components_title")}</h2>
        <button type="button" className="btn" onClick={() => setDeclare({ title: t("ws_declare_title"), initial: { id: "", path: "" } })} {...lock}>
          <Icon name="plus" />
          {t("ws_new_component")}
        </button>
      </div>
      {error ? <ErrorNotice error={error} /> : null}
      {components.length === 0 ? <p>{t("ws_components_empty")}</p> : null}
      <div className="ws-cards">
        {components.map((c) => {
          const matching = templates[c.id] ?? [];
          // Until the templates of jgates.yml are known, the matching ones are shown as before.
          const used = inUse ? matching.filter((x) => inUse.has(x)) : matching;
          const available = inUse ? matching.filter((x) => !inUse.has(x)) : [];
          const language = languageOf(c.language);
          const unsupported = language?.supported === false;
          return (
            <article key={`${c.id}:${c.componentRoot}:${c.detectedBy}`} className="card ws-card" data-component={c.id} data-status={c.classificationStatus}>
              <div className="between">
                <h3>{c.id}</h3>
                <StatusBadge status={c.classificationStatus} />
              </div>
              <dl>
                <dt>{t("ws_card_path")}</dt>
                <dd>
                  <code>{c.componentRoot}</code>
                </dd>
                <dt>{t("ws_card_language")}</dt>
                <dd data-testid="card-language">{languageName(c.language)}</dd>
                <dt>{t("ws_card_framework")}</dt>
                <dd data-testid="card-framework">{frameworkName(c.language, c.framework)}</dd>
                <dt>{t("ws_card_template")}</dt>
                <dd>{used.length > 0 ? used.map((x) => <code key={x}>{x} </code>) : t("ws_card_template_none")}</dd>
              </dl>
              {unsupported ? (
                <p className="small muted" data-testid="card-unsupported">
                  {t(language?.packRules ? "ws_card_unsupported_pack" : "ws_card_unsupported", { name: language?.label ?? c.language ?? "" })}
                </p>
              ) : null}
              {available.length > 0 ? (
                <p className="small muted" data-testid="card-templates-available">
                  {t("ws_card_template_available", { templates: available.join(", ") })} <a href="#/config/templates">{t("ws_card_template_manage")}</a>
                </p>
              ) : null}
              {c.classificationStatus === "explicit" && form.data?.available && settings.components.some((d) => d.id === c.id) ? (
                <ComponentFields id={c.id} index={settings.components.findIndex((d) => d.id === c.id)} form={form.data} reload={form.reload} onWrite={onChanged} />
              ) : null}
              <div className="row ws-card-actions">
                {c.classificationStatus === "explicit" ? (
                  <>
                    <button type="button" className="btn" onClick={() => setDeclare({ title: t("ws_correct_title", { name: c.id }), initial: { ...fromCard(c), ...(settings.components.find((d) => d.id === c.id) ?? {}) } })} {...lock}>
                      <Icon name="edit" />
                      {t("ws_correct")}
                    </button>
                    <button type="button" className="btn" disabled={removing !== null} onClick={() => remove(c)} {...(removing === c.id ? { "aria-busy": true } : {})} {...lock}>
                      {removing === c.id ? <Spinner /> : <Icon name="trash" />}
                      {t("ws_remove_declared")}
                    </button>
                  </>
                ) : (
                  <button type="button" className="btn" onClick={() => setDeclare({ title: c.classificationStatus === "ambiguous" ? t("ws_correct_title", { name: c.id }) : t("ws_declare_title"), initial: fromCard(c) })} {...lock}>
                    <Icon name={c.classificationStatus === "ambiguous" ? "edit" : "plus"} />
                    {c.classificationStatus === "ambiguous" ? t("ws_correct") : t("ws_declare")}
                  </button>
                )}
                {/* A rare look behind the detection: an icon with its tooltip, after the card's actions. */}
                <IconButton icon="info" label={t("ws_why")} onClick={() => setWhy(c)} testId="ws-why" />
              </div>
            </article>
          );
        })}
      </div>

      {ignored.length > 0 ? (
        <details>
          <summary>{t("ws_ignored_title", { count: ignored.length })}</summary>
          <ul>
            {ignored.map((c, i) => (
              <li key={`${c.componentRoot}:${i}`}>
                <code>{c.componentRoot}</code> {c.language ? `(${c.language}) ` : ""}
                <span className="muted">{reasonText(c.reasonCode)}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      <Tree items={classifications} configFile={configFile} />

      {why ? <WhyDialog item={why} templates={inUse ? (templates[why.id] ?? []).filter((x) => inUse.has(x)) : (templates[why.id] ?? [])} onClose={() => setWhy(null)} /> : null}
      {declare ? (
        <DeclareDialog title={declare.title} initial={declare.initial} declared={settings.components} revision={settings.revision} onClose={() => setDeclare(null)} onSaved={onChanged} />
      ) : null}
    </div>
  );
}
