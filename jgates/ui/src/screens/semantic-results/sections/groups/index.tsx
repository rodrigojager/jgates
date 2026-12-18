// The cause groups of a review (Verdict): the group and occurrence counts side by side, each group with its shared
// explanation, the signals that tie its members and their conflicts, then every member with everything that stays its
// own (method, original id, severity, status, waiver, proof, acceptance criteria) and the link to its original review.
// A reader may separate a member from a group and undo that choice; the choice is stored for this report only
// (PUT /api/semantic/reports/:kind/:id/groups, with the revision it read). The occurrences no group holds stay listed.
// A possible association reads as an alert, a shared cause as neutral: neither is ever a fixed defect.
import { useState } from "react";
import { api, ApiError } from "../../../../api";
import { ErrorNotice } from "../../../../components/common";
import { Icon } from "../../../../components/icons";
import { MascotStatus } from "../../../../components/MascotStatus";
import { t, tOr } from "../../../../i18n";
import type { CauseGroup, CauseGroupMember, CauseGroups, GroupRow, GroupSignal } from "../../../../../../src/core/semantic-evidence/sections/groups";
import type { ReportIdentity } from "../../../../../../src/core/semantic-evidence/types";
import type { EvidenceSectionView } from "../../EvidenceSections";
import { methodName } from "../../method-name";

type Separation = { ref: string; from: string[] };
interface Answer {
  revision: number;
  groups: CauseGroups | null;
}

const groupsPath = (report: ReportIdentity): string => `/api/semantic/reports/${encodeURIComponent(report.kind)}/${encodeURIComponent(report.id)}/groups`;
const classWord = (cls: string): string => tOr(`semev_groups_class_${cls.replace(/[^a-z0-9]+/gi, "_")}`, cls);

function signalWord(s: GroupSignal): string {
  const detail = s.kind === "cwe" || s.kind === "keywords" ? classWord(s.detail) : s.detail;
  return t(`semev_groups_signal_${s.kind.replace(/-/g, "_")}`, { detail });
}

/** One occurrence of a group or of the ungrouped list: what stays its own, its link, and the action the list offers. */
function Member({ member, action }: { member: CauseGroupMember | undefined; action?: { label: string; run: () => void; busy: boolean } }) {
  if (!member) return null;
  return (
    <li className="stack" style={{ gap: 4, minWidth: 0 }} data-testid="semev-groups-member" data-ref={member.ref} data-waived={String(member.waived)}>
      <strong style={{ overflowWrap: "anywhere" }}>{member.title || t("semev_groups_untitled")}</strong>
      <span className="small">
        {t("semev_groups_member_state", {
          method: methodName(member.method),
          severity: t(`semev_basis_severity_${member.severity}`),
          status: t(`semev_basis_status_${member.recordedStatus.replace(/-/g, "_")}`),
        })}
      </span>
      {member.location ? <code className="small" style={{ overflowWrap: "anywhere" }}>{member.location}</code> : null}
      <div className="row wrap" style={{ gap: 6 }}>
        {member.waived ? <MascotStatus status="waived" tone="neutral" icon="shield" label={t("semev_groups_member_waived")} testId="semev-groups-waived" /> : null}
        {member.proof.map((b) => (
          <span key={b} className="small muted" data-basis={b}>
            {t(`semev_basis_label_${b.replace(/-/g, "_")}`)}
          </span>
        ))}
      </div>
      {member.requirements.length > 0 ? (
        <ul className="small" style={{ margin: 0, paddingLeft: 18 }} aria-label={t("semev_groups_member_requirements")}>
          {member.requirements.map((r) => (
            <li key={r} style={{ overflowWrap: "anywhere" }}>
              {r}
            </li>
          ))}
        </ul>
      ) : (
        <span className="small muted">{t("semev_groups_member_requirements_unknown")}</span>
      )}
      <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
        <a href={`#/semantic/results/${encodeURIComponent(member.runId)}`} data-testid="semev-groups-member-link">
          <Icon name="link" />
          {t("semev_groups_member_open")}
        </a>
        <span className="small muted">{t("semev_groups_member_ids", { candidate: member.candidateId, run: member.runId })}</span>
        {action ? (
          <button type="button" className="btn" onClick={action.run} disabled={action.busy} data-testid="semev-groups-action">
            {action.label}
          </button>
        ) : null}
      </div>
    </li>
  );
}

