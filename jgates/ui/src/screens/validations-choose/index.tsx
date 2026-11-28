import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api";
import { ErrorNotice, Loading, Pill, useAsync } from "../../components/common";
import { Icon } from "../../components/icons";
import { useToast } from "../../components/Toast";
import { navigate } from "../../app/route";
import { useShell } from "../../app/shell-context";
import { t, tOr } from "../../i18n";
import type { ScreenMeta } from "../../registry";
import { EMPTY_REQUEST, readRequest, writeRequest, type ValidationRequest } from "../validations-review/request";
import { CapabilityRow, capabilityStates, countStates, summaryText, type StateContext } from "../validations-review/capability-states";
import { GateTargetChoice, SaveDefaultButton, savedRequest, targetProblem, useDefaultSaver, type ChooseSelection } from "../validations-review/gate-target";
import { PlanMascots } from "../validations-review/plan-mascots";
import { ActionBar, FlowSteps, Fold, PageHeader } from "../../components/page";
import { qualitySteps } from "../../components/flows";
import { readScope, writeScope, type ScopeChoices } from "../semantic-setup/choices";
import "./choose.css";

export const screen: ScreenMeta = { id: "validations-choose", path: "/validations/choose", area: "validations", navLabel: "vch_nav", navPath: "/validations/choose", order: 31, icon: "sliders" };

const capLabel = (cap: string): string => tOr(`vrev_cap_${cap.replace(/[^a-z0-9]+/gi, "_")}`, cap);
const catLabel = (cat: string | null): string => (cat ? tOr(`vrev_cat_${cat}`, cat) : t("vrev_cat_none"));

/**
 * The starting scope of the AI review for a target chosen here (the same correspondence as the core's
 * semanticScopeFromQuality): a folder is the selected subject, a commit range is an incremental scope with its two
 * references, the whole workspace is the full scope. The rest of the stored scope (exclusions, uncommitted files) stays
 * as the person left it in the setup. The setup reads it with readScope() when it opens.
 */
export function semanticScopeOf(request: ValidationRequest, current: ScopeChoices): ScopeChoices {
  switch (request.target) {
    case "paths":
      return { ...current, mode: "selected", subjects: request.path.trim(), subsystems: "" };
    case "changed":
      return { ...current, mode: "incremental", base: request.base.trim(), target: "" };
    case "last-commit":
      return { ...current, mode: "incremental", base: "HEAD~1", target: "HEAD" };
    case "compare":
    case "pr":
      return { ...current, mode: "incremental", base: request.base.trim(), target: request.head.trim() };
    default:
      return { ...current, mode: "full" };
  }
}

interface CapRow {
  capability: string;
  category: string | null;
  enabled: boolean;
  required: boolean;
  tools: string[];
}

/** One row per capability of the plan of the chosen profile, grouped by category. */
function rowsOf(plan: any): Array<[string | null, CapRow[]]> {
  const rows = new Map<string, CapRow>();
  for (const item of [...plan.groups.willRun, ...plan.groups.notApplicableOrDisabled] as any[]) {
    if (item.availability?.status === "not_executable") continue;
    for (const capability of (item.capabilities ?? []) as string[]) {
      const row: CapRow = rows.get(capability) ?? { capability, category: item.category ?? null, enabled: false, required: false, tools: [] };
      row.enabled ||= item.state.enabled === true;
      row.required ||= item.state.enabled === true && item.requirement === "required";
      if (!row.tools.includes(item.label)) row.tools.push(item.label);
      rows.set(capability, row);
    }
  }
  const byCategory = new Map<string | null, CapRow[]>();
  for (const row of rows.values()) byCategory.set(row.category, [...(byCategory.get(row.category) ?? []), row]);
  return [...byCategory.entries()].sort(([a], [b]) => String(a).localeCompare(String(b)));
}

