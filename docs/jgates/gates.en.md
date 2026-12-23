# JGates: the two gates and their sequence

JGates V2 has two gates you select independently. **Quality** is deterministic and token-free: the adapters, mascots and
results you already know. **Semantic** is model reasoning and investigation, with its own runs, history, screens and
mascots. Choosing both creates two distinct runs, never one run with two verdicts.

## Choosing the gates

The default is Quality only. The selection lives in `selection.gates` of `jgates.yml` (or a profile) and can be
overridden for one run:

```bash
jgates run --gates quality --dry-run
jgates run --gates quality,semantic --dry-run
jgates run --gates semantic --dry-run
```

`--dry-run` prints the sequence plan without running anything: which gates run, where each choice came from and, for
Semantic after Quality, whether the Quality prerequisite would hold. The interface shows the same plan in a new validation (the gates
are chosen in **What to validate**, and **Plan** shows the plan of both) and in the sequence overview.

## Run identity and sequences

- Quality runs are `run_...`, Semantic runs are `sem_...`, a sequence is `seq_...`. A run ID never serves both gates.
- A sequence is a small coordination record linking the ordered run references. It never rewrites either run's decision.
- Semantic never overwrites a Quality result, and a Quality run never calls a model.
- Semantic-only works with no Quality history.

## When Semantic starts after Quality

