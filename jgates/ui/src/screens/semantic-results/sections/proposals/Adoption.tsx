// Where a proposal goes (R5), chosen deliberately: kept as review evidence (the default, nothing is written), added to the
// project's own tests (a patch and the scenario for the fixing agent; JGates never writes the native test itself), or
// made a Quality regression (the exact files it would write, the latest validation and the warnings to accept). The
// preview is computed by the server (core/regressions/adopt), the same as `jgates regressions incorporate --preview`
// and `jgates regressions export-patch`, and writes nothing. The adoption into Quality itself stays an explicit approval
// of exactly the change set shown (its token), the same transaction as `jgates regressions incorporate --approve`; an
// adopted proposal says so and links to the last Quality run that ran its check.
// Diffs, patches and scenarios are inert text in their own scrolling blocks.
import { useEffect, useRef, useState } from "react";
import { api } from "../../../../api";
import { currentQuery } from "../../../../app/route";
import { ErrorNotice } from "../../../../components/common";
import { Icon } from "../../../../components/icons";
import { MascotStatus } from "../../../../components/MascotStatus";
import { useToast } from "../../../../components/Toast";
import { getLocale, t } from "../../../../i18n";
import type { AdoptedRegressions, AdoptedRegressionView, AdoptionDestination, AdoptionPreview, NativeExport } from "../../../../../../src/core/regressions/adopt";
import type { AdoptionRecovery } from "../../../../../../src/core/regressions/incorporate";
import { adoptedAs, nativeBlocker, qualityBlocker, type ProposalItem } from "../../../../../../src/core/semantic-evidence/sections/proposals";

interface AdoptionAnswer {
  ref: string;
  destination: "native" | "quality";
  preview: AdoptionPreview;
  native: NativeExport | null;
  recovered: AdoptionRecovery | null;
}

const DESTINATIONS: readonly AdoptionDestination[] = ["evidence", "native", "quality"];

/** A text to copy, with its own copy button and the fallback to select it by hand. */
function CopyBlock({ text, label, testid }: { text: string; label: string; testid: string }) {
  const toast = useToast();
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      toast(t("semev_proposals_adoption_copied"), "ok");
    } catch {
      toast(t("semev_proposals_adoption_copy_manual"), "warn");
    }
  };
  return (
    <div className="stack" style={{ gap: 4, minWidth: 0 }}>
      <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
        <span className="small">{label}</span>
        <button type="button" className="btn" onClick={() => void copy()} data-testid={`${testid}-copy`}>
          <Icon name="copy" /> {t("semev_proposals_adoption_copy", { what: label })}
        </button>
      </div>
      <textarea
        readOnly
        rows={10}
        value={text}
        aria-label={label}
        style={{ width: "100%", fontFamily: "monospace", whiteSpace: "pre", overflow: "auto" }}
        onFocus={(e) => e.currentTarget.select()}
        data-testid={testid}
      />
    </div>
  );
}

