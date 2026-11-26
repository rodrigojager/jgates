// Reads the JSON report of `trivy fs --format json` (SchemaVersion 2; fixtures of 0.72.0 in
// tests/fixtures/parsers/security/trivy) and the metadata of the vulnerability database it downloaded.
// Fail-closed: another schema version, a report written by a version outside the parser's range or an entry without
// its identifier proves nothing.
import fs from "node:fs";
import path from "node:path";
import { finding, versionProblem, workspacePath, type AnalysisFacts, type ParseOptions, type ParseResult, type ScannerFinding } from "../container-scanner/index.js";
import { trivyManifest } from "./manifest.js";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const list = (v: unknown): unknown[] | null => (v === undefined || v === null ? [] : Array.isArray(v) ? v : null);

export const TRIVY_SCHEMA_VERSION = 2;
/** The repository Trivy 0.72 downloads its database from when the log does not say. */
export const TRIVY_DEFAULT_DB = "mirror.gcr.io/aquasec/trivy-db:2";

function packagesById(raw: unknown): Map<string, Rec[]> {
  const packages = new Map<string, Rec[]>();
  for (const pkg of list(raw) ?? []) {
    if (!isRec(pkg)) continue;
    const id = str(pkg.ID);
    if (!id) continue;
    const matches = packages.get(id) ?? [];
    matches.push(pkg);
    packages.set(id, matches);
  }
  return packages;
}

function metadataPath(raw: unknown): string | undefined {
  // Opaque scanner paths, never opened or interpreted as workspace links.
  if (typeof raw !== "string" || raw.length > 512 || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]|:\/\//u.test(raw)) return undefined;
  return raw.trim() || undefined;
}

function dependencyEvidence(vuln: Rec, packages: Map<string, Rec[]>, target: string): string | undefined {
  const id = str(vuln.PkgID);
  const uid = isRec(vuln.PkgIdentifier) ? str(vuln.PkgIdentifier.UID) : null;
  const matches = (id ? packages.get(id) ?? [] : []).filter((pkg) => {
    if (pkg.Name !== vuln.PkgName || pkg.Version !== vuln.InstalledVersion) return false;
    const pkgUid = isRec(pkg.Identifier) ? str(pkg.Identifier.UID) : null;
    return uid === null || pkgUid === null || uid === pkgUid;
  });
  const pkg = matches.length === 1 ? matches[0] : undefined;
  const packagePath = metadataPath(vuln.PkgPath) ?? metadataPath(pkg?.FilePath);
  const points = new Set<string>();
  for (const range of list(pkg?.Locations) ?? []) {
    if (points.size >= 20) break;
    if (!isRec(range) || typeof range.StartLine !== "number" || !Number.isSafeInteger(range.StartLine) || range.StartLine < 1) continue;
    const end = range.EndLine;
    if (end !== undefined && (typeof end !== "number" || !Number.isSafeInteger(end) || end < range.StartLine)) continue;
    points.add(end === undefined || end === range.StartLine ? String(range.StartLine) : `${range.StartLine}–${end}`);
  }
  const declaration = metadataPath(target);
  const evidence = [
    packagePath ? `Package metadata: ${packagePath}` : "",
    declaration && points.size > 0 ? `Dependency declaration: ${declaration}:${[...points].join(", ")}` : "",
  ].filter(Boolean);
  return evidence.join(" · ") || undefined;
}

