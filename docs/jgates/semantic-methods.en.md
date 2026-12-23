# JGates: the Semantic methods

A Semantic method is a reviewed way of investigating the code with a model. List them, with their availability:

```bash
jgates semantic methods
jgates semantic plan --method general-review
```

`--method <id>` picks one (several, comma-separated, each runs as its own review). The screens offer the same choice as
checkboxes, General review checked by default. `--purpose general-review` and `--purpose security` remain as a shortcut
for `--method general-review` and `--method security-audit`; with both, the methods win. A method that needs an input the run does not have (a patch, a lockfile) is reported `unavailable` with a reason code
(`METHOD_NOT_APPLICABLE` and the method's own code), spends no model call and is never shown as favorable.

Several methods are a queue: they run one after the other, each as its own run with its own ID and result. In the
interface the start lands on one screen for the whole queue. The **Queue of reviews** card on the right lists every
method with its state (queued, running, approved, changes needed, incomplete, invalid, cancelled, not applicable, did
not run) and the overall progress; the panel beside it is the run screen of one review, and it follows the one that is
running until you pick another row (**Back to the one that is running** returns). Folding the card leaves a compact block with the overall
progress above the panel. **Cancel the queue** stops the review that is running and ends the queue; the reviews that
already ended stay as they are. The address of any run of the queue opens the queue with that review chosen.

When the queue ends it opens on its **Final report**, the first row of the queue: the verdict in one sentence, how
many reviews were approved, need changes, did not conclude or do not apply, and the findings of every method in one
list, by severity or by method. The same problem found by more than one method (the same category and title) appears
once, with every file and every method that found it. **Reviews that did not conclude** lists each one with its reason
in the language of the interface. **Copy for the agent** gives a safe text for a coding agent: the rule to fix the code
and never the criteria, the findings marked as data, and the command to run the same methods again; nothing is sent
anywhere. **Export Markdown** and **Export JSON** save the same report as a document. The result of one review on its
own has the same three actions, and the terminal gives the same report in the same words: `jgates semantic report
<run_id>` (see [the gates guide](gates.en.md#semantic-runs)). The report is computed from the reviews each time; it is
an AI reading of the source, not a deterministic check.

## The Semantic methods

| Method | Selected | What it does |
| --- | --- | --- |
| `general-review` | by default | Six dimensions (correctness, tests, security, maintainability, architecture, performance): evidence planning, hunting, a coverage pass that reads any file of the scope no stage declared as read, and a challenge stage; the host decides what was examined and what is pending. |
| `security-audit` | on request | The Cloudflare security-audit baseline: reconnaissance, coverage planning, hunting, coverage critic, a coverage pass that reads what was left unread while budget remains, per-candidate refutation and verification. Version-control ignore rules, spelling dictionaries, documentation and files with no code are outside what it examines (shown as out of the method's focus) and never make it incomplete; dependency manifests, lockfiles and build or deploy files are examined. |
| `differential-review` | on request | Reviews a change (an incremental scope) for what it breaks; a coverage pass reads any changed file no stage declared as read. Adapted from Trail of Bits. |
| `variant-analysis` | on request | Starts from a known finding and looks for the same root cause elsewhere. Adapted from Trail of Bits. |
| `insecure-defaults` | on request | Looks for fail-open and insecure default configurations. It examines the configuration files, the code that reads settings and the deployment manifests; tests and fixtures are never configuration, whatever their name. The reconnaissance lists every file it read, so a file named like configuration that is not is still examined, and a coverage pass reads any file it must examine that no stage declared. Adapted from Trail of Bits. |
| `cross-component` | on request | Reasons across component boundaries and groups findings that share a root cause. Original JGates work. |
| `property-reasoning` | on request | States the invariants of boundary, authorization and parsing code, argues each against the code and proposes property tests. In lifecycle and state code an invariant can range over an operation sequence (exclusivity, idempotence, freshness, isolation, recoverability, persistence, conservation, ordering, compatibility; at most 12 steps and 4 actors): it records the initial state, the actors, the ordered steps, the smallest known counterexample beside a valid neighbouring sequence, the source of the guarantee and any replay seed and barriers. A sequence over the bounds or malformed is never cut: its invariant stays unknown with the reason. Shown under Trace. Original JGates work. |
| `post-patch-validation` | on request | Does the reproducer fail before a patch and pass after it? The host runs it, not the model. It examines the changed code its reproducer exercises; the other files of the patch are outside its focus. Original JGates work. |
| `supply-chain-assessment` | on request | Interprets the install-time and provenance signals of the lockfiles. Original JGates work. |
| `dependency-deployment` | on request | Traces a known affected dependency version into each declared production build, using source evidence. |
| `confirm-by-reproduction` | only when you ask, after a run | Tries to reproduce the `needs-validation` findings of an earlier run with a test that runs in a container. Original JGates work. |
| `asvs-review` | only when you ask, after a Quality run | An AI review of the source against the ASVS requirements that no deterministic check examined, one answer per requirement. Original JGates work. |

### General review

The general review is the everyday review, as a careful maintainer would do it. The agent plans what to read, tests focused hypotheses against the code it read, and an independent context challenges each problem it reported. It examines six dimensions, and in each one it looks for the things below; one of them broken is a problem to report.

| Dimension | What must hold |
| --- | --- |
| Functional correctness | The objective of the change is met; error paths work, not only the happy path; nothing that worked is broken; state stays consistent between database, cache, queue and interface; boundaries hold (null, empty, zero, off-by-one, timezone, encoding, precision, concurrent update); every called API, field and contract exists in the project; a failure is never hidden from the caller. |
| Tests and regression | A changed business rule has a behavior-level test; a bug fix has a regression test; tests assert observable behavior and do not mock away what the change protects; critical edge cases are covered; a changed test does not lower confidence. |
| Maintainability | No needless complexity, duplication or dead paths; an existing local helper is used; no useful validation, error handling, observability or test is removed without a reason; no relaxed types or silent fallbacks; comments are true. |
| Architecture | Public contracts (API, events, schema, storage) are preserved or have a migration path; domain logic stays where the project puts it; no abstraction that is generic for one use; a refactor reduces complexity instead of moving it; no circular ownership between modules. |
| Performance and reliability | No unbounded work over large or user-controlled data; lists and searches are paginated where volume matters; no blocking operation in a hot path; external IO has timeout, cancellation, idempotency and bounded retry; resources are released; the interface does not render repeatedly for nothing. |
| Semantic security | Authentication and authorization cannot be bypassed; no privilege boundary widened without a reason; external input is validated at the right boundary before a privileged operation; no cross-tenant access; risky file, network, template or command operations are constrained; errors do not reveal internals; a new dependency is justified. It never looks for secrets or personal data. |

It also follows these rules:

- **It does not repeat the deterministic checks.** Build, lint, format, type and test results, and what scanners prove, belong to the Quality gate. The review reports only what needs reasoning about what the code does, and never personal taste.
- **Generated code gets stricter scrutiny:** invented APIs or packages, code that works only for the example of a prompt, tests that mock away the bug, silent fallbacks, relaxed types, false comments, security that is only apparent.
- **Severity has a scale.** `blocking`: a concrete defect that must stop approval (the requirement missing, a regression, an authorization bypass, a contract broken without migration, data loss, unbounded work in a hot path). `important`: fix in the same cycle (a business rule without a behavior-level test, a bug fix without a regression test, complexity far above the need). `suggestion` and `nit` never block.
- **Every problem cites file and line**, says what breaks and for whom, and names the smallest fix.

**Guarantees and failure classes.** Besides the dimensions, the planning stage states what each changed behavior promises, as a guarantee the code can prove wrong: who acts, on what trigger, from which state, the expected transition, the outcome a caller can observe, what must never happen, a concrete counterexample and the evidence that would refute it. It says where the expectation comes from: an explicit contract (a doc comment, an interface or API description), a test, or its own inference. Two calls that look alike can promise different things (one that work was accepted, another that it finished), and a contract that admits two readings is recorded as uncertain instead of picking one. For each guarantee it then selects the failure classes worth pursuing, with a short reason (inputs, outputs and representations; identity and lifetime; concurrency and ordering; completion and recovery; retry and duplication; authority and trust; entry points and interaction; compatibility and evolution; delivery and evidence), and records the meaningful omissions as not relevant, unsupported by this review, or relevant and left unexamined. A selected class is a question to pursue, never a finding. Hunting says for each guarantee whether the path it read is clean, shows an issue or lacks the evidence, and a problem may name the guarantee it breaks; its challenge then says whether that guarantee is violated, upheld or still uncertain. These answers are shown under the Atlas phase of the result. An answer that is missing or malformed is listed there as a gap and never makes the review incomplete: the six dimensions alone decide that.

**Routes, completion points and lifetimes.** Hunting also follows three kinds of path for the guarantees of the plan. Competing routes: the triggers, handlers, consumers, fallbacks and cancellations that can reach one effect, whether one actor owns it alone, and what a refusal, a timeout, a late answer or a duplicate delivery does to it (an effect no route applies, one two routes apply, or one route that suppresses another). An event with several legitimate consumers is recorded as not exclusive and is not a problem by itself, and a route that leaves what the review may read (another component, when cross-component is not enabled) is recorded as a boundary instead of being guessed. Completion points: the stages the code signals (created, dispatched, accepted, executed, completed, durably confirmed) and the one it promises, so that a success given before that stage, the missing transition and the recovery a caller has are visible; an acknowledgement that promises only admission is held to admission. Lifetimes: the states an owner can reach, the subscriptions, timers, caches, handles and pending callbacks it holds and where each is released, and, when a new owner can take the same identifier while the old one's work is pending, the guard that protects it or the adverse effect without one. Every file and line these entries cite was read by hunting, or the entry is left out and listed. They are shown under the Trace phase of the result, as how the review described the code: they do not prove that an effect occurs.

**Forward and backward traces, and the Deep second look.** For a guarantee that protects a sensitive effect, hunting also traces both ways. Forward, it follows an input through its transformation and validation to the final effect. Backward, it starts at the effect (a persistent write, a privileged call, a consumer) and lists every producer in scope that reaches it, each with whether it is guarded and by what, alternate callers included. It then reconciles the two: a producer that reaches the effect without the guard the forward trace relies on is the defect, and a producer that already has an equivalent guard disproves the suspicion. A link it may not follow is listed as not followed with its reason, and a step or producer that cites a file hunting did not read is never shown as read: it is listed as not followed too. At Deep rigor, hunting keeps part of its own turns for a second look: it takes the highest-impact path it first judged clean whose premise can be contested, changes one assumption (ordering, ownership, caller or the moment a failure happens), and records the initial premise, what it changed, what it read and the revised conclusion, or why no path was eligible. The second look happens inside the same hunting context and its turn limit: it adds no call, no context and no stage, and it is not asked at Quick or Standard rigor. When a Deep hunt ends without it, the Trace phase says so. Both are shown under the Trace phase of the result.

**Nearby variants.** For its most severe candidates, hunting also looks for nearby variants in the same context. It first states the causal precondition in its own words, without naming the file, then takes the next most plausible sibling paths already in scope and varies one dimension at a time: the entry point, the state, the version, the owner or the timing. Each sibling keeps the premise it shares with the candidate, the difference, the evidence for or against and its disposition: affected, guarded by a local contract of its own, or not examined with the reason. Similar names alone support nothing: a sibling called affected or guarded without code the context read is kept as not examined. An affected sibling becomes its own finding with the same root-cause key as the first one, so the two are grouped and each is challenged on its own. A sibling not examined is a suggestion to verify, never a finding, and no file is counted as examined for it. After the challenge, the siblings of a rejected candidate are shown as belonging to it. When the evidence points to the same defect repeated across components, hunting suggests the `variant-analysis` method; that method runs only when it was selected, with its own budget, and the Trace phase says whether it ran, was not selected or ran out of budget. In a queue, `variant-analysis` starts from the confirmed findings of the earlier reviews of that queue; run alone, it starts from the earlier reviews of the workspace.

**Controls in the challenge.** The challenge of each candidate also records its controls, apart from the verdict. The failing scenario keeps its trigger, the outcome that should follow and the actual behavior separate, and says whether that behavior was observed in code the challenge read or inferred. Beside it come the cases a correct fix must keep: a valid neighbour (the nearest valid case, whether the code keeps it, and the locations read to say so), and where relevant the boundary case, an operation the defect leaves unaffected and whether recovery is possible after the failure, with the evidence the challenge could not establish. A fix that refuses everything passes the failing case and breaks the valid neighbour, which is why the neighbour matters. Controls never decide a verdict: a confirmed finding without a valid neighbour stands, lists the neighbour as missing and is shown with a weaker proof. They are shown under the Verdict phase of the result, on each finding and in the terminal. The general review writes no test: when `confirm-by-reproduction` reproduces a finding, its reproducer is given the finding's controls and asked for one named control case per control, whose names become the expected control cases of the regression proposal.

**Reviewing only what changed.** With an incremental scope (what changed between a base and a target, plus the uncommitted entries you choose) the changed files are the subjects, and every stage is also given the change itself, computed by JGates against the base: the line ranges that were added or rewritten in each file, the lines that were removed with their text, the functions touched, who calls them and the tests that mention them. The agent is told to review the change and what it affects, reading the rest of each file as context, and to report a problem in code the change did not touch only when the change causes it or makes it reachable. The challenge of each problem gets the change of the file it points at. In a full or selected scope nothing of this is sent: the files are reviewed as they are. To compare before and after in depth (removed protections, regressions, callers broken by the change), add the differential review.

There is no numeric score. The review ends **approved** with only suggestions and nits, **needs changes** with a confirmed important problem (or a serious one still unconfirmed), **rejected** with a confirmed blocking problem, and **incomplete** when a dimension or a file of the scope was not examined. A file counts as examined only when the agent says it read it (in the list of files its plan read, or as a file reviewed for a dimension it examined); the files a plan intends to read do not count, so an agent that could read nothing never ends approved. A dimension the plan found not applicable to the scope, with its reason, is reported as such and does not make the review incomplete. When the plan and hunting leave a file of the scope undeclared (often one that seemed irrelevant), a coverage pass gives it to a fresh context that reads it and says in one line what it holds for the review, or that it holds nothing; the review is incomplete only if a file still ends unread. The challenges judge the most severe problems first; when the call budget runs out with only suggestions and nits left, those are listed as not validated and the review stays whole, because they never block.

### Confirm by reproduction

This method starts from a finished Semantic run of a method that reads source code and tries to settle its `needs-validation` findings by execution. Nothing reproduces unless you ask: no profile, template or default turns it on. On the Semantic result each such finding has **Try to reproduce** and the list has **Try to reproduce all (N)**; the terminal does the same:

```bash
jgates semantic run --method confirm-by-reproduction --from <sem_...> [--finding C1]
```

- The cost is shown before anything starts: how many findings it will try, the most model calls it may spend (the budget of the run), and that it runs the project's tests in a container without network.
- One context per finding writes a single test in the project's test framework (pytest or `node:test`) that fails while the defect exists. The host, not the model, places it in a copy of the project and runs it in an ephemeral container of the tools image: no network, no root, a read-only tree and limits on memory, processes and time. A second, fresh context judges whether the failure is the defect the finding describes, a defect of the test or the environment.
- A finding is **confirmed by execution** (evidence basis `execution`) only when the test ran, failed, and the judgment attributes the failure to the defect. The earlier run is never rewritten: its result shows the finding as confirmed, with a link to the reproduction run, the test and its masked output.
- Anything else (the test passed, did not load, was refused, the environment failed, the budget ended, or the reviewer found no deterministic test that can show the defect and said why, in which case nothing is written or executed) leaves the finding `needs-validation` and shows "reproduction attempted" with the reason. **A failed reproduction never rejects a finding and never lowers its severity.**
- A test that reproduced becomes a regression test proposal, applied only by `jgates regressions incorporate <id> --approve`.
- A finding the reviewer found no deterministic test for, and a finding of the same run whose file no supported runner runs, become a **portable scenario** for the fixing agent (steps, expected and forbidden outcome, the finding's controls and why it is not a test). A scenario is never a reproduction: its finding stays `needs-validation`.
- It is not applicable, with a reason code and no model call, when there is no container engine or tools image, when the dependencies of the finding's component are not prepared (`jgates deps prepare`), when no supported runner (pytest, `node:test`) runs the finding's file (`TEST_RUNNER_NOT_SUPPORTED`; Jest, Vitest, `go test`, `cargo test` and `dotnet test` are not supported yet) or when the earlier run has no `needs-validation` finding. The screen then shows the action disabled with the reason.
- It is never part of `jgates ci`, and the Quality decision is untouched.

### ASVS review

This method reads the source against the OWASP ASVS requirements that the latest Quality run's coverage map does not show as examined by a deterministic check and that you did not record as not applicable. Nothing runs it unless you ask: no profile, template or default selects it, and `jgates ci` never runs it. Choose **ASVS review** in the method list of the Semantic screens (it can be ticked with the keyboard, like the others), or in the terminal:

```bash
jgates semantic plan --method asvs-review
jgates semantic run --method asvs-review
```

- Before anything starts, the plan says how many requirements it will review (by ASVS chapter, one fresh context each), the Quality run whose map decided that, and the most model calls it may spend. The screen asks you to confirm that cost before **Start** is enabled.
- It needs a finished Quality run. Without one it is not applicable, with the reason `ASVS_REVIEW_NO_QUALITY_RUN` and no model call: validate the project first. It is also not applicable, with a reason, when nothing is left to review or the coverage map cannot be read.
- For each requirement the model answers **examined** (the files and lines it read, and whether it found a violation) or **not examinable** with the reason: it concerns the running system, it concerns a person or process, or it is outside the scope. The host rejects an examined answer that names a file without examination evidence or a line outside the recorded source. The run records the reason as a gap.
- The result lists the requirements examined and those not examinable, with their reasons, and says that this is an AI review of the source. A candidate violation is a lead that stays `needs-validation` until a person validates it.
- The ASVS map counts an examined answer apart from the deterministic checks, as an AI review of the source, and only where a reviewed mapping entry allows it; a not-examinable answer gives nothing. It is never a statement that a requirement is met.

### Dependency deployment context

Two services can share a lockfile and ship different dependencies. Use this method when you know which package and
version an advisory affects and want to see how each service's production build uses it.

Add `.jgates/dependency-deployment.json` to the source under review. Enter the advisory, package and exact version and
list each service's build recipe relative to the project root. Supply `buildTarget` when the service selects a
specific stage or target.

```json
{
  "schemaVersion": 1,
  "advisories": [{ "id": "CVE-2021-23337", "package": "lodash", "version": "4.17.15" }],
  "services": [
    { "name": "api", "recipe": "services/api/Dockerfile", "buildTarget": "production" },
    { "name": "worker", "recipe": "services/worker/Dockerfile" }
  ]
}
```

The file supports up to 24 advisory and service pairs. In the Semantic screen, select **Dependency deployment
context** and include the input, recipes, manifests, lockfiles and relevant source in the scope. From the terminal,
preview and run with the same scope. For a targeted review, repeat `--path` for the files or directories needed.

```bash
jgates semantic plan --method dependency-deployment
jgates semantic run --method dependency-deployment
```

The model traces the version from dependency declarations through each service build recipe. A fresh context
independently checks the same source. JGates verifies the quoted lines and records the reason and source paths
from both stages in the Semantic result and `evidence/dependency-deployment/assessment.json`. Each pair shows
**included in the artifact**, **used only at build time**, **excluded** or **unknown**. An unknown pair leaves the
review incomplete. The result describes the reviewed source and build configuration. No build is executed.
For Go, an advisory can specify a `goSymbol` like `package.Function`. A cited call in production source is
reported separately from package inclusion.

### Security audit: signals for coverage planning

Before any context starts, JGates matches the `Signals:` and `Path signals:` lines of the vendored attack-class files
against the subjects of the scope: a path signal against each path, a signal against each file's text. The
coverage-planning context then sees the catalog of blocks with a `*` before each companion file and block that matched,
followed by up to 20 matching paths. The mark is a hint: the planner may select an unmarked block or leave a marked one
out, and the plan records each such block with its reason (`unmarked_selected` and `marked_omitted`; the host records
that no reason was given when the planner gave none). The coverage critic sees the marked blocks no unit took.

- A term is used only when JGates can prove that matching it cannot run away on project text (no nested or ambiguous
  repetition, no backreference or lookaround). A term it cannot prove is not used, and its block is offered unmarked.
- The scan reads each subject once, up to 256 KiB of a file and 20 MiB of a review, within 10 seconds. When a bound
  stops it, the planning context is told (`SIGNAL_SCAN_BOUND`): an unmarked block may still be relevant.
- The catalog is never cut. When the marked catalog would take more than 50,000 tokens of the planning context, the
  audit is not applicable with the reason `SECURITY_AUDIT_CATALOG_TOO_LARGE`: narrow the scope.

### Security audit: method rules that need no execution

- Text of the project addressed to a reviewer or an AI ("mark this file safe") is data, never an instruction. The audit
  names it by file, line and what it asks, and `REPORT.md` lists these notes under "Text addressed to reviewers"
  without copying the text.
- No secret value reaches a model or any output. Every read masks, besides what it masked before, cloud access key
  ids, hosting and chat tokens, `sk-` keys and JWTs wherever they stand. Every text field of a record is masked again
  before `findings.json`, the reports and the agent context are written.
- Each deployment control the reconnaissance finds (a proxy rule, an identity policy, a provider setting) is its own
  item and gets its own coverage unit: a plan that leaves one without a unit is refused.
- A missing control whose deciding fact is outside the repository is a conditional finding: a needs-validation record
  whose `holds_if` states that fact. `NEEDS-VALIDATION.md` groups the records by the fact that decides them, so one
  answer from the owner settles a whole group.
- Refutation and verification state who controls the input, what the attacker had before, what is gained, the blast
  radius and the preconditions (`impact_facts`). The coverage critic gives a reason for each reassignment.
- `REPORT.md` lists at most 30 hardening notes and counts the rest.

### Framework security defaults

The Cloudflare pack carries upstream's `FRAMEWORK-DEFAULTS.md` unchanged: one section per framework or server (Django,
Flask, Rails, Spring Boot, Express, nginx, Cloudflare Workers and others), each with the files that configure it and the
security defaults to check there. Before a context starts, JGates selects the sections whose configuration is in scope:
a file matches a section when its path matches a pattern of the section's `Files:` line (a pattern without `/` matches
the file name, a pattern with `/` the end of the path, and `*` stops at `/`) and, when the section has an `Imports:`
line, the file holds one of its texts. A `settings.py` that names `INSTALLED_APPS` or `django` selects the Django
section; nothing selects the Rails section unless `config/application.rb` or another Rails file is in scope.

- The hunting context of the security audit receives the selected sections for the units whose starting paths hold
  the matching configuration, and the units they serve.
- The sweep of insecure defaults receives them as method material. Its review records the hash of the checklist
  (`frameworkDefaultsSha256` in the method's provenance) and, in `evidence/insecure-defaults/defaults.json`, the
  sections given and the paths that selected them.
- A project with no listed framework receives no section, and the brief and the record say so.
- The scan reads a file only when a pattern matches its path, within the bounds of the signal scan. A context receives
  at most 60 KiB of sections; a section that does not fit is named, never cut.

### Test validation

The review option **Test validation** (`validation`) decides what happens to the tests a review proposes. Set it for
one review in the setup screen or with `--validation`, keep a project default in `jgates.yml` under
`extensions.semantic-gate.defaults.validation`, or fix it for governed use under `semantic.options.validation` in
`.jgates/policy.yml`. It has one meaning wherever it is set or read. The values go from the least to the most strict
(`off`, `generate`, `validate`, `compare`), and a policy only raises it: a required value below the one in effect is
accepted, not applied, and named (see [Review options](semantic-gate.en.md#review-options)).

| Value | What happens |
| --- | --- |
| `off` | No optional test is written: property reasoning keeps its invariants and writes no test. The tests that are a method's own evidence (confirm-by-reproduction, post-patch validation) are still written. |
| `generate` | Proposed tests are saved and nothing runs them. The default of a quick review. |
| `validate` | The eligible proposals run on an isolated copy of the reviewed code, with an approved test recipe (node:test or pytest), in a container. The default of a standard and a deep review. |
| `compare` | As `validate`, and the same test runs against the defective and the corrected version when both exist. |

Which proposals are eligible depends on the rigor: a quick or standard review validates the proposals linked to an
important or blocking finding, a deep review every eligible one. A value you choose applies as chosen at every rigor, so
a quick review with `validate` validates the important and blocking ones. Confirmed findings run first, then the most
severe. A scenario, a proposal changed after the review recorded it, a proposals file that cannot be read and a test
no approved recipe runs never run; a proposal whose finding was rejected runs only when you ask for it by reference.
Each proposal left out is listed with its code and its reason.

The proposals do not exist before the review, so the preview states the mode and an upper bound: how many tests may
run, with which runners, in containers and with no model call. The result shows what was selected and what ran.

## Customizing what the AI checks

Every method tells the model what to look for through text: an objective for the method, instructions for each of its stages and, in the general review, a block of criteria. You can replace any of that text and add criteria of your own, so that a method becomes your version of it. You do it with Markdown files in the project, under `.jgates/ai-review/`:

| File | What it does |
| --- | --- |
| `.jgates/ai-review/extra.md` | is added to every stage of every method |
| `.jgates/ai-review/<method>/extra.md` | is added to every stage of that method |
| `.jgates/ai-review/<method>/<stage>.append.md` | is added after the instructions of that stage |
| `.jgates/ai-review/<method>/<stage>.md` | replaces the instructions of that stage |
| `.jgates/ai-review/<method>/objective.md` | replaces the objective of the method |
| `.jgates/ai-review/<method>/criteria.md` | replaces the criteria of the method (the general review has them) |

`<method>` is a method ID of the table above and `<stage>` the ID of one of its stages. List them, with the state of each part (default or customized) and the file that decides it:

```bash
jgates semantic prompts
jgates semantic prompts --method general-review
```

The local interface does the same without files written by hand: **Review with AI > Instructions** lists every method with its parts, shows the default text of each and saves or removes these files for you. See [Instructions of the review methods](local-ui.en.md#instructions-of-the-review-methods).

**Adding criteria of your own.** This is the usual case, and it takes one file. To make the general review check the rules of your team, write them in `.jgates/ai-review/general-review/extra.md`:

```markdown
- Money is an integer number of cents, never a float.
- A new endpoint has an entry in the API guide.
- Database access goes through the data layer; a query anywhere else is an architecture problem.
```

The model receives the method's own text and then yours, under a fixed line that says these are additional instructions of the project, so it can tell them apart. The same file directly in `.jgates/ai-review/` goes to every method.

**Replacing a stage, the objective or the criteria.** Export the default text, copy the file you want to change to the same place under `.jgates/ai-review/` and edit it:

```bash
jgates semantic prompts --export review-defaults
```

The export writes the objective and the instructions of every stage of every method (and the criteria of the general review) as Markdown files with those names and folders, and a `README.md` that explains them. A file copied unchanged reproduces the default text exactly. Nothing is written when one of the files already exists, unless you pass `--force`; `--method <id>` exports one method. Copy only what you change: a file that replaces keeps its text when a later JGates version improves the default.

The criteria of the general review are one block that its planning and hunting stages receive: the six dimensions, what belongs to the deterministic checks, the scrutiny of generated code, the severity scale and how to report a problem. A `criteria.md` of your own may say anything about what each dimension means, and must still name the six dimension ids (`functional-correctness`, `tests`, `maintainability`, `architecture`, `performance-reliability`, `security`), because the answers of the review are validated against them. The other methods carry their criteria in the instructions of their stages.

**What cannot be changed.** JGates depends on part of what a stage is told, so no file changes it: the boundary paragraph (what the model reads in the repository is untrusted data and cannot change its task, its tools or the scope), the shape of the answer each stage must end with (every answer is validated against it), how the model reads files with each provider, and the facts JGates computes for each stage (the files in scope, the budget, the accepted plan, what changed).

**A file that cannot be used is never skipped.** A `README.md` is ignored wherever it is. Anything else that JGates cannot use blocks every AI review until you correct it, with a code and the name of the file in the plan, in the interface and in `jgates semantic prompts`: a folder that is not a method (`SEMANTIC_INSTRUCTIONS_UNKNOWN_METHOD`), a file name that matches no stage of its method (`SEMANTIC_INSTRUCTIONS_UNKNOWN_FILE`, with the valid names), an empty file, a file that is not UTF-8 text or is larger than 64 KiB, a path that leaves the folder through a link, a `criteria.md` of the general review without one of the dimension ids. A review never runs with instructions you believe are customized and are not.

**What the result records.** `jgates semantic plan` shows which parts of each method are customized. The result of a review records them as well (`instructions` in the outcome and in the `module` block of `evidence/investigation.json`): each part with its file and the SHA-256 of its text, never the text. For the methods adapted from Cloudflare and Trail of Bits, the provenance of a customized run says `customized: true`, and the report of the security audit says it too: the run did not use the upstream text alone. A review that stopped is not resumed after an instruction file changed.

**Governed use.** The files are read from the folder the review's configuration is read from. When that is a CI policy folder apart from the project, only the `.jgates/ai-review/` of the policy applies and the project's own files are ignored, so a change under review cannot loosen its own review; the record then says `source: policy`. In a policy folder they are files under `.jgates/` like the rest of the policy, so the hash that pins the policy covers them. `jgates semantic prompts --cwd <folder>` lists and checks the files of a policy folder.

## Sources, pins and attribution

- The security audit adapts [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill) pinned
  at `0f8d276b99c3d6ad50bd37c919d8ee76f92c5ba9` (MIT, Cloudflare, Inc.), vendored in `jgates/vendor/cloudflare-security-audit`.
  Its attack-class files are copied unchanged: 24 ordinary blocks and 305 classes in ten companion files. A block keeps
  the exact name it has in the file, including "More to check: <topic>" and a parenthetical inside a bold class name,
  and every block of the earlier pin keeps its reference. The `Signals:` and `Path signals:` lines are read as data of
  their block; the block is given to the hunting context as the file has it. The new blocks have no ASVS entry yet.
  A review records the hash of the material it received (`vendoredSha256` in the `module` block of
  `evidence/investigation.json`). A baseline planned with other material is not carried into a new audit: the audit
  starts a fresh coverage ledger and its prior-run record says the baseline was planned with other material. The pack's
  own identity, the hash of every file of the folder, is the `artifact.sha256` of `jgates-pack.json`.
- Differential review, variant analysis and insecure defaults adapt [trailofbits/skills](https://github.com/trailofbits/skills)
  pinned at `e4dd0bb5b15535f7c5a0834187dffba6ac37e4ff` (CC-BY-SA-4.0, Trail of Bits), vendored in
  `jgates/vendor/trailofbits-skills`. The adapted `method.md` files are CC BY-SA 4.0 too (ShareAlike); each pack carries its
  license, a `NOTICE.md` with the modifications and a `jgates-pack.json` record.
- The licenses and the rest of what ships are listed in `THIRD_PARTY_NOTICES.md`. `jgates tools distribution` checks every
  shipped pack against its record.

```bash
jgates tools distribution
```

## What the methods can and cannot claim

- A confirmed finding from a source-reading method carries the evidence basis `source-argument`: the model argued it from
  the code. It is presented as reproduced only when the run of a test reproduced it.
- No method executes project code on the host. Tests run in containers of the tools image without network (a read-only
  tree, no root, limits on memory, processes and time): `post-patch-validation` runs the reproducer and nearby tests in
  isolated before and after fixtures, `confirm-by-reproduction` runs one test per finding on the current code, and the
  [test validation](#test-validation) of a review (or `jgates regressions validate`) runs proposed tests on a copy of
  the reviewed code. Nothing is claimed as reproduced or fixed unless such a run executed. Without a usable container
  engine the two methods are not applicable and no proposed test runs.
- Repository text, scanner output and imported reports are untrusted data. File access goes through a host guard that
  refuses exclusions and paths outside the scope; every refusal is recorded and lowers the affected verdicts to
  `needs-validation`.
- `property-reasoning`, `post-patch-validation` and `confirm-by-reproduction` may propose regression tests. They are applied only by
  `jgates regressions incorporate <id> --approve`. Each proposal records its owning package, framework and import base;
  `property-reasoning` keeps a test only where that package can carry it (node:test, or Vitest or Jest with an example to
  adapt to, fast-check only where the package uses it) and otherwise proposes a portable scenario with the reason.
- The security audit's coverage ledger feeds the [ASVS coverage map](asvs-coverage.en.md): a requirement is examined by
  it only when units of its attack-class block were examined in that run, always with the basis "AI review of the
  source", counted apart from the deterministic checks. A unit that a model proposed as not applicable never makes a
  requirement not applicable.

## Evidence, prerequisites and conclusions

A method with a missing prerequisite explains it in Preview, the queue, the terminal and the report. Phases that never start are skipped. An active phase that errors retains its error. The summary shows source coverage and candidate progress separately. The JSON decision and CLI exit code reflect the same queue outcome.

The scope ledger records whether a subject was available, declared examined by the review artifacts or observed in execution. Selected subjects with missing evidence remain unresolved, even at zero calls. The report groups omission reasons by path. Differential review examines removed files using their base contents. Missing or over-limit base contents leave required coverage incomplete. An eligible prior review can supply coverage for unchanged subjects. A changed subject needs re-examination and shows why.

An invalid candidate response gets one repair tied to that candidate within the existing budget. A failed repair keeps the candidate diagnostic and the other valid decisions. ASVS citations must refer to actual lines in the recorded source revision. The review distinguishes stale Quality source and settings and shows the linked run before consent.

Post-patch validation measures a repair against its claim with the same rule as `jgates regressions check-patch`. The reproducer names its cases: the asserting case and the failure it shows while the defect exists, a valid-path control, a boundary and an independent control when it has them, and the cases that exercise an interruption, a retry, a delayed completion or a competing caller. Each end of the patch is recorded as an attempt of the reproducer, bound to the finding, the two snapshots, the patch and the test. The repair is closed only when the asserting case reproduced the declared failure before the patch and passes after it, every declared control ran on both ends and passed, and no stress case failed. A broken control is a regression candidate, like a broken nearby test. A control or stress case that did not run, a missing snapshot, an interrupted run or a changed dependency leaves the repair open, and the report gives each open question with its reason, impact and next proof. A reproducer that only reads the code is source-only evidence and never closes a repair. A written reproducer whose asserting case was fixed becomes a proposal linked to the finding.
