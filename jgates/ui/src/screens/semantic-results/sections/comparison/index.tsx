// The comparison of a review with an earlier one (Folio): the facts of both reviews side by side, whether they can be
// compared, then what became of each earlier finding and where each new one comes from, each with the reason. Every
// outcome has its own icon and word; only "Verified correction" takes the passed tone, an insufficient reassessment is
// an alert, and a new finding of unknown origin is neutral (it is kept visible without blaming the repair). Run IDs and
// refs are secondary text. Shown in the result of a review asked with `compare`, and in the history's comparison.
import { MascotStatus, type MascotTone } from "../../../../components/MascotStatus";
import { Icon, type IconName } from "../../../../components/icons";
import { t, tOr } from "../../../../i18n";
import { runOptionLabel, runOptionValueLabel } from "../../../semantic-config/RunChoicesForm";
import { methodName } from "../../method-name";
import type { CurrentEntry, CurrentOutcome, PriorEntry, PriorOutcome, ReviewComparison, ReviewFacts } from "../../../../../../src/core/semantic-evidence/compare";
import type { ComparisonData, ComparisonRow } from "../../../../../../src/core/semantic-evidence/sections/comparison";
import type { EvidenceSectionView } from "../../EvidenceSections";

type Outcome = PriorOutcome | CurrentOutcome;

const LOOK: Record<Outcome, { tone: MascotTone; icon: IconName }> = {
  "verified-correction": { tone: "passed", icon: "check-circle" },
  "partially-improved": { tone: "alert", icon: "down" },
  persistent: { tone: "failed", icon: "flag" },
  withdrawn: { tone: "neutral", icon: "archive" },
  "insufficient-reassessment": { tone: "alert", icon: "help" },
  "introduced-by-repair": { tone: "failed", icon: "plus" },
  "existing-newly-found": { tone: "neutral", icon: "history" },
  "origin-unknown": { tone: "neutral", icon: "info" },
};
const PRIOR_ORDER: readonly PriorOutcome[] = ["verified-correction", "partially-improved", "persistent", "withdrawn", "insufficient-reassessment"];
const CURRENT_ORDER: readonly CurrentOutcome[] = ["introduced-by-repair", "existing-newly-found", "origin-unknown"];

const outcomeWord = (outcome: Outcome): string => t(`semev_comparison_outcome_${outcome.replace(/-/g, "_")}`);
const reasonWord = (code: string): string => t(`semev_comparison_reason_${code.toLowerCase()}`);
const where = (e: { path: string; line: number | null }): string => (e.line !== null ? `${e.path}:${e.line}` : e.path || "-");

function OutcomeLabel({ outcome }: { outcome: Outcome }) {
  const look = LOOK[outcome] ?? LOOK["insufficient-reassessment"];
  return <MascotStatus status={outcome} tone={look.tone} icon={look.icon} label={outcomeWord(outcome)} testId="semev-comparison-outcome" />;
}

/** One review's facts, as a column of the side-by-side table. */
function factsCells(f: ReviewFacts): Array<[string, string]> {
  return [
    [t("semev_comparison_ui_runs"), f.runs.join(", ")],
    [t("semev_comparison_ui_revision"), f.revision ? f.revision.slice(0, 12) : "-"],
    [t("semev_comparison_ui_local_state"), t(f.dirty === true ? "semev_comparison_state_dirty" : f.dirty === false ? "semev_comparison_state_clean" : "semev_comparison_state_unknown")],
    [t("semev_comparison_ui_base"), f.base ?? "-"],
    [t("semev_comparison_ui_methods"), f.methods.map(methodName).join(", ") || "-"],
    [t("semev_comparison_ui_scope"), t("semev_comparison_ui_scope_value", { mode: f.scope.mode ? tOr(`semsetup_mode_${f.scope.mode}`, f.scope.mode) : "-", subjects: f.scope.subjects })],
    [t("semev_comparison_ui_options"), f.options.map((o) => `${runOptionLabel(o.id)}: ${runOptionValueLabel(o.id, o.value)}`).join("; ") || "-"],
    [t("semev_comparison_ui_coverage"), t("semev_comparison_ui_coverage_value", { examined: f.coverage.examined, total: f.coverage.subjects, state: t(f.coverage.complete ? "semev_comparison_complete" : "semev_comparison_incomplete") })],
  ];
}

