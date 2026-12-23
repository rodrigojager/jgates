import { ProviderFixLink } from "../../components/ProviderFixLink";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ActionBar, FlowSteps, Fold, IconButton, PageHeader } from "../../components/page";
import { qualitySteps } from "../../components/flows";
import { PlanMascots } from "./plan-mascots";
import "./review.css";
import { PreparationGroup, ToolsDownload, preparationSteps, useEnvironmentForReview } from "./preparation";
import { ApiError, api } from "../../api";
import { ErrorNotice, Loading, Pill, useAsync } from "../../components/common";
import { formatNumber } from "../../components/format";
import { Icon, type IconName } from "../../components/icons";
import { useToast } from "../../components/Toast";
import { useShell } from "../../app/shell-context";
import { currentQuery, navigate } from "../../app/route";
import { t, tOr } from "../../i18n";
import { areaLabel, groupByArea, useToolAreas, type ToolArea } from "../../components/tool-areas";
import type { ScreenMeta } from "../../registry";
import { methodName } from "../semantic-results/method-name";
import { handOffToSemanticSetup } from "../semantic-setup/choices";
import { PendingDrafts } from "../tool-area/editbar/pending";
import { TOOLS_DOWNLOAD, blockersOf, unavailableItems, type Blocker } from "./blockers";
import { CapabilityStates, capabilityStates } from "./capability-states";
import { networkLine } from "./network";
import { RIGOR_DEFAULT_CALLS, SEMANTIC_PURPOSES, SEMANTIC_RIGORS, commandBody, equivalentCommand, planBody, readRequest, sequenceBody, sequenceStartBody, writeRequest, type ValidationRequest } from "./request";
import { WaiversSection, applyingWaivers, hasWaiversToShow, type WaiverListing } from "./waivers";
import { ProviderName } from "../../components/brand-icons";

export const screen: ScreenMeta = { id: "validations-review", path: "/validations/review", area: "validations", navLabel: "vrev_nav", navPath: "/validations/review", order: 32, icon: "plan" };

const capLabel = (cap: string): string => tOr(`vrev_cap_${cap.replace(/[^a-z0-9]+/gi, "_")}`, cap);
const catLabel = (cat: string | null): string => (cat ? tOr(`vrev_cat_${cat}`, cat) : t("vrev_cat_none"));

function formatDuration(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return t("vrev_duration_seconds", { n: s });
  return t("vrev_duration_minutes", { n: Math.round(s / 60) });
}

/** The command an item runs: the exact process of the plan, or the scanner command the bridge runs for it. */
function commandOf(item: any): string {
  const effective = item.bridge?.effectiveCommand;
  if (effective) return [effective.executable, ...effective.args].join(" ");
  const c = item.command;
  if (!c) return "";
  return [c.executable, ...c.args].join(" ");
}

function effectsOf(item: any): string[] {
  const e = item.effects ?? {};
  const out: string[] = [];
  out.push(e.readsCode ? t("vrev_effect_reads") : t("vrev_effect_no_read"));
  if (e.mayChangeCode) out.push(t("vrev_effect_changes_code"));
  if (e.executesProjectCode) out.push(t("vrev_effect_executes"));
  if (e.writesOutputs) out.push(t("vrev_effect_outputs"));
  const writes: string[] = e.workspaceWrites ?? [];
  if (writes.length > 0) {
    const files = writes.map((file) => {
      const note = e.workspaceWriteNotes?.[file];
      return typeof note === "string" && note ? t("vrev_effect_write_note", { file, note: tOr(note, note) }) : file;
    });
    out.push(t("vrev_effect_writes", { files: files.join(", ") }));
  }
  // In containers each step says what network it gets: none (guaranteed) or the declared one, with the reason.
  if (item.networkKind === "bridge") out.push(t("vrev_net_bridge", { reason: item.networkReason ?? t("vrev_net_bridge_default") }));
  else if (item.networkKind === "none") out.push(t("vrev_net_none"));
  else out.push(item.network ? t("vrev_effect_network") : t("vrev_effect_offline"));
  return out;
}

