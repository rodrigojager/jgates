import { useState } from "react";
import { api } from "../../api";
import { ErrorNotice, Loading, Pill, useAsync } from "../../components/common";
import { Icon } from "../../components/icons";
import { t, tOr } from "../../i18n";

interface Brief {
  fingerprint: string | null;
  tool: string;
  ruleId: string;
  severity: string;
  message: string;
  path: string | null;
  line: number | null;
  blocking: boolean;
}

const dimensions = ["policy", "rules", "scope"] as const;
type DimensionState = "same" | "different" | "unknown";

interface Compare {
  base: string;
  head: string;
  comparable: boolean;
  warnings: Array<{ code: string; message: string }>;
  dimensions?: Record<(typeof dimensions)[number], DimensionState>;
  unverified?: Brief[];
  unverifiedCount?: number;
  counts: { new: number; resolved: number; kept: number; newReview?: number; keptReview?: number; resolvedReview?: number; newInformational?: number; keptInformational?: number; resolvedInformational?: number };
  new: Brief[];
  resolved: Brief[];
  kept: Brief[];
  newReview?: Brief[];
  keptReview?: Brief[];
  resolvedReview?: Brief[];
  newInformational?: Brief[];
  keptInformational?: Brief[];
  resolvedInformational?: Brief[];
}

type FindingGroup = keyof Compare["counts"] | "unverified";
interface FindingPage {
  items: Brief[];
  page: { total: number };
}

/** `group` is the id of the enclosing heading, so the same title in several groups still names each section apart. */
function FindingList({ id, title, tone, initial, initialTotal, group, query, category }: { id: string; title: string; tone: "green" | "red" | "blue"; initial: Brief[]; initialTotal: number; group?: string; query: string; category: FindingGroup }) {
  const [more, setMore] = useState<Brief[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const items = [...initial, ...more];
  const loadMore = async () => {
    setBusy(true);
    setError(null);
    try {
      const answer = await api<FindingPage>("GET", `${query}&group=${category}&offset=${items.length}`);
      setMore((previous) => [...previous, ...answer.items]);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="stack" aria-labelledby={group ? `${id} ${group}` : id} data-compare={id}>
      <h3 id={id}>
        {title} <Pill tone={tone}>{initialTotal}</Pill>
      </h3>
      {items.length === 0 ? (
        <p className="small muted">{t("history_compare_none")}</p>
      ) : (
        <ul className="history-findings">
          {items.map((f, i) => (
            <li key={`${f.fingerprint ?? f.ruleId}-${i}`}>
              <strong>{f.ruleId}</strong> <span className="small muted">{f.tool}</span>
              {f.blocking ? <Pill tone="red">{t("history_compare_blocking")}</Pill> : null}
              <div className="small">{f.message}</div>
              <div className="small muted">
                {tOr(`history_severity_${f.severity}`, f.severity)}
                {f.path ? (
                  <>
                    {" · "}
                    <code>{f.line ? `${f.path}:${f.line}` : f.path}</code>
                  </>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
      {items.length < initialTotal ? (
        <div className="row wrap">
          <span className="small muted" role="status">{t("history_compare_shown", { count: items.length, total: initialTotal })}</span>
          <button type="button" className="btn" aria-describedby={id} disabled={busy} aria-busy={busy || undefined} onClick={() => void loadMore()}>{t("history_compare_more")}</button>
        </div>
      ) : null}
      {error ? <ErrorNotice error={error} /> : null}
    </section>
  );
}

/** The run `head` against the run `base`: what was resolved, what is new and what stayed, with the warning when they are not like for like. */
export function Comparison({ base, head, onClose }: { base: string; head: string; onClose: () => void }) {
  const query = `/api/history/compare?base=${encodeURIComponent(base)}&head=${encodeURIComponent(head)}&limit=100`;
  const cmp = useAsync(() => api<Compare>("GET", query), query);
  if (cmp.loading && !cmp.data) return <Loading />;
  if (cmp.error) return <ErrorNotice error={cmp.error} onRetry={cmp.reload} />;
  const d = cmp.data as Compare;
  const allDimensionsMatch = dimensions.every((dimension) => d.dimensions?.[dimension] === "same");
  const list = (category: FindingGroup, id: string, titleKey: string, tone: "green" | "red" | "blue", group?: string) => (
    <FindingList category={category} query={query} id={id} title={t(titleKey)} tone={tone} initial={d[category] ?? []} initialTotal={(category === "unverified" ? d.unverifiedCount : d.counts[category]) ?? 0} group={group} />
  );
  return (
    <section className="card flat stack" aria-labelledby="history-compare-title" data-testid="history-compare">
      <div className="between">
        <h2 id="history-compare-title">{t("history_compare_title", { base: d.base, head: d.head })}</h2>
        <button type="button" className="btn" onClick={onClose}>
          {t("close")}
        </button>
      </div>
      {d.warnings.length > 0 ? (
        <div className="notice warn" role="alert" data-testid="history-compare-warning">
          <Icon name="alert" />
          <div>
            <strong>{t("history_compare_not_comparable")}</strong>
            <ul>
              {d.warnings.map((w) => (
                <li key={w.code} data-warning={w.code}>
                  {tOr(`history_warning_${w.code}`, w.message)}
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : (
        <div className="notice ok" role="status">
          <Icon name="check" />
          <span>{t(allDimensionsMatch ? "history_compare_comparable" : "history_compare_no_known_difference")}</span>
        </div>
      )}
      {!allDimensionsMatch ? (
        <ul className="small">
          {dimensions.map((dimension) => (
            <li key={dimension}>
              {t(`history_compare_dimension_${d.dimensions?.[dimension] ?? "unknown"}`, { dimension: t(`history_compare_dimension_${dimension}`) })}
            </li>
          ))}
        </ul>
      ) : null}
      {d.unverifiedCount ? list("unverified", "history-unverified", "history_compare_unverified", "blue") : null}
      <div className="history-columns">
        {list("resolved", "resolved", "history_compare_resolved", "green")}
        {list("new", "new", "history_compare_new", "red")}
        {list("kept", "kept", "history_compare_kept", "blue")}
      </div>
      <section className="stack" aria-labelledby="history-compare-informational">
        <h3 id="history-compare-informational">{t("history_informational_heading")}</h3>
        <div className="history-columns">
          {list("resolvedInformational", "resolved-informational", "history_compare_resolved", "green", "history-compare-informational")}
          {list("newInformational", "new-informational", "history_compare_new", "blue", "history-compare-informational")}
          {list("keptInformational", "kept-informational", "history_compare_kept", "blue", "history-compare-informational")}
        </div>
      </section>
      <section className="stack" aria-labelledby="history-compare-review" data-testid="history-compare-review">
        <h3 id="history-compare-review">{t("history_review_heading")}</h3>
        <div className="history-columns">
          {list("resolvedReview", "resolved-review", "history_compare_resolved", "green", "history-compare-review")}
          {list("newReview", "new-review", "history_compare_new", "blue", "history-compare-review")}
          {list("keptReview", "kept-review", "history_compare_kept", "blue", "history-compare-review")}
        </div>
      </section>
    </section>
  );
}