export function parseTrivyReport(text: string, options: ParseOptions): ParseResult {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (error) {
    return { ok: false, findings: [], problem: error instanceof Error ? error.message : String(error) };
  }
  if (!isRec(doc)) return { ok: false, findings: [], problem: "the report is not an object" };
  if (doc.SchemaVersion !== TRIVY_SCHEMA_VERSION) return { ok: false, findings: [], problem: `SchemaVersion ${JSON.stringify(doc.SchemaVersion)} is not ${TRIVY_SCHEMA_VERSION}` };
  const reported = isRec(doc.Trivy) ? str(doc.Trivy.Version) : null;
  const version = versionProblem(trivyManifest, options.version, reported);
  if (version) return { ok: false, findings: [], problem: version, reportedVersion: reported };
  const results = list(doc.Results);
  if (results === null) return { ok: false, findings: [], problem: "Results is not a list" };
  const findings: ScannerFinding[] = [];
  const common = { tool: trivyManifest.toolName, version: reported ?? options.version };
  for (const [index, result] of results.entries()) {
    if (!isRec(result) || typeof result.Target !== "string") return { ok: false, findings: [], problem: `result ${index} has no Target` };
    const file = workspacePath(result.Target, options.cwd);
    const vulns = list(result.Vulnerabilities);
    const misconfigs = list(result.Misconfigurations);
    const secrets = list(result.Secrets);
    const licenses = list(result.Licenses);
    if (!vulns || !misconfigs || !secrets || !licenses) return { ok: false, findings: [], problem: `result ${index} has a list that is not a list` };
    const packages = vulns.length > 0 ? packagesById(result.Packages) : new Map<string, Rec[]>();
    for (const v of vulns) {
      if (!isRec(v) || !str(v.VulnerabilityID) || !str(v.PkgName)) return { ok: false, findings: [], problem: `a vulnerability of ${result.Target} has no VulnerabilityID or PkgName` };
      const fixed = str(v.FixedVersion);
      findings.push(
        finding({
          ...common,
          capability: "dependencies",
          category: "dependencies",
          ruleId: v.VulnerabilityID as string,
          severity: str(v.Severity) ?? "UNKNOWN",
          message: `${v.PkgName}@${str(v.InstalledVersion) ?? "?"}: ${str(v.Title) ?? v.VulnerabilityID}${fixed ? ` (fixed in ${fixed})` : ""}`,
          file,
          // Declaration ranges enrich the evidence without changing occurrence order, anchors or waiver identity.
          evidence: dependencyEvidence(v, packages, file),
          docsUrl: str(v.PrimaryURL) ?? undefined,
          extra: [v.PkgName, v.InstalledVersion ?? null],
        }),
      );
    }
    for (const m of misconfigs) {
      if (!isRec(m) || !str(m.ID)) return { ok: false, findings: [], problem: `a misconfiguration of ${result.Target} has no ID` };
      // Only failures are findings; a report with successes (--include-non-failures) lists them too.
      if (str(m.Status) !== null && m.Status !== "FAIL") continue;
      const cause = isRec(m.CauseMetadata) ? m.CauseMetadata : {};
      const line = typeof cause.StartLine === "number" && cause.StartLine >= 1 ? cause.StartLine : undefined;
      findings.push(
        finding({
          ...common,
          capability: "iac",
          category: "iac",
          ruleId: m.ID as string,
          severity: str(m.Severity) ?? "UNKNOWN",
          message: str(m.Message) ?? str(m.Title) ?? (m.ID as string),
          file,
          line,
          docsUrl: str(m.PrimaryURL) ?? undefined,
          extra: str(cause.Resource),
        }),
      );
    }
    for (const s of secrets) {
      if (!isRec(s) || !str(s.RuleID)) return { ok: false, findings: [], problem: `a secret of ${result.Target} has no RuleID` };
      // No evidence: the match is masked by Trivy, but the gate keeps no part of a secret line at all.
      findings.push(
        finding({
          ...common,
          capability: "secrets",
          category: "secrets",
          ruleId: s.RuleID as string,
          severity: str(s.Severity) ?? "CRITICAL",
          message: str(s.Title) ?? (s.RuleID as string),
          file,
          line: typeof s.StartLine === "number" && s.StartLine >= 1 ? s.StartLine : undefined,
        }),
      );
    }
    for (const l of licenses) {
      if (!isRec(l) || !str(l.Name)) return { ok: false, findings: [], problem: `a license of ${result.Target} has no Name` };
      findings.push(
        finding({
          ...common,
          capability: "licenses",
          category: "licenses",
          ruleId: `license:${l.Name as string}`,
          severity: str(l.Severity) ?? "UNKNOWN",
          message: `${str(l.PkgName) ?? result.Target}: ${l.Name as string}`,
          file: workspacePath(str(l.FilePath) ?? result.Target, options.cwd),
          extra: str(l.PkgName),
        }),
      );
    }
  }
  return { ok: true, findings, reportedVersion: reported };
}

