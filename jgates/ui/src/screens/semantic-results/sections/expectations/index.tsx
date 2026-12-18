// What the repository expects of the change (Atlas): the repository summary of a Contributor review, each expectation
// with its kind (an icon and a word), its source (path, line, key), the changed paths it applies to and what enforces
// it, then the conflicts, the rule files the change edits (base and proposed lines, the base governs), the unsafe
// instructions left out (file, line and kind, never their text) and the sources that were not fully read. The same view
// is shown in the review setup's preview, before the run. Every text came from the repository: inert, wrapping text.
import { MascotStatus, type MascotTone } from "../../../../components/MascotStatus";
import type { IconName } from "../../../../components/icons";
import { t, tOr } from "../../../../i18n";
import type { Expectation, RepositorySummary } from "../../../../../../src/core/semantic-contributor/repository-summary";
import type { ExpectationsData, ExpectationsRow } from "../../../../../../src/core/semantic-evidence/sections/expectations";
import type { ReviewEvidence } from "../../../../../../src/core/semantic-evidence/types";
import type { EvidenceSectionView } from "../../EvidenceSections";

const KIND_LOOK: Record<Expectation["kind"], { tone: MascotTone; icon: IconName }> = {
  "maintainer-guidance": { tone: "neutral", icon: "doc" },
  "executable-configuration": { tone: "neutral", icon: "settings" },
  "observed-convention": { tone: "dim", icon: "eye" },
  inference: { tone: "alert", icon: "help" },
};

const STATE_LOOK: Record<RepositorySummary["sources"][number]["state"], { tone: MascotTone; icon: IconName }> = {
  read: { tone: "neutral", icon: "check" },
  missing: { tone: "alert", icon: "help" },
  unreadable: { tone: "alert", icon: "lock" },
  truncated: { tone: "alert", icon: "alert" },
};

const keyOf = (prefix: string, value: string): string => `semev_expectations_${prefix}_${value.replace(/-/g, "_")}`;
const where = (source: Expectation["source"]): string => `${source.path}${source.line !== null ? `:${source.line}` : ""}${source.key ? ` · ${source.key}` : ""}`;
const wrap = { overflowWrap: "anywhere" as const, minWidth: 0 };
const block = { whiteSpace: "pre-wrap" as const, overflowX: "auto" as const, maxHeight: 240, margin: 0, ...wrap };

function KindLabel({ kind }: { kind: Expectation["kind"] }) {
  const look = KIND_LOOK[kind] ?? KIND_LOOK["maintainer-guidance"];
  return <MascotStatus status={kind} tone={look.tone} icon={look.icon} label={t(keyOf("kind", kind))} testId="semev-expectations-kind" />;
}

function ExpectationItem({ e, citedBy }: { e: Expectation; citedBy: string[] }) {
  return (
    <li className="stack" style={{ gap: 2, ...wrap }} data-expectation={e.id} data-kind={e.kind}>
      <div className="row wrap" style={{ gap: 6 }}>
        <KindLabel kind={e.kind} />
        <span style={wrap}>{e.text}</span>
      </div>
      <span className="small muted" style={wrap} data-testid="semev-expectations-source">
        {t("semev_expectations_from", { where: where(e.source), id: e.id })}
      </span>
      <span className="small muted" style={wrap}>
        {t("semev_expectations_applies", { count: e.appliesTo.length, paths: e.appliesTo.slice(0, 5).join(", ") })}
        {" · "}
        {e.enforcedBy ? t("semev_expectations_enforced_by", { what: e.enforcedBy }) : t("semev_expectations_not_enforced")}
      </span>
      {citedBy.length > 0 ? <span className="small muted" style={wrap}>{t("semev_expectations_cited", { refs: citedBy.join(", ") })}</span> : null}
    </li>
  );
}

