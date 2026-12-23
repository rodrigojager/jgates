// The ASVS coverage map (PLAN-asvs.md section 6): five counters that filter, one row per requirement with its state and the
// reason, the checks behind an opened row, the level switch, and "Não se aplica" with a required reason, a preview of the
// entry and an undo. The map is read from GET /api/coverage/asvs (the same answer as `jgates coverage asvs --json`); every
// write goes through POST /api/coverage/asvs/decisions (`preview: true` first). The requirement text is the official English
// text, marked as English and shown with its attribution. Nothing here says the project complies, and no figure is a
// percentage: the counters are plain counts.
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api";
import { useShell } from "../../app/shell-context";
import { currentQuery } from "../../app/route";
import { ErrorNotice, Loading, Pill, Updating, useAsync } from "../../components/common";
import { formatDate } from "../../components/format";
import { Icon, type IconName } from "../../components/icons";
import { PageHeader } from "../../components/page";
import { getLocale, t, tOr } from "../../i18n";
import type { ScreenMeta } from "../../registry";
import { NotApplicableDialog, type Target } from "./NotApplicableDialog";
import "./coverage-asvs.css";

export const screen: ScreenMeta = { id: "coverage-asvs", path: "/validations/coverage/asvs", area: "validations", navLabel: "asvs_nav", navPath: "/validations/coverage/asvs", order: 6, icon: "check-circle" };

type State = "examined" | "unexamined" | "unsupported" | "not-applicable" | "awaiting-evidence";
const STATES: State[] = ["examined", "unexamined", "unsupported", "not-applicable", "awaiting-evidence"];
const TOTAL_KEY: Record<State, "examined" | "unexamined" | "unsupported" | "notApplicable" | "awaitingEvidence"> = {
  examined: "examined",
  unexamined: "unexamined",
  unsupported: "unsupported",
  "not-applicable": "notApplicable",
  "awaiting-evidence": "awaitingEvidence",
};
const STATE_ICON: Record<State, IconName> = { examined: "check", unexamined: "hourglass", unsupported: "stop", "not-applicable": "info", "awaiting-evidence": "lock" };
const LEVELS = [1, 2, 3] as const;
const key = (state: string): string => state.replace(/-/g, "_");

interface Check {
  id: string;
  class?: "review";
  category?: string;
  unit: string;
  covers: string;
  misses: string;
  depth: string;
  basis: string;
  status: string;
  ran: boolean;
  code: string;
  reason: string;
  runId: string | null;
  reused: boolean;
  openFindings: number | null;
  /** Three independent counts, never added together. */
  openBlocking?: number | null;
  openInformational?: number | null;
  openReview?: number | null;
  language?: string;
  /** False for a rule of a language the project lacks: not shown and not counted. */
  relevant: boolean;
}

/** A proposed "not applicable" decision: JGates only suggests it, the user confirms it. */
export interface Suggestion {
  kind: string;
  tags?: string[];
  languages?: string[];
  reason: string;
}

export interface Row {
  id: string;
  chapter: string;
  section: string;
  level: number;
  text: string;
  state: State;
  code: string;
  reason: string;
  basis: string | null;
  evidence: string;
  checks: Check[];
  notes?: Array<{ language: string; kind: "protected-by-library" | "not-applicable-to-language"; family: string; why: string; label: string }>;
  decision: { id: string; reason: string; recorded: string; scope: "requirement" | "section" | "chapter" } | null;
  suggestion?: Suggestion;
}

interface Totals {
  rows: number;
  examined: number;
  examinedDeterministic: number;
  examinedAiOnly: number;
  unexamined: number;
  unsupported: number;
  notApplicable: number;
  awaitingEvidence: number;
}

interface RunRef {
  runId: string;
  revision: string | null;
}

export interface AsvsMap {
  source: { name: string; version: string; licence: string; licenceUrl: string; sourceUrl: string; attribution: string };
  asvsVersion: string;
  level: 1 | 2 | 3;
  levelSource: string;
  deterministicOnly: boolean;
  statement: string;
  runs: { quality: RunRef | null; semantic: Array<RunRef & { methods: string[] }> };
  warnings: Array<{ code: string; message: string }>;
  decisions: { file: string; exists: boolean; revision: string; level: number | null; notApplicable: number; problem: string | null };
  totals: Totals;
  chapters: Array<AsvsGroup & { sections: AsvsGroup[] }>;
  requirements: Row[];
}

