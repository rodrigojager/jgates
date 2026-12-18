// The paths the general review's hunting followed (Trace), by question: competing routes to an effect with their actors
// and what was found, the completion point of an operation with the missing transition, and the lifetime of an owner
// with its resources and the guard of a reused identifier, the forward and backward trace of a guarantee with every
// producer and its guard, the second look of a Deep review, and the nearby variants of a candidate. Boundaries, links not
// followed, siblings not examined and unanswered questions are gaps that say what to do next. Every state carries an icon and a word; nothing here reads as a passed check,
// because an entry describes how the review read the code and does not prove the effect.
import type { ReactNode } from "react";
import { MascotStatus, type MascotTone } from "../../../../components/MascotStatus";
import type { IconName } from "../../../../components/icons";
import { t } from "../../../../i18n";
import type { CompletionView, LifetimeView, PathsData, PathsGap, PathsRef, PathsRow, RevisitView, RouteView, TraceView, VariantSiblingView, VariantsView } from "../../../../../../src/core/semantic-evidence/sections/paths";
import type { EvidenceSectionView } from "../../EvidenceSections";

type Look = { tone: MascotTone; icon: IconName };
const FINDING: Record<string, Look> = {
  "missing-effect": { tone: "failed", icon: "alert" },
  "duplicate-effect": { tone: "failed", icon: "copy" },
  suppressed: { tone: "alert", icon: "stop" },
  none: { tone: "neutral", icon: "check" },
};
const word = (id: string): string => id.replace(/-/g, "_");
const at = (ref: PathsRef): string => (ref.line === null ? ref.path : `${ref.path}:${ref.line}`);
const wrap = { overflowWrap: "anywhere" as const };
const grid = { margin: 0, display: "grid", gridTemplateColumns: "max-content minmax(0, 1fr)", gap: "2px 8px" } as const;

function Route({ r }: { r: RouteView }) {
  return (
    <li className="stack" style={{ gap: 4, minWidth: 0 }} data-key={r.key} data-exclusive={String(r.exclusive)} data-testid="semev-paths-route">
      <div className="row wrap" style={{ gap: 8 }}>
        <strong style={wrap}>{r.effect}</strong>
        <MascotStatus status={r.exclusive ? "exclusive" : "shared"} tone="neutral" icon={r.exclusive ? "key" : "layers"} label={t(r.exclusive ? "semev_paths_exclusive" : "semev_paths_shared")} testId="semev-paths-exclusive" />
      </div>
      <span className="small muted" style={wrap}>
        {t("semev_paths_route", { key: r.key, guarantee: r.guaranteeKey })}
      </span>
      <dl className="small" style={grid} aria-label={t("semev_paths_actors_label")}>
        {r.actors.map((a, i) => (
          <div key={`${a.role}:${a.name}:${i}`} style={{ display: "contents" }} data-role={a.role}>
            <dt className="muted">{t(`semev_paths_role_${a.role}`)}</dt>
            <dd style={{ margin: 0, ...wrap }}>
              {a.name} <code>{at(a)}</code>
            </dd>
          </div>
        ))}
      </dl>
      <ul className="small" style={{ margin: 0, paddingLeft: 18 }} aria-label={t("semev_paths_findings_label")}>
        {r.findings.map((f, i) => {
          const look = FINDING[f.kind] ?? { tone: "neutral" as MascotTone, icon: "info" as IconName };
          return (
            <li key={`${f.kind}:${i}`} data-kind={f.kind} style={wrap} data-testid="semev-paths-finding">
              <MascotStatus status={f.kind} tone={look.tone} icon={look.icon} label={t(`semev_paths_finding_${word(f.kind)}`)} /> {f.detail}
            </li>
          );
        })}
      </ul>
      {r.boundary ? (
        <p className="small" style={{ margin: 0, ...wrap }} data-testid="semev-paths-boundary">
          <MascotStatus status="boundary" tone="alert" icon="lock" label={t("semev_paths_boundary_label")} /> {r.boundary} <span className="muted">{t("semev_paths_boundary_next")}</span>
        </p>
      ) : null}
    </li>
  );
}

