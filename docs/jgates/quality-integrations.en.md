# JGates: Quality integrations and the capability matrix

The Quality integrations are in the standard catalog (interface and CLI) by default. Whether one runs depends on stack
detection, the profile, the rigor, the scope, its prerequisites and your per-run choices. Quality never calls a model.
Every tool runs in the JGates tools image, which holds all of them except CodeQL: nothing is installed on your machine and
nothing is installed during a run. `jgates setup` downloads the image, and the only integration you prepare yourself is
CodeQL.

## The capability-by-stack matrix

Support is declared per capability and per stack, and only with evidence: a known-bad fixture the check must flag, a
clean fixture it must pass, and a test cited by the matrix. A parser stub or a tool exit code alone is not efficacy.

```bash
jgates tools matrix
jgates tools matrix --units
jgates tools distribution
```

Each row has a state: `validated` (evidence exists), `customer-setup-required` (the check is built in but you supply the
setup, so it is not proven by the default suite), `unsupported` or `not-applicable`. A row also lists the
prerequisites, the tool versions and the limitations. `--units` adds the per-unit view. `jgates tools distribution`
verifies that each adapter's license record (shipped, prepared from an authorized source, or customer-supplied) is
complete and that every shipped pack satisfies its license terms; it is a legal record, and where the tool runs is always
the tools image.

## The integrations

