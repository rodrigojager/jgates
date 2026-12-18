// The attribution of each finding (Verdict): what the change did to it, apart from its severity, with the location facts
// it was checked against always beside it, then the Quality comparison of an attached Quality run read the same way.
// Every attribution and every basis has an icon and a word; none uses the passed tone (an inherited or a moved finding
// is not a fixed one). Serious inherited findings are kept apart, at the top. A measured worsening is advisory and says
// so. Titles, paths, preconditions and tool messages are inert text that wraps.
import { MascotStatus, type MascotTone } from "../../../../components/MascotStatus";
import type { IconName } from "../../../../components/icons";
import { t } from "../../../../i18n";
import { ATTRIBUTIONS, adverseDelta, type Attribution, type AttributionBasis, type LocationFacts } from "../../../../../../src/core/semantic-contributor/attribution";
import {
  attributionBasisKey,
  attributionFactKey,
  attributionKey,
  attributionMissingKey,
  splitCode,
  type AttributionData,
  type AttributionFinding,
  type AttributionQuality,
  type AttributionRow,
} from "../../../../../../src/core/semantic-evidence/sections/attribution";
import type { ReviewEvidence } from "../../../../../../src/core/semantic-evidence/types";
import type { EvidenceSectionView } from "../../EvidenceSections";

const WRAP = { overflowWrap: "anywhere" as const, whiteSpace: "pre-wrap" as const };
const LIST = { listStyle: "none", margin: 0, padding: 0 } as const;

const LOOK: Record<Attribution, { tone: MascotTone; icon: IconName }> = {
  introduced: { tone: "failed", icon: "alert" },
  worsened: { tone: "failed", icon: "layers" },
  "newly-reachable": { tone: "alert", icon: "branch" },
  inherited: { tone: "neutral", icon: "history" },
  moved: { tone: "neutral", icon: "file" },
  indeterminate: { tone: "alert", icon: "help" },
  preference: { tone: "neutral", icon: "info" },
};
const BASIS_ICON: Record<AttributionBasis, IconName> = { demonstrated: "eye", inferred: "search" };

/** A coded fact or missing piece worded; a claim or a contradiction names its attribution by the catalog. */
function coded(value: string, key: (code: string) => string): string {
  const { code, detail } = splitCode(value);
  const named = (code === "claim" || code === "contradiction") && (ATTRIBUTIONS as readonly string[]).includes(detail);
  return t(key(code), { detail: named ? t(attributionKey(detail as Attribution)) : detail });
}

function Labels({ attribution, basis }: { attribution: Attribution; basis: AttributionBasis }) {
  const look = LOOK[attribution] ?? LOOK.indeterminate;
  return (
    <span className="row wrap" style={{ gap: 6 }}>
      <MascotStatus status={attribution} tone={look.tone} icon={look.icon} label={t(attributionKey(attribution))} testId="semev-attribution-label" />
      <MascotStatus status={basis} tone="neutral" icon={BASIS_ICON[basis]} label={t(attributionBasisKey(basis))} testId="semev-attribution-basis" />
    </span>
  );
}

/** The location facts, always beside the attribution. */
function Location({ location }: { location: LocationFacts | null }) {
  if (location === null) return <p className="small muted" data-testid="semev-attribution-location" data-known="false">{t("semev_attribution_location_unknown")}</p>;
  const yes = (b: boolean): string => t(b ? "semev_attribution_yes" : "semev_attribution_no");
  return (
    <dl className="row wrap small" style={{ gap: 8, margin: 0, minWidth: 0 }} data-testid="semev-attribution-location" data-known="true">
      <div className="row" style={{ gap: 4 }}>
        <dt className="muted">{t("semev_attribution_where_lines")}</dt>
        <dd style={{ margin: 0 }} data-fact="inChangedLines">{yes(location.inChangedLines)}</dd>
      </div>
      <div className="row" style={{ gap: 4 }}>
        <dt className="muted">{t("semev_attribution_where_file")}</dt>
        <dd style={{ margin: 0 }} data-fact="fileChanged">{yes(location.fileChanged)}</dd>
      </div>
      <div className="row" style={{ gap: 4 }}>
        <dt className="muted">{t("semev_attribution_where_renamed")}</dt>
        <dd style={{ margin: 0 }} data-fact="fileRenamed">{yes(location.fileRenamed)}</dd>
      </div>
      <div className="row" style={{ gap: 4, minWidth: 0 }}>
        <dt className="muted">{t("semev_attribution_where_callers")}</dt>
        <dd style={{ margin: 0, ...WRAP }} data-fact="callersChanged">
          {location.callersChanged.length > 0 ? location.callersChanged.join(", ") : t("semev_attribution_none")}
        </dd>
      </div>
    </dl>
  );
}

function Missing({ missing }: { missing: string | null }) {
  if (!missing) return null;
  return (
    <p className="small" style={{ margin: 0, ...WRAP }} data-testid="semev-attribution-missing">
      {t("semev_attribution_missing", { what: coded(missing, attributionMissingKey) })}
    </p>
  );
}

