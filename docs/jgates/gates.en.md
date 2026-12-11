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
  criteria; findings marked as data). It is what the queue screen shows when it ends, in the same words.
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

## Generated regressions

Methods may propose a test that would have caught a finding. Those proposals are never applied by themselves:

```bash
jgates regressions list
```

`jgates regressions show <id>` and `jgates regressions validate <id>` inspect and validate one proposal in a sandbox;
`jgates regressions incorporate <id> --approve` adds it to the checks of the project's Quality gate, and only with `--approve`.

## The AI review area and its mascots

`jgates ui` keeps the AI review in its own area, **Review with AI** in the menu (New review, History, Providers and
keys). A new review goes through the steps Who reviews, What to review, Methods, Preview, Run and Report. The area has
six AI mascots, one per phase:
reconnaissance, coverage-led hunting, candidate validation, structured output, independent verification and reporting;
like Quality's, each is titled with what it does and shows its status under it. Quality's six mascots never show AI work and the AI mascots never show a
Quality domain. See [the Semantic mascots](semantic-mascots.en.md).
