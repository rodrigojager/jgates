/**
 * Test evidence and matrix-level notes for each built-in adapter.
 * The manifest says what an adapter announces; this table says which test proves each integrated capability, which
 * limitation the published matrix states and what the adapter needs from outside. `verifyMatrix` (index.ts) fails
 * when a manifest capability has no entry here, when the referenced test file or title does not exist, when the cited
 * test does not say in its title that it exercises the capability (`[proves: <adapter>#<capability>]`), or when no
 * limitation is described.
 */
import { linterEvidence, withDerived } from "../../adapters/linter/derived.js";

export interface TestRef {
  /** File name inside jgates/tests. */
  file: string;
  /** A substring of the title of a `test(...)` in that file; the title also carries `[proves: <adapter>#<capability>]`. */
  test: string;
}

export interface Bilingual {
  en: string;
  ptBR: string;
}

export interface CapabilityEvidence {
  /** Tests that prove the capability end to end. Empty only for a capability declared but not integrated. */
  tests: TestRef[];
  /** Set only when the capability is declared in the manifest but not integrated yet: the reason. */
  notIntegrated?: Bilingual;
  /**
   * The stack dimension: per stack id (a discovery language id or "any"), the tests whose fixture proves the
   * capability on that stack. A manifest row (stackSupport) in state "validated" needs an entry here; its tests carry
   * `[proves: <adapter>#<capability>]` or the narrower `[proves: <adapter>#<capability>@<stack>]` in the title.
   */
  stacks?: Record<string, TestRef[]>;
}

export interface AdapterEvidence {
  capabilities: Record<string, CapabilityEvidence>;
  limitation: Bilingual;
  external: Bilingual;
  /** Other tests of the adapter (parsers, manifest, planning). */
  otherTests?: TestRef[];
}

const t = (file: string, test: string): TestRef => ({ file, test });
/** A capability proven by the tests given, on the stacks their fixtures use. */
const proven = (stacks: string[], ...tests: TestRef[]): CapabilityEvidence => ({ tests, stacks: Object.fromEntries(stacks.map((s) => [s, tests])) });

const TRIVY = t("adapters-security.test.js", "Trivy 0.72.0: vulnerabilities, misconfigurations and secrets");

const BC_TS = t("adapter-build-check.test.js", "build-check typescript: tsc reports the type error with its location and the clean twin none");
const BC_MYPY = t("adapter-build-check.test.js", "build-check python (mypy): the type error is a located finding and the clean twin none");
const BC_PYRIGHT = t("adapter-build-check.test.js", "build-check python (pyright): the type error is a located finding and the clean twin none");
const BC_GO = t("adapter-build-check.test.js", "build-check go: go build reports the type error with its location and the clean twin none");
const BC_RUST = t("adapter-build-check.test.js", "build-check rust: cargo check reports the type error with its location and the clean twin none");
const BC_CSHARP = t("adapter-build-check.test.js", "build-check csharp: dotnet build reports the type error with its location and the clean twin none");

const FC_PYTHON = t("adapter-format-check.test.js", "format-check python: ruff format --check flags the unformatted module and passes the formatted twin [proves: format-check#format-check, format-check#format-check@python]");
const FC_TS = t("adapter-format-check.test.js", "format-check typescript: prettier --check flags the unformatted module and passes the formatted twin [proves: format-check#format-check, format-check#format-check@typescript]");
const FC_GO = t("adapter-format-check.test.js", "format-check go: gofmt -l flags the unformatted file and passes the formatted twin [proves: format-check#format-check, format-check#format-check@go]");
const FC_RUST = t("adapter-format-check.test.js", "format-check rust: cargo fmt --check flags the unformatted crate and passes the formatted twin [proves: format-check#format-check, format-check#format-check@rust]");
const FC_CSHARP = t("adapter-format-check.test.js", "format-check csharp: dotnet format whitespace flags the unformatted file and leaves the formatted twin incomplete [proves: format-check#format-check, format-check#format-check@csharp]");

const LINT_FILE = "adapter-lint-stacks.test.js";
const LINT_GO = t(LINT_FILE, "golangci-lint go: errcheck flags the unchecked error and the clean twin passes [proves: golangci-lint#lint, golangci-lint#lint@go]");
const LINT_RUST = t(LINT_FILE, "clippy rust: clippy::len_zero flags the length comparison and the clean twin passes [proves: clippy#lint, clippy#lint@rust]");
const LINT_CSHARP = t(LINT_FILE, "dotnet-analyzers csharp: CA1806 flags the ignored result and the clean twin passes [proves: dotnet-analyzers#lint, dotnet-analyzers#lint@csharp]");
const LINT_SHELL = t(LINT_FILE, "shellcheck any: SC2086 flags the unquoted variable and the clean twin passes [proves: shellcheck#lint, shellcheck#lint@any]");
const LINT_DOCKER = t(LINT_FILE, "hadolint any: DL3007 flags the latest tag and the clean twin passes [proves: hadolint#lint, hadolint#lint@any]");
const LINT_PARSERS = t(LINT_FILE, "lint parsers: each linter's output lists its findings and anything the exit code does not explain is a problem");
const LINT_MISSING = t(LINT_FILE, "lint adapters: a linter that is not in the image is a blocked stage with the cause, never a pass");

/** One stack lint adapter: its lint capability proven on one stack, with the parser and the missing-tool tests. */
const TS_FILE = "adapter-test-stacks.test.js";
const TS_GO_BAD = t(TS_FILE, "go-test go: a failing test and a coverage below the minimum fail the run");
const TS_GO_CLEAN = t(TS_FILE, "go-test go: the clean module passes; the tagged integration tests run apart");
const TS_RUST_BAD = t(TS_FILE, "cargo-test rust: cargo llvm-cov reports the failing test");
const TS_RUST_CLEAN = t(TS_FILE, "cargo-test rust: the clean crate passes; the tests/ targets run apart");
const TS_CS_BAD = t(TS_FILE, "dotnet-test csharp: a failing test and a coverlet coverage below the minimum");
const TS_CS_CLEAN = t(TS_FILE, "dotnet-test csharp: the clean project passes; Category=Integration runs apart");
const TS_JEST_BAD = t(TS_FILE, "jest javascript: a failing test and a coverage below the minimum fail the run");
const TS_JEST_CLEAN = t(TS_FILE, "jest javascript: the clean project passes; the integration files run apart");
const TS_PYTEST = t(TS_FILE, "pytest python: tests/integration runs apart");
const TS_VITEST = t(TS_FILE, "vitest typescript: the integration files run apart");
const TS_OTHER = [t(TS_FILE, "test runners: the unit command leaves the integration selection out"), t(TS_FILE, "test runners: a runner the image lacks"), t(TS_FILE, "test runner parsers"), t(TS_FILE, "test selection: globs")];