function FindingEntry({ f }: { f: AttributionFinding }) {
  return (
    <li className="stack" style={{ gap: 4, minWidth: 0 }} data-testid="semev-attribution-entry" data-ref={f.ref} data-attribution={f.attribution} data-basis={f.basis}>
      <span style={WRAP}>{f.title || t("semev_attribution_untitled")}</span>
      <span className="small muted" style={WRAP}>
        {t("semev_attribution_at", { path: f.path || "-", line: f.line ?? "-", ref: f.ref })}
      </span>
      <Labels attribution={f.attribution} basis={f.basis} />
      {f.duplicateOf ? <p className="small muted" style={{ margin: 0 }}>{t("semev_attribution_duplicate", { ref: f.duplicateOf })}</p> : null}
      <Location location={f.location} />
      <Missing missing={f.missing} />
      {f.facts.length > 0 ? (
        <details>
          <summary className="small">{t("semev_attribution_facts_title", { count: f.facts.length })}</summary>
          <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>
            {f.facts.map((fact) => (
              <li key={fact} style={WRAP}>{coded(fact, attributionFactKey)}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </li>
  );
}

function Quality({ q }: { q: AttributionQuality }) {
  return (
    <div className="stack" style={{ gap: 6, minWidth: 0 }} data-testid="semev-attribution-quality" data-run={q.runId}>
      <h4 style={{ margin: 0 }}>{t("semev_attribution_quality_title")}</h4>
      <p className="small muted" style={{ margin: 0 }}>{t("semev_attribution_quality", { runId: q.runId })}</p>
      <ul className="stack" style={{ ...LIST, gap: 6 }}>
        {q.entries.map((e) => (
          <li key={`${e.stageId}/${e.findingId}`} className="stack" style={{ gap: 4, minWidth: 0 }} data-testid="semev-attribution-quality-entry" data-attribution={e.attribution}>
            <span style={WRAP}>{e.message || e.ruleId || e.stageId}</span>
            <span className="small muted" style={WRAP}>{e.stageId}</span>
            <Labels attribution={e.attribution} basis={e.basis} />
            {e.values ? (
              <p className="small" style={{ margin: 0 }} data-testid="semev-attribution-values" data-delta={adverseDelta(e.values)}>
                {t("semev_attribution_values", { base: e.values.base, head: e.values.head, threshold: e.values.threshold, unit: e.values.unit, delta: adverseDelta(e.values) })}
              </p>
            ) : null}
            <Missing missing={e.missing} />
          </li>
        ))}
      </ul>
      {q.entries.some((e) => e.attribution === "worsened") ? <p className="small" data-testid="semev-attribution-advisory">{t("semev_attribution_advisory")}</p> : null}
    </div>
  );
}

function Section({ data }: { data: unknown; evidence: ReviewEvidence }) {
  const a = data as AttributionData;
  const serious = new Set(a.inheritedSerious);
  const counted = ATTRIBUTIONS.filter((k) => a.counts[k] > 0);
  return (
    <div className="stack" style={{ gap: 10, minWidth: 0 }} data-testid="semev-attribution">
      <p>{t("semev_attribution_summary", { demonstrated: a.demonstrated, total: a.total })}</p>
      {counted.length > 0 ? (
        <ul className="row wrap" style={{ ...LIST, gap: 8 }} aria-label={t("semev_attribution_counts")}>
          {counted.map((k) => (
            <li key={k} data-attribution={k} data-count={a.counts[k]}>
              <MascotStatus status={k} tone={LOOK[k].tone} icon={LOOK[k].icon} label={`${t(attributionKey(k))} ${a.counts[k]}`} testId="semev-attribution-count" />
            </li>
          ))}
        </ul>
      ) : null}
      {serious.size > 0 ? (
        <div className="stack" style={{ gap: 4 }} data-testid="semev-attribution-inherited-serious" data-count={serious.size}>
          <h4 style={{ margin: 0 }}>{t("semev_attribution_serious_title", { count: serious.size })}</h4>
          <ul className="stack" style={{ ...LIST, gap: 8 }}>
            {a.findings.filter((f) => serious.has(f.ref)).map((f) => (
              <FindingEntry key={f.ref} f={f} />
            ))}
          </ul>
        </div>
      ) : null}
      {a.findings.length > 0 ? (
        <ul className="stack" style={{ ...LIST, gap: 8 }} aria-label={t("semev_attribution_list")}>
          {a.findings.filter((f) => !serious.has(f.ref)).map((f) => (
            <FindingEntry key={f.ref} f={f} />
          ))}
        </ul>
      ) : null}
      {a.quality.map((q) => (
        <Quality key={q.runId} q={q} />
      ))}
    </div>
  );
}

function Finding({ value }: { value: unknown }) {
  const row = value as AttributionRow;
  return (
    <div className="stack" style={{ gap: 4, minWidth: 0 }} data-testid="semev-attribution-finding" data-attribution={row.attribution} data-basis={row.basis}>
      <span className="row wrap" style={{ gap: 6 }}>
        <span className="muted">{t("semev_attribution_finding")}</span>
        <Labels attribution={row.attribution} basis={row.basis} />
      </span>
      <Location location={row.location} />
      <Missing missing={row.missing} />
    </div>
  );
}

const view: EvidenceSectionView = { id: "attribution", Section, Finding };
export default view;