/** The CycloneDX specification versions the SBOM reader knows (the 1.x JSON shape: bomFormat, components). */
export const CYCLONEDX_SPEC = /^1\.\d+$/;

/**
 * Reads the CycloneDX document Trivy wrote for an SBOM instance (recorded with 0.76.2, tests/fixtures/parsers/security/trivy).
 * An SBOM is a document, not a list of problems: a well-formed one yields no finding, and anything cut, of another
 * format or written by a version outside the manifest's range proves nothing (fail-closed).
 */
export function parseTrivySbom(text: string, options: ParseOptions): ParseResult {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (error) {
    return { ok: false, findings: [], problem: error instanceof Error ? error.message : String(error) };
  }
  if (!isRec(doc)) return { ok: false, findings: [], problem: "the SBOM is not an object" };
  if (doc.bomFormat !== "CycloneDX") return { ok: false, findings: [], problem: `bomFormat ${JSON.stringify(doc.bomFormat)} is not "CycloneDX"` };
  const spec = str(doc.specVersion);
  if (spec === null || !CYCLONEDX_SPEC.test(spec)) return { ok: false, findings: [], problem: `specVersion ${JSON.stringify(doc.specVersion)} is not a CycloneDX 1.x version` };
  const components = list(doc.components);
  if (components === null) return { ok: false, findings: [], problem: "components is not a list" };
  const metadata = isRec(doc.metadata) ? doc.metadata : {};
  const tools = isRec(metadata.tools) ? list(metadata.tools.components) : null;
  const trivy = (tools ?? []).find((c): c is Rec => isRec(c) && c.name === "trivy");
  const reported = trivy ? str(trivy.version) : null;
  const version = versionProblem(trivyManifest, options.version, reported);
  if (version) return { ok: false, findings: [], problem: version, reportedVersion: reported };
  for (const [index, c] of components.entries()) {
    if (!isRec(c) || !str(c.name) || !str(c.type)) return { ok: false, findings: [], problem: `component ${index} has no name or type` };
  }
  return { ok: true, findings: [], reportedVersion: reported };
}

/** The repository the database came from, as Trivy logs it (`repo="..."` of the download). */
export function databaseSource(stderr: string): string | null {
  const lines = stderr.split(/\r?\n/).filter((l) => /\[vulndb\]/.test(l));
  for (const line of lines.reverse()) {
    const m = /repo="([^"]+)"/.exec(line);
    if (m && /successfully downloaded|Downloading artifact/i.test(line)) return m[1] ?? null;
  }
  return null;
}

/** Facts of the vulnerability database: the metadata Trivy keeps next to it in its cache folder. */
export function trivyFacts(cacheDir: string, stderr: string): AnalysisFacts {
  let meta: unknown;
  try {
    meta = JSON.parse(fs.readFileSync(path.join(cacheDir, "db", "metadata.json"), "utf8"));
  } catch {
    return {};
  }
  if (!isRec(meta)) return {};
  return {
    database: {
      source: databaseSource(stderr) ?? TRIVY_DEFAULT_DB,
      updatedAt: str(meta.UpdatedAt),
      nextUpdate: str(meta.NextUpdate),
      downloadedAt: str(meta.DownloadedAt),
      reported: str(meta.UpdatedAt) !== null,
      networkRequired: false,
    },
  };
}
