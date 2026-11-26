import { Pill } from "../../components/common";
import { t, tOr } from "../../i18n";

interface Review {
  status: string;
  reason: string;
  evidence: Array<{ role: string; path: string; line: number }>;
}

export interface DependencyDeploymentReport {
  commit: string | null;
  assessments: Array<{
    key: string;
    advisory: { id: string; package: string; version: string; goSymbol: string | null };
    service: { name: string; recipe: string; buildTarget: string | null };
    status: string;
    reason: string;
    trace: Review | null;
    verification: Review | null;
    goSymbolEvidence: string | null;
  }>;
}

const statusLabel = (status: string) => tOr(`semres_deploy_${status}`, status);
const tone = { included: "red", "build-only": "blue", excluded: "green", unknown: "gold" } as const;

export function DependencyDeploymentResults({ report }: { report: DependencyDeploymentReport }) {
  return (
    <section className="card flat stack" aria-labelledby="semres-deploy-title" data-testid="dependency-deployment-results">
      <h2 id="semres-deploy-title">{t("semres_method_dependency-deployment")}</h2>
      <p className="muted small">{t("semres_deploy_source")}{report.commit ? <> · <code>{report.commit.slice(0, 12)}</code></> : null}</p>
      <div className="table-wrap">
        <table aria-labelledby="semres-deploy-title">
          <thead>
            <tr>
              <th scope="col">{t("semres_deploy_service")}</th>
              <th scope="col">{t("semres_deploy_advisory")}</th>
              <th scope="col">{t("semres_deploy_assessment")}</th>
            </tr>
          </thead>
          <tbody>
            {report.assessments.map((a) => (
              <tr key={a.key}>
                <th scope="row">
                  {a.service.name}
                  <div className="small muted"><code>{a.service.recipe}{a.service.buildTarget ? ` · ${a.service.buildTarget}` : ""}</code></div>
                </th>
                <td>
                  {a.advisory.id}
                  <div className="small"><code>{a.advisory.package}@{a.advisory.version}</code></div>
                </td>
                <td>
                  <Pill tone={tone[a.status as keyof typeof tone] ?? "gold"}>{statusLabel(a.status)}</Pill>
                  <p>{a.reason}</p>
                  {a.advisory.goSymbol ? <p className="small"><code>{a.advisory.goSymbol}</code> · {t(a.goSymbolEvidence === "source-call-found" ? "semres_deploy_go_call" : "semres_deploy_go_unknown")}</p> : null}
                  {a.trace || a.verification ? (
                    <details className="small">
                      <summary>{t("semres_deploy_evidence")}</summary>
                      {([["trace", a.trace], ["verification", a.verification]] as const).map(([phase, review]) => review ? (
                        <div key={phase}>
                          <strong>{t(`semres_deploy_${phase}`)} · {statusLabel(review.status)}</strong>
                          <p>{review.reason}</p>
                          <ul>
                            {review.evidence.map((e, i) => <li key={i}><code>{e.path}:{e.line}</code> · {tOr(`semres_deploy_ref_${e.role}`, e.role)}</li>)}
                          </ul>
                        </div>
                      ) : null)}
                    </details>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