/** The repository summary: in the result's Atlas section and in the preview before a Contributor review starts. */
export function RepositorySummaryView({ summary, citedBy = {}, headingLevel = 4 }: { summary: RepositorySummary; citedBy?: Record<string, string[]>; headingLevel?: 3 | 4 }) {
  const H = headingLevel === 3 ? "h3" : "h4";
  const omitted = summary.omitted;
  const notRead = summary.sources.filter((s) => s.state !== "read");
  return (
    <div className="stack" style={{ gap: 10, ...wrap }} data-testid="semev-expectations" data-count={summary.expectations.length}>
      <p className="small">{t("semev_expectations_base_governs")}</p>
      {summary.expectations.length === 0 ? (
        <p data-testid="semev-expectations-none">
          {t("semev_expectations_none")} {t("semev_expectations_none_next")}
        </p>
      ) : (
        <ul className="stack" style={{ listStyle: "none", margin: 0, padding: 0, gap: 8 }} data-testid="semev-expectations-list">
          {summary.expectations.map((e) => (
            <ExpectationItem key={e.id} e={e} citedBy={citedBy[e.id] ?? []} />
          ))}
        </ul>
      )}
      {summary.conflicts.length > 0 ? (
        <div className="stack" style={{ gap: 4 }} data-testid="semev-expectations-conflicts" data-count={summary.conflicts.length}>
          <H style={{ margin: 0 }}>{t("semev_expectations_conflicts_title", { count: summary.conflicts.length })}</H>
          <p className="small muted">{t("semev_expectations_conflicts_hint")}</p>
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {summary.conflicts.map((c, i) => (
              <li key={`${c.about}:${i}`} data-about={c.about} style={wrap}>
                <MascotStatus status="conflict" tone="alert" icon="compare" label={tOr(keyOf("about", c.about), c.about)} />{" "}
                {t("semev_expectations_between", { ids: c.between.join(", ") })}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {summary.selfChanges.length > 0 ? (
        <div className="stack" style={{ gap: 6 }} data-testid="semev-expectations-self-changes" data-count={summary.selfChanges.length}>
          <H style={{ margin: 0 }}>{t("semev_expectations_self_title", { count: summary.selfChanges.length })}</H>
          <p className="small muted">{t("semev_expectations_self_hint")}</p>
          {summary.selfChanges.map((c) => (
            <div key={c.path} className="stack" style={{ gap: 4, ...wrap }} data-path={c.path}>
              <code style={wrap}>{c.path}</code>
              <span className="small">{t("semev_expectations_self_base")}</span>
              <pre className="small" style={block}>{c.base || t("semev_expectations_self_empty")}</pre>
              <span className="small">{t("semev_expectations_self_proposed")}</span>
              <pre className="small" style={block}>{c.proposed || t("semev_expectations_self_empty")}</pre>
            </div>
          ))}
        </div>
      ) : null}
      {summary.ignored.length > 0 ? (
        <div className="stack" style={{ gap: 4 }} data-testid="semev-expectations-ignored" data-count={summary.ignored.length}>
          <H style={{ margin: 0 }}>{t("semev_expectations_ignored_title", { count: summary.ignored.length })}</H>
          <p className="small muted">{t("semev_expectations_ignored_hint")}</p>
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {summary.ignored.map((i) => (
              <li key={`${i.path}:${i.line}:${i.kind}`} data-kind={i.kind} style={wrap}>
                <MascotStatus status="ignored" tone="alert" icon="shield" label={tOr(keyOf("ignored", i.kind), i.kind)} /> <code>{`${i.path}:${i.line}`}</code>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {notRead.length + omitted.length > 0 ? (
        <div className="stack" style={{ gap: 4 }} data-testid="semev-expectations-sources">
          <H style={{ margin: 0 }}>{t("semev_expectations_sources_title", { count: notRead.length + omitted.length })}</H>
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {notRead.map((s) => {
              const look = STATE_LOOK[s.state] ?? STATE_LOOK.missing;
              return (
                <li key={`s:${s.path}`} data-state={s.state} style={wrap}>
                  <MascotStatus status={s.state} tone={look.tone} icon={look.icon} label={t(keyOf("state", s.state))} /> <code>{s.path}</code>
                </li>
              );
            })}
            {omitted.map((o) => (
              <li key={`o:${o.path}`} data-state="omitted" style={wrap}>
                <MascotStatus status="omitted" tone="alert" icon="layers" label={t(`semev_expectations_omitted_${o.reason}`)} /> <code>{o.path}</code>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <p className="small muted" data-testid="semev-expectations-read-from">
        {t("semev_expectations_read_from", { sources: summary.sources.length, base: summary.base ? summary.base.slice(0, 12) : "-" })}
      </p>
    </div>
  );
}

function Section({ data }: { data: unknown; evidence: ReviewEvidence }) {
  const d = data as ExpectationsData;
  return <RepositorySummaryView summary={d.summary} citedBy={d.citedBy} />;
}

function Finding({ value }: { value: unknown }) {
  const cited = (value as ExpectationsRow) ?? [];
  if (cited.length === 0) return null;
  return (
    <div className="stack" style={{ gap: 4, ...wrap }} data-testid="semev-expectations-finding" data-count={cited.length}>
      <span className="muted">{t("semev_expectations_finding")}</span>
      <ul className="stack" style={{ listStyle: "none", margin: 0, padding: 0, gap: 4 }}>
        {cited.map((e) => (
          <li key={e.id} className="row wrap" style={{ gap: 6, ...wrap }} data-expectation={e.id}>
            <KindLabel kind={e.kind} />
            <span style={wrap}>{e.text}</span>
            <span className="small muted" style={wrap}>{where(e.source)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const view: EvidenceSectionView = { id: "expectations", Section, Finding };
export default view;
