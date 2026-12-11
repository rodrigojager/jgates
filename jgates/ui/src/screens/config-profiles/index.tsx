import { QualityMascotStrip } from "../../components/QualityMascotStrip";
import { useState } from "react";
import { api } from "../../api";
import { ErrorNotice, Loading, Updating, useAsync } from "../../components/common";
import { Icon, type IconName } from "../../components/icons";
import { HubCard, HubGrid, PageHeader } from "../../components/page";
import { t } from "../../i18n";
import type { ScreenMeta } from "../../registry";
import { DerivedForm } from "../../forms/derived/DerivedForm";
import { GovernedNotice } from "../../components/GovernedNotice";
import { useGoverned } from "../../components/useGoverned";
import { ConfigDiagnostics, diagnosticsOf } from "./diagnostics";
import { ProfileEditor, type ScrollRequest } from "./editor";
import { CreateDialog, ProfileCards, standardRefOf, type Card, type Starter, type WriteAnswer } from "./profiles";
import { Protect, type CategoryView, type SelectorGroup } from "./protect";
import "./config-profiles.css";

// Regras e configuração: the profiles first, then the index of every configuration screen (they are no longer in the
// menu), then the editor of the profile on screen. Its path is the configuration area's own.
export const screen: ScreenMeta = { id: "config-profiles", path: "/config", area: "config", navLabel: "cfgp_nav", navPath: "/config", order: 40, icon: "settings" };

interface Area {
  id: string;
  icon: IconName;
  href: string;
  title: string;
  text: string;
}

/** The configuration screens by subject; each card opens the screen at its own route (see each screen's `export const screen`). */
const indexGroups = (): Array<{ id: string; title: string; areas: Area[] }> => [
  {
    id: "what",
    title: t("cfgp_hub_group_what"),
    areas: [
      { id: "tools", icon: "tools", href: "#/tools", title: t("cfgp_hub_tools_title"), text: t("cfgp_hub_tools_text") },
      { id: "templates", icon: "plan", href: "#/config/templates", title: t("cfgp_hub_templates_title"), text: t("cfgp_hub_templates_text") },
    ],
  },
  {
    id: "how",
    title: t("cfgp_hub_group_how"),
    areas: [
      { id: "execution", icon: "play", href: "#/config/execution", title: t("cfgp_hub_execution_title"), text: t("cfgp_hub_execution_text") },
      { id: "services", icon: "server", href: "#/config/services", title: t("cfgp_hub_services_title"), text: t("cfgp_hub_services_text") },
      { id: "dependencies", icon: "package", href: "#/config/dependencies", title: t("cfgp_hub_dependencies_title"), text: t("cfgp_hub_dependencies_text") },
      { id: "image", icon: "terminal", href: "#/config/image", title: t("cfgp_hub_image_title"), text: t("cfgp_hub_image_text") },
      { id: "semantic", icon: "spark", href: "#/semantic/config", title: t("cfgp_hub_semantic_title"), text: t("cfgp_hub_semantic_text") },
    ],
  },
  {
    id: "rules",
    title: t("cfgp_hub_group_rules"),
    areas: [
      { id: "architecture", icon: "layers", href: "#/config/architecture", title: t("cfgp_hub_architecture_title"), text: t("cfgp_hub_architecture_text") },
      { id: "pii", icon: "lock", href: "#/tools/builtin-pii", title: t("cfgp_hub_pii_title"), text: t("cfgp_hub_pii_text") },
      { id: "policy", icon: "shield", href: "#/policy", title: t("cfgp_hub_policy_title"), text: t("cfgp_hub_policy_text") },
    ],
  },
  {
    id: "advanced",
    title: t("cfgp_hub_group_advanced"),
    // The YAML screen always opens on a file (a bare address is never linked): the project's own, with the list beside it.
    areas: [
      { id: "yaml", icon: "doc", href: "#/config/yaml?file=jgates.yml", title: t("cfgp_hub_yaml_title"), text: t("cfgp_hub_yaml_text") },
      // The guided form of any configuration file or tool (screen config-form), the controls the YAML screen lacks.
      { id: "form", icon: "settings", href: "#/config/form", title: t("cfgp_hub_form_title"), text: t("cfgp_hub_form_text") },
    ],
  },
];