/** What a preview answered: the change set, the latest validation, the warnings, the diff, then the next step. */
function PreviewView({ answer }: { answer: AdoptionAnswer }) {
  const { preview, native } = answer;
  const attempt = preview.attempt;
  return (
    <div className="stack" style={{ gap: 6, minWidth: 0 }} data-testid="semev-proposals-adoption-result" data-destination={answer.destination}>
      <RecoveredNotice recovered={answer.recovered} />
      <p className="small" style={{ margin: 0 }}>{t("semev_proposals_adoption_nothing_written")}</p>
      {preview.changeSet.changes.length === 0 ? (
        <p className="small" style={{ margin: 0 }} data-testid="semev-proposals-adoption-no-change">{t("semev_proposals_adoption_no_change")}</p>
      ) : (
        <ul style={{ margin: 0, paddingLeft: 18 }} aria-label={t("semev_proposals_adoption_changes")} data-testid="semev-proposals-adoption-changes">
          {preview.changeSet.changes.map((c) => (
            <li key={c.path} style={{ overflowWrap: "anywhere" }} data-action={c.action} data-path={c.path}>
              {t(`semev_proposals_adoption_action_${c.action}`)} <code>{c.path}</code>
            </li>
          ))}
        </ul>
      )}
      <span className="small" data-testid="semev-proposals-adoption-attempt">
        {attempt
          ? t("semev_proposals_adoption_attempt", { outcome: t(`semev_proposals_adoption_outcome_${attempt.run.outcome.replace(/-/g, "_")}`), role: t(`semev_proposals_adoption_role_${attempt.tree.role}`) })
          : t("semev_proposals_adoption_no_attempt")}
        {attempt ? <span className="muted"> ({attempt.attemptId})</span> : null}
      </span>
      {preview.warnings.map((w) => (
        <div key={w.code} className="notice warn" role="status" data-testid="semev-proposals-adoption-warning" data-code={w.code}>
          <Icon name="alert" />
          <span style={{ overflowWrap: "anywhere" }}>{w.message}</span>
        </div>
      ))}
      {preview.diff !== "" && answer.destination === "quality" ? (
        <pre className="small" style={{ maxHeight: 360, overflow: "auto", whiteSpace: "pre", margin: 0 }} aria-label={t("semev_proposals_adoption_diff")} data-testid="semev-proposals-adoption-diff">
          {preview.diff}
        </pre>
      ) : null}
      {answer.destination === "quality" ? (
        <p className="small" style={{ margin: 0, overflowWrap: "anywhere" }} data-testid="semev-proposals-adoption-next">
          {t("semev_proposals_adoption_next_quality")} <code>{`jgates regressions incorporate ${answer.ref} --approve`}</code>
        </p>
      ) : null}
      {native ? (
        <>
          {native.patch !== "" ? <CopyBlock text={native.patch} label={t("semev_proposals_adoption_patch")} testid="semev-proposals-adoption-patch" /> : null}
          {native.command ? (
            <p className="small" style={{ margin: 0, overflowWrap: "anywhere" }} data-testid="semev-proposals-adoption-command">
              {t("semev_proposals_adoption_command")} <code>{native.command}</code>
            </p>
          ) : null}
          <CopyBlock text={native.scenario} label={t("semev_proposals_adoption_scenario")} testid="semev-proposals-adoption-scenario" />
          <p className="small muted" style={{ margin: 0 }}>{t("semev_proposals_adoption_exported")}</p>
        </>
      ) : null}
      <span className="small muted" style={{ overflowWrap: "anywhere" }}>{t("semev_proposals_adoption_token", { token: preview.token.slice(0, 16) })}</span>
    </div>
  );
}

/** An adoption a crash interrupted, undone before this answer. */
function RecoveredNotice({ recovered }: { recovered: AdoptionRecovery | null | undefined }) {
  if (!recovered) return null;
  return (
    <div className="notice warn" role="status" data-testid="semev-proposals-adoption-recovered">
      <Icon name="refresh" />
      <span style={{ overflowWrap: "anywhere" }}>
        {t("semev_proposals_adoption_recovered", { count: recovered.restored.length })}
        {recovered.kept.length > 0 ? ` ${t("semev_proposals_adoption_recovered_kept", { files: recovered.kept.join(", ") })}` : ""}
      </span>
    </div>
  );
}

// The project's adopted regressions, read once for every proposal of the screen and again after an adoption or when the
// screen is opened again (a Quality run, or the terminal, may have changed them since).
let adoptedRequest: Promise<AdoptedRegressions> | null = null;
let adoptedReaders = 0;
const loadAdopted = (fresh = false): Promise<AdoptedRegressions> => {
  if (fresh || !adoptedRequest) {
    adoptedRequest = api<{ manifest: AdoptedRegressions }>("GET", "/api/regressions/manifest").then((r) => r.manifest);
    adoptedRequest.catch(() => {
      adoptedRequest = null;
    });
  }
  return adoptedRequest;
};

/** The Quality check a proposal became, and the last Quality run that ran it. */
function useAdopted(ref: string): { adopted: AdoptedRegressionView | null; refresh(): void } {
  const [list, setList] = useState<AdoptedRegressionView[]>([]);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (adoptedReaders === 0) adoptedRequest = null;
    adoptedReaders += 1;
    return () => {
      adoptedReaders -= 1;
    };
  }, []);
  useEffect(() => {
    let live = true;
    loadAdopted(tick > 0).then(
      (m) => live && setList(m.regressions),
      // Without the manifest nothing is shown as adopted: the preview still refuses a repeated adoption.
      () => live && setList([]),
    );
    return () => {
      live = false;
    };
  }, [tick]);
  return { adopted: adoptedAs(list, ref), refresh: () => setTick((n) => n + 1) };
}

/** "Adopted into Quality", with the last Quality run that ran the check. */
function AdoptedView({ adopted }: { adopted: AdoptedRegressionView }) {
  const last = adopted.lastRun;
  return (
    <div className="stack" style={{ gap: 4 }} data-testid="semev-proposals-adopted" data-tool={adopted.tool}>
      <MascotStatus status="adopted" tone="neutral" icon="shield" label={t("semev_proposals_adopted")} />
      <span className="small muted" style={{ overflowWrap: "anywhere" }}>{t("semev_proposals_adopted_check", { tool: adopted.tool })}</span>
      {last ? (
        <a href={`#/validations/result/${encodeURIComponent(last.runId)}`} data-testid="semev-proposals-adopted-run" data-run={last.runId} data-state={last.state}>
          {t("semev_proposals_adopted_last_run", { state: t(`semev_proposals_adopted_state_${last.state}`) })}
        </a>
      ) : (
        <span className="small" data-testid="semev-proposals-adopted-no-run">{t("semev_proposals_adopted_no_run")}</span>
      )}
    </div>
  );
}

