// The proposal inventory (Fit): how many regression proposals the review recorded and how many carry execution
// evidence, then one expandable group per status of the finding each is about. Dismissed hypotheses stay in a group of
// their own, closed, for audit. A proposal with no finding is listed with its reason; a proposals file that changed,
// cannot be read or is not a proposals document is reported as what it is, with no item and no action. A proposal's
// body is loaded only when a person inspects it, and the server refuses it when its digest is not the one listed here.
// Each proposal shows its package and the four capabilities there (Capabilities.tsx); a portable scenario shows its
// structured behaviour and is never drawn as an executed test.
import { createContext, useContext, useMemo, useState } from "react";
import { api, ApiError } from "../../../../api";
import { MascotStatus, type MascotTone } from "../../../../components/MascotStatus";
import { Icon, type IconName } from "../../../../components/icons";
import { t } from "../../../../i18n";
import type { ProposalGroup, ProposalInventory, ProposalItem, ProposalsRow, UnlinkedReason } from "../../../../../../src/core/semantic-evidence/sections/proposals";
import { methodName } from "../../handover";
import type { EvidenceSectionView } from "../../EvidenceSections";
import { LabelChips, Labels } from "./Labels";
import { Transfer } from "./Transfer";
import { Adoption } from "./Adoption";
import { Capabilities, Scenario } from "./Capabilities";

/** The proposals selected for a copy to an agent (Transfer.tsx), shared by every item of the section. */
const Selection = createContext<{ has(ref: string): boolean; toggle(ref: string): void } | null>(null);

/** The box that adds a proposal to the copy for an agent. */
function SelectBox({ item }: { item: ProposalItem }) {
  const selection = useContext(Selection);
  if (!selection) return null;
  return (
    <label className="row small" style={{ gap: 6 }}>
      <input type="checkbox" checked={selection.has(item.ref)} onChange={() => selection.toggle(item.ref)} data-testid="semev-proposals-select" />
      <span>{t("semev_proposals_transfer_select", { title: item.title || t("semev_proposals_untitled") })}</span>
    </label>
  );
}

const GROUPS: readonly ProposalGroup[] = ["confirmed", "needsValidation", "unresolved", "preventive", "dismissed"];

/** A proposal is not a fixed defect: no group takes the passed tone. */
const GROUP_LOOK: Record<ProposalGroup, { tone: MascotTone; icon: IconName }> = {
  confirmed: { tone: "failed", icon: "flag" },
  needsValidation: { tone: "alert", icon: "hourglass" },
  unresolved: { tone: "alert", icon: "help" },
  preventive: { tone: "neutral", icon: "shield" },
  dismissed: { tone: "neutral", icon: "archive" },
};

const unlinkedKey = (reason: UnlinkedReason): string => `semev_proposals_unlinked_${reason.replace(/-/g, "_")}`;

interface Inspected {
  body: string | null;
  occurrence: { ref: string; status: string; title: string; path: string; line: number | null } | null;
  executedByMethod: boolean;
}