Semantic starts automatically only after a complete, current, non-reduced Quality approval. Otherwise the sequence
stops with a reason code and the Semantic run is not created: `QUALITY_FAILED`, `QUALITY_INCOMPLETE`, `QUALITY_REDUCED`,
`QUALITY_INVALID`, `QUALITY_CANCELLED`, `QUALITY_ERROR`, `QUALITY_TIMEOUT`, `QUALITY_PARTIAL`, `SOURCE_CHANGED`,
`SOURCE_UNVERIFIABLE`, `QUALITY_SCOPE_*`, `SEMANTIC_SETTINGS_CHANGED`, `QUALITY_REVISION_MISMATCH` (the Quality run analyzed a different revision or local-changes state than the AI review's target) and `QUALITY_COVERAGE_MISSING`.

```bash
jgates run --gates quality,semantic --manual-advance
jgates run --advance <sequence-id>
jgates run --gates quality,semantic --reuse-quality
```

- `--manual-advance` runs Quality and waits: the sequence stays open until you advance it with `--advance` (or from the
  interface).
- `--reuse-quality` reuses an earlier Quality run instead of running Quality again, only when it is still current for the
  same source and scope; the sequence records that provenance.
- `--advance` continues a waiting sequence once the prerequisite is met.

Cancelling a sequence requests a stop of the active phase and leaves each completed run's decision intact. The sequence can reconcile a saved cancellation after its worker exits, including on Windows. Cancellation during a CLI sequence returns exit code 130.

## Quality scope, comparisons and replay

The CLI and interface use the project's saved target: `selection.scope`, `selection.paths` and `selection.base` of `jgates.yml`. `jgates run` without `--scope` follows them too. Explicit CLI flags take precedence. A combined plan shows the resolved target for both gates and the exact AI provider and model. The Quality prerequisite covers the expanded review subjects and binds the source state, comparison endpoints and reviewed settings. Drift requires a fresh plan or approval. A required template without a component, an unavailable required tool or an unavailable required architecture check blocks start in the CLI, API and interface. Explicitly optional checks stay optional.

For a changed scope, JGates compares results against the base when a tool needs the whole project. New findings can block even in untouched files. The result lists pre-existing findings separately, and JGates reuses a comparable base result for the same commit and plan. When the base cannot be checked, the result is incomplete. Full scope still judges the full project.

A root commit compares against the empty tree. A shallow checkout with an unavailable parent reports the missing base. Revision runs read configuration from the pinned commit and honor its committed line-ending attributes. Unreadable inputs, enumeration errors and unresolved in-scope Git LFS objects leave attribution incomplete. Results and History disclose included worktree changes and local files.

History repeats the saved request with its selection, scope and options. Copy for the agent uses the analyzed Git revisions when available. Older runs disclose missing request fields. An in-place worktree command depends on the current files.

Exported plans use canonical SHA-256 digests for configuration and artifacts. Replay checks those digests and recognizes equivalent workspace paths on Windows. If engine preparation is still needed, the replayed plan keeps the recovery action. Use `jgates config validate --revision <ref>` to check configuration from a Git commit. Configuration lookups report the origin of a value inherited from a broader setting.

## Standalone Quality command

The standalone `quality-gate` accepts explicit Git ranges and path selections. Use `--scope-only` to inspect selected paths and omissions without running tools. Ranges use pinned Git contents. The scope distinguishes missing, empty, fully excluded and unchanged selections. Exclusions use gitignore-style patterns and explicit inclusions can restore excluded paths. Paths preserve spaces and accents. Temporary projections are cleaned after success, failure or cancellation unless you request retention with `--keep-scope` (or `QUALITY_GATE_KEEP_SCOPE=1`).

The PowerShell launcher `quality-gate.ps1` delegates to the Node launcher (Node is required), forwards arguments and exit status, and uses the same local fallback. Its default scope is `changed`, like the Node launcher; it used to force `full`, and `--scope full` keeps that behavior. `--no-pull` makes Docker run the selected image with `--pull=never`. The image must already be local, or the bundled build must be enabled and available.

## Semantic runs

```bash
jgates semantic methods
jgates semantic plan --method general-review --rigor standard
jgates semantic run --scope selected --path <path> --method security-audit --rigor deep
jgates semantic status <run_id>
jgates semantic history
jgates semantic cancel <run_id>
jgates semantic report <run_id>
jgates semantic prompts
```

- `plan` shows what would run (scope, method, budget, blockers) and spends nothing. `run` executes it.
- `status`, `history` and `cancel` act on Semantic runs only. Cancelling stops only the processes the run started and
  keeps the partial evidence.
- `report` prints the final report of a run, or of the whole queue when the run is one of several methods started
  together (`--single` keeps it to that run): the verdict, every finding with the same problem found by more than one
  method shown once, and the reviews that did not conclude with their reason. `--format markdown` or `--format json`
  gives it as a document, and `--agent-context` gives the safe text for a coding agent (fix the code, never the
  criteria; findings marked as data). It is what the queue screen shows when it ends, in the same words. After the
  findings come the evidence of each phase (for example the records an independent verification settled), inside the
  data markers of the agent text: `--detail concise` (the default) counts them, `--detail detailed` lists every
  record, as the screen's choice of copy. `--format json` carries the same evidence under `evidence`.
- `prompts` lists what each method is told (its objective, its criteria and the instructions of each stage), which
  parts the project customized under `.jgates/ai-review/` and the file that decides each one; `--method <id>` keeps it to
  some methods and `--export <dir>` writes the default text of every part, to copy and edit. It calls no model. See
  [customizing what the AI checks](semantic-methods.en.md#customizing-what-the-ai-checks).
- Add `--events-jsonl <file>` to stream events as JSON lines, `--run-id` to pick a run and `--quality <run_id|latest>` to attach
  a Quality run as evidence.

### Scope

The scope says which files are the subject of the review. It is independent of the rigor and the budget, and it is never
silently widened.

| Mode | Flags | Meaning |
| --- | --- | --- |
| `full` | `--scope full` | The recommended whole-project review. |
| `selected` | `--scope selected --path <p> --subsystem <s> --exclude <p>` | Only the paths or subsystems you name. |
| `incremental` | `--scope incremental --base <ref> --target <ref> --dirty none` | What changed between two refs, with or without uncommitted changes. |

For a whole-project preview, use `jgates semantic plan --scope full`. To preview an incremental review with all uncommitted changes and inherited coverage, use `jgates semantic plan --scope incremental --base <ref> --target <ref> --dirty all --baseline latest`.

In an incremental scope the general review is also given the lines each file gained and lost against the base, and reviews the change and what it affects (see [General review](semantic-methods.en.md#general-review)). The differential review is the method that compares before and after in depth.

Use `--dirty all` to include all uncommitted changes or repeat `--dirty <path>` for selected changes. `--dirty none` is the default. Add `--baseline latest` or `--baseline <sem_id>` to inherit coverage from an eligible earlier clean run. Without a baseline, inherited coverage is reported as `NO_BASELINE`. Scope completion is reported separately from
repository coverage.

### Context, methods, rigor and budget

- Context: `--context-policy`, `--context-max-files`, `--context-max-depth`, `--context-max-bytes` and
  `--allow-context <path>` control how far the review may read beyond the subjects. Every refusal and expansion is
  recorded.
- The methods are the only choice of what runs: `--method <id>[,<id>]` (see [the Semantic methods](semantic-methods.en.md)).
  The **Methods** step of a new review offers them as checkboxes, General review checked by default, at least one required; each selected method
  runs as its own review, in order. `--purpose general-review|security` is only a shortcut that selects that purpose's
  methods (`--purpose security` is `--method security-audit`); when both are given, the methods win.
- `--rigor quick|standard|deep` sets how much of the budget is reserved for validation before hunting.
- `--budget-calls` and `--budget-tokens` cap the calls and tokens. A budget exhausted before the required validation
  makes the run incomplete, never favorable.

Missing, malformed or unfinished model output is invalid or incomplete, never an approval. Severity, confirmation state
(`confirmed`, `needs-validation`, `rejected`), execution completeness and coverage are separate fields.

### Contributor reviews

A contributor review assesses one change of yours against its base, for example a correction you propose to someone
else's project. Choose **Contributor** under **Way of assessing** in the review options, or pass
`--assessment contributor`. It is a way of assessing, not a method, a phase or a rigor: the setup keeps its steps and
the phase cards stay six. It needs an incremental scope with its base (`--scope incremental --base <ref>`); without one
the review is refused with `CONTRIBUTOR_NEEDS_BASE`. It is never a project default: every review that wants it asks for it.

- **Settings.** A repository without AI-review settings (`extensions.semantic-gate` in `jgates.yml`) is reviewed with the
  provider, model and limits of your own preferences: **Review with AI > Providers and keys > Reviews as a
  contributor**, or `jgates providers contributor --provider <id> [--model <model>] [--max-calls <n>]
  [--timeout-seconds <n>]` (`--clear` removes them). They live in the preferences file next to your provider
  preferences, never in the project. With nothing set there the review is refused with `CONTRIBUTOR_NEEDS_PROVIDER`,
  naming where to set it. A project that has its own AI-review settings keeps using them, and a governed use keeps its
  policy; `jgates ci` never reads your preferences.
- **Nothing is written to the repository.** No `jgates.yml`, no `.jgates/`, no waiver file and no test file; the run
  and its evidence stay in your JGates data folder.
- **Same governing result.** The verdict, the decision, the exit code, the waivers and the policy are exactly those of
  an ordinary review of the same change. A policy that requires or forbids the assessment (`semantic.options.assessment`)
  applies as for any run option, and a combined run still binds to the same source, scope and settings.
- **The contribution assessment.** Directly under the verdict, a separate labeled block shows the base and head of
  the change, the findings *attributed* to it (introduced, worsened or made reachable), the findings *not attributed*
  to it (inherited, moved or undecided), the preferences as optional, and what this standalone
  assessment did not run (the project's own tests and required checks, the checks of the Quality gate when no Quality run was
  attached, the context the limits kept out). It is advisory: it never approves anything, and a part it did not assess
  is never called approved. The terminal report and the copy for the agent carry the same block.
- **What the change did to each finding.** In every review of a change against its base, the Verdict phase shows the
  attribution of each finding, apart from its severity, with where it sits beside it (in a changed line, in a changed
  or renamed file, and the changed code that reaches it). *Introduced*: the change causes it. *Worsened*: an existing
  limit is exceeded further, shown with both measurements and the difference. *Newly reachable*: changed code (a new
  caller, a removed guard in another file) exposes an older failure. *Inherited*: it fails the same way at the base;
  a serious inherited finding stays listed apart, at the top. *Moved*: a renamed file, an untouched line. *Indeterminate*:
  the base, a measured value or a consistent claim is missing, and the block names what would settle it. *Preference*:
  a suggestion or a nit with no defect demonstrated. An attribution is *demonstrated* only by behavior: a test that
  passes on the base and fails on the target, or fails on both, or the Quality comparison against the base. Everything
  else is *inferred* from the review's claim checked against those facts, and a claim of introduced for code the change
  neither touched nor reaches is recorded as indeterminate. An attached Quality run is read the same way: new is
  introduced, pre-existing is inherited, and coverage that falls from 70% to 65% under an 80% minimum is worsened by
  five points. A measured worsening is advisory: the Quality verdict, its comparison against the base, the waivers and
  the incomplete result of a missing required base stay as they are.
- **What the repository expects.** Before the run, the preview shows a summary of what the repository expects of the
  change, read at its base: the `AGENTS.md` files from the changed folders up to the root, `CONTRIBUTING*`,
  `CODING-STANDARDS*`, formatter and lint settings, the test scripts and engines of the owning package's manifest, CI
  workflows (runners, versions, commands), version and compatibility files, reviewer-bot settings and pull request
  templates. A neighbouring package's rules are not read. Each expectation shows its kind (maintainer guidance,
  executable configuration, an observed convention that is only advisory, or a tentative inference), its file, line
  and key, the changed files it applies to and what enforces it. Contradictions (a Node.js version, a package manager,
  a script the guidance names and no manifest has) are listed, never resolved silently. When the change edits its own
  rules, the lines it removes and adds are shown and the base version governs: a branch cannot weaken a rule for
  itself. An instruction that asks to change permissions, fetch something, run a command for the review, reveal a
  secret or rewrite the review is left out and listed by file, line and kind, without its text. Nothing is run: a
  configuration is described from its text. Each file is read up to 64 KiB and 400 lines, and the summary up to 50
  sources and 256 KiB, with what was left out listed. With no source at all, the summary says that no expectation
  could be established. Every stage of the review gets the summary as quoted data, a finding can cite the
  expectations it relies on, and the result shows them under Atlas.

## Generated regressions

Methods may propose a test that would have caught a finding. Those proposals are never applied by themselves:

```bash
jgates regressions list
```

`jgates regressions show <id>` and `jgates regressions validate <id>` inspect and validate one proposal in a sandbox;
`jgates regressions incorporate <id> --approve` adds it to the checks of the project's Quality gate, and only with `--approve`.

`list` prints the proposal inventory: how many proposals the reviews recorded and how many carry execution evidence,
grouped by the status of the finding each is about now (confirmed, needs validation, unresolved, dismissed), plus the
preventive ones (a property test of an invariant that holds) and those not linked to a finding, with the reason. A
proposal is linked to its finding only through the finding its method recorded. A proposals file that changed after its
review recorded it, cannot be read or is not a proposals document lists no proposal and is reported as such. The same
inventory opens from the Fit phase card of a review result, where **Inspect the proposal** loads its source on demand.

`jgates regressions copy <id>... [--full]` prints the selected proposals as text to paste into a coding agent; under the
inventory, **Copy for an agent** does the same for the proposals you tick, with a preview of the text and its size
before copying. The compact copy carries, per proposal, its reference, objective, target behaviour, evidence labels, the
finding and group that make it relevant, and the `show` and `validate` commands, which need the workspace the review ran
in. `--full` (**Full** on the screen) adds each test body and the packages and project files it imports, for an agent
without that workspace. Every field from the repository or a model is quoted data between the data markers, with any
marker inside it escaped; secrets and personal data are masked and paths are relative to the workspace. A body that
masking changed is reported as redacted, because it is no longer the test that was validated. A copy is at most 60,000
bytes: past that whole proposals are left out and listed with the reason, never cut, and so is a reference its review
does not list. Copying writes nothing in the project, the profile or the review.

Each proposal of the inventory has **Where this proposal goes**, with three destinations. **Keep it as review evidence**
is the default and writes nothing: the proposal stays in the review, where it can be inspected and validated.
**Add it to the project's own tests** previews a patch that creates the test in the project's first conventional test
folder (`test/`, `tests/`, `__tests__/`, or `tests/` first for pytest), with its relative imports rewritten for that
place, and the scenario for the fixing agent; `jgates regressions export-patch <id>` prints the same patch on stdout
(`git apply` reads it) and the files, the project's own command and the scenario on stderr. JGates never writes a
native test itself, and a native test applied outside JGates counts as exported until the project's own run verifies
it. A scenario has no test: this destination gives its text for the agent instead. **Make it a Quality regression**
previews the exact files a Quality adoption writes (the test, the manifest, the runner, the evidence schema, the
template and the `jgates.yml` entry, the last one written last; a `jgates.yml` without a template list gets one that
names the built-in templates it already had before the new entry, so the adoption turns no other check off), each with its hash before and after, the diff with
sensitive values masked, the latest validation and the warnings to accept; `jgates regressions incorporate <id>
--preview` prints the same. Quality takes only a test that some attempt ran to a verdict; one that still fails on the
reviewed target carries a warning that the check fails until the defect is fixed. A manifest that exists and cannot be
parsed refuses the preview with `MANIFEST_DAMAGED`; it is never read as empty. A preview writes nothing.

Every proposal records the package it is about and what that package allows, shown under **What JGates can do with
it**: the package root (the nearest folder with a manifest), the test framework its own tests, manifest and test script
establish (a script is described, never run), the import base and four capabilities, each with its reason when it is
unavailable. **Scenario for an agent** is always available. **Native test source** is available for node:test and
pytest, and for Vitest and Jest only when the package already has a test of that framework to follow: the native test
then takes that test's folder, file suffix and imports, keeps the assertions, and is marked as never executed by
JGates. **Isolated validation** and **Quality regression** exist only for node:test and pytest; a Vitest or Jest test is
not validated or adopted into Quality even though Quality runs that framework's suite. fast-check and Hypothesis are
used only where the package already uses them. Go, xUnit, NUnit, FsCheck, cargo test, proptest, JUnit and jqwik are
recognized and get a **portable scenario** (initial state, inputs, steps, what to observe, the expected and the
forbidden outcome, controls, teardown, paths, prerequisites and why it is not a test), and so does a package whose
sources disagree about its framework or that gives no evidence. A scenario is never counted as an executed test and
never confirms a finding. A repository rule against new tests (a contributing guide, an agent instruction, a
Contributor summary) turns the native destination off and the reason stays visible; a destination that is not
available is offered with its reason instead of its action.

**Adopt into Quality**, under a Quality preview (after you tick that you accept its warnings, when it has any), adopts
exactly the change set shown; `jgates regressions incorporate <id> --approve --token <token>` does the same with the
token the preview printed (without `--token` it adopts the change set computed at that moment). The adoption first runs
the test again in a container on the current working tree, and it must reach the verdict the preview showed. Then,
under a lock of the workspace, it writes every file to a temporary file beside its target, records them in
`.jgates/regressions/.adoption-journal.json` and renames them: the test, the runner, the schema and the manifest first,
the template and `jgates.yml` last, so Quality runs the check only once everything it reads exists. If a write fails,
the files already written are put back as they were; if the process stops, the next adoption or preview undoes the
interrupted one and says so (`ADOPTION_RECOVERED`). A project file changed after the preview refuses the adoption with
`ADOPTION_STALE` and nothing is written, so no edit is lost; a target that is a link is refused; a repeated approval
answers `ALREADY_INCORPORATED`; under a governed policy the adoption is refused like any write of the project
configuration. Nothing is staged or committed: you review the changes and version them with your code. An adopted
proposal shows **Adopted into Quality** with a link to the last Quality run that ran its check, and that check's card in
a Quality result links back to the review and its proposal while that review is in the data folder (a fresh clone shows
the check with no link). The check is listed under the existing tests category, like any unit check.

Every run of a proposed test (a validation, or the method's own run of a reproducer) is recorded as an attempt in the
review's `evidence/regressions/observations.jsonl`, and each proposal shows evidence labels derived from those attempts:
**Generated**, **Executable** (the case it declares ran to a pass or a failure), **Passed on one snapshot**,
**Reproduced** (that case failed with the declared message on a version said to hold the defect), **Regression proven**,
**Invalid** (the test's own syntax or import error) and **Inconclusive** (nothing collected, a missing package, a
timeout, a missing tree, a case the runner's report does not name, another version of the test, or runs that disagree).
Only **Regression proven** means a fixed defect: the declared case failed with the declared message on a version said to
hold the defect and passed on a version said not to, under the same image and dependencies, with a declared control case
passing on both. Whether a version holds the defect is stated by whoever asks for the run, never guessed from which
version is older, and what a test prints is never evidence. A test that declares no failure message or no control case
can never be proven.

When the review's test validation is set to **Generate and validate** or **Generate and compare**, the proposals it
selects run at the end of the review, after its phases and before its result is written. Each runs in a container of the
tools image (natively inside it when JGates itself runs there, which the attempt records) on a copy of the tree the
review judged: its commit with the uncommitted files it read, never files that changed since. If one of those files
changed, the attempt is skipped with `VALIDATION_TREE_CHANGED` and nothing runs on another tree. Under **Generate and
compare** the same test also runs on the review's comparison base; without one, the second attempt says the comparison
was not possible. A test on a confirmed finding is claimed to run on a version that holds the defect; no other claim is
made. One deadline covers preparing the copy, the test and its removal: what remains of the review's time, bounded by
the execution budgets, whose memory and process limits also apply to the container. Every outcome, a failure, a timeout,
a cancellation or a skip, is one attempt: it calls no model and never changes the review's phases or verdict. The run
screen shows these attempts in a **Test validation** block under the phases. `jgates regressions validate <id>
[--against <revision>]` and the server's `POST /api/semantic/proposals/<run>/<id>/validate` do the same for one proposal on demand: the reviewed target, and
with `--against` also that revision, so the two results can be compared.

`jgates regressions check-patch <id> --before <revision> [--after <revision>]` and
`POST /api/semantic/proposals/<run>/<id>/check-patch` check a repair with no model call: the proposal's test runs the
same way on the revision before the repair, claimed to hold the defect, and on the revision after it (the working tree as
it is when `--after` is left out), claimed not to. Revisions are copied into a disposable folder of the review; the
working tree, the proposal and the review's verdict never change. The result keeps what ran on each end apart from what
it shows: the original failure (**fixed** only when the declared assertion reproduced the declared failure before and
passed after), the valid cases, and each declared stress case (interruption, retry, delayed completion, competing
caller) after the repair. A repair **closes** the defect only when the original failure is fixed, at least one valid
case ran on both ends and every valid case holds, and no stress case that ran is broken. A valid or stress case that did
not run stays an open question with its reason, its impact and the next proof. A missing tree, an interrupted run or two
runs with different runners, images or dependencies leave the original failure unknown, with the reason. The command
exits 0 only when the repair closes. The **Repair checks** section, opened from the Verdict phase, shows the latest check
of each proposal; only a repair that closes reads **Verified correction**.

Each finding of a review also lists its evidence basis, opened from the Verdict phase card, on the finding card, and as
one line per finding in the terminal report, the Markdown export and the copy for an agent. A finding can have several:
**Suspicion** (only the context that reported it says so; such a finding also reads **Not proven**), **Traced in the
code** (a named context validated it and cited what it read), **Confirmed independently** (a fresh context verified the
confirmed record), **Reproduced at run time** (an attempt reproduced its declared assertion, or a reproduction review
confirmed it), **Regression proven**, **Verified deterministically** (a patch check with behavioral evidence, covering only
what its test exercised) and **Inconclusive investigation** (a verification disputed or demoted it, or a reproduction
tried and did not reproduce). Each basis names what supports it: the stage and context, the attempt, the proposal or the
check. A context that repeats a claim, or a second attempt that says the same, adds nothing. A confirmed record of the
security audit is traced in the code and confirmed independently, never reproduced. The basis never changes a finding's
severity, its recorded status or the verdict.

Each finding also has a **repair brief**, under the Folio phase, on the finding card and in the copy for an agent. The
concise brief gives the finding's stable ID, impact, method and location, the guarantee it breaks, when it fails, the
expected and the observed (or inferred) behavior, its evidence level and the next verification. The detailed copy adds
the evidence references, the likely cause and whether the review stated it or it is uncertain, nearby variants, linked
tests, the behavior a fix must preserve, the negative controls, the recovery and the acceptance criteria. The brief only
joins what the review recorded (the candidate, the guarantee of the plan it names, the challenge's controls, the linked
proposals and the evidence basis): a field with no record reads **unknown**, so a method that records no guarantee,
controls or cause never shows one. Its text is data inside the copy's data markers, apart from the four rules of the copy.

Occurrences that may share one root cause are shown as **cause groups**, under the Verdict phase, with the number of
groups and of occurrences side by side. The groups are computed on every request from the reviews' records, across the
methods of a queue: two occurrences join when they name the same root-cause key, or the same weakness class at nearby
lines. Each group shows a shared explanation, the signals that tie it, where its members disagree (status, severity,
class or waiver), and every member with its own method, original ID, severity, status, waiver, evidence basis,
acceptance criteria and a link to its original review. A group tied only by keywords or by nearby lines reads **Possible
association**. **Show apart from this group** separates a member that does not belong, and **Undo** brings it back; the
choice is stored only for that review, in the data folder (`workspaces/<id>/semantic-preferences/groups/`), never in the
checkout, and a run and the queue that starts with it keep separate choices. A separation stops applying, with a notice,
when a member it names is no longer in the review; a stored choice that cannot be read is ignored and the computed groups
are shown. The occurrences no group holds stay listed. A group never changes a record of a run, a waiver, a severity or
the verdict, and a repair closes only the occurrences verified on their own. The detailed copy for an agent lists each
group with the acceptance criteria of every member. `GET` and `PUT /api/semantic/reports/<run|selection>/<id>/groups`
serve the same groups; a `PUT` carries the revision it read and is refused when a newer choice was stored since.

## The AI review area and its mascots

`jgates ui` keeps the AI review in its own area, **Review with AI** in the menu (New review, History, Instructions,
Providers and keys). A new review goes through the steps Who reviews, What to review, Methods, Preview, Run and Report. The area has
six AI mascots, one per phase:
reconnaissance, coverage-led hunting, candidate validation, structured output, independent verification and reporting;
like Quality's, each is titled with what it does and shows its status under it. Quality's six mascots never show AI work and the AI mascots never show a
Quality domain. See [the Semantic mascots](semantic-mascots.en.md).