function Customize({ profile, skip, onSkip, onSaved }: { profile: any; skip: string[]; onSkip: (next: string[]) => void; onSaved: (id: string | null) => void }) {
  const toast = useToast();
  const { info } = useShell();
  // Governed mode: the server refuses to write the profiles; both saves say why before the click. Switching a check
  // off for this run only is not a write and stays available.
  const governed = info?.mode === "governed";
  // The plan of the chosen profile as it is, to know what the profile asks for; not kept as the last plan.
  const base = useAsync(() => api("POST", "/api/plans", { profile: profile.ref, scope: "full", preview: true }), `choose-base:${profile.ref}`);
  const [naming, setNaming] = useState(false);
  const [newId, setNewId] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const plan = (base.data as any)?.plan;
  const rows = useMemo(() => (plan ? rowsOf(plan) : []), [plan]);
  const removed = useMemo(() => {
    const out: CapRow[] = [];
    for (const [, list] of rows) for (const row of list) if (skip.includes(`capability:${row.capability}`)) out.push(row);
    return out;
  }, [rows, skip]);
  const requiredRemoved = removed.some((r) => r.required);
  // Every capability of the catalog with its state: what runs can be switched off for this run (checkbox); what does
  // not apply here or is off in the profile says why, with the action that turns it on.
  const groups = useMemo(() => (plan ? capabilityStates(plan, (base.data as any)?.review?.catalog ?? null) : []), [plan, base.data]);
  const counts = countStates(groups);
  const byCapability = useMemo(() => new Map(rows.flatMap(([, list]) => list.map((r) => [r.capability, r] as const))), [rows]);
  const ctx: StateContext = { profile: profile.origin === "project" ? String(profile.id) : null, onChanged: base.reload };

  function toggle(row: CapRow, on: boolean) {
    const selector = `capability:${row.capability}`;
    onSkip(on ? skip.filter((s) => s !== selector) : [...new Set([...skip, selector])]);
  }

  async function save(mode: "create" | "update") {
    setBusy(true);
    setFailure(null);
    try {
      const id = mode === "create" ? newId.trim() : profile.id;
      await api("POST", "/api/validations/profile", { mode, id, skip, ...(mode === "create" ? { from: profile.ref } : {}) });
      toast(t(mode === "create" ? "vch_saved_new" : "vch_saved_current", { id }), "ok");
      setNaming(false);
      setNewId("");
      onSaved(id);
    } catch (e) {
      setFailure(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Fold summary={t("vch_customize_title")} icon="edit" testId="customize">
      <div className="stack">
        <p className="muted">{t("vch_customize_lead", { profile: profile.label ?? profile.id })}</p>
        {base.loading ? <p className="spinner-text" role="status">{t("plan_building")}</p> : null}
        {base.error ? <ErrorNotice error={base.error} onRetry={base.reload} /> : null}
        {plan ? <p className="small" data-testid="capability-summary">{summaryText(counts)}</p> : null}
        {groups.map((group) => (
          <fieldset key={group.id} style={{ border: 0, padding: 0, margin: 0 }} data-category={group.id}>
            <legend>
              <strong>{group.label}</strong>
            </legend>
            <ul className="capst-list">
              {group.items.map((state) => {
                const row = byCapability.get(state.id);
                if (state.kind !== "run" || !row) return <CapabilityRow key={state.id} state={state} ctx={ctx} />;
                const off = skip.includes(`capability:${row.capability}`);
                const checked = row.enabled && !off;
                return (
                  <li key={row.capability} className="capst-row" data-testid="capability-state" data-capability={state.id} data-state={off ? "off" : "run"}>
                    <label className="row" style={{ gap: 8, alignItems: "flex-start" }}>
                      <input type="checkbox" checked={checked} disabled={!row.enabled} onChange={(e) => toggle(row, e.target.checked)} />
                      <span>
                        {state.label} <span className="muted small">({row.tools.join(", ")})</span>
                        {row.required ? <span className="small"> · {t("vrev_req_required")}</span> : state.when === "available" ? <span className="small muted"> · {t("vch_when_available")}</span> : null}
                        {off ? <span className="small muted"> · {t("capst_off_run")}</span> : null}
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          </fieldset>
        ))}
        {removed.length > 0 ? (
          <div className="notice warn" role="status" data-testid="reduced-warning">
            <Icon name="alert" />
            <div>
              <strong>{t("vch_reduced_title")}</strong>
              <div>{t(requiredRemoved ? "vch_reduced_required" : "vch_reduced_optional", { list: removed.map((r) => capLabel(r.capability)).join(", ") })}</div>
              <div className="muted small">{t("vch_reduced_scope")}</div>
            </div>
          </div>
        ) : (
          <p className="muted small">{t("vch_customize_nothing")}</p>
        )}
        {failure ? <ErrorNotice error={failure} /> : null}
        <div className="row wrap">
          {naming ? (
            <>
              <label className="row" style={{ gap: 6 }}>
                <span>{t("vch_new_profile_id")}</span>
                <input value={newId} onChange={(e) => setNewId(e.target.value)} pattern="[a-z0-9][a-z0-9._-]*" aria-describedby="vch-id-help" />
              </label>
              <button type="button" className="btn primary" disabled={busy || newId.trim() === ""} onClick={() => save("create")}>
                <Icon name="plus" />
                {t("vch_save_create")}
              </button>
              <button type="button" className="btn" onClick={() => setNaming(false)}>
                <Icon name="x" />
                {t("vch_cancel")}
              </button>
              <span id="vch-id-help" className="muted small">
                {t("vch_new_profile_help")}
              </span>
            </>
          ) : (
            <>
              <button type="button" className="btn" disabled={skip.length === 0 || busy || governed} onClick={() => setNaming(true)} aria-describedby={governed ? "vch-governed-save" : undefined} data-testid="save-as-profile">
                <Icon name="plus" />
                {t("vch_save_as_profile")}
              </button>
              <button type="button" className="btn" disabled={skip.length === 0 || busy || governed || profile.origin !== "project"} onClick={() => save("update")} aria-describedby={governed ? "vch-governed-save" : undefined} data-testid="save-in-current">
                <Icon name="check" />
                {t("vch_save_in_current")}
              </button>
              {governed ? (
                <span className="muted small" id="vch-governed-save" data-testid="governed-save-note">
                  {t("vch_governed_save", { policy: info?.governed?.policy ?? "" })}
                </span>
              ) : profile.origin !== "project" && skip.length > 0 ? (
                <span className="muted small">{t("vch_builtin_note")}</span>
              ) : null}
            </>
          )}
        </div>
      </div>
    </Fold>
  );
}

export default function ChooseScreen() {
  const { info } = useShell();
  const [request, setRequest] = useState<ValidationRequest>(() => readRequest());
  const [version, setVersion] = useState(0);
  const data = useAsync(() => api("GET", "/api/validations/choose"), `choose:${version}`);
  const choose = data.data as any;
  // A starter profile the project already redefines (init writes them to profiles.yml) is shown once, as the project's.
  const all: any[] = choose?.profiles ?? [];
  const profiles = all.filter((p) => p.origin === "project" || !all.some((q) => q.origin === "project" && q.id === p.id));
  const selectedId = request.profile ?? choose?.default ?? null;
  const selected = profiles.find((p) => p.ref === selectedId || p.id === selectedId) ?? null;

  useEffect(() => {
    if (choose && request.profile === null && choose.default) setRequest((r) => ({ ...r, profile: choose.default }));
  }, [choose, request.profile]);
  // Nothing was chosen yet in this session: the project's saved default (gate and target) is the starting point.
  const seeded = useRef(false);
  useEffect(() => {
    if (!choose || seeded.current) return;
    seeded.current = true;
    if (JSON.stringify({ ...readRequest(), profile: null }) === JSON.stringify({ ...EMPTY_REQUEST, profile: null })) setRequest((r) => ({ ...r, ...savedRequest(choose.saved) }));
  }, [choose]);

  const mascotPreview = useAsync(() => selected ? api("POST", "/api/plans", { profile: selected.ref, scope: "full", skip: request.skip, preview: true }) : Promise.resolve(null), `mascot-preview:${selected?.ref}:${request.skip.join(",")}:${version}`);

  const set = (patch: Partial<ValidationRequest>) => setRequest((r) => ({ ...r, ...patch }));
  const git = info?.git ?? null;
  // A folder target without a folder (or a pull request without its two branches) cannot be reviewed; it is refused here.
  const pathMissing = targetProblem(request) !== null;
  // "Salvar como padrão do projeto" sits in the ActionBar; the choice above shares its state (and its note).
  const saver = useDefaultSaver(request, () => setVersion((n) => n + 1));

  // Semantic alone uses no Quality profile, check or criteria: those controls are hidden, with the reason, and only the
  // target travels on (as the starting scope of the AI review's setup).
  const semanticOnly = request.gates === "semantic";
  const canContinue = (semanticOnly || selected !== null) && !pathMissing;

  /**
   * "Continuar" and the "Plano" step: the same validation (a folder or the two references of a pull request are needed)
   * and the same storage of the request, so the next screen opens with what was chosen here.
   */
  function review() {
    if (!canContinue) {
      const problem = targetProblem(request);
      document.getElementById(problem === "path" ? "vch-path" : problem === "refs" ? (request.base.trim() === "" ? "vch-pr-base" : "vch-pr-head") : "vch-continue")?.focus();
      return;
    }
    writeRequest(request);
    if (semanticOnly) {
      // Semantic only has its own setup (scope, methods, rigor) and needs no Quality profile or history.
      writeScope(semanticScopeOf(request, readScope()));
      navigate("/semantic/setup");
      return;
    }
    navigate("/validations/review");
  }
  const steps = qualitySteps().map((step) => (step.id === "plan" ? { ...step, onSelect: review } : step));

  const profileName = selected ? String(selected.label ?? selected.id) : "-";

  return (
    <div className="stack">
      <PageHeader icon="play" title={t("vch_title")} purpose={t("vch_lead")} />
      <FlowSteps steps={steps} current="choose" label={t("flow_quality_label")} />
      {data.loading ? <Loading /> : null}
      {data.error ? <ErrorNotice error={data.error} onRetry={data.reload} /> : null}

      <section className="vch-workspace" aria-labelledby="vch-workspace">
        <h2 id="vch-workspace" className="eyebrow">
          {t("vch_workspace_title")}
        </h2>
        <dl className="vch-facts">
          <div className="vch-fact">
            <dt>
              <Icon name="folder" />
              {t("vch_workspace_path")}
            </dt>
            <dd>{info?.workspace.path ?? "-"}</dd>
          </div>
          <div className="vch-fact">
            <dt>
              <Icon name="branch" />
              {t("vch_workspace_branch")}
            </dt>
            <dd>{git ? (git.detached ? t("vch_detached") : (git.branch ?? "-")) : t("vch_no_git")}</dd>
          </div>
          <div className="vch-fact">
            <dt>
              <Icon name="flag" />
              {t("vch_workspace_commit")}
            </dt>
            <dd>
              <code>{git?.commit ? git.commit.slice(0, 12) : "-"}</code>
            </dd>
          </div>
        </dl>
        {git?.dirty ? (
          <div className="notice warn" role="status" data-testid="dirty-warning">
            <Icon name="alert" />
            <span>{t("vch_dirty")}</span>
          </div>
        ) : null}
      </section>

      <GateTargetChoice request={request} set={set} data={choose as ChooseSelection | null} git={git} idPrefix="vch" onSaved={() => setVersion((n) => n + 1)} layout="cards" saver={saver} />

      {semanticOnly ? (
        <div className="notice" role="status" data-testid="semantic-only-note">
          <Icon name="info" />
          <span>{t("vch_semantic_only_note")}</span>
        </div>
      ) : null}

      {semanticOnly ? null : <PlanMascots snapshot={(mascotPreview.data as any)?.mascots} loading={mascotPreview.loading} />}

      {semanticOnly ? null : (
      <Fold summary={t("vch_profile_fold", { profile: profileName })} icon="sliders" testId="profile-fold">
        <section className="stack" aria-labelledby="vch-profiles">
          <h2 id="vch-profiles">{t("vch_profiles_title")}</h2>
          <ul className="grid" style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))" }} data-testid="profile-cards">
            {profiles.map((p) => {
              const active = selected?.ref === p.ref;
              return (
                <li key={p.ref}>
                  <label className="card flat stack" style={{ height: "100%", cursor: "pointer", borderColor: active ? "var(--accent)" : undefined }} data-profile={p.id}>
                    <span className="row">
                      <input type="radio" name="vch-profile" value={p.id} checked={active} onChange={() => set({ profile: p.ref, skip: [] })} />
                      <strong>{p.label ?? p.id}</strong>
                      {p.isDefault ? <Pill tone="green">{t("vch_default")}</Pill> : null}
                    </span>
                    <span className="muted small">{p.description ?? t("vch_profile_no_description")}</span>
                    <span className="muted small">
                      {p.id}
                      {p.extends ? ` · ${t("vch_extends", { base: p.extends })}` : ""}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        </section>

        {choose ? (
          <section className="stack" aria-labelledby="vch-criteria" data-testid="criteria">
            <div className="between wrap">
              <h2 id="vch-criteria">{t("vch_criteria_title")}</h2>
              <a className="btn" href="#/policy">
                <Icon name="sliders" />
                {t("vch_criteria_adjust")}
              </a>
            </div>
            {choose.criteria.present ? (
              <>
                <p>{t("vch_criteria_summary", { rules: choose.criteria.rules.length, evidence: choose.criteria.requiredEvidence, exceptions: choose.criteria.exceptions })}</p>
                {choose.criteria.rules.length > 0 ? (
                  <ul style={{ margin: 0, paddingLeft: 18 }}>
                    {(choose.criteria.rules as any[]).map((r) => (
                      <li key={r.rule}>
                        <code>{r.rule}</code>
                        {r.threshold !== null ? ` · ${t("vch_criteria_threshold", { value: r.threshold })}` : ""}
                        {r.severity ? ` · ${t("vch_criteria_severity", { value: r.severity })}` : ""}
                        {r.locked ? ` · ${t("vch_criteria_locked")}` : ""}
                        {!r.enabled ? ` · ${t("vch_criteria_off")}` : ""}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </>
            ) : (
              <p>{t("vch_criteria_default")}</p>
            )}
          </section>
        ) : null}
      </Fold>
      )}

      {selected && !semanticOnly ? <Customize key={selected.ref} profile={selected} skip={request.skip} onSkip={(skip) => set({ skip })} onSaved={(id) => { setVersion((n) => n + 1); set({ skip: [], ...(id ? { profile: id } : {}) }); }} /> : null}

      <ActionBar
        secondary={<SaveDefaultButton saver={saver} idPrefix="vch" label={t("gtc_save_project_default")} />}
        primary={
          <>
            {semanticOnly ? null : (
              <span className="muted small" data-testid="choose-profile">
                {t("vch_profile_line", { profile: profileName })}{" "}
                <a href="#/config">{t("vch_profile_change")}</a>
              </span>
            )}
            {request.skip.length > 0 && !semanticOnly ? <span className="muted small">{t(request.skip.length === 1 ? "vch_skip_count_one" : "vch_skip_count", { count: request.skip.length })}</span> : null}
            <button type="button" id="vch-continue" className="btn primary" onClick={review} disabled={!canContinue} aria-describedby={targetProblem(request) === "path" ? "vch-path-problem" : undefined}>
              <Icon name="arrow" />
              {t(request.gates === "semantic" ? "vch_review_semantic" : "vch_review")}
            </button>
          </>
        }
      />
    </div>
  );
}

