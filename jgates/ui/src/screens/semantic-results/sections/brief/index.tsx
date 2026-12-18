// The repair brief of each finding (Folio): the concise fields first, and every other field of the detailed brief under
// a disclosure, the same projection the copy for the agent words. A field the review did not record reads "unknown"
// with an icon and a word, never a blank, and the summary says what to do about it. An observed behavior and an
// inferred one each have their own icon and word. Every repository and model text is inert and wraps; ids and match
// keys are secondary text.
import type { ReactNode } from "react";
import { MascotStatus } from "../../../../components/MascotStatus";
import { t, tOr } from "../../../../i18n";
import type { BriefData, BriefRow, RepairBrief } from "../../../../../../src/core/semantic-evidence/sections/brief";
import { basisKey } from "../../../../../../src/core/semantic-evidence/sections/basis";
import type { EvidenceSectionView } from "../../EvidenceSections";
import type { ReviewEvidence } from "../../../../../../src/core/semantic-evidence/types";

const WRAP = { overflowWrap: "anywhere" as const, whiteSpace: "pre-wrap" as const };
const LIST = { listStyle: "none", margin: 0, padding: 0 } as const;


function Unknown() {
  return <MascotStatus status="unknown" tone="alert" icon="help" label={t("semev_brief_unknown_label")} testId="semev-brief-unknown" />;
}

function Text({ value }: { value: string | null }) {
  return value === null ? <Unknown /> : <span style={WRAP}>{value}</span>;
}

function Many({ values, label }: { values: string[]; label: string }) {
  if (values.length === 0) return <Unknown />;
  return (
    <ul className="stack" style={{ ...LIST, gap: 2 }} aria-label={label}>
      {values.map((v) => (
        <li key={v} style={WRAP}>
          {v}
        </li>
      ))}
    </ul>
  );
}

function Field({ label, field, children }: { label: string; field: string; children: ReactNode }) {
  return (
    <>
      <dt className="small muted">{label}</dt>
      <dd style={{ margin: 0, minWidth: 0 }} data-testid="semev-brief-field" data-field={field}>
        {children}
      </dd>
    </>
  );
}

function Observed({ b }: { b: RepairBrief }) {
  if (b.observed === null) return <Unknown />;
  const seen = b.observed.kind === "observed";
  return (
    <span className="row wrap" style={{ gap: 6, minWidth: 0 }}>
      <span style={WRAP}>{b.observed.text}</span>
      <MascotStatus status={b.observed.kind} tone="neutral" icon={seen ? "eye" : "help"} label={t(seen ? "semev_brief_kind_observed" : "semev_brief_kind_inferred")} testId="semev-brief-kind" />
    </span>
  );
}

function Concise({ b }: { b: RepairBrief }) {
  return (
    <dl className="stack" style={{ gap: 2, margin: 0, minWidth: 0 }} data-testid="semev-brief-concise">
      <Field label={t("semev_brief_impact_label")} field="impact">
        <span>{t("semev_brief_impact_value", { impact: t(`semev_basis_severity_${b.impact}`), method: tOr(`semres_method_${b.method}`, b.method) })}</span>
      </Field>
      <Field label={t("semev_brief_location_label")} field="location">
        <code className="small" style={WRAP}>
          {b.location}
        </code>
      </Field>
      <Field label={t("semev_brief_guarantee_label")} field="guarantee">
        <Text value={b.guarantee} />
      </Field>
      <Field label={t("semev_brief_failure_label")} field="failure">
        <Text value={b.failureCondition} />
      </Field>
      <Field label={t("semev_brief_expected_label")} field="expected">
        <Text value={b.expected} />
      </Field>
      <Field label={t("semev_brief_observed_label")} field="observed">
        <Observed b={b} />
      </Field>
      <Field label={t("semev_brief_basis_label")} field="basis">
        {b.basis.length === 0 ? <Unknown /> : <span>{b.basis.map((x) => t(basisKey(x))).join(", ")}</span>}
      </Field>
      <Field label={t("semev_brief_next_label")} field="next">
        <Text value={b.nextVerification} />
      </Field>
    </dl>
  );
}

function Detailed({ b }: { b: RepairBrief }) {
  const d = b.detail;
  return (
    <details data-testid="semev-brief-detailed">
      <summary className="small">{t("semev_brief_more")}</summary>
      <dl className="stack" style={{ gap: 2, margin: "4px 0 0", minWidth: 0 }}>
        <Field label={t("semev_brief_evidence_label")} field="evidence">
          <Many values={d.evidence} label={t("semev_brief_evidence_label")} />
        </Field>
        <Field label={t("semev_brief_cause_label")} field="cause">
          {d.cause === null ? (
            <Unknown />
          ) : (
            <span className="row wrap" style={{ gap: 6, minWidth: 0 }}>
              <span style={WRAP}>{d.cause.text}</span>
              <MascotStatus
                status={d.cause.certainty}
                tone={d.cause.certainty === "stated" ? "neutral" : "alert"}
                icon={d.cause.certainty === "stated" ? "check-circle" : "help"}
                label={t(`semev_brief_certainty_${d.cause.certainty}`)}
                testId="semev-brief-certainty"
              />
            </span>
          )}
        </Field>
        <Field label={t("semev_brief_variants_label")} field="variants">
          <Many values={d.variants} label={t("semev_brief_variants_label")} />
        </Field>
        <Field label={t("semev_brief_tests_label")} field="tests">
          <Many values={d.tests} label={t("semev_brief_tests_label")} />
        </Field>
        <Field label={t("semev_brief_preserve_label")} field="preserve">
          <Many values={d.preserve} label={t("semev_brief_preserve_label")} />
        </Field>
        <Field label={t("semev_brief_controls_label")} field="controls">
          <Many values={d.controls} label={t("semev_brief_controls_label")} />
        </Field>
        <Field label={t("semev_brief_recovery_label")} field="recovery">
          <Text value={d.recovery} />
        </Field>
        <Field label={t("semev_brief_acceptance_label")} field="acceptance">
          <Many values={d.acceptance} label={t("semev_brief_acceptance_label")} />
        </Field>
      </dl>
    </details>
  );
}

function Section({ data, evidence }: { data: unknown; evidence: ReviewEvidence }) {
  const d = data as BriefData;
  const titleOf = (ref: string): string => evidence.occurrences.find((o) => o.ref === ref)?.title ?? "";
  return (
    <div className="stack" style={{ gap: 8, minWidth: 0 }} data-testid="semev-brief">
      <p data-testid="semev-brief-summary">{t("semev_brief_summary", { total: d.briefs.length, known: d.known })}</p>
      <ul className="stack" style={{ ...LIST, gap: 12 }}>
        {d.briefs.map((b) => (
          <li key={b.ref} className="stack" style={{ gap: 4, minWidth: 0 }} data-ref={b.ref}>
            <strong style={WRAP}>{titleOf(b.ref) || t("semev_brief_untitled")}</strong>
            <span className="small muted" style={WRAP}>
              {t("semev_brief_ids", { ref: b.ref, id: b.id })}
            </span>
            <Concise b={b} />
            <Detailed b={b} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function Finding({ value }: { value: unknown }) {
  const b = value as BriefRow;
  return (
    <div className="stack" style={{ gap: 4, minWidth: 0 }} data-testid="semev-brief-finding">
      <span className="muted">{t("semev_brief_finding")}</span>
      <Concise b={b} />
      <Detailed b={b} />
    </div>
  );
}

const view: EvidenceSectionView = { id: "brief", Section, Finding };
export default view;