function Group({ group, data, separate, busy }: { group: CauseGroup; data: CauseGroups; separate: (ref: string, from: string[]) => void; busy: boolean }) {
  return (
    <li className="card flat stack" style={{ gap: 8, minWidth: 0 }} data-testid="semev-groups-group" data-group={group.id} data-provisional={String(group.provisional)}>
      <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
        <MascotStatus
          status={group.provisional ? "provisional" : "shared"}
          tone={group.provisional ? "alert" : "neutral"}
          icon={group.provisional ? "help" : "layers"}
          label={t(group.provisional ? "semev_groups_provisional" : "semev_groups_shared")}
          testId="semev-groups-kind"
        />
        <span className="small muted">{t("semev_groups_group_id", { id: group.id, count: group.members.length })}</span>
      </div>
      <p style={{ overflowWrap: "anywhere", margin: 0 }}>{group.explanation || classWord(group.rootCause.class)}</p>
      {group.provisional ? <p className="small" style={{ margin: 0 }}>{t("semev_groups_provisional_help")}</p> : null}
      <div className="stack" style={{ gap: 2 }}>
        <span className="small muted">{t("semev_groups_signals")}</span>
        <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>
          {group.signals.length > 0 ? group.signals.map((s) => <li key={`${s.kind}:${s.detail}`} style={{ overflowWrap: "anywhere" }}>{signalWord(s)}</li>) : <li>{t("semev_groups_signal_none")}</li>}
        </ul>
      </div>
      {group.conflicts.length > 0 ? (
        <div className="notice warn" role="note" data-testid="semev-groups-conflicts">
          <Icon name="alert" />
          <span>{t("semev_groups_conflicts", { conflicts: group.conflicts.map((c) => t(`semev_groups_conflict_${c}`)).join("; ") })}</span>
        </div>
      ) : null}
      <ul className="stack" style={{ listStyle: "none", margin: 0, padding: 0, gap: 10 }} aria-label={t("semev_groups_members")}>
        {group.members.map((ref) => (
          <Member
            key={ref}
            member={data.members[ref]}
            action={{ label: t("semev_groups_separate"), busy, run: () => separate(ref, group.members.filter((r) => r !== ref)) }}
          />
        ))}
      </ul>
    </li>
  );
}