/** One proposal: what it is for, where it comes from, and its body on demand. */
function Item({ item, note }: { item: ProposalItem; note?: string }) {
  const [state, setState] = useState<{ busy: boolean; inspected: Inspected | null; error: string | null }>({ busy: false, inspected: null, error: null });
  const [runId, localId] = item.ref.split("/");
  const inspect = () => {
    // The button says it is expanded: pressed again, it closes the body.
    if (state.inspected) return setState({ busy: false, inspected: null, error: null });
    setState({ busy: true, inspected: null, error: null });
    const query = item.digest ? `?digest=${encodeURIComponent(item.digest)}` : "";
    api<{ proposal: Inspected }>("GET", `/api/semantic/proposals/${encodeURIComponent(runId ?? "")}/${encodeURIComponent(localId ?? "")}${query}`).then(
      (answer) => setState({ busy: false, inspected: answer.proposal, error: null }),
      (error: unknown) => setState({ busy: false, inspected: null, error: error instanceof ApiError ? [error.message, error.fix].filter(Boolean).join(" ") : t("semev_proposals_inspect_failed") }),
    );
  };
  const inspected = state.inspected;
  return (
    <li className="stack" style={{ gap: 4, minWidth: 0 }} data-testid="semev-proposals-item" data-ref={item.ref} data-kind={item.kind}>
      {note ? <span className="small muted" data-testid="semev-proposals-unlinked-reason">{note}</span> : null}
      <SelectBox item={item} />
      <strong style={{ overflowWrap: "anywhere" }}>{item.title || t("semev_proposals_untitled")}</strong>
      {item.purpose ? <p style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap", margin: 0 }}>{item.purpose}</p> : null}
      <Labels labels={item.labels} because={item.because} />
      {item.scenario ? <Scenario scenario={item.scenario} /> : null}
      <Capabilities item={item} />
      <span className="small">
        {t("semev_proposals_by_method", { method: methodName(item.method) })}
        {" · "}
        {item.kind === "test" ? t("semev_proposals_test_runner", { runner: item.runner ?? "" }) : t("semev_proposals_kind_scenario")}
      </span>
      <span className="small muted" style={{ overflowWrap: "anywhere" }}>
        {item.file ? <code>{item.file}</code> : null}
        {item.file ? " · " : null}
        {t("semev_proposals_ref", { ref: item.ref })}
        {item.occurrence ? ` · ${t("semev_proposals_about", { occurrence: item.occurrence })}` : ""}
        {item.invariant ? ` · ${t("semev_proposals_invariant", { invariant: item.invariant })}` : ""}
        {item.digest ? ` · sha256 ${item.digest.slice(0, 12)}` : ""}
      </span>
      <div className="row wrap" style={{ gap: 8 }}>
        <button type="button" className="btn" onClick={inspect} disabled={state.busy} aria-expanded={inspected !== null} data-testid="semev-proposals-inspect">
          <Icon name="eye" /> {state.busy ? t("semev_proposals_inspect_busy") : t("semev_proposals_inspect")}
        </button>
      </div>
      {state.error ? (
        <div className="notice warn" role="status" data-testid="semev-proposals-inspect-error">
          <Icon name="alert" />
          <span style={{ overflowWrap: "anywhere" }}>{state.error}</span>
        </div>
      ) : null}
      {inspected ? (
        <div className="stack" style={{ gap: 4, minWidth: 0 }} data-testid="semev-proposals-detail">
          {inspected.occurrence ? (
            <span className="small" style={{ overflowWrap: "anywhere" }}>
              {t("semev_proposals_finding", { title: inspected.occurrence.title, where: inspected.occurrence.line === null ? inspected.occurrence.path : `${inspected.occurrence.path}:${inspected.occurrence.line}` })}
            </span>
          ) : null}
          <span className="small">{t(inspected.executedByMethod ? "semev_proposals_executed_by_method" : "semev_proposals_not_executed_by_method")}</span>
          {inspected.body !== null ? (
            <pre className="small" style={{ maxHeight: 360, overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: 0 }} aria-label={t("semev_proposals_body")} data-testid="semev-proposals-body">
              {inspected.body}
            </pre>
          ) : (
            <span className="small muted">{t("semev_proposals_no_body")}</span>
          )}
        </div>
      ) : null}
      <Adoption item={item} />
    </li>
  );
}

function Group({ group, items }: { group: ProposalGroup; items: ProposalItem[] }) {
  const look = GROUP_LOOK[group];
  return (
    <details open={group !== "dismissed"} data-testid="semev-proposals-group" data-group={group}>
      <summary>
        <MascotStatus status={group} tone={look.tone} icon={look.icon} label={`${t(`semev_proposals_group_${group}`)} (${items.length})`} />
        {group === "dismissed" ? <span className="small muted"> {t("semev_proposals_audit")}</span> : null}
      </summary>
      <ul className="stack" style={{ listStyle: "none", margin: 0, padding: "8px 0 0 0", gap: 10 }}>
        {items.map((item) => (
          <Item key={item.ref} item={item} />
        ))}
      </ul>
    </details>
  );
}

function Section({ data }: { data: unknown }) {
  const inventory = data as ProposalInventory;
  const byRef = new Map(inventory.items.map((i) => [i.ref, i]));
  const pick = (refs: string[]): ProposalItem[] => refs.map((r) => byRef.get(r)).filter((i): i is ProposalItem => i !== undefined);
  const broken = inventory.files.filter((f) => f.state !== "ok" && f.state !== "absent");
  // The selection keeps the order the person picked; a proposal no longer listed drops out of it.
  const [chosen, setChosen] = useState<string[]>([]);
  const selected = chosen.filter((r) => byRef.has(r));
  const selection = useMemo(
    () => ({ has: (ref: string) => chosen.includes(ref), toggle: (ref: string) => setChosen((now) => (now.includes(ref) ? now.filter((r) => r !== ref) : [...now, ref])) }),
    [chosen],
  );
  return (
    <Selection.Provider value={inventory.total > 0 ? selection : null}>
    <div className="stack" style={{ gap: 8, minWidth: 0 }} data-testid="semev-proposals">
      <p data-testid="semev-proposals-summary">
        {t("semev_proposals_summary", {
          total: inventory.total,
          executed: inventory.executed,
          confirmed: inventory.groups.confirmed.length,
          needsValidation: inventory.groups.needsValidation.length,
          unresolved: inventory.groups.unresolved.length,
          dismissed: inventory.groups.dismissed.length,
          preventive: inventory.groups.preventive.length,
          unlinked: inventory.unlinked.length,
        })}
      </p>
      <p className="small" data-testid="semev-proposals-proven">{t("semev_proposals_proven", { count: inventory.proven, of: inventory.total })}</p>
      {broken.map((f) => (
        <div key={f.runId} className="notice warn" role="status" data-testid="semev-proposals-file" data-state={f.state} data-run={f.runId}>
          <Icon name="alert" />
          <span style={{ overflowWrap: "anywhere" }}>{t(`semev_proposals_file_${f.state}`, { run: f.runId })}</span>
        </div>
      ))}
      {inventory.total === 0 && broken.length === 0 ? <p className="muted">{t("semev_proposals_empty")}</p> : null}
      {GROUPS.filter((g) => inventory.groups[g].length > 0).map((g) => (
        <Group key={g} group={g} items={pick(inventory.groups[g])} />
      ))}
      {inventory.unlinked.length > 0 ? (
        <details open data-testid="semev-proposals-group" data-group="unlinked">
          <summary>
            <MascotStatus status="unlinked" tone="alert" icon="link" label={`${t("semev_proposals_unlinked")} (${inventory.unlinked.length})`} />
          </summary>
          <ul className="stack" style={{ listStyle: "none", margin: 0, padding: "8px 0 0 0", gap: 10 }}>
            {inventory.unlinked.map((u) => {
              const item = byRef.get(u.ref);
              return item ? <Item key={u.ref} item={item} note={t(unlinkedKey(u.reason))} /> : null;
            })}
          </ul>
        </details>
      ) : null}
      {inventory.total > 0 ? <Transfer selected={selected} onClear={() => setChosen([])} /> : null}
    </div>
    </Selection.Provider>
  );
}

/** On a finding card: the proposals about it. */
function Finding({ value }: { value: unknown }) {
  const row = value as ProposalsRow;
  return (
    <span className="row wrap" style={{ gap: 6 }} data-testid="semev-proposals-finding">
      <span className="muted">{t("semev_proposals_finding_label", { count: row.proposals.length })}</span>
      {row.proposals.map((p) => (
        <span key={p.ref} style={{ overflowWrap: "anywhere" }}>
          {p.title || t("semev_proposals_untitled")} <span className="small muted">({p.ref})</span>
          <LabelChips labels={p.labels} />
        </span>
      ))}
    </span>
  );
}

const view: EvidenceSectionView = { id: "proposals", Section, Finding };
export default view;