function FactsTable({ earlier, later }: { earlier: ReviewFacts; later: ReviewFacts }) {
  const left = factsCells(earlier);
  const right = factsCells(later);
  return (
    <div className="table-wrap">
      <table aria-label={t("semev_comparison_ui_facts")} data-testid="semev-comparison-facts">
        <thead>
          <tr>
            <th scope="col">{t("semev_comparison_ui_fact")}</th>
            <th scope="col">{t("semev_comparison_earlier")}</th>
            <th scope="col">{t("semev_comparison_later")}</th>
          </tr>
        </thead>
        <tbody>
          {left.map(([label, value], i) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              <td className="small" style={{ overflowWrap: "anywhere" }}>{value}</td>
              <td className="small" style={{ overflowWrap: "anywhere" }}>{right[i]?.[1] ?? "-"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PriorItem({ entry }: { entry: PriorEntry }) {
  return (
    <li className="stack" style={{ gap: 4, minWidth: 0 }} data-ref={entry.ref} data-outcome={entry.outcome} data-reason={entry.reason} data-testid="semev-comparison-prior">
      <div className="row wrap" style={{ gap: 6, minWidth: 0 }}>
        <OutcomeLabel outcome={entry.outcome} />
        <strong style={{ overflowWrap: "anywhere" }}>{entry.title || t("semev_comparison_ui_untitled")}</strong>
      </div>
      <span className="small">{reasonWord(entry.reason)}</span>
      <span className="small muted" style={{ overflowWrap: "anywhere" }}>
        {t("semev_comparison_ui_where", { where: where(entry), ref: entry.ref })}
        {entry.matched ? ` · ${t("semev_comparison_matched", { ref: entry.matched })}` : ""}
        {entry.evidence ? ` · ${t("semev_comparison_ui_evidence", { evidence: entry.evidence })}` : ""}
      </span>
    </li>
  );
}

function CurrentItem({ entry }: { entry: CurrentEntry }) {
  return (
    <li className="stack" style={{ gap: 4, minWidth: 0 }} data-ref={entry.ref} data-outcome={entry.outcome} data-reason={entry.reason} data-testid="semev-comparison-current">
      <div className="row wrap" style={{ gap: 6, minWidth: 0 }}>
        <OutcomeLabel outcome={entry.outcome} />
        <strong style={{ overflowWrap: "anywhere" }}>{entry.title || t("semev_comparison_ui_untitled")}</strong>
      </div>
      <span className="small">{reasonWord(entry.reason)}</span>
      <span className="small muted" style={{ overflowWrap: "anywhere" }}>{t("semev_comparison_ui_where", { where: where(entry), ref: entry.ref })}</span>
    </li>
  );
}

/** The counts of each outcome, side by side, each with its icon and word. */
function Totals({ c }: { c: ReviewComparison }) {
  return (
    <ul className="row wrap" style={{ listStyle: "none", margin: 0, padding: 0, gap: 8 }} aria-label={t("semev_comparison_ui_totals")} data-testid="semev-comparison-totals">
      {PRIOR_ORDER.map((o) => (
        <li key={o} className="row" style={{ gap: 4 }} data-outcome={o} data-count={c.totals.prior[o]}>
          <OutcomeLabel outcome={o} />
          <strong>{c.totals.prior[o]}</strong>
        </li>
      ))}
      {CURRENT_ORDER.map((o) => (
        <li key={o} className="row" style={{ gap: 4 }} data-outcome={o} data-count={c.totals.current[o]}>
          <OutcomeLabel outcome={o} />
          <strong>{c.totals.current[o]}</strong>
        </li>
      ))}
    </ul>
  );
}

/** The whole comparison, or why there is none (with what to do next). */
export function ComparisonView({ data }: { data: ComparisonData }) {
  if (!data.ok) {
    return (
      <div className="notice warn" role="status" data-testid="semev-comparison-missing">
        <Icon name="alert" />
        <div className="stack" style={{ gap: 4 }}>
          <span>{t(data.code === "EARLIER_NOT_FOUND" ? "semev_comparison_earlier_missing" : "semev_comparison_later_missing", { id: data.id })}</span>
          <span className="small">{t("semev_comparison_missing_fix")}</span>
        </div>
      </div>
    );
  }
  const c = data.comparison;
  const reasons = c.comparable.reasons.map(reasonWord).join(" ");
  return (
    <div className="stack" style={{ gap: 10, minWidth: 0 }} data-testid="semev-comparison" data-comparable={c.comparable.ok}>
      <p data-testid="semev-comparison-summary">
        {t("semev_comparison_summary", {
          prior: c.totals.priorCount,
          verified: c.totals.prior["verified-correction"],
          persistent: c.totals.prior.persistent + c.totals.prior["partially-improved"],
          withdrawn: c.totals.prior.withdrawn,
          insufficient: c.totals.prior["insufficient-reassessment"],
          introduced: c.totals.current["introduced-by-repair"],
          existing: c.totals.current["existing-newly-found"],
          unknown: c.totals.current["origin-unknown"],
        })}
      </p>
      {c.comparable.ok ? (
        c.comparable.reasons.length > 0 ? (
          <div className="notice" role="note" data-testid="semev-comparison-caveats">
            <Icon name="info" />
            <span>{t("semev_comparison_comparable", { reasons })}</span>
          </div>
        ) : null
      ) : (
        <div className="notice warn" role="status" data-testid="semev-comparison-not-comparable">
          <Icon name="alert" />
          <div className="stack" style={{ gap: 4 }}>
            <span>{t("semev_comparison_not_comparable", { reasons })}</span>
            <span className="small">{t("semev_comparison_ui_not_comparable_next")}</span>
          </div>
        </div>
      )}
      <FactsTable earlier={c.earlier} later={c.later} />
      <Totals c={c} />
      <h4>{t("semev_comparison_ui_prior")}</h4>
      {c.prior.length === 0 ? (
        <p className="small muted">{t("semev_comparison_ui_prior_empty")}</p>
      ) : (
        <ul className="stack" style={{ listStyle: "none", margin: 0, padding: 0, gap: 10 }}>
          {PRIOR_ORDER.flatMap((o) => c.prior.filter((e) => e.outcome === o)).map((e) => (
            <PriorItem key={e.ref} entry={e} />
          ))}
        </ul>
      )}
      <h4>{t("semev_comparison_ui_current")}</h4>
      {c.current.length === 0 ? (
        <p className="small muted">{t("semev_comparison_ui_current_empty")}</p>
      ) : (
        <ul className="stack" style={{ listStyle: "none", margin: 0, padding: 0, gap: 10 }}>
          {CURRENT_ORDER.flatMap((o) => c.current.filter((e) => e.outcome === o)).map((e) => (
            <CurrentItem key={e.ref} entry={e} />
          ))}
        </ul>
      )}
      {c.ambiguous.length > 0 ? (
        <div className="stack" style={{ gap: 4 }} data-testid="semev-comparison-ambiguous">
          <h4>{t("semev_comparison_ui_ambiguous")}</h4>
          <ul className="stack" style={{ margin: 0, gap: 4 }}>
            {c.ambiguous.map((a, i) => (
              <li key={i} className="small" style={{ overflowWrap: "anywhere" }}>
                {t("semev_comparison_ambiguous_line", { earlier: a.earlier.join(", "), later: a.later.join(", ") })}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function Section({ data }: { data: unknown }) {
  return <ComparisonView data={data as ComparisonData} />;
}

/** What a finding card of the later review shows: what became of the earlier finding it matches, or its origin. */
function Finding({ value }: { value: unknown }) {
  const row = value as ComparisonRow;
  return (
    <div className="stack" style={{ gap: 4, minWidth: 0 }} data-testid="semev-comparison-finding" data-outcome={row.outcome}>
      <span className="muted">{t(row.kind === "prior" ? "semev_comparison_ui_finding_prior" : "semev_comparison_ui_finding_current")}</span>
      <div className="row wrap" style={{ gap: 6 }}>
        <OutcomeLabel outcome={row.outcome} />
        <span className="small">{reasonWord(row.reason)}</span>
      </div>
      {row.kind === "prior" ? <span className="small muted" style={{ overflowWrap: "anywhere" }}>{t("semev_comparison_ui_earlier_ref", { ref: row.earlier })}</span> : null}
    </div>
  );
}

const view: EvidenceSectionView = { id: "comparison", Section, Finding };
export default view;