/** Every configuration screen, one click away: the menu lists only this screen. */
function ConfigIndex() {
  return (
    <div className="cfgp-index" role="region" aria-label={t("cfgp_index_label")} data-testid="config-index">
      {indexGroups().map((group) => (
        <HubGrid key={group.id} title={group.title} testId={`config-index-${group.id}`}>
          {group.areas.map((area) => (
            <HubCard key={area.id} icon={area.icon} title={area.title} text={area.text} href={area.href} testId={`config-hub-${area.id}`} />
          ))}
        </HubGrid>
      ))}
    </div>
  );
}

const nameOfView = (cards: Card[], ref: string): string => {
  const card = cards.find((c) => c.ref === ref);
  return card ? (card.label ?? card.id) : ref.replace(/^builtin:/, "");
};

export default function ConfigProfilesScreen() {
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [scrollRequest, setScrollRequest] = useState<ScrollRequest | null>(null);
  const refresh = () => setRevision((n) => n + 1);
  // Writes made outside the editor form (the tree, the cards): the form reads its file again so its revision is the current one.
  const [writes, setWrites] = useState(0);
  // A project governed by a CI policy: every write of the profiles is refused by the server, so nothing here offers one.
  const governed = useGoverned("cfgp_governed_notice");

  const list = useAsync(() => api("GET", "/api/profiles"), `profiles:${revision}`);
  const query = selected ? `?profile=${encodeURIComponent(selected)}` : "";
  const view = useAsync(() => api("GET", `/api/config/profile${query}`), `view:${selected ?? "-"}:${revision}`);
  // What the plan says about each capability here and the mascots: asked next to the view, never holding the screen.
  const availability = useAsync(() => api("GET", `/api/config/profile/plan${query}`), `plan:${selected ?? "-"}:${revision}`);
  const planPart = (availability.data as any) ?? null;
  // A write of a form (the profile editor, the project defaults: parent, intensity, scope, selection...) changes what the
  // plan says, but not the plan's request key: the list, the view and the plan are all asked again, so the availability
  // and the mascots never stay on the plan of before the save or the undo.
  const reloadAfterForm = () => {
    list.reload();
    view.reload();
    availability.reload();
  };

  // A write answers with the updated list and view (ADR-0010): they go in place of the requests; only the plan part is asked.
  const applyAnswer = (answer: WriteAnswer | null, next?: string | null) => {
    setWrites((n) => n + 1);
    const target = next === undefined ? selected : next;
    if (answer?.profiles && answer.view) {
      list.prime(answer.profiles as any, `profiles:${revision}`);
      view.prime(answer.view as any, `view:${target ?? "-"}:${revision}`);
      // A new profile on screen changes the plan key, which asks by itself; the same one is asked again by hand.
      if (target === selected) availability.reload();
      setSelected(target);
    } else {
      setSelected(target);
      refresh();
    }
  };
  // A write of the profile on screen (selection, policy): its answer carries the view; the cards read their changes again.
  const applyView = (answer: { view?: unknown } | null) => {
    setWrites((n) => n + 1);
    if (answer?.view) {
      view.prime(answer.view as any);
      list.reload();
      availability.reload();
    } else refresh();
  };

  // An invalid key in a configuration file: the screen stays, with the diagnostics (file, key, line) and the way to the YAML editor.
  const diagnostics = diagnosticsOf(list.error) ?? diagnosticsOf(view.error);
  if (diagnostics) {
    return (
      <div className="stack">
        <PageHeader icon="settings" title={t("cfgp_title")} purpose={t("cfgp_lead")} />
        <ConfigDiagnostics
          diagnostics={diagnostics}
          onRetry={() => {
            list.reload();
            view.reload();
          }}
        />
        {/* The other configuration screens stay reachable while the profile cannot be resolved. */}
        <ConfigIndex />
        <div className="notice ok">
          <Icon name="info" />
          <p className="small">{t("cfgp_files_note")}</p>
        </div>
      </div>
    );
  }
  if (list.error) return <ErrorNotice error={list.error} onRetry={list.reload} />;
  if (view.error) return <ErrorNotice error={view.error} onRetry={view.reload} />;
  if (!list.data || !view.data) return <Loading />;

  const cards = (list.data as any).profiles as Card[];
  const starters = (list.data as any).starters as Starter[];
  const v = view.data as any;
  const current = v.profile.ref as string;

  return (
    <div className="stack" aria-busy={list.reloading || view.reloading}>
      <PageHeader
        icon="settings"
        title={t("cfgp_title")}
        purpose={t("cfgp_lead")}
        actions={
          <button type="button" className="btn" disabled={governed.governed} onClick={() => setCreating(true)}>
            <Icon name="plus" />
            {t("cfgp_create_button")}
          </button>
        }
      />
      <Updating active={list.reloading || view.reloading} />
      <GovernedNotice reason={governed.reason} />

      {/* A key written by hand that the schema refuses: the profile is still shown as the files hold it. */}
      {((v.diagnostics ?? []) as any[]).length > 0 ? (
        <ConfigDiagnostics
          readable
          diagnostics={v.diagnostics}
          onRetry={() => {
            list.reload();
            view.reload();
          }}
        />
      ) : null}

      {(v.selectionErrors as any[]).length > 0 ? (
        <div className="notice warn" role="alert">
          <Icon name="alert" />
          <div>
            <strong>{t("cfgp_selection_errors")}</strong>
            <ul>
              {(v.selectionErrors as any[]).map((e, i) => (
                <li key={i}>
                  {e.message}
                  {e.fix ? <span className="small muted"> {e.fix}</span> : null}
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}

      <ProfileCards cards={cards} starters={starters} selected={current} followsDefault={selected === null} locked={governed.governed} onSelect={(ref) => { setSelected(ref); setScrollRequest((r) => ({ ref, n: (r?.n ?? 0) + 1 })); }} onChanged={applyAnswer} />

      {creating ? (
        <CreateDialog
          cards={cards}
          starters={starters}
          from={standardRefOf(cards)}
          onClose={() => setCreating(false)}
          onCreated={(id, answer) => {
            setCreating(false);
            applyAnswer(answer, id);
          }}
        />
      ) : null}

      <QualityMascotStrip variant="compact" snapshot={planPart?.profile === current ? planPart.mascots : null} loading={availability.loading} />

      <ConfigIndex />

      <ProfileEditor
        profile={current}
        id={v.profile.id as string}
        name={nameOfView(cards, current)}
        file={v.profile.file as string}
        writes={writes}
        editable={v.profile.editable === true && !governed.governed}
        lockedReason={v.profile.editable === true ? governed.reason : null}
        request={scrollRequest}
        onHandled={() => setScrollRequest(null)}
        onChanged={reloadAfterForm}
      />
      <Protect
        categories={v.categories as CategoryView[]}
        selectors={(v.selectors ?? []) as SelectorGroup[]}
        universe={v.universe as { components: string[]; tools: string[] }}
        plan={planPart?.profile === current ? (planPart.plan ?? null) : null}
        profile={current}
        editable={v.profile.editable === true && !governed.governed}
        lockedReason={governed.reason}
        onChanged={applyView}
      />
      {/* The project's own defaults in jgates.yml (scope, paths, gates... of a validation that names nothing) and the
          configuration files it extends: every key with its control, written one at a time. The default profile is the
          cards' "Marcar como padrão". */}
      <section className="card pad stack" aria-labelledby="cfgp-defaults-title" data-testid="project-defaults">
        <h2 id="cfgp-defaults-title">{t("cfgp_defaults_title")}</h2>
        <p className="small muted">{t("cfgp_defaults_lead")}</p>
        <DerivedForm
          key={`defaults:${writes}`}
          source={{ file: "jgates.yml" }}
          include={(f) => (f.path[0] === "selection" && f.path[1] !== "profile") || f.path[0] === "extends"}
          onWrite={reloadAfterForm}
        />
      </section>

      <div className="notice ok" data-testid="policy-pointer">
        <Icon name="lock" />
        <p className="small">
          {t("cfgp_policy_moved")} <a href="#/policy">{t("cfgp_policy_moved_link")}</a>
        </p>
      </div>

      <div className="notice ok">
        <Icon name="info" />
        <p className="small">{t("cfgp_files_note")}</p>
      </div>
    </div>
  );
}