function Completion({ c }: { c: CompletionView }) {
  return (
    <li className="stack" style={{ gap: 4, minWidth: 0 }} data-key={c.key} data-promised={c.promised} data-testid="semev-paths-completion">
      <div className="row wrap" style={{ gap: 8 }}>
        <strong>{t("semev_paths_promised", { stage: t(`semev_paths_stage_${c.promised}`) })}</strong>
        {c.missing ? (
          <MascotStatus status="missing" tone="failed" icon="alert" label={t("semev_paths_short_label")} testId="semev-paths-missing" />
        ) : (
          <MascotStatus status="reached" tone="neutral" icon="check" label={t("semev_paths_reached_label")} testId="semev-paths-reached" />
        )}
        {c.premature ? <MascotStatus status="premature" tone="alert" icon="flag" label={t("semev_paths_premature_label")} testId="semev-paths-premature" /> : null}
      </div>
      <span className="small muted" style={wrap}>
        {t("semev_paths_completion", { key: c.key, guarantee: c.guaranteeKey })}
      </span>
      <ol className="small" style={{ margin: 0, paddingLeft: 18 }} aria-label={t("semev_paths_points_label")}>
        {c.points.map((p, i) => (
          <li key={`${p.stage}:${i}`} data-stage={p.stage} style={wrap}>
            <strong>{t(`semev_paths_stage_${p.stage}`)}</strong> · {p.signal} <code>{at(p)}</code>
          </li>
        ))}
      </ol>
      <dl className="small" style={grid}>
        {c.missing ? (
          <>
            <dt className="muted">{t("semev_paths_missing_label")}</dt>
            <dd style={{ margin: 0 }} data-from={c.missing.from ?? ""} data-to={c.missing.to}>
              {t("semev_paths_missing", { from: c.missing.from ? t(`semev_paths_stage_${c.missing.from}`) : t("semev_paths_stage_none"), to: t(`semev_paths_stage_${c.missing.to}`) })}
            </dd>
          </>
        ) : null}
        {c.premature ? (
          <>
            <dt className="muted">{t("semev_paths_premature")}</dt>
            <dd style={{ margin: 0, ...wrap }}>{c.premature}</dd>
          </>
        ) : null}
        <dt className="muted">{t("semev_paths_recovery")}</dt>
        <dd style={{ margin: 0, ...wrap }}>{c.recovery ?? <span className="muted">{t("semev_paths_no_recovery")}</span>}</dd>
      </dl>
    </li>
  );
}