function Section({ data, evidence }: { data: unknown; evidence: { report: ReportIdentity } }) {
  const [state, setState] = useState<{ groups: CauseGroups; revision: number }>(() => {
    const initial = data as CauseGroups;
    return { groups: initial, revision: initial.preference.revision };
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [last, setLast] = useState<string | null>(null);
  const groups = state.groups;
  const stored: Separation[] = groups.separated.map((s) => ({ ref: s.ref, from: s.from }));

  const reload = async (): Promise<void> => {
    const answer = await api<Answer>("GET", groupsPath(evidence.report));
    if (answer.groups) setState({ groups: answer.groups, revision: answer.revision });
  };
  const save = async (separated: Separation[], done: string): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const answer = await api<Answer>("PUT", groupsPath(evidence.report), { revision: state.revision, separated });
      if (answer.groups) setState({ groups: answer.groups, revision: answer.revision });
      setLast(done);
    } catch (e) {
      setError(e);
      setLast(null);
      // A newer choice was stored meanwhile: show it, so the next choice starts from it.
      if (e instanceof ApiError && e.status === 409) await reload().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };
  const separate = (ref: string, from: string[]): void => void save([...stored, { ref, from }], ref);
  const undo = (ref: string, from: string[]): void => void save(stored.filter((s) => !(s.ref === ref && s.from.join("\u0000") === from.join("\u0000"))), "");

  return (
    <div className="stack" style={{ gap: 10, minWidth: 0 }} data-testid="semev-groups">
      <div className="row wrap" style={{ gap: 16 }} data-testid="semev-groups-counts">
        <span data-testid="semev-groups-count-groups">
          <strong>{groups.counts.groups}</strong> {t("semev_groups_count_groups", { count: groups.counts.groups })}
        </span>
        <span data-testid="semev-groups-count-occurrences">
          <strong>{groups.counts.occurrences}</strong> {t("semev_groups_count_occurrences", { count: groups.counts.occurrences })}
        </span>
      </div>
      <p className="small muted" style={{ margin: 0 }}>{t("semev_groups_lead")}</p>
      {error ? <ErrorNotice error={error} /> : null}
      {last ? (
        <div className="notice" role="status" data-testid="semev-groups-done">
          <Icon name="info" />
          <span>{t("semev_groups_done", { ref: last })}</span>
        </div>
      ) : null}
      {groups.preference.state === "unreadable" ? (
        <div className="notice warn" role="status" data-testid="semev-groups-unreadable">
          <Icon name="alert" />
          <div className="stack" style={{ gap: 4 }}>
            <span>{t("semev_groups_preference_unreadable")}</span>
            <span className="small">{t("semev_groups_unreadable_next")}</span>
          </div>
        </div>
      ) : null}
      {groups.separated.length > 0 ? (
        <ul className="stack" style={{ listStyle: "none", margin: 0, padding: 0, gap: 6 }} aria-label={t("semev_groups_separations")} data-testid="semev-groups-separations">
          {groups.separated.map((s) => (
            <li key={`${s.ref}:${s.from.join(",")}`} className="row wrap" style={{ gap: 8, alignItems: "center" }} data-ref={s.ref} data-applies={String(s.applies)}>
              <span style={{ overflowWrap: "anywhere" }}>{t(s.applies ? "semev_groups_separated" : "semev_groups_separation_stale", { ref: s.ref, from: s.from.join(", ") })}</span>
              <button type="button" className="btn" onClick={() => undo(s.ref, s.from)} disabled={busy} data-testid="semev-groups-undo">
                <Icon name="back" />
                {t(s.applies ? "semev_groups_undo" : "semev_groups_forget")}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {groups.groups.length > 0 ? (
        <ul className="stack" style={{ listStyle: "none", margin: 0, padding: 0, gap: 10 }} aria-label={t("semev_groups_list")}>
          {groups.groups.map((g) => (
            <Group key={g.id} group={g} data={groups} separate={separate} busy={busy} />
          ))}
        </ul>
      ) : (
        <p data-testid="semev-groups-none">{t("semev_groups_none")}</p>
      )}
      <details data-testid="semev-groups-ungrouped">
        <summary>{t("semev_groups_ungrouped_title", { count: groups.ungrouped.length })}</summary>
        {groups.ungrouped.length > 0 ? (
          <ul className="stack" style={{ listStyle: "none", margin: 0, padding: 0, gap: 10 }}>
            {groups.ungrouped.map((ref) => (
              <Member key={ref} member={groups.members[ref]} />
            ))}
          </ul>
        ) : (
          <p className="small">{t("semev_groups_ungrouped_none")}</p>
        )}
      </details>
    </div>
  );
}

function Finding({ value }: { value: unknown }) {
  const row = value as GroupRow;
  return (
    <div className="stack" style={{ gap: 4, minWidth: 0 }} data-testid="semev-groups-finding">
      <span className="muted">{t("semev_groups_finding")}</span>
      {row.group !== null ? (
        <span style={{ overflowWrap: "anywhere" }}>
          {t(row.provisional ? "semev_groups_finding_provisional" : "semev_groups_finding_shared", { id: row.group, count: row.siblings.length, siblings: row.siblings.join(", ") })}
        </span>
      ) : (
        <span style={{ overflowWrap: "anywhere" }}>{t("semev_groups_finding_separated", { from: row.separatedFrom.join(", ") })}</span>
      )}
    </div>
  );
}

const view: EvidenceSectionView = { id: "groups", Section, Finding };
export default view;
