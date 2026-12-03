import type { AdapterManifest } from "../core/catalog/index.js";
import { qualityBridgeManifest } from "./quality-bridge/manifest.js";
import { ruffManifest } from "./ruff/manifest.js";
import { builtinPiiManifest } from "./builtin-pii/manifest.js";
import { eslintManifest } from "./eslint/manifest.js";
import { vitestManifest } from "./vitest/manifest.js";
import { semgrepManifest } from "./semgrep/manifest.js";
import { pytestManifest } from "./pytest/manifest.js";
import { genericCommandManifest } from "./generic-command/manifest.js";
import { dependencyCruiserManifest } from "./dependency-cruiser/manifest.js";
import { importLinterManifest } from "./import-linter/manifest.js";
import { gitleaksManifest } from "./gitleaks/manifest.js";
import { trivyManifest } from "./trivy/manifest.js";
import { osvScannerManifest } from "./osv-scanner/manifest.js";
import { checkovManifest } from "./checkov/manifest.js";
import { jscpdManifest } from "./jscpd/manifest.js";
import { zizmorManifest } from "./zizmor/manifest.js";
import { mutationManifest } from "./mutation/manifest.js";
import { oasdiffManifest } from "./oasdiff/manifest.js";
import { codeqlManifest } from "./codeql/manifest.js";
import { buildCheckManifest } from "./build-check/manifest.js";
import { schemathesisManifest } from "./schemathesis/manifest.js";
import { zapManifest } from "./zap/manifest.js";
import { govulncheckManifest } from "./govulncheck/manifest.js";
import { cargoAuditManifest } from "./cargo-audit/manifest.js";
import { cargoTestManifest } from "./cargo-test/manifest.js";
import { supplyChainManifest } from "./supply-chain/manifest.js";
import { formatCheckManifest } from "./format-check/manifest.js";
import { golangciLintManifest } from "./golangci-lint/manifest.js";
import { clippyManifest } from "./clippy/manifest.js";
import { dotnetAnalyzersManifest } from "./dotnet-analyzers/manifest.js";
import { shellcheckManifest } from "./shellcheck/manifest.js";
import { hadolintManifest } from "./hadolint/manifest.js";
import { fileSizeManifest } from "./file-size/manifest.js";
import { agentConfigManifest } from "./agent-config/manifest.js";
import { envFilesManifest } from "./env-files/manifest.js";
import { goTestManifest } from "./go-test/manifest.js";
import { dotnetTestManifest } from "./dotnet-test/manifest.js";
import { jestManifest } from "./jest/manifest.js";
import { playwrightManifest } from "./playwright/manifest.js";
import { migrationDriftManifest } from "./migration-drift/manifest.js";
import { performanceManifest } from "./performance/manifest.js";
import { dotnetVulnerableManifest } from "./dotnet-vulnerable/manifest.js";
import { loadLinters } from "./linter/descriptor.js";
import { linterManifest } from "./linter/manifest.js";

/** Resources of the step container of an adapter (its manifest's `resources`); undefined: the defaults apply (4096 MB / 2 CPUs). */
export function manifestResources(adapterId: string): AdapterManifest["resources"] {
  return builtinManifests().find((m) => m.id === adapterId)?.resources;
}

/**
 * Manifests of the built-in adapters, in one place that only imports manifests (no adapter code, no cycles), so the
 * catalog (`jgates tools list`) and the support level (`supportLevelFor`) read the same registered set.
 * ESLint, Vitest and jscpd run directly in local mode; the editable-file level of the first two (manifest and
 * binding) is unchanged. The descriptor tools of the linter engine (src/builtin/linters/) follow, in id order.
 */
export function builtinManifests(): AdapterManifest[] {
  return [qualityBridgeManifest, ruffManifest, builtinPiiManifest, eslintManifest, vitestManifest, semgrepManifest, pytestManifest, genericCommandManifest, dependencyCruiserManifest, importLinterManifest, gitleaksManifest, trivyManifest, osvScannerManifest, checkovManifest, jscpdManifest, zizmorManifest, oasdiffManifest, codeqlManifest, buildCheckManifest, schemathesisManifest, zapManifest, mutationManifest, supplyChainManifest, govulncheckManifest, cargoAuditManifest, cargoTestManifest, formatCheckManifest, golangciLintManifest, clippyManifest, dotnetAnalyzersManifest, shellcheckManifest, hadolintManifest, fileSizeManifest, agentConfigManifest, envFilesManifest, goTestManifest, dotnetTestManifest, jestManifest, playwrightManifest, migrationDriftManifest, performanceManifest, dotnetVulnerableManifest, ...loadLinters().map(linterManifest)];
}

/**
 * The selectable rules of the built-in adapters that declare them, by adapter id (rule:<instance>/<id>). It reads only
 * the manifests of those adapters, which import the RULE_IDS of their rule modules: loading them builds those rule
 * tables, but no rule is evaluated and no linter descriptor is loaded.
 */
export function selectableRulesByAdapter(): ReadonlyMap<string, ReadonlyArray<{ id: string; label: string }>> {
  return new Map([agentConfigManifest, envFilesManifest].filter((m) => (m.selectableRules ?? []).length > 0).map((m) => [m.id, m.selectableRules ?? []] as const));
}