| Integration | Capability | Where it comes from | Stacks and notes |
| --- | --- | --- | --- |
| Semgrep with the JGates rule pack | `sast` | Semgrep is in the tools image; the pack is shipped | `tools.<id>.rulePack: jgates` selects the pack (`jgates/packs/semgrep/jgates-semgrep`, original JGates rules, MIT). The pack has original rules for eight languages (JavaScript, TypeScript, Python, Go, C#, Rust, Java and PHP) and for HTML and configuration files (see below), including XSS, and each is validated by the vulnerable and clean twins of its language. Java and PHP also have file-activated linters such as PMD and PHPStan. See the [tool catalog](tools.en.md) for their profiles and limitations. The Essential profile leaves SAST off. The plan names the languages the pack covers and the languages of the project it lacks; the result records how many files of each language were scanned. In-image mode keeps the image's older copy of the pack until the image is rebuilt. The official Semgrep registry rules are never shipped and are not in the image. |
| zizmor | `ci-cd` | In the tools image | Audits GitHub Actions workflows. |
| oasdiff | `api-compatibility` | In the tools image | Needs an OpenAPI 3 file and a git ref or file as the reference. No code-first contract extraction. |
| Build check | `typecheck` | In the tools image; the project's own version wins | Validated for TypeScript, Python, Go, Rust and C#; JavaScript, F# and Visual Basic are unsupported. The `typescript-tsc` template activates on any `tsconfig.json`. |
| CodeQL | `dataflow` | You prepare it | Not in the image. `jgates tools prepare-codeql --accept-terms` records your acceptance of GitHub's terms, downloads the official bundle and keeps it in the `jgates-codeql` volume; until then the check is `incomplete` with `CUSTOMER_SUPPLIED`. The adapter is exercised with a stand-in that replays CodeQL-shaped SARIF; a real CodeQL is not run by the default suite. |
| Schemathesis | `api-contract` | In the tools image | Needs an OpenAPI 3 file and a running HTTP target (a [service](services.en.md): `service:<name>:<port>`). |
| ZAP | `dast` | In the tools image | Passive and active modes against a running HTTP target; active mode attacks the target, so use it only on systems you own. |
| Mutation testing | `mutation` | The project's dependencies, or the tools image | Validated for JavaScript and Python; TypeScript needs your setup. |
| Supply chain | `supply-chain` | Shipped | Reads lockfiles (npm and Python); reports install scripts, missing integrity hashes and unpinned or untrusted sources. |
| Trivy image mode | `dependencies` and `images` | In the tools image | Scans a container image, not only the file system. |
| govulncheck | `dependencies` | In the tools image | Go modules; the database is the one `jgates tools update-data` keeps. |
| cargo-audit | `dependencies` | In the tools image | Rust crates; the database is the one `jgates tools update-data` keeps. |
| cargo test | `tests` and `properties` | In the tools image | Rust crates. Runs `cargo test --offline` over the dependencies prepared in the component's volume and reads the stable libtest output: a failing test is `cargo-test.test-failed`; a failing proptest property (a function in a `proptest!` block or marked `#[proptest]`, found by reading the sources) is `cargo-test.property-failed` with the minimal failing input, plus the metrics `tests.property.total` and `tests.property.failed` when the crate uses proptest. Build artifacts stay in the run folder and proptest failure persistence is off, so the project is untouched. The `rust-cargo-test` template is added by `jgates init` to Rust components. The tests and build scripts execute, so the result is self-reported in `jgates ci`. |

For a tool you prepare yourself the adapter, the supported versions, the official links and a readiness check are built
in; `jgates status` and the plan report what is missing. Nothing is downloaded while a run is in progress. For a tool or a
language that is not in the table, see [your own tools](extension.en.md).

## Trivy dependency locations

Trivy dependency findings show the scanned file. When Trivy provides package metadata, the finding's evidence also
shows the package path and the declaration line ranges in that file. Open the finding in the Quality result or read
its `evidence` with `jgates report <run_id> --format json`. For example, `package-lock.json:14–17` identifies the
lockfile entry to inspect. Finding identifiers and the primary location continue to work with existing baselines and
waivers.

## Go data race detection

The Quality Gate can run the Go race detector on a project's tests. For example, if two goroutines in a tested
function update the same variable without synchronization, the detector can flag the conflicting accesses.
Only code exercised by the selected tests can produce a race report. The Strict profile (`builtin:strict`)
and profiles that extend it enable race detection for the Go unit and integration tests they run.
The Essential and Balanced profiles leave it off unless an instance enables it.

In the UI, open **Project > Tools**, select the Go test instance, and set **Race detection**. Or add the
setting to the existing instance in `.jgates/tools.yml`. The standard Go template provides separate instances for
unit and integration tests. Set `raceDetection: false` on either instance to override the Strict default.

```yaml
schemaVersion: 1
tools:
  go-test:
    adapter: go-test
    raceDetection: true
  go-test-integration:
    adapter: go-test
    raceDetection: true
```

From the CLI, `jgates api GET /api/forms/derived/instance/go-test --cwd . --json` reads the setting and file
revision. The same form API accepts a `PUT /api/forms/derived/key` with `op: "set"`,
`path: ["tools", "go-test", "raceDetection"]`, `value: true`, the form's file, and its revision as
`expectedRevision`. Use `--stdin` or `--body-file` for the JSON body. For governed CI, the profile and any
instance override come from the approved policy.

Review the flags with `jgates plan --only tool:go-test --only tool:go-test-integration --json`. Run those steps
with `jgates run --only tool:go-test --only tool:go-test-integration --no-interactive`.
When enabled it uses cgo, runs `go test -race`, and uses atomic counters if statement coverage is selected.
A detected race is a failing test finding with a project source location when the trace supplies one. The
step's standard output log retains the full Go diagnostic. Instrumented tests may use more time and memory.

## The rule pack: groups and kinds of file

The JGates Semgrep pack holds original rules, named `jgates.<kind>.<name>`, for **nine kinds of file**: Python, JavaScript
(also TypeScript), Go, C#, Rust, Java, PHP, HTML files (`.html`, `.htm`) and configuration files (server, framework and
application settings such as `.conf`, `.properties`, `.ini`, `.htaccess`, `web.config`, `application.yml` and
`appsettings.json`). Templates (Jinja, Blade, Razor, EJS, Go templates, Vue files) are not read. The rule files of a kind
of file are split into **eleven groups**: interpreters, encoding, cookies-cors, web-protocol, files, passwords-sessions,
tokens-transport, crypto-params, errors-logging, configuration and signals. The earlier files (injection, taint, XSS,
crypto-auth and deserialization) are kept as they were; HTML files have a markup group and configuration files have a
server group and a framework group. The libraries each family covers are in the header of its rule file.

- **Four classes.** The pack has 711 checks: 277 `ERROR`, 229 `WARNING`, 116 ordinary `INFO` and 89 **Review**.
  Its other 113 rules are signals, not findings (824 rules in total).
- **What blocks.** `ERROR` and `WARNING` describe risk explicit in the matched code, for example TLS certificate
  verification switched off, and block under the Balanced and Strict rigors as every blocking finding does.
  Review points at a protection not visible where the rule looks when risky behaviour is the library's default,
  for example an outbound request with no visible redirect restriction.
- **Informational.** An ordinary `INFO` check states a policy of the standard that many sound projects do not
  follow. Its result is an **informational finding**: shown, counted apart, labelled "does not block the validation", and
  never waivable.
- **Review.** A Review rule uses `severity: INFO` and `metadata.class: review`, but its finding is not informational.
  It appears under **To review**, counted separately from blocking and informational findings in results, history and
  comparisons. It never blocks in any profile, rigor or mode, never changes the exit code and never examines an ASVS
  requirement. It asks a person to inspect the occurrence; it does not establish a vulnerability.
  **Mark as reviewed** records your reason and end date as a per-occurrence project waiver in `.jgates/waivers.json`
  (`jgates waivers add` in the CLI). It removes that occurrence from To review and lists it as reviewed with the waivers;
  Review alone never produces "approved with N waivers". Expired or stale waivers, and `jgates run --no-waivers`,
  put the occurrence back under To review.