/** What an approval answered: the files written and the resulting diff. */
interface ApprovalAnswer {
  ref: string;
  tool: string;
  files: string[];
  diff: string;
  validation: { outcome: string; attemptId: string };
  recovered: AdoptionRecovery | null;
}

/** The explicit approval of a Quality preview: it adopts exactly the change set shown (its token), after accepting its warnings. */
function Approve({ item, preview, onAdopted }: { item: ProposalItem; preview: AdoptionPreview; onAdopted(): void }) {
  const [accepted, setAccepted] = useState(false);
  const [state, setState] = useState<{ busy: boolean; done: ApprovalAnswer | null; error: unknown }>({ busy: false, done: null, error: null });
  const [runId, localId] = item.ref.split("/");
  const needsAccept = preview.warnings.length > 0;
  const blocked = needsAccept && !accepted;
  const approve = () => {
    setState({ busy: true, done: null, error: null });
    api<{ adoption: ApprovalAnswer }>("POST", `/api/semantic/proposals/${encodeURIComponent(runId ?? "")}/${encodeURIComponent(localId ?? "")}/adoption/approve`, { token: preview.token, locale: getLocale() }).then(
      (reply) => {
        setState({ busy: false, done: reply.adoption, error: null });
        onAdopted();
      },
      (error: unknown) => setState({ busy: false, done: null, error }),
    );
  };
  if (state.done) {
    const done = state.done;
    return (
      <div className="stack" style={{ gap: 6, minWidth: 0 }} data-testid="semev-proposals-adoption-done" data-tool={done.tool}>
        <RecoveredNotice recovered={done.recovered} />
        <MascotStatus status="adopted" tone="neutral" icon="shield" label={t("semev_proposals_adoption_done", { tool: done.tool })} />
        <ul style={{ margin: 0, paddingLeft: 18 }} aria-label={t("semev_proposals_adoption_written")} data-testid="semev-proposals-adoption-written">
          {done.files.map((f) => (
            <li key={f} style={{ overflowWrap: "anywhere" }}><code>{f}</code></li>
          ))}
        </ul>
        {done.diff !== "" ? (
          <pre className="small" style={{ maxHeight: 360, overflow: "auto", whiteSpace: "pre", margin: 0 }} aria-label={t("semev_proposals_adoption_result_diff")} data-testid="semev-proposals-adoption-result-diff">
            {done.diff}
          </pre>
        ) : null}
        <p className="small" style={{ margin: 0 }}>{t("semev_proposals_adoption_done_next")}</p>
      </div>
    );
  }
  return (
    <div className="stack" style={{ gap: 6 }}>
      {needsAccept ? (
        <label className="row wrap small" style={{ gap: 6, alignItems: "baseline" }}>
          <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.currentTarget.checked)} data-testid="semev-proposals-adoption-accept" />
          <span>{t("semev_proposals_adoption_accept")}</span>
        </label>
      ) : null}
      <div className="row wrap" style={{ gap: 8, alignItems: "baseline" }}>
        <button type="button" className="btn primary" onClick={approve} disabled={state.busy || blocked} aria-describedby={blocked ? `${item.ref}-approve-reason` : undefined} data-testid="semev-proposals-adoption-approve">
          <Icon name="check" /> {state.busy ? t("semev_proposals_adoption_approve_busy") : t("semev_proposals_adoption_approve")}
        </button>
        {blocked ? (
          <span id={`${item.ref}-approve-reason`} className="small muted">{t("semev_proposals_adoption_approve_reason")}</span>
        ) : null}
      </div>
      {state.error ? <ErrorNotice error={state.error} /> : null}
    </div>
  );
}

