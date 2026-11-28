import { useEffect, useState } from "react";
import { api } from "../../api";
import type { ActiveWork } from "./active";
import { pending, useReproduction, type ReproFinding, type ReproReport } from "./Reproduction";

// "Tentar reproduzir" on a finding of a final report. The report merges the findings of several reviews, and a
// reproduction is an action of one review (its own gate, its own cost, shown before anything starts): so the card looks
// the finding up in the reviews that found it and offers the very action their result screens offer, with the same
// confirmation. Nothing is asked of a model until the person confirms.

type RunFinding = ReproFinding & { category: string; message: string };
type RunReport = Omit<ReproReport, "findings"> & { findings: RunFinding[] };

/** The key the final report merges findings under (core/semantic/final-report: the category and the title). */
function keyOf(f: { category: string; message: string }): string {
  const at = f.message.indexOf(": ");
  const title = at > 0 && at <= 160 ? f.message.slice(0, at).trim() : f.message.trim();
  return `${f.category.toLowerCase()}|${title.toLowerCase().replace(/\s+/g, " ")}`;
}

// The report of a review, asked once for all the findings of a final report that came from it (kept for a moment only:
// a reproduction that settles changes it).
const reports = new Map<string, Promise<RunReport | null>>();
function loadRunReport(runId: string): Promise<RunReport | null> {
  let loading = reports.get(runId);
  if (!loading) {
    loading = api<{ report: RunReport }>("GET", `/api/semantic/runs/${encodeURIComponent(runId)}/report`).then(
      (answer) => answer.report,
      () => null,
    );
    reports.set(runId, loading);
    setTimeout(() => reports.delete(runId), 15_000);
  }
  return loading;
}

/** The reproduction of one finding of a final report: its state and evidence when it was tried, the action when it can be. */
/** `evidenceOnly`: the finding is already confirmed, so only a reproduction that was tried is shown, never an action. */
export function ReportReproduction({ finding, active, evidenceOnly = false }: { finding: { key: string; sources: Array<{ runId: string }> }; active: ActiveWork | null; evidenceOnly?: boolean }) {
  const [found, setFound] = useState<{ report: RunReport; target: RunFinding } | null>(null);
  const runs = finding.sources.map((s) => s.runId).join("|");
  useEffect(() => {
    let live = true;
    void Promise.all(finding.sources.map((s) => loadRunReport(s.runId))).then((list) => {
      if (!live) return;
      // The review that can still try it comes first (one whose method reads source code and that is not itself a
      // reproduction of another run); otherwise the one that recorded an attempt.
      const matches = list.flatMap((report) => (report ? report.findings.filter((f) => keyOf(f) === finding.key).map((target) => ({ report, target })) : []));
      const canTry = (m: { report: RunReport; target: RunFinding }) => pending(m.target) && m.report.reproducible === true && m.report.reproduction?.reproduces == null;
      const tried = matches.find((m) => m.target.reproduction && m.target.reproduction.state !== "none") ?? null;
      setFound(evidenceOnly ? tried : (matches.find(canTry) ?? tried));
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finding.key, runs, evidenceOnly]);
  return found ? <ReproduceOne report={found.report} target={found.target} active={active} /> : null;
}

function ReproduceOne({ report, target, active }: { report: RunReport; target: RunFinding; active: ActiveWork | null }) {
  const repro = useReproduction(report, active && active.runId !== report.runId ? active : null);
  const tried = target.reproduction !== undefined && target.reproduction.state !== "none";
  if (!tried && !(repro.offered && pending(target))) return null;
  return (
    <div className="semfin-repro stack" data-testid="semfin-repro" data-run={report.runId}>
      {repro.cell(target)}
      {repro.panel}
    </div>
  );
}