function Lifetime({ l }: { l: LifetimeView }) {
  return (
    <li className="stack" style={{ gap: 4, minWidth: 0 }} data-key={l.key} data-testid="semev-paths-lifetime">
      <div className="row wrap" style={{ gap: 8 }}>
        <strong style={wrap}>{l.owner}</strong>
        {l.reuse ? (
          l.reuse.guard ? (
            <MascotStatus status="guarded" tone="neutral" icon="shield" label={t("semev_paths_guarded_label")} testId="semev-paths-guarded" />
          ) : (
            <MascotStatus status="unguarded" tone="failed" icon="alert" label={t("semev_paths_unguarded_label")} testId="semev-paths-unguarded" />
          )
        ) : null}
      </div>
      <span className="small muted" style={wrap}>
        {t("semev_paths_lifetime", { key: l.key, guarantee: l.guaranteeKey })} · {t("semev_paths_states", { states: l.states.join(" › ") })}
      </span>
      {l.resources.length > 0 ? (
        <ul className="small" style={{ margin: 0, paddingLeft: 18 }} aria-label={t("semev_paths_resources_label")}>
          {l.resources.map((r, i) => (
            <li key={`${r.kind}:${i}`} data-kind={r.kind} data-released={String(r.releasedAt !== null)} style={wrap} data-testid="semev-paths-resource">
              {t(`semev_paths_resource_${r.kind}`)} <code>{at(r)}</code>{" "}
              {r.releasedAt ? (
                <span>
                  · {t("semev_paths_released")} <code>{r.releasedAt}</code>
                </span>
              ) : (
                <MascotStatus status="never-released" tone="alert" icon="hourglass" label={t("semev_paths_never_released")} />
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {l.reuse ? (
        <dl className="small" style={grid} data-testid="semev-paths-reuse">
          <dt className="muted">{t("semev_paths_reuse")}</dt>
          <dd style={{ margin: 0, ...wrap }}>{l.reuse.identity}</dd>
          {l.reuse.guard ? (
            <>
              <dt className="muted">{t("semev_paths_guard")}</dt>
              <dd style={{ margin: 0, ...wrap }}>{l.reuse.guard}</dd>
            </>
          ) : null}
          {l.reuse.effect ? (
            <>
              <dt className="muted">{t("semev_paths_effect")}</dt>
              <dd style={{ margin: 0, ...wrap }}>{l.reuse.effect}</dd>
            </>
          ) : null}
        </dl>
      ) : null}
    </li>
  );
}

function Trace({ tr }: { tr: TraceView }) {
  const unguarded = tr.producers.filter((p) => !p.guarded).length;
  return (
    <li className="stack" style={{ gap: 4, minWidth: 0 }} data-key={tr.key} data-testid="semev-paths-trace">
      <div className="row wrap" style={{ gap: 8 }}>
        <strong style={wrap}>{tr.reconciled}</strong>
        {unguarded > 0 ? (
          <MascotStatus status="unguarded-producer" tone="failed" icon="alert" label={t("semev_paths_unguarded_producer_label", { count: unguarded })} testId="semev-paths-trace-unguarded" />
        ) : (
          <MascotStatus status="all-guarded" tone="neutral" icon="shield" label={t("semev_paths_all_guarded_label")} testId="semev-paths-trace-guarded" />
        )}
      </div>
      <span className="small muted" style={wrap}>
        {t("semev_paths_trace", { key: tr.key, guarantee: tr.guaranteeKey })}
      </span>
      <ol className="small" style={{ margin: 0, paddingLeft: 18 }} aria-label={t("semev_paths_forward_label")}>
        {tr.forward.map((st, i) => (
          <li key={`${at(st)}:${i}`} style={wrap}>
            {st.step} <code>{at(st)}</code>
          </li>
        ))}
      </ol>
      <dl className="small" style={grid} aria-label={t("semev_paths_backward_label")}>
        <dt className="muted">{t("semev_paths_effect_at")}</dt>
        <dd style={{ margin: 0, ...wrap }}>
          <code>{at(tr.effect)}</code>
        </dd>
        {tr.producers.map((p, i) => (
          <div key={`${at(p)}:${i}`} style={{ display: "contents" }} data-guarded={String(p.guarded)} data-testid="semev-paths-producer">
            <dt className="muted">{t("semev_paths_producer")}</dt>
            <dd style={{ margin: 0, ...wrap }}>
              <code>{at(p)}</code>{" "}
              {p.guard ? (
                <span>
                  <MascotStatus status="guarded" tone="neutral" icon="shield" label={t("semev_paths_guarded_by")} /> {p.guard}
                </span>
              ) : (
                <MascotStatus status="unguarded" tone="failed" icon="alert" label={t("semev_paths_unguarded")} />
              )}
            </dd>
          </div>
        ))}
      </dl>
      {tr.unresolved.length > 0 ? (
        <ul className="small" style={{ margin: 0, paddingLeft: 18 }} aria-label={t("semev_paths_unresolved_label")}>
          {tr.unresolved.map((u, i) => (
            <li key={`${u.link}:${i}`} style={wrap} data-testid="semev-paths-unresolved">
              <MascotStatus status="unresolved" tone="alert" icon="link" label={t("semev_paths_unresolved")} /> {u.link} <span className="muted">· {u.reason}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

const CONCLUSION: Record<string, Look> = {
  "still-clean": { tone: "neutral", icon: "check" },
  defect: { tone: "failed", icon: "alert" },
  undecided: { tone: "alert", icon: "help" },
};

function Revisit({ rv }: { rv: RevisitView }) {
  if (rv.kind === "none") {
    return (
      <p className="small" style={{ margin: 0, ...wrap }} data-testid="semev-paths-revisit-none">
        <MascotStatus status="no-eligible-path" tone="neutral" icon="info" label={t("semev_paths_revisit_none")} /> {rv.reason}
      </p>
    );
  }
  const look = CONCLUSION[rv.conclusion] ?? { tone: "neutral" as MascotTone, icon: "info" as IconName };
  return (
    <div className="stack" style={{ gap: 4, minWidth: 0 }} data-of={rv.of} data-conclusion={rv.conclusion} data-testid="semev-paths-revisit">
      <div className="row wrap" style={{ gap: 8 }}>
        <strong>{t("semev_paths_revisit_of", { of: rv.question ? t(`semev_paths_question_${rv.question}`) : rv.of })}</strong>
        <MascotStatus status={rv.conclusion} tone={look.tone} icon={look.icon} label={t(`semev_paths_conclusion_${word(rv.conclusion)}`)} testId="semev-paths-revisit-conclusion" />
      </div>
      <span className="small muted" style={wrap}>
        <code>{rv.of}</code>
      </span>
      <dl className="small" style={grid}>
        <dt className="muted">{t("semev_paths_premise")}</dt>
        <dd style={{ margin: 0, ...wrap }}>{rv.premise}</dd>
        <dt className="muted">{t("semev_paths_changed_label")}</dt>
        <dd style={{ margin: 0 }}>{t(`semev_paths_changed_${word(rv.changed)}`)}</dd>
        {rv.evidence.map((e, i) => (
          <div key={`${at(e)}:${i}`} style={{ display: "contents" }}>
            <dt className="muted">{t("semev_paths_read_at")}</dt>
            <dd style={{ margin: 0, ...wrap }}>
              <code>{at(e)}</code>
            </dd>
          </div>
        ))}
        <dt className="muted">{t("semev_paths_reason")}</dt>
        <dd style={{ margin: 0, ...wrap }}>{rv.reason}</dd>
      </dl>
    </div>
  );
}

// A not-examined sibling is a suggestion to verify, never a finding: alert, never failed.
const DISPOSITION: Record<string, Look> = {
  affected: { tone: "failed", icon: "alert" },
  guarded: { tone: "neutral", icon: "shield" },
  "not-examined": { tone: "alert", icon: "help" },
};
const STANDING: Record<string, Look> = {
  kept: { tone: "failed", icon: "alert" },
  "rejected-candidate": { tone: "neutral", icon: "stop" },
  "unsettled-candidate": { tone: "alert", icon: "hourglass" },
};

function Sibling({ s }: { s: VariantSiblingView }) {
  const look = DISPOSITION[s.disposition] ?? { tone: "neutral" as MascotTone, icon: "info" as IconName };
  return (
    <li className="stack" style={{ gap: 2, minWidth: 0 }} data-disposition={s.disposition} data-varied={s.varied} data-testid="semev-paths-sibling">
      <div className="row wrap" style={{ gap: 8 }}>
        <MascotStatus status={s.disposition} tone={look.tone} icon={look.icon} label={t(`semev_paths_disposition_${word(s.disposition)}`)} />
        <code style={wrap}>{at(s)}</code>
        <span className="small muted">{t(`semev_paths_varied_${word(s.varied)}`)}</span>
        {s.ref ? <span className="small muted">{t("semev_paths_sibling_finding")}</span> : null}
      </div>
      <dl className="small" style={grid}>
        <dt className="muted">{t("semev_paths_shared_premise")}</dt>
        <dd style={{ margin: 0, ...wrap }}>{s.sharedPremise}</dd>
        <dt className="muted">{t("semev_paths_difference")}</dt>
        <dd style={{ margin: 0, ...wrap }}>{s.difference}</dd>
        {s.evidence.map((e, i) => (
          <div key={`${at(e)}:${i}`} style={{ display: "contents" }}>
            <dt className="muted">{t("semev_paths_read_at")}</dt>
            <dd style={{ margin: 0, ...wrap }}>
              <code>{at(e)}</code>
            </dd>
          </div>
        ))}
        <dt className="muted">{t("semev_paths_reason")}</dt>
        <dd style={{ margin: 0, ...wrap }}>
          {s.reason}
          {s.disposition === "not-examined" ? <span className="muted"> {t("semev_paths_not_examined_next")}</span> : null}
        </dd>
      </dl>
    </li>
  );
}

function Variants({ v }: { v: VariantsView }) {
  const look = v.standing ? STANDING[v.standing] : undefined;
  return (
    <li className="stack" style={{ gap: 4, minWidth: 0 }} data-of={v.of} data-standing={v.standing ?? ""} data-search={v.searchState ?? ""} data-testid="semev-paths-variants">
      <div className="row wrap" style={{ gap: 8 }}>
        <strong style={wrap}>{v.title}</strong>
        {look && v.standing ? <MascotStatus status={v.standing} tone={look.tone} icon={look.icon} label={t(`semev_paths_standing_${word(v.standing)}`)} testId="semev-paths-standing" /> : null}
      </div>
      <span className="small muted" style={wrap}>
        {v.at ? <code>{at(v.at)}</code> : null}
        {v.rootCauseKey ? <> · {t("semev_paths_root_cause", { key: v.rootCauseKey })}</> : null}
      </span>
      <p className="small" style={{ margin: 0, ...wrap }}>
        <span className="muted">{t("semev_paths_precondition")}</span> {v.precondition}
      </p>
      {v.siblings.length > 0 ? (
        <ul className="stack" style={{ listStyle: "none", margin: 0, padding: 0, gap: 8 }} aria-label={t("semev_paths_siblings_label")}>
          {v.siblings.map((s, i) => (
            <Sibling key={`${at(s)}:${i}`} s={s} />
          ))}
        </ul>
      ) : null}
      {v.suggestion ? (
        <p className="small" style={{ margin: 0, ...wrap }} data-testid="semev-paths-suggestion">
          <MascotStatus status="suggest-variant-analysis" tone="alert" icon="flag" label={t("semev_paths_suggest_variant_analysis")} /> {v.suggestion}
        </p>
      ) : null}
      {v.searchState ? (
        <p className="small muted" style={{ margin: 0 }} data-testid="semev-paths-search">
          {t(`semev_paths_search_${word(v.searchState)}`)}
        </p>
      ) : null}
    </li>
  );
}

function Gap({ gap }: { gap: PathsGap }) {
  return (
    <li data-state={gap.state} data-question={gap.question} style={wrap} data-testid="semev-paths-gap">
      <MascotStatus status={gap.state} tone="alert" icon="alert" label={t(`semev_paths_gap_state_${word(gap.state)}`)} />{" "}
      {t(`semev_paths_gap_${word(gap.state)}`, { question: t(`semev_paths_question_${gap.question}`) })}
      {gap.problem ? <span className="muted"> {gap.problem}</span> : null}
    </li>
  );
}

function Group({ title, empty, children, count }: { title: string; empty: string; children: ReactNode; count: number }) {
  return (
    <div className="stack" style={{ gap: 6, minWidth: 0 }}>
      <h4 style={{ margin: 0 }}>{title}</h4>
      {count === 0 ? (
        <p className="small muted" style={{ margin: 0 }}>
          {empty}
        </p>
      ) : (
        <ul className="stack" style={{ listStyle: "none", margin: 0, padding: 0, gap: 12 }}>
          {children}
        </ul>
      )}
    </div>
  );
}

function Section({ data }: { data: unknown }) {
  const paths = data as PathsData;
  const c = paths.counts;
  return (
    <div className="stack" style={{ gap: 8, minWidth: 0 }} data-testid="semev-paths">
      <p data-testid="semev-paths-summary">
        {t("semev_paths_summary", { routes: c.routes, completion: c.completion, lifetime: c.lifetime, findings: c.findings, incomplete: c.incomplete, unreleased: c.unreleased, unguarded: c.unguarded })}
      </p>
      {c.traces > 0 ? <p data-testid="semev-paths-traces-summary">{t("semev_paths_traces_summary", { traces: c.traces, unguarded: c.unguardedProducers, unresolved: c.unresolved })}</p> : null}
      {c.variantEntries > 0 ? (
        <p data-testid="semev-paths-variants-summary">{t("semev_paths_variants_summary", { entries: c.variantEntries, affected: c.affected, guarded: c.guardedSiblings, unexamined: c.notExamined, suggestions: c.suggestions })}</p>
      ) : null}
      <p className="small muted">{t("semev_paths_described")}</p>
      {paths.runs.map((run) => (
        <div key={run.runId} className="stack" style={{ gap: 12, minWidth: 0 }} data-run={run.runId}>
          {paths.runs.length > 1 ? <span className="small muted">{t("semev_paths_run", { run: run.runId })}</span> : null}
          <Group title={t("semev_paths_routes_heading")} empty={t("semev_paths_routes_empty")} count={run.routes.length}>
            {run.routes.map((r) => (
              <Route key={r.key} r={r} />
            ))}
          </Group>
          <Group title={t("semev_paths_completion_heading")} empty={t("semev_paths_completion_empty")} count={run.completion.length}>
            {run.completion.map((cp) => (
              <Completion key={cp.key} c={cp} />
            ))}
          </Group>
          <Group title={t("semev_paths_lifetime_heading")} empty={t("semev_paths_lifetime_empty")} count={run.lifetime.length}>
            {run.lifetime.map((l) => (
              <Lifetime key={l.key} l={l} />
            ))}
          </Group>
          <Group title={t("semev_paths_traces_heading")} empty={t("semev_paths_traces_empty")} count={run.traces.length}>
            {run.traces.map((tr) => (
              <Trace key={tr.key} tr={tr} />
            ))}
          </Group>
          {run.variants.length > 0 ? (
            <Group title={t("semev_paths_variants_heading")} empty="" count={run.variants.length}>
              {run.variants.map((v) => (
                <Variants key={v.of} v={v} />
              ))}
            </Group>
          ) : null}
          {run.revisitAsked ? (
            <div className="stack" style={{ gap: 6, minWidth: 0 }}>
              <h4 style={{ margin: 0 }}>{t("semev_paths_revisit_heading")}</h4>
              {run.revisit ? (
                <Revisit rv={run.revisit} />
              ) : (
                <p className="small muted" style={{ margin: 0 }} data-testid="semev-paths-revisit-missing">
                  {t("semev_paths_revisit_missing")}
                </p>
              )}
            </div>
          ) : null}
          {run.gaps.length > 0 ? (
            <div className="stack" style={{ gap: 4 }}>
              <p className="small" style={{ margin: 0 }}>
                {t("semev_paths_gaps", { count: run.gaps.length })} {t("semev_paths_gaps_next")}
              </p>
              <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>
                {run.gaps.map((gap, i) => (
                  <Gap key={`${gap.question}:${gap.state}:${i}`} gap={gap} />
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function Finding({ value }: { value: unknown }) {
  const row = value as PathsRow;
  return (
    <span className="row wrap" style={{ gap: 6 }} data-testid="semev-paths-finding-row">
      {row.guaranteeKey !== null ? <span className="muted">{t("semev_paths_finding_row", { guarantee: row.guaranteeKey })}</span> : null}
      {row.entries.map((e) => (
        <span key={`${e.question}:${e.key}`} data-question={e.question} style={wrap}>
          {t(`semev_paths_question_${e.question}`)} <code>{e.key}</code>
        </span>
      ))}
      {row.variant ? (
        <span data-role={row.variant.role} data-standing={row.variant.standing ?? ""} style={wrap} data-testid="semev-paths-variant-row">
          {row.variant.role === "candidate" ? t("semev_paths_variant_row_candidate", { count: row.variant.siblings }) : t("semev_paths_variant_row_sibling", { of: row.variant.of })}
          {row.variant.searchState ? <span className="muted"> · {t(`semev_paths_search_${word(row.variant.searchState)}`)}</span> : null}
        </span>
      ) : null}
    </span>
  );
}

const view: EvidenceSectionView = { id: "paths", Section, Finding };
export default view;
