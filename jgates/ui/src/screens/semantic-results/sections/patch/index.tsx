// Repair checks (Verdict): for each test proposal checked on both ends of a repair, what ran on each end (direct
// execution) apart from what it shows (interpretation): the original failure, the valid cases, the stress cases, and
// whether the repair closes the defect, then every question left open with its reason, impact and next proof. Only a
// repair that closes takes the passed tone ("Verified correction"); a fixed original failure alone does not.
import { MascotStatus, type MascotTone } from "../../../../components/MascotStatus";
import type { IconName } from "../../../../components/icons";
import { t } from "../../../../i18n";
import { caseStateKey, originalKey, reasonKey, type PatchCaseState, type PatchCheckView, type PatchData, type PatchEnd, type PatchOriginal, type PatchRow } from "../../../../../../src/core/semantic-evidence/sections/patch";
import type { EvidenceSectionView } from "../../EvidenceSections";

const ORIGINAL: Record<PatchOriginal, { tone: MascotTone; icon: IconName }> = {
  fixed: { tone: "neutral", icon: "check" },
  "not-fixed": { tone: "failed", icon: "x" },
  "not-reproduced": { tone: "alert", icon: "alert" },
  unknown: { tone: "alert", icon: "help" },
};

const CASE: Record<PatchCaseState, { tone: MascotTone; icon: IconName }> = {
  hold: { tone: "neutral", icon: "check" },
  broken: { tone: "failed", icon: "x" },
  "not-run": { tone: "alert", icon: "alert" },
};

function Original({ original }: { original: PatchOriginal }) {
  const look = ORIGINAL[original] ?? ORIGINAL.unknown;
  return <MascotStatus status={original} tone={look.tone} icon={look.icon} label={t(originalKey(original))} testId="semev-patch-original" />;
}

function CaseState({ state, label, testId }: { state: PatchCaseState; label: string; testId: string }) {
  const look = CASE[state] ?? CASE["not-run"];
  return <MascotStatus status={state} tone={look.tone} icon={look.icon} label={label} testId={testId} />;
}

function Closes({ closes }: { closes: boolean }) {
  return closes ? (
    <MascotStatus status="closes" tone="passed" icon="shield" label={t("semev_patch_verified_correction")} testId="semev-patch-closes" />
  ) : (
    <MascotStatus status="open" tone="alert" icon="alert" label={t("semev_patch_not_closed")} testId="semev-patch-closes" />
  );
}

/** What one end ran: its revision, its attempt and the cases the runner's report named. */
function End({ end, label }: { end: PatchEnd; label: string }) {
  return (
    <div className="stack" style={{ gap: 2, minWidth: 0 }}>
      <span>
        <strong>{label}</strong> <span className="small muted">{t("semev_patch_end_ids", { commit: end.commit ? end.commit.slice(0, 12) : t("semev_patch_working_tree"), attempt: end.attemptId })}</span>
      </span>
      {end.cases.length > 0 ? (
        <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>
          {end.cases.map((c, i) => (
            <li key={`${c.name}:${i}`} style={{ overflowWrap: "anywhere" }}>
              <code>{c.name}</code> <span className="muted">· {t(`semev_patch_ran_${c.status}`)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <span className="small muted">{t("semev_patch_no_cases", { code: end.code ?? end.outcome })}</span>
      )}
    </div>
  );
}

function Check({ check }: { check: PatchCheckView }) {
  const o = check.outcome;
  return (
    <li className="stack" style={{ gap: 6, minWidth: 0 }} data-ref={check.ref} data-closes={o.closes ? "true" : "false"}>
      <div className="row wrap" style={{ gap: 8 }}>
        <strong style={{ overflowWrap: "anywhere" }}>{check.title || t("semev_patch_untitled")}</strong>
        <Closes closes={o.closes} />
      </div>
      <span className="small muted">{t("semev_patch_proposal", { proposal: check.proposalId, run: check.runId, checks: check.checks })}</span>
      <section className="stack" style={{ gap: 4 }} aria-label={t("semev_patch_execution")}>
        <span className="small muted">{t("semev_patch_execution")}</span>
        <End end={check.before} label={t("semev_patch_end_before")} />
        <End end={check.after} label={t("semev_patch_end_after")} />
      </section>
      <section className="stack" style={{ gap: 4 }} aria-label={t("semev_patch_interpretation")}>
        <span className="small muted">{t("semev_patch_interpretation")}</span>
        <div className="row wrap" style={{ gap: 8 }}>
          <Original original={o.original} />
          {o.because ? <span className="small muted">{t(reasonKey(o.because))}</span> : null}
        </div>
        <CaseState state={o.controls} label={t("semev_patch_controls", { state: t(caseStateKey(o.controls)) })} testId="semev-patch-controls" />
        {Object.entries(o.controlCases).map(([name, state]) => (
          <CaseState key={`c:${name}`} state={state} label={t("semev_patch_control_case", { name, state: t(caseStateKey(state)) })} testId="semev-patch-control" />
        ))}
        {Object.entries(o.stress).map(([name, state]) => (
          <CaseState key={`s:${name}`} state={state} label={t("semev_patch_stress_case", { name, state: t(caseStateKey(state)) })} testId="semev-patch-stress" />
        ))}
      </section>
      {o.open.length > 0 ? (
        <section className="stack" style={{ gap: 4 }} aria-label={t("semev_patch_open_title")}>
          <span className="small muted">{t("semev_patch_open_title")}</span>
          <ul className="stack" style={{ margin: 0, paddingLeft: 18, gap: 4 }}>
            {o.open.map((q, i) => (
              <li key={`${q.code}:${q.subject ?? ""}:${i}`} style={{ overflowWrap: "anywhere" }} data-code={q.code}>
                <strong>{t(q.question, { subject: q.subject ?? "-" })}</strong> {t(q.reason)} {t(q.impact)} <em>{t("semev_patch_next", { next: t(q.next) })}</em>
                {q.detail ? <pre className="small muted" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: 0 }}>{q.detail}</pre> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </li>
  );
}

function Section({ data }: { data: unknown }) {
  const patch = data as PatchData;
  return (
    <div className="stack" style={{ gap: 8, minWidth: 0 }} data-testid="semev-patch">
      <p data-testid="semev-patch-summary">{t("semev_patch_summary", { closed: patch.closed, total: patch.checks.length })}</p>
      <ul className="stack" style={{ listStyle: "none", margin: 0, padding: 0, gap: 12 }}>
        {patch.checks.map((c) => (
          <Check key={c.ref} check={c} />
        ))}
      </ul>
    </div>
  );
}

function Finding({ value }: { value: unknown }) {
  const row = value as PatchRow;
  return (
    <span className="row wrap" style={{ gap: 6 }} data-testid="semev-patch-finding">
      <span className="muted">{t("semev_patch_finding")}</span>
      <Original original={row.original} />
      <Closes closes={row.closes} />
    </span>
  );
}

const view: EvidenceSectionView = { id: "patch", Section, Finding };
export default view;