const SC_FILE = "adapter-e2e-migration-performance.test.js";
const SC_E2E_TS = t(SC_FILE, "e2e typescript (Playwright Test): the failing e2e test is a located finding and the clean twin passes");
const SC_E2E_PY = t(SC_FILE, "e2e python (pytest-playwright): the failing e2e test is a finding and the clean twin passes");
const SC_MIG_PY = t(SC_FILE, "migration python (Alembic): the column without a migration is a drift finding and the clean twin agrees");
const SC_MIG_TS = t(SC_FILE, "migration typescript (Prisma): the field without a migration is a drift finding and the clean twin agrees");
const SC_MIG_CS = t(SC_FILE, "migration csharp (EF Core): the property without a migration is a drift finding and the clean twin agrees");
const SC_MIG_SQL = t(SC_FILE, "migration any (squawk): the risky SQL migration is a located finding and the safe twin is clean");
const SC_MUT_CS = t(SC_FILE, "mutation csharp (Stryker.NET): the weak tests leave survivors and a score below the minimum, the strong tests reach it");
const SC_PERF_PY = t(SC_FILE, "performance python (pytest-benchmark): a benchmark over its budget is a finding and the fast twin passes");
const SC_PERF_TS = t(SC_FILE, "performance typescript (vitest bench): a benchmark over its budget is a finding and the fast twin passes");
const SC_PERF_GO = t(SC_FILE, "performance go (go test -bench): a benchmark over its budget is a finding and the fast twin passes");
const SC_PERF_RUST = t(SC_FILE, "performance rust (criterion): a benchmark over its budget is a finding and the fast twin passes");
const SC_PERF_CS = t(SC_FILE, "performance csharp (BenchmarkDotNet): a benchmark over its budget is a finding and the fast twin passes");
const SC_VULN = t(SC_FILE, "dependencies csharp (dotnet list package --vulnerable): the vulnerable Newtonsoft.Json is a finding and the patched twin is clean");
const SC_OTHER = [
  t(SC_FILE, "services checks parsers: each report gives its tests, drift, benchmarks or packages"),
  t(SC_FILE, "services checks: without services, e2e and migration are SERVICES_REQUIRED"),
  t(SC_FILE, "services checks: a tool the image lacks is the shared TOOL_MISSING cause"),
];

const lintEvidence = (stack: string, proof: TestRef, limitation: Bilingual, external: Bilingual): AdapterEvidence => ({
  capabilities: { lint: proven([stack], proof) },
  limitation,
  external,
  otherTests: [LINT_PARSERS, LINT_MISSING],
});

/** A bridge capability that runs only in the sidecar image: no test of the default suite exercises its scanner. */
const bridgeDeclared = (scanners: string): CapabilityEvidence => ({
  tests: [],
  notIntegrated: {
    en: `Runs ${scanners} through the bridge; the proof needs the Docker smoke of the bridge (the MegaLinter-based sidecar image), which the default suite does not run. The structure of the result is proven, the scanner is not.`,
    ptBR: `Roda ${scanners} pela ponte; a prova precisa do smoke com Docker da ponte (a imagem do sidecar, sobre o MegaLinter), que a suíte padrão não roda. A estrutura do resultado tem prova, o scanner não.`,
  },
});