interface AsvsGroup {
  id: string;
  name: string;
  totals: Totals;
  suggestion?: Suggestion;
  decision?: { id: string; reason: string; recorded: string };
}

interface UndoInfo {
  undo: { file: string; expectedRevision: string; previous: string | null };
  what: string;
}

export default function CoverageAsvsScreen() {
  const shell = useShell();
  const governed = shell.info?.mode === "governed";
  const query = useMemo(() => currentQuery(), []);
  const [viewLevel, setViewLevel] = useState<number | null>(() => {
    const n = Number(query.get("level"));
    return n === 1 || n === 2 || n === 3 ? n : null;
  });
  const [deterministicOnly, setDeterministicOnly] = useState(false);
  const [withSuggestion, setWithSuggestion] = useState(false);
  // `requirement=<id>` in the query of the route: that row opens and takes the focus.
  const focusId = query.get("requirement") ?? "";
  const [filter, setFilter] = useState<State | null>(null);
  const [target, setTarget] = useState<Target | null>(null);
  const [undo, setUndo] = useState<UndoInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const [savedLevel, setSavedLevel] = useState<number | null>(null);
  const run = query.get("run") ?? "";
  const semanticRun = query.get("semanticRun") ?? "";

  const lang = getLocale();
  const params = new URLSearchParams({ lang });
  if (viewLevel !== null) params.set("level", String(viewLevel));
  if (deterministicOnly) params.set("deterministicOnly", "true");
  if (withSuggestion) params.set("withSuggestion", "true");
  if (run) params.set("run", run);
  if (semanticRun) params.set("semanticRuns", semanticRun);
  const url = `/api/coverage/asvs?${params.toString()}`;
  const loaded = useAsync(() => api<AsvsMap>("GET", url), `asvs:${url}`);
  const map = loaded.data;

  // A linked requirement of a higher level than the view is out of the answer: widen the view (it records nothing) once.
  const [widened, setWidened] = useState(false);
  useEffect(() => {
    if (!map || !focusId || widened) return;
    if (!map.requirements.some((r) => r.id === focusId) && map.level < 3 && viewLevel !== 3) {
      setWidened(true);
      setViewLevel(3);
    }
  }, [map, focusId, widened, viewLevel]);

  const guarded = async (work: () => Promise<void>): Promise<void> => {
    setSavedLevel(null);
    setBusy(true);
    setActionError(null);
    try {
      await work();
    } catch (e) {
      setActionError(e);
    } finally {
      setBusy(false);
    }
  };

  const chooseLevel = (level: number): void => {
    setSavedLevel(null);
    // The switch records the project's choice when the project may be written; in governed mode it only changes the view.
    if (governed || !map || map.decisions.level === level || (map.decisions.level === null && level === 1 && !map.decisions.exists)) {
      setViewLevel(level);
      return;
    }
    // Written first, then shown: the map that follows is read after the write, so it carries the file's new revision.
    void guarded(async () => {
      await api("POST", `/api/coverage/asvs/decisions?lang=${lang}`, { action: "level", level, expectedRevision: map.decisions.revision });
      setSavedLevel(level);
      // The undo on screen puts back the file as it was before this write: it would be refused now.
      setUndo(null);
      if (viewLevel === level) loaded.reload();
      else setViewLevel(level);
    });
  };

  const openDecision = (next: Target): void => {
    setSavedLevel(null);
    setTarget(next);
  };

  const changeFilter = (next: State | null): void => {
    setSavedLevel(null);
    setFilter(next);
  };

  const doUndo = (): void => {
    if (!undo) return;
    void guarded(async () => {
      await api("POST", `/api/coverage/asvs/undo?lang=${lang}`, { undo: undo.undo });
      setUndo(null);
      loaded.reload();
    });
  };

  const removeDecision = (id: string): void => {
    if (!map) return;
    void guarded(async () => {
      const r = await api("POST", `/api/coverage/asvs/decisions?lang=${lang}`, { action: "remove", id, expectedRevision: map.decisions.revision });
      setUndo({ undo: r.undo, what: t("asvs_removed", { id }) });
      loaded.reload();
    });
  };

  const rows = map ? map.requirements.filter((r) => filter === null || r.state === filter) : [];
  const byChapter = useMemo(() => {
    const out = new Map<string, Map<string, Row[]>>();
    for (const r of rows) {
      const sections = out.get(r.chapter) ?? new Map<string, Row[]>();
      sections.set(r.section, [...(sections.get(r.section) ?? []), r]);
      out.set(r.chapter, sections);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, filter]);

  return (
    <div className="stack" data-testid="asvs-screen">
      <PageHeader
        icon="shield"
        title={t("asvs_title")}
        purpose={<span data-testid="asvs-statement">{map?.statement ?? t("asvs_statement")}</span>}
        actions={
          <a className="btn" href="#/validations">
            <Icon name="back" />
            {t("asvs_back")}
          </a>
        }
      />

      {loaded.loading && !map ? <Loading /> : null}
      {loaded.error ? <ErrorNotice error={loaded.error} onRetry={loaded.reload} /> : null}
      {actionError ? <ErrorNotice error={actionError} /> : null}
      {!governed && savedLevel !== null ? (
        <div className="notice ok" role="status">
          <Icon name="check" />
          <p>{t("asvs_level_saved", { level: savedLevel })}</p>
        </div>
      ) : null}
      {governed ? (
        <div className="notice" role="status" id="asvs-governed-note" data-testid="asvs-governed-note">
          <Icon name="lock" />
          <p>{t("asvs_na_governed")}</p>
        </div>
      ) : null}

      {map ? (
        <div className="stack" aria-busy={loaded.reloading}>
          <Updating active={loaded.reloading} />
          <section className="card stack" aria-labelledby="asvs-header-title" data-testid="asvs-header">
            <h2 id="asvs-header-title">{t("asvs_standard", { version: map.asvsVersion })}</h2>
            <div className="asvs-controls">
              <div role="group" aria-label={t("asvs_level_label")} className="asvs-levels" data-testid="asvs-levels">
                {/* aria-disabled, not disabled, while a write runs: the pressed button keeps the keyboard focus. */}
                {LEVELS.map((level) => (
                  <button type="button" key={level} className="btn" aria-pressed={map.level === level} aria-disabled={busy || undefined} data-testid={`asvs-level-${level}`} onClick={() => !busy && chooseLevel(level)}>
                    <Icon name="shield" />
                    {t("asvs_level", { level })}
                  </button>
                ))}
              </div>
              <label className="asvs-switch">
                <input type="checkbox" checked={deterministicOnly} onChange={(e) => { setSavedLevel(null); setDeterministicOnly(e.target.checked); }} data-testid="asvs-deterministic-only" />
                <span>{t("asvs_deterministic_only")}</span>
              </label>
              <label className="asvs-switch">
                <input type="checkbox" checked={withSuggestion} onChange={(e) => { setSavedLevel(null); setWithSuggestion(e.target.checked); }} data-testid="asvs-with-suggestion" />
                <span>{t("asvs_only_suggestion")}</span>
              </label>
            </div>
            <p className="small muted" data-testid="asvs-level-source">
              {governed ? t("asvs_level_governed") : savedLevel === null || (map.level === savedLevel && map.levelSource === "project")
                ? t(`asvs_level_source_${map.levelSource}`, { level: map.level }) : null}
            </p>
            <dl className="kv" data-testid="asvs-runs">
              <dt>{t("asvs_run_quality")}</dt>
              <dd>
                {map.runs.quality ? (
                  <a href={`#/validations/result/${encodeURIComponent(map.runs.quality.runId)}`} data-testid="asvs-run-quality">
                    {map.runs.quality.runId}
                  </a>
                ) : (
                  <span data-testid="asvs-no-quality">{t("asvs_no_quality")}</span>
                )}
              </dd>
              <dt>{t("asvs_run_semantic")}</dt>
              <dd>
                {map.runs.semantic.length === 0 ? (
                  <span data-testid="asvs-no-semantic">{t("asvs_no_semantic")}</span>
                ) : (
                  <ul className="asvs-plain-list">
                    {map.runs.semantic.map((s) => (
                      <li key={s.runId}>
                        <a href={`#/semantic/results/${encodeURIComponent(s.runId)}`} data-testid="asvs-run-semantic">
                          {s.runId}
                        </a>
                      </li>
                    ))}
                  </ul>
                )}
              </dd>
            </dl>
            {map.warnings.map((w) => (
              <div className="notice warn" role="status" key={w.code} data-testid="asvs-warning">
                <Icon name="alert" />
                <p>{w.message}</p>
              </div>
            ))}
            {map.decisions.problem ? (
              <div className="notice warn" role="status" data-testid="asvs-decisions-problem">
                <Icon name="alert" />
                <p>{t("asvs_decisions_problem", { file: map.decisions.file, problem: map.decisions.problem })}</p>
              </div>
            ) : null}
          </section>

          <section aria-labelledby="asvs-counters-title" className="stack">
            <h2 id="asvs-counters-title" className="sr-only">
              {t("asvs_counters_title")}
            </h2>
            <div className="asvs-counters" role="group" aria-label={t("asvs_counters_label")} data-testid="asvs-counters">
              {STATES.map((state) => (
                <button type="button" key={state} className={`asvs-counter s-${key(state)}`} aria-pressed={filter === state} data-testid={`asvs-counter-${state}`} data-count={map.totals[TOTAL_KEY[state]]} onClick={() => changeFilter(filter === state ? null : state)}>
                  <span className="asvs-counter-count">{map.totals[TOTAL_KEY[state]]}</span>
                  <span className="asvs-counter-name">
                    <Icon name={STATE_ICON[state]} />
                    {t(`asvs_state_${key(state)}`)}
                  </span>
                  {state === "examined" ? <span className="small muted">{t("asvs_examined_split", { deterministic: map.totals.examinedDeterministic, ai: map.totals.examinedAiOnly })}</span> : null}
                </button>
              ))}
            </div>
            <p className="small" role="status" data-testid="asvs-shown">
              {withSuggestion ? t("asvs_shown_suggestions", { count: rows.length }) : filter === null ? t("asvs_shown_all", { count: rows.length }) : t("asvs_shown_filtered", { count: rows.length, state: t(`asvs_state_${key(filter)}`) })}
              {filter !== null ? (
                <>
                  {" "}
                  <button type="button" className="btn" onClick={() => changeFilter(null)} data-testid="asvs-filter-clear">
                    <Icon name="x" />
                    {t("asvs_filter_clear")}
                  </button>
                </>
              ) : null}
            </p>
          </section>

          {undo ? (
            <div className="notice" role="status" data-testid="asvs-undo-bar">
              <Icon name="info" />
              <div className="grow row wrap">
                <strong>{undo.what}</strong>
                <button type="button" className="btn" disabled={busy} onClick={doUndo} data-testid="asvs-undo">
                  <Icon name="back" />
                  {t("asvs_undo")}
                </button>
              </div>
            </div>
          ) : null}

          {map.chapters.map((chapter) => {
            const sections = byChapter.get(chapter.id);
            if (!sections) return null;
            return (
              <section key={chapter.id} className="stack asvs-chapter" aria-labelledby={`asvs-ch-${chapter.id}`} data-testid={`asvs-chapter-${chapter.id}`}>
                <div className="asvs-heading">
                  <h2 id={`asvs-ch-${chapter.id}`}>
                    {chapter.id} {chapter.name}
                  </h2>
                  <GroupDecision group={chapter} kind="chapter" governed={governed} busy={busy} onOpen={openDecision} onRemove={removeDecision} />
                </div>
                {chapter.decision ? <p className="small muted">{t("asvs_decision", { id: chapter.id, date: formatDate(chapter.decision.recorded), reason: chapter.decision.reason })}</p> : null}
                {chapter.suggestion ? <SuggestionLine id={chapter.id} label={`${chapter.id} ${chapter.name}`} kind="chapter" suggestion={chapter.suggestion} governed={governed} busy={busy} onOpen={openDecision} /> : null}
                {chapter.sections.map((section) => {
                  const list = sections.get(section.id);
                  if (!list) return null;
                  return (
                    <div key={section.id} className="stack asvs-section" role="group" aria-labelledby={`asvs-sec-${section.id}`} data-testid={`asvs-section-${section.id}`}>
                      <div className="asvs-heading">
                        <h3 id={`asvs-sec-${section.id}`}>
                          {section.id} {section.name}
                        </h3>
                        <GroupDecision group={section} kind="section" governed={governed} busy={busy} onOpen={openDecision} onRemove={removeDecision} />
                      </div>
                      {section.decision ? <p className="small muted">{t("asvs_decision", { id: section.id, date: formatDate(section.decision.recorded), reason: section.decision.reason })}</p> : null}
                      {section.suggestion && !chapter.suggestion ? <SuggestionLine id={section.id} label={`${section.id} ${section.name}`} kind="section" suggestion={section.suggestion} governed={governed} busy={busy} onOpen={openDecision} /> : null}
                      <ul className="asvs-rows">
                        {list.map((row) => (
                          <RequirementRow key={row.id} row={row} governed={governed} busy={busy} onNotApplicable={openDecision} onRemove={removeDecision} focused={row.id === focusId} sharedSuggestion={Boolean(section.suggestion || chapter.suggestion)} />
                        ))}
                      </ul>
                    </div>
                  );
                })}
              </section>
            );
          })}
          {rows.length === 0 ? <p data-testid="asvs-no-rows">{t("asvs_no_rows")}</p> : null}

          <p className="small muted" data-testid="asvs-attribution">
            {map.source.attribution} (<a href={map.source.licenceUrl} target="_blank" rel="noopener noreferrer">{map.source.licence}</a>, <a href={map.source.sourceUrl} target="_blank" rel="noopener noreferrer">{t("asvs_source_link")}</a>). {t("asvs_text_english")}
          </p>
        </div>
      ) : null}

      {target && map ? (
        <NotApplicableDialog
          target={target}
          revision={map.decisions.revision}
          lang={lang}
          onClose={() => setTarget(null)}
          onWritten={(info) => {
            setUndo({ undo: info.undo, what: t("asvs_recorded", { id: target.id }) });
            setTarget(null);
            loaded.reload();
          }}
        />
      ) : null}
    </div>
  );
}

function GroupDecision({ group, kind, governed, busy, onOpen, onRemove }: { group: AsvsGroup; kind: "chapter" | "section"; governed: boolean; busy: boolean; onOpen: (target: Target) => void; onRemove: (id: string) => void }) {
  const { id, name, decision } = group;
  const label = `${id} ${name}`;
  const action = t(decision ? "asvs_applicable" : "asvs_na");
  return (
    <span className="asvs-na">
      <button type="button" className="btn" disabled={governed || busy} aria-label={`${action}: ${label}`} {...(governed ? { "aria-describedby": "asvs-governed-note" } : {})} data-testid={`asvs-${decision ? "applicable" : "na"}-${id}`} onClick={() => decision ? onRemove(id) : onOpen({ id, label, kind })}>
        <Icon name={decision ? "refresh" : "info"} />
        {action}
      </button>
    </span>
  );
}

function CheckItem({ c }: { c: Check }) {
  // Older answers have only openFindings; it must never turn Review findings into blockers.
  const blocking = c.openBlocking ?? (c.class === "review" ? 0 : c.openFindings);
  const informational = c.openInformational ?? 0;
  const review = c.openReview ?? 0;
  const blockingText = t("asvs_check_open_blocking", { count: blocking ?? 0 });
  return (
    <li className="asvs-check" data-testid="asvs-check" data-status={c.status} data-unit={c.unit}>
      <strong>{c.category ? `${c.id} (${c.category})` : c.id}</strong> · <span>{tOr(`asvs_check_status_${key(c.status)}`, c.status)}</span>
      {c.class === "review" ? <> · <span className="pill" data-testid="asvs-check-review-label">{t("asvs_check_review_label")}</span></> : null}
      <p className="small">{c.reason}</p>
      <dl className="kv small">
        <dt>{t("asvs_check_covers")}</dt>
        <dd>{c.covers}</dd>
        <dt>{t("asvs_check_misses")}</dt>
        <dd>{c.misses}</dd>
        <dt>{t("asvs_check_basis")}</dt>
        <dd>{tOr(`asvs_basis_${key(c.basis)}`, c.basis)}</dd>
        {c.language ? (
          <>
            <dt>{t("asvs_check_files")}</dt>
            <dd data-testid="asvs-check-files">{tOr(`asvs_language_${key(c.language)}`, c.language)}</dd>
          </>
        ) : null}
        {c.ran && blocking !== null ? (
          <>
            <dt>{t("asvs_check_open")}</dt>
            <dd>
              <span data-testid="asvs-check-blocking" data-count={blocking}>
                {c.runId ? (
                  <a href={`#/validations/result/${encodeURIComponent(c.runId)}`} data-testid="asvs-check-link">
                    {blockingText}
                  </a>
                ) : (
                  blockingText
                )}
              </span>
              {" · "}
              <span data-testid="asvs-check-informational" data-count={informational}>
                {t("asvs_check_open_informational", { count: informational })}
              </span>
              {" · "}
              <span data-testid="asvs-check-review" data-count={review}>
                {t("asvs_check_open_review", { count: review })}
              </span>
            </dd>
          </>
        ) : null}
      </dl>
    </li>
  );
}

/** The action of a suggestion: it opens the existing dialog with the reason filled in (editable); never writes by itself. */
function SuggestionAction({ id, label, kind, suggestion, governed, busy, onOpen }: { id: string; label: string; kind: Target["kind"]; suggestion: Suggestion; governed: boolean; busy: boolean; onOpen: (t: Target) => void }) {
  const why = `asvs-sug-why-${id}`;
  return (
    <span className="asvs-na">
      <button type="button" className="btn" disabled={governed || busy} aria-label={`${t("asvs_suggestion_action")}: ${label}`} {...(governed ? { "aria-describedby": why } : {})} data-testid={`asvs-suggestion-action-${id}`} onClick={() => onOpen({ id, label, kind, reason: suggestion.reason })}>
        <Icon name="spark" />
        {t("asvs_suggestion_action")}
      </button>
      {governed ? (
        <span className="small muted" id={why} data-testid={`asvs-suggestion-governed-${id}`}>
          {t("asvs_suggestion_governed")}
        </span>
      ) : null}
    </span>
  );
}

/** A suggestion offered once for a whole section or chapter: one confirmation records it for every requirement. */
function SuggestionLine({ id, label, kind, suggestion, governed, busy, onOpen }: { id: string; label: string; kind: "section" | "chapter"; suggestion: Suggestion; governed: boolean; busy: boolean; onOpen: (t: Target) => void }) {
  return (
    <div className="asvs-suggestion row wrap" data-testid={`asvs-suggestion-${id}`}>
      <p className="small grow" style={{ margin: 0 }}>
        {t(kind === "chapter" ? "asvs_suggestion_all_chapter" : "asvs_suggestion_all_section", { reason: suggestion.reason })}
      </p>
      <SuggestionAction id={id} label={label} kind={kind} suggestion={suggestion} governed={governed} busy={busy} onOpen={onOpen} />
    </div>
  );
}

const TONE: Record<State, "green" | "gold" | "red" | "blue" | undefined> = { examined: "green", unexamined: "gold", unsupported: undefined, "not-applicable": "blue", "awaiting-evidence": "blue" };

function RequirementRow({ row, governed, busy, onNotApplicable, onRemove, focused, sharedSuggestion }: { row: Row; governed: boolean; busy: boolean; onNotApplicable: (t: Target) => void; onRemove: (id: string) => void; focused: boolean; sharedSuggestion: boolean }) {
  const [open, setOpen] = useState(focused);
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!focused) return;
    setOpen(true);
    toggle.current?.focus();
    toggle.current?.scrollIntoView({ block: "center" });
  }, [focused]);
  const panel = `asvs-panel-${row.id}`;
  const own = row.decision !== null && row.decision.id === row.id;
  // A rule of a language the project lacks bears on nothing here: it is not listed (`relevant` absent: an older answer).
  const checks = row.checks.filter((c) => c.relevant !== false);
  // An AI review of the source (`semantic-requirement`) is shown apart from the deterministic checks.
  const isAi = (c: Check): boolean => c.unit === "semantic-requirement" || c.basis === "ai-source-review";
  const deterministic = checks.filter((c) => !isAi(c));
  const ai = checks.filter(isAi);
  return (
    <li className="asvs-row" id={`asvs-requirement-${row.id}`} data-testid={`asvs-row-${row.id}`} data-state={row.state} data-focused={focused || undefined}>
      <div className="asvs-row-head">
        <button type="button" ref={toggle} className="asvs-toggle" aria-expanded={open} aria-controls={panel} onClick={() => setOpen(!open)} data-testid={`asvs-toggle-${row.id}`}>
          <span className={`asvs-chevron${open ? " open" : ""}`}><Icon name="chevron" /></span>
          <strong className="asvs-id">{row.id}</strong>
          <span className="pill" data-testid="asvs-row-level">{t("asvs_level_short", { level: row.level })}</span>
          <Pill {...(TONE[row.state] ? { tone: TONE[row.state] as "green" | "gold" | "red" | "blue" } : {})}>
            <span data-testid="asvs-row-state">{t(`asvs_state_${key(row.state)}`)}</span>
          </Pill>
        </button>
        <span className="asvs-na">
          {row.state === "not-applicable" && own ? (
            <button type="button" className="btn" disabled={governed || busy} onClick={() => onRemove(row.id)} data-testid={`asvs-applicable-${row.id}`}>
              <Icon name="refresh" />
              {t("asvs_applicable")}
            </button>
          ) : (
            <button type="button" className="btn" disabled={governed || busy || row.state === "not-applicable"} aria-label={`${t("asvs_na")}: ${row.id}`} {...(governed ? { "aria-describedby": "asvs-governed-note" } : {})} data-testid={`asvs-na-${row.id}`} onClick={() => onNotApplicable({ id: row.id, label: row.id, kind: "requirement" })}>
              <Icon name="info" />
              {t("asvs_na")}
            </button>
          )}
        </span>
      </div>
      <p className="asvs-text" lang="en" data-testid="asvs-row-text">
        <span className="sr-only">{t("asvs_text_english_sr")} </span>
        {row.text}
      </p>
      <p className="small" data-testid="asvs-row-reason">
        {row.reason}
      </p>
      {row.notes?.length ? (
        <ul className="asvs-plain-list small" data-testid="asvs-row-notes">
          {row.notes.map((note) => (
            <li key={`${note.language}:${note.family}`} data-testid="asvs-language-note">
              <strong>{t(`asvs_note_${key(note.kind)}`)}</strong>{" "}
              <span lang="en">{note.why}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {row.suggestion && !sharedSuggestion ? (
        <div className="asvs-suggestion row wrap" data-testid={`asvs-suggestion-${row.id}`}>
          <p className="small grow" style={{ margin: 0 }}>
            {t("asvs_suggestion", { reason: row.suggestion.reason })}
          </p>
          <SuggestionAction id={row.id} label={row.id} kind="requirement" suggestion={row.suggestion} governed={governed} busy={busy} onOpen={onNotApplicable} />
        </div>
      ) : null}
      {open ? (
        <div id={panel} className="stack asvs-detail" data-testid={`asvs-detail-${row.id}`}>
          {row.decision ? (
            <p className="small" data-testid="asvs-decision">
              {t("asvs_decision", { id: row.decision.id, reason: row.decision.reason, date: formatDate(row.decision.recorded) })}
            </p>
          ) : null}
          {checks.length > 0 ? (
            <>
              {deterministic.length > 0 ? (
                <section className="stack" aria-label={t("asvs_checks_label")} data-testid="asvs-checks-deterministic">
                  {ai.length > 0 ? <h4>{t("asvs_deterministic_checks")}</h4> : null}
                  <ul className="asvs-checks">
                    {deterministic.map((c) => (
                      <CheckItem key={`${c.unit}:${c.id}`} c={c} />
                    ))}
                  </ul>
                </section>
              ) : null}
              {ai.length > 0 ? (
                <section className="stack" aria-label={t("asvs_ai_review_title")} data-testid="asvs-checks-ai">
                  <h4>{t("asvs_ai_review_title")}</h4>
                  <p className="small muted">{t("asvs_ai_review_note")}</p>
                  <ul className="asvs-checks">
                    {ai.map((c) => (
                      <CheckItem key={`${c.unit}:${c.id}`} c={c} />
                    ))}
                  </ul>
                </section>
              ) : null}
            </>
          ) : row.state === "awaiting-evidence" ? (
            <p data-testid="asvs-awaits">{t("asvs_awaits", { kind: tOr(`asvs_evidence_${key(row.evidence)}`, row.evidence) })}</p>
          ) : row.checks.length > 0 ? (
            <p data-testid="asvs-no-check">{t("asvs_no_check_for_languages")}</p>
          ) : (
            <p data-testid="asvs-no-check">{t("asvs_no_check")}</p>
          )}
        </div>
      ) : null}
    </li>
  );
}