- **Signals.** The `signals` group holds tiny rules (`jgates.<kind>.uses-<tag>`) that only record that a scan saw a
  technology (GraphQL, WebSocket, JWT, XML, mail and the like). Their results are never findings; the [ASVS
  coverage map](asvs-coverage.en.md) uses them to suggest "not applicable".
- **Requirements.** Each rule names the ASVS requirements it was written for. That is a statement of intent: only the
  reviewed mapping makes a check count in the map.
- **Engine.** The rules are written for Semgrep 1.100 or later and were last verified with Semgrep 1.184.0 (the version
  in the tools image).

## Quality subdimensions

The six mascot domains are organized into subdimensions. They only organize the presentation: a check has one primary
domain and one subdimension, so no execution is counted twice, and a subdimension with no selected check is reported as
not covered.

- Quality: lint, types, builds, maintainability, reliability, api-compatibility.
- Security: injection, authorization, tenant-isolation, secrets, cryptography, privacy, business-logic, runtime-evidence, hardening (configuration, error handling and availability; "endurecimento" in Portuguese).
- Dependencies: vulnerabilities, licenses, supply-chain.
- Tests: unit-integration, contracts, properties, mutation, regressions, post-patch.
- Architecture: layer-boundaries, cycles, cross-module-effects, invariants.
- Infrastructure: iac, ci-cd, deployment, images.

The Security subdimensions are also the second way to read the [ASVS coverage map](asvs-coverage.en.md): each mapped
requirement names its subdimensions, and the rules of the bundled Semgrep pack, the Gitleaks, ZAP and dependency checks
feed the map only when they really ran. The map says what was examined, never that a project meets the standard.

## The time limit of a tool

Every tool runs under `execution.timeoutSeconds` of `jgates.yml` (30 minutes when it is not set). A `timeoutSeconds`
under a tool's own key in `.jgates/tools.yml` is applied by the external adapters: it wins over the global value for
that tool, appears as the limit of its items in the plan and takes part in the plan hash. The tool's page shows the
limit that applies and where it comes from: the tool, `jgates.yml` or the JGates default.

## Limitations

- A row marked `customer-setup-required` is not proven here; the matrix says so instead of hiding it.
- macOS was not tested on real hardware.
- Official Semgrep registry rules are under a license that does not allow redistribution, so they are never shipped.
- The offline OSV data covers npm, PyPI, Go, crates.io and NuGet only; Trivy uses its embedded checks; Playwright e2e runs Chromium only (see [limitations](limitations.en.md)).

## What counts as execution evidence

A required stage must demonstrate executed work, reliable measurement or a completed comparison. JGates reconciles reports with process exits. A known failure can block even if its detail is missing. A suite with only skips shows that nothing was executed. Coverage and mutation compare the original counts before rounding for display. A ratio with no denominator is not measured. Findings are classified and matched against waivers before display or handoff limits are applied.

In `policy.rules`, set `threshold` on `tests.<capability>.executed.minimum`, `tests.<capability>.skipped.maximum` or `tests.<capability>.skipped.maximumPercent`. Use the applicable capability (`unit`, `tests`, `integration` or `e2e`) and append `.<component>` to override it for that component. The skipped percentage uses executed plus skipped tests. Playwright and pytest report executed cases, expected failures and unexpected passes separately from suite errors. A reported strict flaky policy makes flaky Playwright cases block. An unexplained failure exit is an execution error.

Jest retains each failed assertion and its location. Vitest links failures to the owning test and identifies benchmark files by workspace-relative path. Cargo reports failures per binary and retains known failures even without case names. The .NET adapter recognizes components with no test suite and combines Coverlet line hits by assembly and source line. .NET format reports restore coverage per member and preserves reported whitespace failures when coverage is incomplete.

Line budgets count LF, CRLF and CR in UTF-8 and BOM-marked UTF-16. Unreadable inputs or unsupported encodings leave coverage incomplete. A required performance baseline needs comparable measurements and reports both inventories. Migration checks reconcile findings with process exit and Squawk accepts SQL paths with internal spaces. jscpd combines exclusions with the effective configuration. OpenAPI comparison stages the base tree so relative references resolve at the base and reports locations from both sides. Go library builds send their output to the null device before vet. The Trivy bridge recognizes the official empty filesystem report.