const HAND_EVIDENCE: Record<string, AdapterEvidence> = {
  "quality-bridge": {
    capabilities: {
      lint: {
        tests: [],
        notIntegrated: {
          en: "The bridge's MegaLinter subcheck is disabled. JGates runs its own lint tools.",
          ptBR: "A subverificação MegaLinter da ponte está desativada. O JGates executa suas próprias ferramentas de lint.",
        },
      },
      sast: bridgeDeclared("Semgrep"),
      secrets: bridgeDeclared("Gitleaks"),
      dependencies: bridgeDeclared("Trivy and OSV-Scanner"),
      duplication: bridgeDeclared("jscpd"),
      iac: bridgeDeclared("Checkov and Trivy"),
      coverage: bridgeDeclared("the coverage of the project tests"),
      unit: bridgeDeclared("the project tests"),
      // The budget is the sidecar's own Python code: the default suite runs it for real.
      "file-size": proven(["any"], t("core-followups.test.js", "the bridge's file-size budget")),
    },
    limitation: {
      en: "Governed CI uses the bridge for selected legacy checks with trusted configuration. The MegaLinter subcheck is disabled. The default suite proves file-size; the scanners require Docker acceptance coverage.",
      ptBR: "O CI governado usa a ponte para verificações legadas selecionadas com configuração confiável. A subverificação MegaLinter está desativada. A suíte padrão comprova file-size. Os scanners exigem testes de aceitação com Docker.",
    },
    external: { en: "Python 3.11+, Docker image for MegaLinter", ptBR: "Python 3.11+, imagem Docker do MegaLinter" },
    otherTests: [t("run-bridge.test.js", "main fixture: one JSON result, valid, run kept outside the project"), t("run-bridge.test.js", "quick mode turns the external tools off")],
  },
  ruff: {
    capabilities: { lint: proven(["python"], t("adapter-ruff.test.js", "a known violation comes back as a finding")) },
    limitation: {
      en: "Reads the configuration file chosen in tools.yml, else Ruff's own resolution; the container runner uses only the image tools prepare pinned in .jgates/lock.json.",
      ptBR: "Lê o arquivo de configuração escolhido no tools.yml, senão a resolução própria do Ruff; o runner de container usa só a imagem que o tools prepare fixou no .jgates/lock.json.",
    },
    external: { en: "Ruff 0.17.2 (in the JGates tools image)", ptBR: "Ruff 0.17.2 (na imagem de ferramentas do JGates)" },
  },
  "builtin-pii": {
    capabilities: { pii: proven(["any"], t("adapter-pii.test.js", "on the PII fixture the run reports CPF, CNPJ and credit-card")) },
    limitation: {
      en: "Detects CPF, CNPJ and credit card (phone is off by default); findings never carry the raw value.",
      ptBR: "Detecta CPF, CNPJ e cartão (telefone vem desligado); os achados nunca trazem o valor bruto.",
    },
    external: { en: "None: runs in the JGates tools image", ptBR: "Nenhuma: roda na imagem de ferramentas do JGates" },
  },
  eslint: {
    capabilities: { lint: proven(["typescript"], t("adapters-quality.test.js", "ESLint: the rule violation of the project's eslint.config")) },
    limitation: {
      en: "Enters the plan from the templates only with an eslint.config (typescript-eslint); an instance declared without one is blocked; the run executes project code, so it is never cached.",
      ptBR: "Entra no plano pelos templates só com um eslint.config (typescript-eslint); uma instância declarada sem ele fica bloqueada; a execução roda código do projeto e por isso nunca vem do cache.",
    },
    external: { en: "ESLint 9+ installed in the project", ptBR: "ESLint 9+ instalado no projeto" },
  },
  vitest: {
    capabilities: {
      unit: proven(["typescript"], t("adapter-vitest.test.js", "a fixture with passing tests returns the tests executed")),
      coverage: proven(["typescript"], t("adapter-vitest.test.js", "a fixture with passing tests returns the tests executed")),
      integration: proven(["typescript"], TS_VITEST),
      properties: proven(["typescript"], TS_VITEST),
    },
    limitation: {
      en: "Only the v8 coverage provider, installed at Vitest's exact version; a run never installs it.",
      ptBR: "Só o provedor de cobertura v8, instalado na versão exata do Vitest; o run nunca o instala.",
    },
    external: { en: "Vitest 1+ and @vitest/coverage-v8 in the project", ptBR: "Vitest 1+ e @vitest/coverage-v8 no projeto" },
    otherTests: [t("adapter-vitest.test.js", "a fast-check property test is reported as its own metric")],
  },
  semgrep: {
    capabilities: {
      sast: {
        // The bundled JGates pack: its vulnerable twin of each language yields the expected rule ids, its clean twin none.
        stacks: {
          python: [t("adapter-semgrep.test.js", "a violation of a local rule comes back"), t("adapter-semgrep.test.js", "the bundled pack flags the vulnerable fixture")],
          javascript: [t("adapter-semgrep.test.js", "the bundled pack flags the vulnerable fixture")],
          typescript: [t("adapter-semgrep.test.js", "the bundled pack flags the vulnerable fixture")],
          go: [t("adapter-semgrep.test.js", "the bundled pack flags the vulnerable Go twin")],
          csharp: [t("adapter-semgrep.test.js", "the bundled pack flags the vulnerable C# twin")],
          rust: [t("adapter-semgrep.test.js", "the bundled pack flags the vulnerable Rust twin")],
          java: [t("adapter-semgrep.test.js", "the bundled pack flags the vulnerable Java twin")],
          php: [t("adapter-semgrep.test.js", "the bundled pack flags the vulnerable PHP twin")],
        },
        tests: [t("adapter-semgrep.test.js", "a violation of a local rule comes back"), t("adapter-semgrep.test.js", "the bundled pack flags the vulnerable fixture")],
      },
    },
    limitation: {
      en: "Runs local rules only (no registry at run time); the rules are prepared with tools prepare.",
      ptBR: "Roda só regras locais (sem registry na execução); as regras são preparadas com tools prepare.",
    },
    external: { en: "Semgrep 1.100+ (in the JGates tools image)", ptBR: "Semgrep 1.100+ (na imagem de ferramentas do JGates)" },
  },
  pytest: {
    capabilities: {
      unit: proven(["python"], t("adapter-pytest.test.js", "a failing test fails the step with the test name")),
      coverage: proven(["python"], t("adapter-pytest.test.js", "on the broken fixture the API coverage comes")),
      integration: proven(["python"], TS_PYTEST),
      properties: proven(["python"], TS_PYTEST),
    },
    limitation: {
      en: "Without pytest-cov the coverage is not measured (incomplete, never 0%); the run executes project code.",
      ptBR: "Sem pytest-cov a cobertura não é medida (incompleto, nunca 0%); a execução roda código do projeto.",
    },
    external: { en: "pytest and pytest-cov (in the JGates tools image)", ptBR: "pytest e pytest-cov (na imagem de ferramentas do JGates)" },
    otherTests: [t("adapter-pytest.test.js", "a Hypothesis property test is reported as its own metric")],
  },
  mutation: {
    capabilities: {
      mutation: {
        tests: [
          t("adapter-mutation.test.js", "mutation javascript: the weak suite leaves surviving mutants"),
          t("adapter-mutation.test.js", "mutation python: the mutmut results"),
        ],
        stacks: {
          javascript: [t("adapter-mutation.test.js", "mutation javascript: the weak suite leaves surviving mutants")],
          python: [t("adapter-mutation.test.js", "mutation python: the mutmut results")],
          csharp: [SC_MUT_CS],
        },
      },
    },
    limitation: {
      en: "Runs StrykerJS, mutmut or Stryker.NET (the tools image's dotnet-stryker, over the solution) in an isolated copy of the component and re-runs the project's tests per mutant (project code executes, never cached); the time bound is the stage timeout; mutmut does not run natively on Windows (the stage is blocked with the reason); equivalent mutants count as survivors.",
      ptBR: "Roda o StrykerJS, o mutmut ou o Stryker.NET (o dotnet-stryker da imagem de ferramentas, sobre a solução) numa cópia isolada do componente e reexecuta os testes do projeto por mutante (código do projeto executa, nunca vem do cache); o limite de tempo é o timeout da etapa; o mutmut não roda nativamente no Windows (a etapa fica bloqueada com o motivo); mutantes equivalentes contam como sobreviventes.",
    },
    external: { en: "@stryker-mutator/core 8+ in the project, mutmut 3.x in the project's Python (Linux, macOS, WSL), or a .NET solution with a test project (Stryker.NET 5.1.0 in the JGates tools image)", ptBR: "@stryker-mutator/core 8+ no projeto, mutmut 3.x no Python do projeto (Linux, macOS, WSL), ou uma solução .NET com projeto de testes (Stryker.NET 5.1.0 na imagem de ferramentas do JGates)" },
    otherTests: [t("adapter-mutation.test.js", "parseStrykerReport")],
  },
  "generic-command": {
    capabilities: {},
    limitation: {
      en: "No capability of its own: it credits a requirement only with a declared evidence contract (exit code, test runner or JSON file); effects must be declared.",
      ptBR: "Sem capacidade própria: só cobre um requisito com contrato de evidência declarado (código de saída, test runner ou arquivo JSON); os efeitos precisam ser declarados.",
    },
    external: { en: "The command the project declares", ptBR: "O comando que o projeto declara" },
    otherTests: [
      t("generic-command.test.js", "a project template with a generic check enters the plan"),
      t("generic-command.test.js", "a security claim with a json-file contract covers the requirement"),
    ],
  },
  "dependency-cruiser": {
    capabilities: { architecture: proven(["typescript"], t("adapter-dependency-cruiser.test.js", "the shared library importing the web component")) },
    limitation: {
      en: "Reads the import graph; an alias the tool does not resolve is a coverage gap, never a pass. Rules are judged by JGates from architecture.yml.",
      ptBR: "Lê o grafo de imports; um alias que a ferramenta não resolve é lacuna de cobertura, nunca aprovação. As regras são julgadas pelo JGates a partir do architecture.yml.",
    },
    external: { en: "dependency-cruiser 16+ (node_modules or JGates copy)", ptBR: "dependency-cruiser 16+ (node_modules ou cópia do JGates)" },
  },
  "import-linter": {
    capabilities: { architecture: proven(["python"], t("adapter-import-linter.test.js", "the domain importing the infrastructure is a finding of the declared rule")) },
    limitation: {
      en: "Needs a contract (generated from architecture.yml or a native configuration); an import that does not resolve is a coverage gap.",
      ptBR: "Exige um contrato (gerado do architecture.yml ou configuração nativa); um import que não resolve é lacuna de cobertura.",
    },
    external: { en: "import-linter 2.15 (in the JGates tools image)", ptBR: "import-linter 2.15 (na imagem de ferramentas do JGates)" },
  },
  zizmor: {
    capabilities: {
      "ci-cd": proven(["any"], t("adapter-zizmor.test.js", "zizmor: a template injection in a workflow is a normalized finding and the clean workflow none [proves: zizmor#ci-cd]")),
    },
    limitation: {
      en: "GitHub Actions workflows only; offline by default, so the audits that need the GitHub API are left out; ignore comments are scanner exceptions.",
      ptBR: "Só workflows do GitHub Actions; offline por padrão, então as auditorias que exigem a API do GitHub ficam de fora; comentários de ignorar são exceções do scanner.",
    },
    external: { en: "zizmor 1.32+ (in the JGates tools image)", ptBR: "zizmor 1.32+ (na imagem de ferramentas do JGates)" },
  },
  oasdiff: {
    capabilities: {
      "api-compatibility": proven(["any"], t("adapter-oasdiff.test.js", "oasdiff: a removed required response field is a breaking-change finding and an additive change none [proves: oasdiff#api-compatibility]")),
    },
    limitation: {
      en: "OpenAPI 3 files compared with a reference git revision or file; without a reference the stage is blocked, never passed; the binary is in the JGates tools image.",
      ptBR: "Arquivos OpenAPI 3 comparados com uma revisão git ou arquivo de referência; sem referência a etapa fica bloqueada, nunca aprovada; o binário vem na imagem de ferramentas do JGates.",
    },
    external: { en: "oasdiff 1.10+ (in the JGates tools image)", ptBR: "oasdiff 1.10+ (na imagem de ferramentas do JGates)" },
  },
  schemathesis: {
    capabilities: {
      "api-contract": proven(["any"], t("adapter-runtime-api.test.js", "schemathesis: a target violating its OpenAPI schema yields findings with a reproduction and the conforming twin none [proves: schemathesis#api-contract]")),
    },
    limitation: {
      en: "Runs only against a configured running target (local or disposable, never production); without a target the stage is blocked, never passed; OpenAPI HTTP APIs only.",
      ptBR: "Roda só contra um alvo em execução configurado (local ou descartável, nunca produção); sem alvo a etapa fica bloqueada, nunca aprovada; só APIs HTTP descritas em OpenAPI.",
    },
    external: { en: "schemathesis 4.x (in the JGates tools image) and a running target", ptBR: "schemathesis 4.x (na imagem de ferramentas do JGates) e um alvo em execução" },
  },
  zap: {
    capabilities: {
      dast: proven(["any"], t("adapter-runtime-api.test.js", "zap: the passive API scan of a target missing security headers yields alerts and the hardened twin none [proves: zap#dast]")),
    },
    limitation: {
      en: "Runs only against a configured running target; passive by default, active only when the instance sets mode: active and allowActive: true; without a target the stage is blocked, never passed.",
      ptBR: "Roda só contra um alvo em execução configurado; passivo por padrão, ativo só quando a instância define mode: active e allowActive: true; sem alvo a etapa fica bloqueada, nunca aprovada.",
    },
    external: { en: "ZAP (in the JGates tools image) and a running target", ptBR: "ZAP (na imagem de ferramentas do JGates) e um alvo em execução" },
  },
  codeql: {
    capabilities: {
      dataflow: proven(["any"], t("adapter-codeql.test.js", "codeql: a CodeQL SARIF with a path-problem is a normalized dataflow finding and a clean one none [proves: codeql#dataflow]")),
    },
    limitation: {
      en: "Customer-supplied: CodeQL is not in the tools image; you accept its terms and prepare it with jgates tools prepare-codeql, and the entitlement under those terms is yours; until then the stage is blocked (CUSTOMER_SUPPLIED), never passed. Every CodeQL row is customer-setup-required (no real CodeQL runs in JGates tests).",
      ptBR: "Fornecido pelo cliente: o CodeQL não está na imagem de ferramentas; você aceita os termos e o prepara com jgates tools prepare-codeql, e o direito de uso pelos termos é seu; até lá a etapa fica bloqueada (CUSTOMER_SUPPLIED), nunca aprovada. Toda linha do CodeQL é exige-configuração-do-cliente (nenhum CodeQL real roda nos testes do JGates).",
    },
    external: { en: "CodeQL CLI 2.15+ (prepared by you into a volume with jgates tools prepare-codeql)", ptBR: "CodeQL CLI 2.15+ (preparado por você num volume com jgates tools prepare-codeql)" },
  },
  "build-check": {
    capabilities: {
      typecheck: {
        tests: [BC_TS, BC_MYPY, BC_PYRIGHT, BC_GO, BC_RUST, BC_CSHARP],
        stacks: { typescript: [BC_TS], python: [BC_MYPY, BC_PYRIGHT], go: [BC_GO], rust: [BC_RUST], csharp: [BC_CSHARP] },
      },
    },
    limitation: {
      en: "Runs the project's own checker with the project's own configuration; a component without that configuration is skipped and reported, never passed; cargo, dotnet and mypy plugins run project code; the toolchains come from the JGates tools image or from the component's dependency volume.",
      ptBR: "Roda o verificador do próprio projeto com a configuração dele; um componente sem essa configuração é ignorado e informado, nunca aprovado; cargo, dotnet e plugins do mypy executam código do projeto; os toolchains vêm da imagem de ferramentas do JGates ou do volume de dependências do componente.",
    },
    external: {
      en: "tsc 4.5+, mypy 1.0+ or pyright 1.1.300+, Go 1.18+, cargo 1.60+, .NET SDK 6+ (in the JGates tools image, or the project's own version in its dependency volume)",
      ptBR: "tsc 4.5+, mypy 1.0+ ou pyright 1.1.300+, Go 1.18+, cargo 1.60+, SDK .NET 6+ (na imagem de ferramentas do JGates, ou a versão do próprio projeto no volume de dependências dele)",
    },
    otherTests: [t("adapter-build-check.test.js", "build-check: a stack whose checker is missing is blocked with the way to get it and never passed")],
  },
  gitleaks: {
    capabilities: {
      secrets: proven(["any"], t("adapters-security.test.js", "Gitleaks runs in the container and its finding")),
      "secrets-history": proven(["any"], t("adapters-security.test.js", "Gitleaks: a report that carries the secret anyway")),
    },
    limitation: {
      en: "Runs in a container only; the value found is masked; a report cut or from another version is an error.",
      ptBR: "Roda só em container; o valor encontrado é mascarado; um relatório cortado ou de outra versão é erro.",
    },
    external: { en: "The JGates tools image (pinned by digest)", ptBR: "A imagem de ferramentas do JGates (fixada por digest)" },
  },
  trivy: {
    capabilities: {
      dependencies: proven(["any"], TRIVY),
      iac: proven(["any"], TRIVY),
      secrets: proven(["any"], TRIVY),
      licenses: proven(["any"], t("core-followups.test.js", "Trivy licenses: the recorded license report of 0.72.0")),
      sbom: proven(["any"], t("adapters-security.test.js", "Trivy 0.76.2 SBOM: the CycloneDX document is read, yields no finding and fails closed when cut or foreign [proves: trivy#sbom]")),
    },
    limitation: {
      en: "Runs in a container only; the vulnerability database is cached in the data folder and recorded with source and date.",
      ptBR: "Roda só em container; o banco de vulnerabilidades fica em cache na pasta de dados e é registrado com fonte e data.",
    },
    external: { en: "The JGates tools image and the vulnerability database (jgates tools update-data)", ptBR: "A imagem de ferramentas do JGates e o banco de vulnerabilidades (jgates tools update-data)" },
    otherTests: [
      t("adapter-trivy-image.test.js", "trivy image: a tarball scan yields normalized findings"),
      t("adapter-trivy-image.test.js", "trivy final-image setting: imageRef and imageTarball select the image mode in the plan"),
      t("adapter-trivy-image.test.js", "trivy final-image run: a missing Trivy and container runtime is a blocked stage, never a clean image"),
    ],
  },
  "supply-chain": {
    capabilities: {
      "supply-chain": proven(["any"], t("adapter-supply-chain.test.js", "supply-chain: a postinstall dependency without integrity is a finding and a clean lockfile none [proves: supply-chain#supply-chain]")),
    },
    limitation: {
      en: "Reads npm and Python lockfiles offline; the deprecation of Python packages needs a registry and stays unknown (never clean); an unreadable lockfile leaves the stage not interpreted instead of passed; requirements.txt is read only through the lockfiles setting.",
      ptBR: "Lê lockfiles npm e Python offline; a descontinuação de pacotes Python exige um registro e fica desconhecida (nunca limpa); um lockfile ilegível deixa a etapa não interpretada em vez de aprovada; requirements.txt só é lido pela configuração lockfiles.",
    },
    external: { en: "None: shipped with JGates (reads the lockfiles in-process, no network)", ptBR: "Nenhuma: vem com o JGates (lê os lockfiles no processo, sem rede)" },
    otherTests: [
      t("adapter-supply-chain.test.js", "supply-chain plan and run: the risky lockfile is a normalized finding"),
      t("adapter-supply-chain.test.js", "supply-chain run: an unknown is never counted as clean"),
    ],
  },
  "osv-scanner": {
    capabilities: { dependencies: proven(["any"], t("adapters-security.test.js", "OSV-Scanner 2.4.0")) },
    limitation: {
      en: "Runs in a container only; one finding per advisory group.",
      ptBR: "Roda só em container; um achado por grupo de advisory.",
    },
    external: { en: "The JGates tools image; advisory database (jgates tools update-data)", ptBR: "A imagem de ferramentas do JGates; banco de advisories (jgates tools update-data)" },
  },
  checkov: {
    capabilities: { iac: proven(["any"], t("adapters-security.test.js", "Checkov 3.3.8")) },
    limitation: {
      en: "Runs in a container only; failed checks are reported as MEDIUM findings.",
      ptBR: "Roda só em container; as verificações reprovadas viram achados MEDIUM.",
    },
    external: { en: "The JGates tools image", ptBR: "A imagem de ferramentas do JGates" },
  },
  govulncheck: {
    capabilities: {
      dependencies: proven(["go"], t("adapter-stack-extensions.test.js", "govulncheck: a vulnerable yaml.v2 the code calls is a normalized finding and the patched twin none [proves: govulncheck#dependencies]")),
    },
    otherTests: [t("adapter-stack-extensions.test.js", "govulncheck recorded output (1.9.0)")],
    limitation: {
      en: "Binary from the JGates tools image (BSD-3-Clause), source mode: only vulnerabilities whose symbol the code reaches are findings, with an unknown severity because the Go database has none; needs the Go toolchain, a complete go.sum and the Go vulnerability database kept by jgates tools update-data. Proven on a Go module fixture with govulncheck 1.9.0.",
      ptBR: "Binário da imagem de ferramentas do JGates (BSD-3-Clause), modo código-fonte: só as vulnerabilidades cujo símbolo o código alcança são achados, com severidade desconhecida porque o banco do Go não tem; precisa do toolchain Go, de um go.sum completo e do banco de vulnerabilidades do Go mantido pelo jgates tools update-data. Provado em um módulo Go de teste com govulncheck 1.9.0.",
    },
    external: { en: "govulncheck 1.0+ and the Go toolchain (in the JGates tools image), the Go vulnerability database (jgates tools update-data)", ptBR: "govulncheck 1.0+ e o toolchain Go (na imagem de ferramentas do JGates), o banco de vulnerabilidades do Go (jgates tools update-data)" },
  },
  "cargo-audit": {
    capabilities: {
      dependencies: proven(["rust"], t("adapter-stack-extensions.test.js", "cargo-audit: a RustSec-advised crate in Cargo.lock is a normalized finding and the clean twin none [proves: cargo-audit#dependencies]")),
    },
    otherTests: [t("adapter-stack-extensions.test.js", "cargo-audit recorded output (0.22.2)")],
    limitation: {
      en: "Binary from the JGates tools image (Apache-2.0 OR MIT): advisories are matched on the versions locked in Cargo.lock, not on the call graph; the RustSec database is the one kept by jgates tools update-data (no network in the run); unmaintained, unsound and yanked packages are non-blocking findings. Proven on a Cargo.lock fixture with cargo-audit 0.22.2.",
      ptBR: "Binário da imagem de ferramentas do JGates (Apache-2.0 OR MIT): os avisos são casados com as versões travadas no Cargo.lock, não com o grafo de chamadas; o banco do RustSec é o mantido pelo jgates tools update-data (sem rede na execução); pacotes sem manutenção, inseguros ou removidos são achados que não bloqueiam. Provado em um Cargo.lock de teste com cargo-audit 0.22.2.",
    },
    external: { en: "cargo-audit 0.20+ (in the JGates tools image), the RustSec database (jgates tools update-data)", ptBR: "cargo-audit 0.20+ (na imagem de ferramentas do JGates), o banco do RustSec (jgates tools update-data)" },
  },
  "cargo-test": {
    capabilities: {
      tests: proven(["rust"], t("adapter-cargo-test.test.js", "cargo-test: an ordinary failing #[test] is cargo-test.test-failed, not a property failure, and a crate without proptest has no property metrics [proves: cargo-test#tests, cargo-test#tests@rust]")),
      unit: proven(["rust"], TS_RUST_BAD),
      coverage: proven(["rust"], TS_RUST_BAD),
      integration: proven(["rust"], TS_RUST_CLEAN),
      properties: proven(["rust"], t("adapter-cargo-test.test.js", "cargo-test: a failing proptest property is cargo-test.property-failed with the minimal failing input and the clean twin none [proves: cargo-test#properties, cargo-test#properties@rust]")),
    },
    otherTests: [t("adapter-cargo-test.test.js", "cargo-test: missing cargo in the tools image stops the explicitly required instances before execution"), t("adapter-cargo-test.test.js", "cargo-test recorded libtest output")],
    limitation: {
      en: "Toolchain from the JGates tools image (cargo, MIT OR Apache-2.0): runs cargo test --offline and parses the stable libtest text output; proptest properties are found statically (proptest! blocks and #[proptest] functions); the tests, build scripts and procedural macros of the project execute, so the result is self-reported and never cached; dependencies must already be fetched into the dependency volume (jgates deps prepare). Proven on Rust crate fixtures with the real cargo 1.99.1 and proptest 1.x.",
      ptBR: "Toolchain da imagem de ferramentas do JGates (cargo, MIT OR Apache-2.0): roda cargo test --offline e lê a saída de texto estável do libtest; as propriedades do proptest são achadas de forma estática (blocos proptest! e funções #[proptest]); os testes, build scripts e macros procedurais do projeto executam, então o resultado é autodeclarado e nunca vem do cache; as dependências já precisam estar baixadas no volume de dependências (jgates deps prepare). Provado em crates Rust de teste com o cargo 1.99.1 real e o proptest 1.x.",
    },
    external: { en: "cargo and rustc 1.60+ (in the JGates tools image), proptest 1.x fetched into the dependency volume", ptBR: "cargo e rustc 1.60+ (na imagem de ferramentas do JGates), proptest 1.x baixado no volume de dependências" },
  },
  "format-check": {
    capabilities: {
      "format-check": {
        tests: [FC_PYTHON, FC_TS, FC_GO, FC_RUST, FC_CSHARP],
        stacks: { python: [FC_PYTHON], typescript: [FC_TS], go: [FC_GO], rust: [FC_RUST], csharp: [FC_CSHARP] },
      },
    },
    limitation: {
      en: "Uses the project's style configuration in check mode. Files that would be reformatted produce blocking findings. On a restored solution or project, dotnet format checks whitespace, style, and analyzers. Its whitespace-only fallback leaves a required formatting check incomplete. Unrecognized formatter output produces an error stage. Clean and unformatted fixtures for each stack exercise the real formatters, including through the engine in the tools image.",
      ptBR: "Usa a configuração de estilo do projeto em modo de verificação. Arquivos que seriam reformatados geram achados que bloqueiam. O dotnet format verifica espaços em branco, estilo e analisadores em uma solução ou projeto restaurado. Sem restauração, a verificação se limita aos espaços em branco e fica incompleta quando obrigatória. Uma saída do formatador não reconhecida gera erro na etapa. Exemplos formatados e não formatados de cada stack exercitam os formatadores reais, inclusive pelo motor na imagem de ferramentas.",
    },
    external: { en: "ruff, prettier, gofmt (Go), cargo fmt (rustfmt) and the .NET SDK (dotnet format), all in the JGates tools image", ptBR: "ruff, prettier, gofmt (Go), cargo fmt (rustfmt) e o SDK .NET (dotnet format), todos na imagem de ferramentas do JGates" },
    otherTests: [
      t("adapter-format-check.test.js", "format-check parsers: each formatter's output lists the files it would change and anything else is a problem"),
      t("adapter-format-check.test.js", "format-check: a formatter that is not in the image is a blocked stage with the cause, never a pass"),
    ],
  },
  "golangci-lint": lintEvidence(
    "go",
    LINT_GO,
    {
      en: "golangci-lint run ./... with the project's own configuration (the default linters without one), read from its JSON report: every issue is a blocking, located finding and nothing is rewritten. The modules must be in the dependency volume (the run is offline); a version 1 configuration or a module that does not load is an error stage, never a pass. Proven on a bad and a clean Go fixture with the real golangci-lint 2.15.0 through the real engine in the tools image.",
      ptBR: "golangci-lint run ./... com a configuração do próprio projeto (os linters padrão sem ela), lido do relatório JSON: cada problema é um achado localizado que bloqueia e nada é reescrito. Os módulos precisam estar no volume de dependências (a execução é offline); uma configuração versão 1 ou um módulo que não carrega vira etapa com erro, nunca aprovação. Provado em um fixture Go ruim e um limpo com o golangci-lint 2.15.0 real pelo motor real na imagem de ferramentas.",
    },
    { en: "golangci-lint 2.x and the Go toolchain, in the JGates tools image", ptBR: "golangci-lint 2.x e o toolchain Go, na imagem de ferramentas do JGates" },
  ),
  clippy: lintEvidence(
    "rust",
    LINT_RUST,
    {
      en: "cargo clippy --offline with the project's clippy.toml and [lints] tables, read from the JSON message stream: every compiler and clippy diagnostic is a blocking, located finding and nothing is rewritten. The crate is compiled (build scripts and procedural macros of the project run), so the result is self-reported; a crate that does not compile is an error stage, never a pass. Proven on a bad and a clean crate with the real clippy 0.1.99 through the real engine in the tools image.",
      ptBR: "cargo clippy --offline com o clippy.toml e as tabelas [lints] do projeto, lido do fluxo de mensagens em JSON: cada diagnóstico do compilador e do clippy é um achado localizado que bloqueia e nada é reescrito. O crate é compilado (build scripts e macros procedurais do projeto rodam), então o resultado é autodeclarado; um crate que não compila vira etapa com erro, nunca aprovação. Provado em um crate ruim e um limpo com o clippy 0.1.99 real pelo motor real na imagem de ferramentas.",
    },
    { en: "cargo with clippy (Rust 1.99.1), in the JGates tools image", ptBR: "cargo com clippy (Rust 1.99.1), na imagem de ferramentas do JGates" },
  ),
  "dotnet-analyzers": lintEvidence(
    "csharp",
    LINT_CSHARP,
    {
      en: "dotnet build with the .NET analyzers at the recommended level, in the one solution or project of the component: every compiler and analyzer diagnostic is a blocking, located finding, with the severities of the project's .editorconfig, and nothing is rewritten. The build runs the project's MSBuild targets and analyzers, so the result is self-reported; a build that fails on the compiler or on restore is an error stage, never a pass. Proven on a bad and a clean project with the real .NET SDK 10.0.403 through the real engine in the tools image.",
      ptBR: "dotnet build com os analisadores .NET no nível recomendado, na única solução ou projeto do componente: cada diagnóstico do compilador e dos analisadores é um achado localizado que bloqueia, com as severidades do .editorconfig do projeto, e nada é reescrito. O build roda os targets MSBuild e os analisadores do projeto, então o resultado é autodeclarado; um build que falha no compilador ou no restore vira etapa com erro, nunca aprovação. Provado em um projeto ruim e um limpo com o SDK .NET 10.0.403 real pelo motor real na imagem de ferramentas.",
    },
    { en: "the .NET SDK (10.0.403), in the JGates tools image", ptBR: "o SDK .NET (10.0.403), na imagem de ferramentas do JGates" },
  ),
  shellcheck: lintEvidence(
    "any",
    LINT_SHELL,
    {
      en: "ShellCheck over the *.sh, *.bash and *.ksh files of the workspace (up to 500) with the project's .shellcheckrc, read from its JSON report: every finding, whatever its level, is a blocking, located finding and nothing is rewritten. Proven on a bad and a clean script with the real ShellCheck through the real engine in the tools image.",
      ptBR: "ShellCheck sobre os arquivos *.sh, *.bash e *.ksh do workspace (até 500) com o .shellcheckrc do projeto, lido do relatório JSON: todo achado, de qualquer nível, é um achado localizado que bloqueia e nada é reescrito. Provado em um script ruim e um limpo com o ShellCheck real pelo motor real na imagem de ferramentas.",
    },
    { en: "shellcheck, in the JGates tools image", ptBR: "shellcheck, na imagem de ferramentas do JGates" },
  ),
  hadolint: lintEvidence(
    "any",
    LINT_DOCKER,
    {
      en: "Hadolint over the Dockerfiles of the workspace (up to 500) with the project's .hadolint.yaml, read from its JSON report: every rule that fires, whatever its level, is a blocking, located finding; no image is built and nothing is rewritten. Proven on a bad and a clean Dockerfile with the real Hadolint 2.15.1 through the real engine in the tools image.",
      ptBR: "Hadolint sobre os Dockerfiles do workspace (até 500) com o .hadolint.yaml do projeto, lido do relatório JSON: cada regra que dispara, de qualquer nível, é um achado localizado que bloqueia; nenhuma imagem é construída e nada é reescrito. Provado em um Dockerfile ruim e um limpo com o Hadolint 2.15.1 real pelo motor real na imagem de ferramentas.",
    },
    { en: "hadolint, in the JGates tools image", ptBR: "hadolint, na imagem de ferramentas do JGates" },
  ),
  "file-size": {
    capabilities: {
      "file-size": proven(["any"], t("adapter-file-size.test.js", "file-size: a file over the line limit is a located blocking finding and the clean tree none [proves: file-size#file-size, file-size#file-size@any]")),
    },
    limitation: {
      en: "Counts UTF-8 and BOM-marked UTF-16 lines in-process. Lists skipped binary files and excludes generated and third-party folders from the walk. Unsupported encodings, unreadable files or directories, and a truncated walk leave the stage incomplete. One line limit applies to every file. Bytes per file and change-size budgets stay with the quality bridge until it is retired.",
      ptBR: "Conta linhas de texto em UTF-8 e UTF-16 com BOM no próprio processo. Lista os arquivos binários ignorados e exclui pastas geradas e de terceiros da varredura. Codificações incompatíveis, arquivos ou pastas ilegíveis e uma varredura truncada deixam a etapa incompleta. O mesmo limite de linhas vale para todos os arquivos. Os limites de bytes por arquivo e de tamanho da mudança continuam com a ponte de qualidade até sua desativação.",
    },
    external: { en: "None: shipped with JGates (reads the files in-process, no network)", ptBR: "Nenhuma: vem com o JGates (lê os arquivos no processo, sem rede)" },
    otherTests: [t("adapter-file-size.test.js", "file-size: an unreadable setting blocks the plan and a tree over the walk limit is never counted as clean")],
  },
  "agent-config": {
    capabilities: {
      "agent-config": proven(["any"], t("adapter-agent-config.test.js", "agent-config: the step is planned with its command, limits and conditions and completes with no finding on a clean tree [proves: agent-config#agent-config, agent-config#agent-config@any]")),
    },
    limitation: {
      en: "Reads the project's agent files in-process (MCP server lists, settings, hooks, skills, commands and instruction files of the common coding agents, plus the instructionFiles patterns), never the person's own agent configuration. A file past the size, line or nesting limit, a configuration that does not parse, or a walk past the time budget leaves the stage incomplete with the file named.",
      ptBR: "Lê os arquivos de agentes do projeto no próprio processo (listas de servidores MCP, configurações, hooks, skills, comandos e arquivos de instruções dos agentes de código comuns, mais os padrões de instructionFiles), nunca a configuração de agentes da própria pessoa. Um arquivo além do limite de tamanho, de linha ou de aninhamento, uma configuração que não se deixa ler ou uma varredura além do tempo disponível deixam a etapa incompleta, com o arquivo nomeado.",
    },
    external: { en: "None: shipped with JGates (reads the files in-process, no network)", ptBR: "Nenhuma: vem com o JGates (lê os arquivos no processo, sem rede)" },
    otherTests: [
      t("adapter-agent-config.test.js", "agent-config: a broken .mcp.json leaves the stage not interpreted with the file named"),
      t("adapter-agent-config.test.js", "agent-config: a malformed instructionFiles refuses the plan"),
    ],
  },
  "env-files": {
    capabilities: {
      secrets: proven(["any"], t("adapter-env-files.test.js", "env-files: the step is planned with its command, limits and conditions and completes with no finding on a clean tree [proves: env-files#secrets, env-files#secrets@any]")),
    },
    limitation: {
      en: "Reads the project's env files, their templates, the root .gitignore and the front-end code that reads public variables, in-process. Judges variable names and context, never the shape of a key, and never shows a value. A file past the size or line limit, or a walk past the time budget, leaves the stage incomplete with the file named.",
      ptBR: "Lê no próprio processo os arquivos de ambiente do projeto, seus modelos, o .gitignore da raiz e o código de front-end que lê variáveis públicas. Julga nomes de variáveis e contexto, nunca o formato de uma chave, e nunca mostra um valor. Um arquivo além do limite de tamanho ou de linha, ou uma varredura além do tempo disponível, deixam a etapa incompleta, com o arquivo nomeado.",
    },
    external: { en: "None: shipped with JGates (reads the files in-process, no network)", ptBR: "Nenhuma: vem com o JGates (lê os arquivos no processo, sem rede)" },
    otherTests: [t("adapter-env-files.test.js", "env-files: a malformed publicPrefixes refuses the plan")],
  },
  jscpd: {
    capabilities: { duplication: proven(["typescript"], t("adapters-quality.test.js", "jscpd: the duplications of a fixture come out")) },
    limitation: {
      en: "Reads the config chosen by the user (binding or .jscpd.json); a config that is not JSON refuses the plan.",
      ptBR: "Lê a configuração escolhida pelo usuário (binding ou .jscpd.json); uma configuração que não é JSON recusa o plano.",
    },
    external: { en: "jscpd 5.3.3 (JGates dependency)", ptBR: "jscpd 5.3.3 (dependência do JGates)" },
  },
  "go-test": {
    capabilities: {
      unit: proven(["go"], TS_GO_BAD),
      coverage: proven(["go"], TS_GO_BAD),
      integration: proven(["go"], TS_GO_CLEAN),
      properties: proven(["go"], TS_GO_CLEAN),
    },
    otherTests: TS_OTHER,
    limitation: {
      en: "go test -json in the step container of the tools image with statement coverage from -coverprofile; the integration step runs the tests of the files with the integration build tag, the unit step builds without it; rapid and testing/quick properties are found statically. The tests execute and the modules must be in the dependency volume. Proven on a bad and a clean Go fixture with the real go 1.27.3 through the real engine.",
      ptBR: "go test -json no contêiner de etapa da imagem de ferramentas com cobertura de instruções pelo -coverprofile; a etapa de integração roda os testes dos arquivos com a build tag integration e a unitária compila sem ela; as propriedades do rapid e do testing/quick são encontradas estaticamente. Os testes executam e os módulos precisam estar no volume de dependências. Provado em um fixture Go ruim e um limpo com o go 1.27.3 real pelo motor real.",
    },
    external: { en: "the Go toolchain of the JGates tools image; rapid, when used, in go.mod", ptBR: "o toolchain Go da imagem de ferramentas do JGates; o rapid, quando usado, no go.mod" },
  },
  "dotnet-test": {
    capabilities: {
      unit: proven(["csharp"], TS_CS_BAD),
      coverage: proven(["csharp"], TS_CS_BAD),
      integration: proven(["csharp"], TS_CS_CLEAN),
      properties: proven(["csharp"], TS_CS_CLEAN),
    },
    otherTests: TS_OTHER,
    limitation: {
      en: "dotnet test of the one solution or project with the TRX logger and coverlet's XPlat Code Coverage (the test project must reference coverlet.collector); the integration step filters Category=Integration and the unit step leaves it out; FsCheck properties are found statically. Proven on a bad and a clean xUnit fixture with the real .NET SDK 10.0.403 through the real engine.",
      ptBR: "dotnet test da única solução ou projeto com o logger TRX e o XPlat Code Coverage do coverlet (o projeto de testes precisa referenciar o coverlet.collector); a etapa de integração filtra Category=Integration e a unitária a deixa de fora; as propriedades do FsCheck são encontradas estaticamente. Provado em um fixture xUnit ruim e um limpo com o .NET SDK 10.0.403 real pelo motor real.",
    },
    external: { en: "the .NET SDK of the JGates tools image; coverlet.collector and FsCheck in the test project", ptBR: "o .NET SDK da imagem de ferramentas do JGates; coverlet.collector e FsCheck no projeto de testes" },
  },
  jest: {
    capabilities: {
      unit: proven(["javascript"], TS_JEST_BAD),
      coverage: proven(["javascript"], TS_JEST_BAD),
      integration: proven(["javascript"], TS_JEST_CLEAN),
      properties: proven(["javascript"], TS_JEST_CLEAN),
    },
    otherTests: TS_OTHER,
    limitation: {
      en: "The project's own Jest (a dev dependency installed by the deps phase; Jest is not in the tools image) with the JSON results and the json-summary coverage; the integration step selects a project named integration or the *.integration.test.* files and the unit step leaves them out; fast-check properties are found statically. Proven on a bad and a clean JavaScript fixture with Jest 30 through the real engine.",
      ptBR: "O Jest do próprio projeto (dependência de desenvolvimento instalada pela fase de dependências; o Jest não está na imagem de ferramentas) com os resultados JSON e a cobertura json-summary; a etapa de integração seleciona um projeto chamado integration ou os arquivos *.integration.test.* e a unitária os deixa de fora; as propriedades do fast-check são encontradas estaticamente. Provado em um fixture JavaScript ruim e um limpo com o Jest 30 pelo motor real.",
    },
    external: { en: "jest (and fast-check, when used) in the devDependencies of the project", ptBR: "jest (e fast-check, quando usado) nas devDependencies do projeto" },
  },
  playwright: {
    capabilities: {
      e2e: { tests: [SC_E2E_TS], stacks: { typescript: [SC_E2E_TS], javascript: [SC_E2E_TS], python: [SC_E2E_PY] } },
    },
    otherTests: SC_OTHER,
    limitation: {
      en: "The project's Playwright Test or pytest-playwright against its compose services (jgates.yml services:), with Chromium from the toolchain volume for the installed Playwright version; the target is handed over as BASE_URL or --base-url. Without services the check is SERVICES_REQUIRED, never run and never a blocker. The tests execute, so the result is self-reported. Proven on a bad and a clean fixture per runner with Playwright 1.65.0 against a compose web service through the real engine.",
      ptBR: "O Playwright Test ou o pytest-playwright do próprio projeto contra os serviços compose (seção services do jgates.yml), com o Chromium do volume de toolchains para a versão instalada do Playwright; o alvo é passado como BASE_URL ou --base-url. Sem serviços a verificação é SERVICES_REQUIRED, nunca roda e nunca bloqueia. Os testes executam, então o resultado é autodeclarado. Provado em um fixture ruim e um limpo por runner com o Playwright 1.65.0 contra um serviço web do compose pelo motor real.",
    },
    external: { en: "@playwright/test or pytest-playwright in the project's dependencies; a services section in jgates.yml", ptBR: "@playwright/test ou pytest-playwright nas dependências do projeto; uma seção services no jgates.yml" },
  },
  "migration-drift": {
    capabilities: {
      migration: { tests: [SC_MIG_PY], stacks: { any: [SC_MIG_SQL], python: [SC_MIG_PY], typescript: [SC_MIG_TS], javascript: [SC_MIG_TS], csharp: [SC_MIG_CS] } },
    },
    otherTests: SC_OTHER,
    limitation: {
      en: "Each framework's own drift command against the database of the project's compose services (tools.<id>.databaseUrl): alembic upgrade head then alembic check, Django makemigrations --check --dry-run, prisma migrate diff --from-migrations --to-schema --exit-code, dotnet ef migrations has-pending-model-changes. A drift is a blocking finding; an output the exit code does not explain is an error, never a pass. Without services the check is SERVICES_REQUIRED, never a blocker. Proven with Alembic 1.20.1, Prisma 7.10.1 and dotnet-ef 10.0.15 on bad and clean fixtures against a compose PostgreSQL through the real engine.",
      ptBR: "O comando de divergência de cada framework contra o banco dos serviços compose do projeto (tools.<id>.databaseUrl): alembic upgrade head e depois alembic check, makemigrations --check --dry-run do Django, prisma migrate diff --from-migrations --to-schema --exit-code, dotnet ef migrations has-pending-model-changes. Uma divergência é um achado que bloqueia; uma saída que o código de saída não explica é erro, nunca aprovação. Sem serviços a verificação é SERVICES_REQUIRED, nunca bloqueia. Provado com o Alembic 1.20.1, o Prisma 7.10.1 e o dotnet-ef 10.0.15 em fixtures ruins e limpos contra um PostgreSQL do compose pelo motor real.",
    },
    external: { en: "Alembic, Django or Prisma in the project's dependencies (dotnet-ef in the JGates tools image); a database service in the compose files", ptBR: "Alembic, Django ou Prisma nas dependências do projeto (dotnet-ef na imagem de ferramentas do JGates); um serviço de banco nos arquivos compose" },
  },
  performance: {
    capabilities: {
      performance: {
        tests: [SC_PERF_PY],
        stacks: { python: [SC_PERF_PY], typescript: [SC_PERF_TS], javascript: [SC_PERF_TS], go: [SC_PERF_GO], rust: [SC_PERF_RUST], csharp: [SC_PERF_CS] },
      },
    },
    otherTests: SC_OTHER,
    limitation: {
      en: "The project's language-native benchmarks (pytest-benchmark, vitest bench, go test -bench, criterion, BenchmarkDotNet in process with the short job) in the step container; their mean times are compared with the instance's budgets and with a stored baseline (allowed regression in percent). A benchmark over its budget, a regression and a budget no benchmark matched are blocking findings; the times depend on the machine. Proven on a slow and a fast fixture per stack through the real engine.",
      ptBR: "Os benchmarks nativos da linguagem do projeto (pytest-benchmark, vitest bench, go test -bench, criterion, BenchmarkDotNet no processo com o job short) no contêiner da etapa; os tempos médios são comparados com os orçamentos da instância e com um baseline guardado (regressão permitida em porcentagem). Um benchmark acima do orçamento, uma regressão e um orçamento sem benchmark correspondente são achados que bloqueiam; os tempos dependem da máquina. Provado em um fixture lento e um rápido por stack pelo motor real.",
    },
    external: { en: "the benchmark harness in the project (pytest-benchmark, vitest, criterion, BenchmarkDotNet; go test needs nothing more); budgets or a baseline file in tools.yml", ptBR: "o harness de benchmark no projeto (pytest-benchmark, vitest, criterion, BenchmarkDotNet; o go test não precisa de mais nada); orçamentos ou um arquivo de baseline no tools.yml" },
  },
  "dotnet-vulnerable": {
    capabilities: {
      dependencies: proven(["csharp"], SC_VULN),
    },
    otherTests: SC_OTHER,
    limitation: {
      en: "dotnet list package --vulnerable --include-transitive --format json over the restored solution or project, with the network to the package sources for their vulnerability data: one blocking finding per vulnerable package and advisory with NuGet's severity; a report with an error or without a source is an error stage, never a clean result. Proven on a bad (Newtonsoft.Json 12.0.1) and a clean project with the real .NET SDK 10.0.403 against nuget.org through the real engine.",
      ptBR: "dotnet list package --vulnerable --include-transitive --format json sobre a solução ou o projeto restaurado, com rede até as fontes de pacotes para os dados de vulnerabilidade: um achado que bloqueia por pacote vulnerável e advisory, com a severidade do NuGet; um relatório com erro ou sem fonte vira etapa com erro, nunca um resultado limpo. Provado em um projeto ruim (Newtonsoft.Json 12.0.1) e um limpo com o SDK .NET 10.0.403 real contra o nuget.org pelo motor real.",
    },
    external: { en: "the .NET SDK of the JGates tools image; network to nuget.org (or the project's sources)", ptBR: "o SDK .NET da imagem de ferramentas do JGates; rede até o nuget.org (ou as fontes do projeto)" },
  },
};

/** Evidence of every built-in adapter: the hand-kept entries and the linter engine's descriptor tools (proven by their test in linters.test.js). */
export const ADAPTER_EVIDENCE: Readonly<Record<string, AdapterEvidence>> = withDerived(HAND_EVIDENCE, linterEvidence);

/** Operating systems the first version declares: only what was tested. */
export const OS_STATUS: Record<"linux" | "win32" | "darwin", Bilingual> = {
  linux: { en: "tested", ptBR: "testado" },
  win32: { en: "not tested yet", ptBR: "ainda não testado" },
  darwin: { en: "not tested on real hardware", ptBR: "não testado em máquina real" },
};