/** The choice of destination of one proposal and the preview of what it would change. */
export function Adoption({ item }: { item: ProposalItem }) {
  const [destination, setDestination] = useState<AdoptionDestination>("evidence");
  const [state, setState] = useState<{ busy: boolean; answer: AdoptionAnswer | null; error: unknown; for: string }>({ busy: false, answer: null, error: null, for: "" });
  const { adopted, refresh } = useAdopted(item.ref);
  const blocker = qualityBlocker(item);
  // A destination is offered only where the package's capability holds (capabilities.ts), with the reason otherwise.
  const nativeOff = nativeBlocker(item);
  const [runId, localId] = item.ref.split("/");
  const name = `semev-proposals-adoption-${item.ref}`;
  const anchor = useRef<HTMLElement | null>(null);
  // A link from a Quality result (`?proposal=<ref>`) brings its proposal into view.
  useEffect(() => {
    if (currentQuery().get("proposal") !== item.ref || !anchor.current) return;
    anchor.current.scrollIntoView({ block: "center" });
    anchor.current.focus();
  }, [item.ref]);
  // A preview of another destination is not this one's.
  const answer = state.for === destination ? state.answer : null;
  const load = () => {
    if (destination === "evidence") return;
    setState({ busy: true, answer: null, error: null, for: destination });
    api<{ adoption: AdoptionAnswer }>("POST", `/api/semantic/proposals/${encodeURIComponent(runId ?? "")}/${encodeURIComponent(localId ?? "")}/adoption`, { destination, locale: getLocale() }).then(
      (reply) => setState({ busy: false, answer: reply.adoption, error: null, for: destination }),
      (error: unknown) => setState({ busy: false, answer: null, error, for: destination }),
    );
  };
  const labelOf = (d: AdoptionDestination): string => (d === "native" && item.kind !== "test" ? t("semev_proposals_adoption_native_scenario") : t(`semev_proposals_adoption_${d}`));
  const helpOf = (d: AdoptionDestination): string => (d === "native" && item.kind !== "test" ? t("semev_proposals_adoption_native_scenario_help") : t(`semev_proposals_adoption_${d}_help`));
  return (
    <section ref={anchor} tabIndex={-1} className="stack" style={{ gap: 6, minWidth: 0 }} data-testid="semev-proposals-adoption" data-ref={item.ref}>
      {adopted ? <AdoptedView adopted={adopted} /> : null}
      <fieldset className="stack" style={{ gap: 4, border: 0, padding: 0, margin: 0 }}>
        <legend className="small">{t("semev_proposals_adoption_title")}</legend>
        {DESTINATIONS.map((d) => {
          const disabled = (d === "quality" && (blocker !== null || adopted !== null)) || (d === "native" && nativeOff !== null);
          const reasonId = `${name}-${d}-reason`;
          return (
            <label key={d} className="row wrap" style={{ gap: 6, alignItems: "baseline" }}>
              <input
                type="radio"
                name={name}
                value={d}
                checked={destination === d}
                disabled={disabled}
                aria-describedby={disabled ? reasonId : undefined}
                onChange={() => setDestination(d)}
                data-testid={`semev-proposals-adoption-${d}`}
              />
              <span>{labelOf(d)}</span>
              {disabled && d === "native" && nativeOff !== null ? (
                <span id={reasonId} className="small muted" style={{ overflowWrap: "anywhere" }} data-testid="semev-proposals-adoption-blocked" data-reason="native">
                  {t("semev_proposals_adoption_blocked_native", { reason: nativeOff })}
                </span>
              ) : disabled && blocker ? (
                <span id={reasonId} className="small muted" style={{ overflowWrap: "anywhere" }} data-testid="semev-proposals-adoption-blocked" data-reason={blocker}>
                  {t(`semev_proposals_adoption_blocked_${blocker.replace(/-/g, "_")}`, { reason: item.target?.reasons.qualityExecution ?? item.target?.unsupported ?? "" })}
                </span>
              ) : disabled && adopted ? (
                <span id={reasonId} className="small muted" data-testid="semev-proposals-adoption-blocked" data-reason="adopted">
                  {t("semev_proposals_adoption_blocked_adopted")}
                </span>
              ) : null}
            </label>
          );
        })}
      </fieldset>
      <p className="small muted" style={{ margin: 0 }}>{helpOf(destination)}</p>
      {destination !== "evidence" ? (
        <div className="row wrap" style={{ gap: 8 }}>
          <button type="button" className="btn" onClick={load} disabled={state.busy} data-testid="semev-proposals-adoption-preview">
            <Icon name="eye" /> {state.busy ? t("semev_proposals_adoption_preview_busy") : t(`semev_proposals_adoption_preview_${destination}`)}
          </button>
        </div>
      ) : null}
      {state.for === destination && state.error ? <ErrorNotice error={state.error} onRetry={load} /> : null}
      {answer ? <PreviewView answer={answer} /> : null}
      {answer && answer.destination === "quality" ? <Approve key={answer.preview.token} item={item} preview={answer.preview} onAdopted={refresh} /> : null}
    </section>
  );
}