function ItemList({ items, label }: { items: any[]; label: string }) {
  return (
    <ul className="stack" style={{ listStyle: "none", padding: 0, margin: 0, gap: 12 }} aria-label={label}>
      {items.map((item) => (
        <li key={item.id} className="stack" style={{ gap: 4 }} data-testid="plan-item" data-item={item.id} data-network={item.networkKind ?? (item.network ? "bridge" : "none")}>
          <div className="row wrap">
            <strong>{item.label}</strong>
            <span className="muted small">
              {(item.languages ?? []).length > 0 ? `${(item.languages as string[]).join(", ")} · ` : ""}
              {capLabel((item.capabilities ?? [])[0] ?? "")}
            </span>
            <Pill tone={item.requirement === "required" ? "blue" : undefined}>{t(`vrev_req_${item.requirement}`)}</Pill>
          </div>
          {commandOf(item) ? (
            <code className="small" style={{ overflowWrap: "anywhere" }}>
              {commandOf(item)}
            </code>
          ) : null}
          <p className="muted small" style={{ margin: 0, overflowWrap: "anywhere" }}>
            {effectsOf(item).join(" · ")}
          </p>
          {item.reason?.message ? (
            <p className="muted small" style={{ margin: 0, overflowWrap: "anywhere" }}>
              {item.reason.message}
            </p>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/**
 * The items of one category, collapsed by area (PHP, Markdown, secrets...) with a count on each header, so that forty
 * linters are forty lines behind a few headers and not a wall. The checks without an area of their own stay listed.
 */
function AreaItemList({ items, label, areaOf }: { items: any[]; label: string; areaOf: (adapter: string | null | undefined) => ToolArea | null }) {
  const groups = groupByArea(items, (i) => areaOf(i.adapter));
  if (groups.every((g) => g.id === "")) return <ItemList items={items} label={label} />;
  return (
    <div className="stack tight">
      {groups.map((g) =>
        g.id === "" ? (
          <ItemList key="none" items={g.items} label={label} />
        ) : (
          <details key={`${g.section}/${g.id}`} className="capst-group" data-testid="area-group" data-area={g.id}>
            <summary>
              <strong>{areaLabel(g.id)}</strong>
              <span className="small muted"> · {t("vrev_group_items", { count: g.items.length })}</span>
            </summary>
            <ItemList items={g.items} label={`${label}: ${areaLabel(g.id)}`} />
          </details>
        ),
      )}
    </div>
  );
}

function groupByCategory(items: any[]): Array<[string | null, any[]]> {
  const map = new Map<string | null, any[]>();
  for (const item of items) {
    const key = item.category ?? null;
    map.set(key, [...(map.get(key) ?? []), item]);
  }
  return [...map.entries()];
}

function describeChange(change: any): string[] {
  const out: string[] = [];
  if (change.profile) out.push(t("vrev_changes_profile", { from: change.profile.from ?? "-", to: change.profile.to ?? "-" }));
  for (const id of change.items.added) out.push(t("vrev_changes_added", { id }));
  for (const id of change.items.removed) out.push(t("vrev_changes_removed", { id }));
  for (const c of change.items.changed) out.push(t("vrev_changes_changed", { id: c.id, fields: c.fields.map((f: any) => f.field).join(", ") }));
  for (const f of [...change.configFiles.added, ...change.configFiles.removed, ...change.configFiles.changed]) out.push(t("vrev_changes_file", { file: f }));
  for (const v of change.versions) out.push(t("vrev_changes_version", { field: v.field, from: String(v.from ?? "-"), to: String(v.to ?? "-") }));
  if (change.network) out.push(t(change.network.to ? "vrev_changes_network_on" : "vrev_changes_network_off"));
  return out;
}

function TieNote({ tie }: { tie: any }) {
  const against = (tie.overridden as any[]).filter((o) => o.layer === tie.decision?.layer);
  return (
    <li>
      <strong>{tie.selector}</strong>: {t("vrev_tie_explain", { layer: tOr(`vrev_layer_${tie.decision?.layer}`, String(tie.decision?.layer ?? "")) })}{" "}
      {t("vrev_tie_decisions", {
        winner: tie.decision ? `${tie.decision.selector}=${String(tie.decision.value)}` : "-",
        others: against.map((o) => `${o.selector}=${String(o.value)}`).join(", ") || "-",
      })}
    </li>
  );
}

export default function ReviewScreen() {
  const [request] = useState(readRequest);
  useEffect(() => {
    if (request.gates === "semantic") handOffToSemanticSetup(request, navigate);
  }, [request]);
  if (request.gates === "semantic") return <Loading />;
  return <ReviewBody initialRequest={request} />;
}

function ReviewBody({ initialRequest }: { initialRequest: ValidationRequest }) {
  const { info } = useShell();
  const areaOf = useToolAreas();
  const toast = useToast();
  const [request, setRequest] = useState(initialRequest);
  const body = useMemo(() => planBody(request), [request]);
  const [version, setVersion] = useState(0);
  const built = useAsync(() => api("POST", "/api/plans", body), `review:${version}:${request.skip.join(",")}`);
  const [starting, setStarting] = useState(false);
  const [runError, setRunError] = useState<unknown>(null);
  const [unresolved, setUnresolved] = useState(0);

  const both = request.gates === "both";
  // With both gates the selection is planned as a whole (the CLI's `--gates quality,semantic --dry-run`), with the AI
  // review's choices of this screen.
  const sequencePlan = useAsync(() => (both ? api("POST", "/api/sequence/plan", sequenceBody(request)) : Promise.resolve(null)), `review-sequence:${both}:${version}:${request.skip.join(",")}:${request.purpose ?? ""}:${request.rigor ?? ""}`);
  const gatePlan = (sequencePlan.data as any)?.plan ?? null;
  const reviewedSettingsHash: string | null = typeof gatePlan?.semanticSettingsHash === "string" ? gatePlan.semanticSettingsHash : null;
  const gateBlockers: any[] = gatePlan?.blockers ?? [];
  /** A choice of the AI review (purpose, rigor, reuse of a Quality run): kept with the request, so the next screen has it. */
  const choose = (patch: Partial<ValidationRequest>) => {
    const next = { ...request, ...patch };
    writeRequest(next);
    setRequest(next);
  };

  async function execute(planHash: string) {
    setStarting(true);
    setRunError(null);
    try {
      if (both) {
        if (reviewedSettingsHash === null) return;
        const r = await api("POST", "/api/sequences", sequenceStartBody(request, planHash, reviewedSettingsHash));
        window.location.hash = `#/sequence/${r.sequence.sequenceId}`;
        return;
      }
      const r = await api("POST", "/api/runs", { planHash });
      window.location.hash = `#/runs/${r.run.id}`;
    } catch (e) {
      if (e instanceof ApiError && e.code === "RUN_ACTIVE" && e.body.run?.id) window.location.hash = `#/runs/${e.body.run.id}`;
      else if (e instanceof ApiError && e.code === "SEQUENCE_ACTIVE" && e.body.sequenceId) window.location.hash = `#/sequence/${e.body.sequenceId}`;
      else if (e instanceof ApiError && e.code === "PLAN_CHANGED") {
        // What would run is no longer what was reviewed: the plan is built again and shown, and nothing starts.
        setRunError(new ApiError(e.status, e.code, e.body.changed === "semantic" ? e.message : t("vrev_plan_changed"), t("vrev_plan_changed_fix"), e.body));
        setVersion((n) => n + 1);
      } else setRunError(e);
    } finally {
      setStarting(false);
    }
  }

  const response = built.data as any;
  const plan = response?.plan;
  const review = response?.review ?? { ties: [], execution: {}, estimate: null };
  const blockers: Blocker[] = built.loading ? [] : blockersOf(plan ?? null, built.error, unresolved);
  const unavailable = plan ? unavailableItems(plan) : [];
  // TOOL_UNAVAILABLE is shown per instance below, with the way to resolve it.
  const otherWarnings: any[] = plan ? (plan.warnings as any[]).filter((w) => w.code !== "TOOL_UNAVAILABLE") : [];
  // The sequence plans its Quality half from the same request: a different hash means the configuration changed between
  // the two answers, and the review must be looked at again before anything starts.
  const sequenceDiffers = both && Boolean(plan) && Boolean(gatePlan?.quality) && gatePlan.quality.planHash !== plan?.planHash;
  const canStart = Boolean(plan) && blockers.length === 0 && !built.loading && (!both || (gatePlan?.ready === true && reviewedSettingsHash !== null && !sequencePlan.loading && !sequenceDiffers));
  const command = equivalentCommand(commandBody(request), info?.workspace.path ?? ".");
  const languages = plan ? [...new Set<string>((plan.components as any[]).map((c) => c.language).filter(Boolean))] : [];
  const capGroups = plan ? capabilityStates(plan, review.catalog ?? null) : [];
  const projectProfile = plan?.profile && !String(plan.profile.chain?.[0]?.file ?? "builtin:").startsWith("builtin:") ? String(plan.profile.id) : null;
  const capContext = {
    profile: projectProfile,
    onChanged: () => setVersion((n) => n + 1),
    // Taking a switch-off of this run back: the request changes and the plan is built again.
    onIncludeRun: (selectors: string[]) => {
      const next = { ...request, skip: request.skip.filter((s) => !selectors.includes(s)) };
      writeRequest(next);
      setRequest(next);
    },
  };
  // The project's waivers: only for a Quality validation, and only when the file has something to show.
  const waivers: WaiverListing | null = review.waivers ?? null;
  const showWaivers = request.gates !== "semantic" && hasWaiversToShow(waivers);
  const [waiverCount, setWaiverCount] = useState<WaiverListing | null>(null);
  useEffect(() => setWaiverCount(null), [waivers]);
  const waiversApplying = applyingWaivers(waiverCount ?? waivers);
  const concurrency = review.execution?.concurrency;
  const env = useEnvironmentForReview(version);
  const prepSteps = plan ? preparationSteps(plan, env) : [];

  // A link from the overview (?capability=x or ?category=y) lands on that part of "Estado de cada proteção".
  useEffect(() => {
    if (!plan) return;
    const query = currentQuery();
    const capability = query.get("capability");
    const category = query.get("category");
    const target = capability ? document.querySelector(`[data-capability="${CSS.escape(capability)}"]`) : category ? document.querySelector(`[data-category="${CSS.escape(category)}"]`) : null;
    if (!(target instanceof HTMLElement)) return;
    target.setAttribute("tabindex", "-1");
    target.scrollIntoView({ block: "center" });
    target.focus();
  }, [plan?.planHash]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      toast(t("vrev_command_copied"), "ok");
    } catch {
      toast(t("vrev_command_copy_failed"), "warn");
    }
  }


  const runPill = built.loading ? null : canStart ? (
    <Pill tone="green">
      <Icon name="check" />
      {t("plan_approvable")}
    </Pill>
  ) : (
    <Pill tone="red">
      <Icon name="alert" />
      {!plan || blockers.length > 0 ? t("plan_blocked") : t("plan_not_approvable")}
    </Pill>
  );
  // The same action, with the same guards, in the header and again in the bar that closes the page, so who read the
  // whole plan does not scroll back. It is one primary action shown twice, not two.
  const runButton = (testId: string) => (
    <button type="button" className="btn primary" disabled={!canStart || starting} onClick={() => (plan ? void execute(plan.planHash) : undefined)} data-testid={testId}>
      <Icon name="play" />
      {t("plan_run")}
    </button>
  );

  return (
    <div className="stack">
      <PageHeader
        icon="plan"
        title={t("vrev_title")}
        purpose={t("vrev_lead")}
        actions={
          <>
            {runPill}
            {runButton("run-plan")}
          </>
        }
      />
      <FlowSteps steps={qualitySteps()} current="plan" label={t("flow_quality_label")} />
      {request.lacking.length > 0 ? (
        <div className="notice warn" role="status">
          <Icon name="alert" />
          <span>{t("vrev_request_lacking", { fields: request.lacking.join(", ") })}</span>
        </div>
      ) : null}

      <div className="vrev-summary">
        {plan ? (
          <dl className="vrev-chips">
            <Fact icon="sliders" label={t("plan_profile")}>
              {plan.profile?.label ?? plan.profile?.id ?? "-"}
            </Fact>
            <Fact icon="folder" label={t("vrev_target")}>
              {tOr(`scope_${plan.scope.effective}`, plan.scope.effective)}
              {plan.scope.paths.length > 0 ? ` · ${(plan.scope.paths as string[]).join(", ")}` : ""}
              {plan.scope.base ? ` · ${t("vrev_target_base", { ref: String(plan.scope.base).slice(0, 12) })}` : ""}
              {plan.scope.head ? ` · ${t("vrev_target_head", { ref: String(plan.scope.head).slice(0, 12) })}` : ""}
            </Fact>
            <Fact icon="clock" label={t("vrev_estimate")}>
              {review.estimate ? t("vrev_estimate_value", { time: formatDuration(review.estimate.ms), runs: review.estimate.runs }) : t("vrev_estimate_none")}
            </Fact>
            <Fact icon="globe" label={t("vrev_network")} testId="review-network">
              {networkLine(plan, [...prepSteps.map((s) => ({ name: t(`vrev_prep_name_${s.id}`), network: s.network, done: s.done })), ...((review.preparations ?? []) as Array<{ id: string; label: string; network: "none" | "bridge" }>).filter((p) => p.id !== "dependencies").map((p) => ({ name: p.label, network: p.network }))])}
            </Fact>
            <Fact icon="file" label={t("vrev_languages")}>
              {languages.length > 0 ? languages.join(", ") : "-"}
            </Fact>
            <Fact icon="layers" label={t("vrev_concurrency")}>
              {concurrency === 1 || concurrency === null || concurrency === undefined ? t("vrev_concurrency_one") : t("vrev_concurrency_many", { n: concurrency })}
            </Fact>
            {showWaivers ? (
              <Fact icon="shield" label={t("wvr_summary_label")} testId="review-waivers-count" count={waiversApplying}>
                {t("wvr_summary_value", { count: waiversApplying })}
              </Fact>
            ) : null}
          </dl>
        ) : null}
        <IconButton icon="refresh" label={t("plan_build")} onClick={() => setVersion((n) => n + 1)} disabled={built.loading} testId="refresh-plan" />
      </div>

      {built.loading ? <p className="spinner-text" role="status">{t("plan_building")}</p> : null}
      {built.error && !(built.error instanceof ApiError && built.error.status === 422) ? <ErrorNotice error={built.error} onRetry={built.reload} /> : null}
      {runError ? <ErrorNotice error={runError} /> : null}

      {blockers.length > 0 ? (
        <section className="notice error" role="alert" aria-labelledby="vrev-blockers" data-testid="blockers">
          <Icon name="alert" />
          <div className="stack" style={{ gap: 10 }}>
            <strong id="vrev-blockers">{t("vrev_blockers_title")}</strong>
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {blockers.map((b, i) => (
                <li key={`${b.code}-${i}`} data-blocker={b.code}>
                  <strong>{b.title}</strong>
                  <div>{b.message}</div>
                  <div>
                    <strong>{t("vrev_how_label")}</strong> {b.how}
                  </div>
                  {TOOLS_DOWNLOAD.has(b.code) ? <ToolsDownload onDone={() => setVersion((n) => n + 1)} /> : null}
                </li>
              ))}
            </ul>
          </div>
        </section>
      ) : null}

      {both ? (
        <section className="card flat stack" aria-labelledby="vrev-sequence" data-testid="sequence-plan">
          <h2 id="vrev-sequence">{t("vrev_seq_title")}</h2>
          <p className="muted">{t("vrev_seq_lead")}</p>
          {sequencePlan.loading ? <p className="spinner-text" role="status">{t("plan_building")}</p> : null}
          {sequencePlan.error ? <ErrorNotice error={sequencePlan.error} onRetry={sequencePlan.reload} /> : null}
          {gatePlan ? (
            <>
              <ol className="stack" style={{ margin: 0, paddingLeft: 18, gap: 4 }}>
                <li data-gate="quality">{t(request.reuseQuality ? "vrev_seq_step_quality_reuse" : "vrev_seq_step_quality")}</li>
                <li data-gate="semantic">{t(request.manualAdvance ? "vrev_seq_step_semantic_manual" : "vrev_seq_step_semantic")}</li>
              </ol>
              {sequenceDiffers ? (
                <div className="notice warn" role="status" data-testid="sequence-plan-differs">
                  <Icon name="alert" />
                  <div className="stack tight grow">
                    <span>{t("vrev_plan_changed")}</span>
                    <div>
                      <button type="button" className="btn" onClick={() => setVersion((n) => n + 1)}>
                        <Icon name="refresh" />
                        {t("plan_build")}
                      </button>
                    </div>
                  </div>
                </div>
              ) : null}
              <SemanticHalf plan={gatePlan.semantic} request={request} choose={choose} reload={sequencePlan.reload} loading={sequencePlan.loading} />
              {gateBlockers.length > 0 ? (
                <div className="notice error" role="alert" data-testid="sequence-blockers">
                  <Icon name="alert" />
                  <ul style={{ margin: 0, paddingLeft: 18 }}>
                    {gateBlockers.map((b, i) => (
                      <li key={`${b.gate}-${b.code}-${i}`} data-blocker={b.code}>
                        <strong>{tOr(`vrev_seq_gate_${b.gate}`, b.gate)}</strong>: {b.message} <ProviderFixLink code={b.code} />
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </>
          ) : null}
        </section>
      ) : null}

      {plan ? (
        <>
          {plan.selection.reduced ? (
            <div className="notice warn" role="status" data-testid="reduced-plan">
              <Icon name="alert" />
              <span>{t("vrev_reduced")}</span>
            </div>
          ) : null}

          <PendingDrafts planHash={plan.planHash} onUnresolved={setUnresolved} onSaved={() => setVersion((n) => n + 1)} />

          {otherWarnings.length > 0 ? (
            <div className="notice warn" role="status" data-testid="warnings">
              <Icon name="alert" />
              <div>
                <strong>{t("plan_warnings")}</strong>
                <ul>
                  {otherWarnings.map((w, i) => (
                    <li key={`w${i}`}>{w.message}</li>
                  ))}
                </ul>
              </div>
            </div>
          ) : null}

          {unavailable.length > 0 ? (
            <section className="card flat stack" aria-labelledby="vrev-unavailable" data-testid="unavailable">
              <h2 id="vrev-unavailable">{t("vrev_unavailable_title")}</h2>
              <p className="muted">{t("vrev_unavailable_lead")}</p>
              <ul style={{ margin: 0, paddingLeft: 18 }}>
                {unavailable.map((u) => (
                  <li key={u.id} data-unavailable={u.id}>
                    <strong>{u.tool}</strong> ({capLabel(u.capability)}): {u.reason}
                    <div>
                      <strong>{t("vrev_how_label")}</strong> {u.how}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <PreparationGroup steps={prepSteps} pending={review.preparations ?? []} onChanged={() => setVersion((n) => n + 1)} />
        </>
      ) : null}

      <PlanMascots snapshot={response?.mascots} loading={built.loading} />

      {plan ? (
        <>
          {capGroups.length > 0 ? <CapabilityStates groups={capGroups} ctx={capContext} title={t("vrev_caps_title")} lead={t("vrev_caps_lead")} headingId="vrev-caps" /> : null}

          {review.ties.length > 0 ? (
            <section className="notice warn" aria-labelledby="vrev-ties" data-testid="ties">
              <Icon name="info" />
              <div>
                <strong id="vrev-ties">{t("vrev_ties_title")}</strong>
                <ul>
                  {(review.ties as any[]).map((tie) => (
                    <TieNote key={tie.selector} tie={tie} />
                  ))}
                </ul>
              </div>
            </section>
          ) : null}

          <section className="card flat stack" aria-labelledby="will-run" data-testid="group-will-run">
            <h2 id="will-run">
              {t("plan_will_run")} ({plan.groups.willRun.length})
            </h2>
            {plan.groups.willRun.length === 0 ? (
              <p>{t("plan_will_run_empty")}</p>
            ) : (
              groupByCategory(plan.groups.willRun).map(([category, items]) => (
                <details key={category ?? "none"} className="capst-group" data-category-group={category ?? "none"}>
                  <summary>
                    <strong>{catLabel(category)}</strong>
                    <span className="small muted"> · {t("vrev_group_items", { count: items.length })}</span>
                  </summary>
                  <AreaItemList items={items} label={catLabel(category)} areaOf={areaOf} />
                </details>
              ))
            )}
          </section>

          <section className="card flat stack" aria-labelledby="outside" data-testid="group-outside">
            <details>
            <summary>
              <h2 id="outside" style={{ display: "inline" }}>{t("vrev_outside_title")}</h2>{" "}
              <span className="small muted">{t("vrev_outside_count", { count: plan.groups.notApplicableOrDisabled.length + (plan.groups.notApplicableRequirements ?? []).length + plan.groups.uncoveredRequirements.length })}</span>
            </summary>
            <div className="stack" style={{ gap: 8 }} data-testid="group-not-applicable">
              <h3 id="not-applicable">
                {t("plan_not_applicable")} ({plan.groups.notApplicableOrDisabled.length})
              </h3>
              {plan.groups.notApplicableOrDisabled.length === 0 ? <p className="muted">{t("vrev_none")}</p> : <ItemList items={plan.groups.notApplicableOrDisabled} label={t("plan_not_applicable")} />}
            </div>
            <div className="stack" style={{ gap: 8 }} data-testid="group-not-applicable-requirements">
              <h3 id="not-applicable-requirements">
                {t("vrev_na_requirements")} ({(plan.groups.notApplicableRequirements ?? []).length})
              </h3>
              {(plan.groups.notApplicableRequirements ?? []).length === 0 ? (
                <p className="muted">{t("vrev_none")}</p>
              ) : (
                <p className="muted">
                  {t("vrev_na_requirements_lead", { list: ((plan.groups.notApplicableRequirements ?? []) as any[]).map((r) => r.label ?? r.selector).join(", ") })}{" "}
                  <button
                    type="button"
                    className="capst-link"
                    onClick={() => {
                      const heading = document.getElementById("vrev-caps");
                      heading?.scrollIntoView({ block: "start" });
                      heading?.setAttribute("tabindex", "-1");
                      heading?.focus();
                    }}
                  >
                    {t("vrev_na_requirements_link")}
                  </button>
                </p>
              )}
            </div>
            <div className="stack" style={{ gap: 8 }} data-testid="group-uncovered">
              <h3 id="uncovered">
                {t("plan_uncovered")} ({plan.groups.uncoveredRequirements.length})
              </h3>
              {plan.groups.uncoveredRequirements.length === 0 ? (
                <p className="muted">{t("vrev_uncovered_none")}</p>
              ) : (
                <ul style={{ margin: 0, paddingLeft: 18 }}>
                  {(plan.groups.uncoveredRequirements as any[]).map((r, i) => (
                    <li key={i}>{r.message}</li>
                  ))}
                </ul>
              )}
            </div>
            </details>
          </section>

          {showWaivers ? <WaiversSection listing={waivers as WaiverListing} onListing={setWaiverCount} headingId="vrev-waivers" /> : null}

          <Fold summary={t("vrev_changes_title")} icon="compare" testId="changes">
            {plan.changes === null ? (
              <p>{t("vrev_changes_first")}</p>
            ) : plan.changes.same ? (
              <p>{t("vrev_changes_same")}</p>
            ) : (
              <ul style={{ margin: 0, paddingLeft: 18 }}>
                {describeChange(plan.changes).map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            )}
          </Fold>

          <Fold summary={t("vrev_terminal_title")} icon="terminal" testId="terminal">
            <p className="muted">{t("vrev_terminal_lead")}</p>
            <div className="row wrap">
              <code data-testid="equivalent-command" style={{ overflowWrap: "anywhere", flex: "1 1 280px" }}>
                {command}
              </code>
              <button type="button" className="btn" onClick={copy}>
                <Icon name="copy" />
                {t("vrev_command_copy")}
              </button>
            </div>
            <dl className="kv">
              <dt>{t("plan_hash")}</dt>
              <dd>
                <code data-testid="plan-hash" style={{ overflowWrap: "anywhere" }}>
                  {plan.planHash}
                </code>
              </dd>
            </dl>
          </Fold>
        </>
      ) : built.loading ? (
        <Loading />
      ) : null}

      <ActionBar
        secondary={
          <a className="btn" href="#/validations/choose">
            <Icon name="back" />
            {t("vrev_back")}
          </a>
        }
        primary={runButton("run-plan-bottom")}
      />
    </div>
  );
}

/**
 * The AI review half of a sequence, as the server planned it for this request (POST /api/sequence/plan): what it
 * reviews, the methods, the rigor and the budget, and the choices `jgates run --gates quality,semantic` accepts
 * (--purpose, --rigor, --reuse-quality). A changed choice plans the sequence again and enters the equivalent command.
 */
function SemanticHalf({ plan, request, choose, reload, loading }: { plan: any | null; request: ValidationRequest; choose: (patch: Partial<ValidationRequest>) => void; reload: () => void; loading: boolean }) {
  const methods: any[] = plan?.methods ?? [];
  const resolution = plan?.scope?.resolution ?? null;
  const mode = String(resolution?.mode ?? "full");
  const toExamine = resolution?.completion?.toExamine;
  // The same ceiling the run applies: the plan's limit, else the rigor's default (as the AI review's own setup shows it).
  const perMethod: number | null = plan?.budget?.maxCalls ?? (RIGOR_DEFAULT_CALLS as Record<string, number>)[String(plan?.rigor)] ?? plan?.settings?.limits?.maxCalls ?? null;
  const tokens: number | null = plan?.budget?.maxTokens ?? null;
  const purpose = request.purpose ?? plan?.purpose ?? "general-review";
  const rigor = request.rigor ?? plan?.rigor ?? "standard";
  return (
    <div className="stack" data-testid="sequence-semantic">
      <h3>{t("vrev_seq_semantic_title")}</h3>
      {plan ? (
        <dl className="kv" data-testid="sequence-semantic-plan">
          <dt>{t("vrev_seq_provider")}</dt>
          <dd className="mono">{plan.settings?.provider ? <ProviderName provider={plan.settings.provider} /> : t("vrev_seq_provider_unset")}</dd>
          <dt>{t("vrev_seq_model")}</dt>
          <dd className="mono">{plan.settings?.model ?? t(plan.settings?.provider ? "vrev_seq_model_default" : "vrev_seq_provider_unset")}</dd>
          <dt>{t("vrev_seq_scope")}</dt>
          <dd data-testid="sequence-semantic-scope" data-mode={mode}>
            {tOr(`vrev_seq_scope_${mode}`, mode)}
            {typeof toExamine === "number" ? ` · ${t("vrev_seq_scope_files", { count: toExamine })}` : ""}
          </dd>
          <dt>{t("vrev_seq_methods")}</dt>
          <dd data-testid="sequence-semantic-methods">{methods.length > 0 ? methods.map((m) => methodName(m.id)).join(", ") : "-"}</dd>
          <dt>{t("vrev_seq_rigor")}</dt>
          <dd data-testid="sequence-semantic-rigor">{tOr(`vrev_seq_rigor_${plan.rigor}`, String(plan.rigor ?? "-"))}</dd>
          <dt>{t("vrev_seq_budget")}</dt>
          <dd data-testid="sequence-semantic-budget">
            {perMethod === null ? t("vrev_seq_budget_none") : t(methods.length > 1 ? "vrev_seq_budget_calls_each" : "vrev_seq_budget_calls", { calls: perMethod, total: perMethod * Math.max(1, methods.length), methods: methods.length })}
            {tokens !== null ? ` · ${t("vrev_seq_budget_tokens", { tokens: formatNumber(tokens) })}` : ""}
          </dd>
        </dl>
      ) : null}
      <div className="row wrap">
        <a className="btn" href="#/semantic/setup?step=provider">
          <Icon name="settings" />
          {t("vrev_seq_change_provider")}
        </a>
        <button type="button" className="btn" onClick={reload} disabled={loading}>
          <Icon name="refresh" />
          {t("vrev_seq_refresh_plan")}
        </button>
      </div>
      <div className="row wrap" style={{ gap: 16, alignItems: "flex-end" }}>
        <label className="stack tight">
          <span>{t("vrev_seq_purpose")}</span>
          <select value={purpose} onChange={(e) => choose({ purpose: e.target.value as ValidationRequest["purpose"] })} data-testid="sequence-purpose">
            {SEMANTIC_PURPOSES.map((p) => (
              <option key={p} value={p}>
                {t(`vrev_seq_purpose_${p.replace(/-/g, "_")}`)}
              </option>
            ))}
          </select>
        </label>
        <label className="stack tight">
          <span>{t("vrev_seq_rigor")}</span>
          <select value={rigor} onChange={(e) => choose({ rigor: e.target.value as ValidationRequest["rigor"] })} data-testid="sequence-rigor">
            {SEMANTIC_RIGORS.map((r) => (
              <option key={r} value={r}>
                {t(`vrev_seq_rigor_${r}`)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="row" style={{ gap: 8, alignItems: "flex-start" }}>
        <input type="checkbox" checked={request.reuseQuality} onChange={(e) => choose({ reuseQuality: e.target.checked })} data-testid="sequence-reuse-quality" />
        <span>
          {t("vrev_seq_reuse")}
          <span className="muted small"> · {t("vrev_seq_reuse_hint")}</span>
        </span>
      </label>
    </div>
  );
}

/** One fact of the plan's summary, as a chip with an icon: the label and the value stay a term and its description. */
function Fact({ icon, label, children, testId, count }: { icon: IconName; label: string; children: ReactNode; testId?: string; count?: number }) {
  return (
    <div className="vrev-chip">
      <dt>
        <Icon name={icon} />
        {label}
      </dt>
      <dd {...(testId ? { "data-testid": testId } : {})} {...(count !== undefined ? { "data-count": count } : {})}>
        {children}
      </dd>
    </div>
  );
}
