# Changelog

## Unreleased

### Functional audit and hands-on QA fixes

The standalone gates report the files they actually select, pin Git inputs and handle ignore rules consistently. The Quality launcher keeps scope and image behavior consistent across Windows and Node. Standalone AI review bounds its prompts and retains blockers through synthesis so a scope or provider mistake cannot conceal a finding (01, 02, 03, 04, 19, 21–28).

Validation plans use the chosen target and settings across the CLI and interface, preserve the analyzed revisions for replay, and guard combined runs against drift. Changed-scope Quality decisions compare with the base so old findings remain visible and newly introduced problems can block even in untouched files (05–13, 44, 45, 70, 73, 75, 95, 97–99, 116, 120–122, QA-02, QA-05, QA-07, QA-19, QA-34, QA-41, QA-48–50, QA-53, QA-55).

AI reviews enforce budgets, preserve cancellation and separate observed, declared and missing evidence. The preview, queue and reports explain missing prerequisites, retain valid candidate conclusions and require real reproduction evidence before claiming a fix (15–18, 20, 72, 76, 88–91, 103, 106, 118, 119, 124, 133–136, B-38, QA-04, QA-08–12, QA-14, QA-17, QA-21, QA-23, QA-26, QA-27, QA-30, QA-35, QA-36, QA-42, QA-44–47, QA-51, QA-52, QA-54, QA-56, QA-57).

Quality now reconciles tool exits with reports and requires positive evidence for tests, coverage, mutation, performance, file and build checks. Known failures survive partial reports, and results and agent handoffs surface the evidence that drove the decision (34–37, 57–68, 71, 92–94, 102, 107–114, 117, 145–151, B-22.2, QA-03, QA-13, QA-20, QA-29, QA-31, QA-33, QA-39).

Architecture assigns imports to their owning components, tracks graph and policy coverage separately and keeps the latest evidence available per instance. Missing discovery or ownership stays visible so a partial graph cannot silently approve a required policy (77–87).

History and comparisons preserve finding identity and provenance, distinguish missing evidence from a measured zero and keep archived evidence linked after a workspace moves. Cache reuse verifies origin evidence, and cleanup rechecks protection before crediting bytes removed (14, 38–43, 46–56, 100, 101, 126, 130–132, 137, QA-25, QA-28).

Execution applies the saved time, memory, process and log limits and uses active pinned policy exceptions in governed CI. Service startup and cleanup, dependency preparation and engine diagnostics make resource and environment failures visible before they can be mistaken for clean runs (29–33, 115, 127, B-31d, C-036, QA-18, QA-37, QA-38, QA-40, QA-43).

Setup, tool selection and editing now expose actual readiness, target and version evidence. Workspace discovery and updates resolve the intended members and references, while reviewed configuration writes preserve unrelated values and require a fresh preview after a session expires (69, 74, 96, 104, 105, 123, 125, 128, 129, 138–144, QA-01, QA-06, QA-15, QA-16, QA-22, QA-24, QA-32, Z1-1, Z1-3–Z1-6).

Two limits remain. With a call limit of one, the attached AI review has no call left to repair a malformed answer, so that case still ends invalid and now says why; a higher limit repairs it (QA-56). The fixes for a configuration-only insecure-defaults review and for a deletion-only differential review were completed in the delivery review after a live round with a real model still ended incomplete; they pass the scripted cases and have not been re-run with a real model (134, QA-35).

#### New settings and options

- `tests.<kind>.executed.minimum` and `tests.<kind>.skipped.maximum` (and `skipped.maximumPercent`) in a policy: a test stage with fewer executed or more skipped tests than allowed fails.
- Policy keys that make the gate stricter now take effect: `severity: error|blocking` on `rule:`, `tool:` and `category:` keys, `security.block-from`, and `enabled` on selector keys. Values that would loosen the gate are kept and named in the plan as not applied (`POLICY_RULE_NOT_APPLIED`).
- `execution.budgets` (`totalSeconds`, `memoryMegabytes`, `processes`, `logMegabytes`) bound every container a run starts; a run stopped by a budget is incomplete (`RUN_BUDGET_EXCEEDED`).
- `selection.base` saves the base revision of the default changed target, next to `selection.scope` and `selection.paths`.
- The architecture tools key `graphOnly` lets a run approve on the dependency graph alone when no native policy is meant to be evaluated.
- `jgates config validate --revision <ref>` checks the configuration of a committed revision.
- The standalone Quality gate gains `--scope-only` and `--keep-scope` (`QUALITY_GATE_KEEP_SCOPE`); the standalone AI gate gains `maxFileBytes` (`--max-file-bytes`, `SEMANTIC_GATE_MAX_FILE_BYTES`).

#### Behaviour that changes for existing projects

- A changed-scope Quality run analyses the base revision too and decides on what is new; when the base cannot be analysed (for example a shallow clone without the parent commit), the compared checks are incomplete with `BASE_COMPARISON_UNAVAILABLE` instead of deciding on the whole project.
- A required tool that is missing, or a forced incompatible template, stops the plan before anything runs: exit 3 `PLAN_NOT_APPROVABLE` instead of a run that ended incomplete with exit 2.
- `jgates run` without `--scope` follows the saved target (`selection.scope`, `selection.paths`, `selection.base`); explicit flags still win.
- `quality-gate.ps1` hands its arguments to the Node launcher, so it needs Node and its default scope is `changed`, like the Node launcher; `--scope full` keeps the previous default.
- Saving an AI provider no longer switches on a project whose AI review is off; send `"enable": true` to switch it on.
- In an imported JUnit report, a failed assertion blocks at either `failOn` threshold, as the extension guide says; only execution errors and failures are distinguished by rule.
- A waiver whose `expires` is empty or not a calendar date (`YYYY-MM-DD`) is treated as expired and reported as a problem of the waiver file.
- Comparisons between runs refuse an unfinished or incomplete run as base or head instead of reporting resolutions it cannot prove.
- A known violation in a stage whose evidence is otherwise incomplete (for example a test minimum breached with nothing executed, or an oversized file next to a file that could not be read) fails the run instead of leaving it incomplete.

### Interface audit fixes (`4051358`)

- Cancelling a run requests a graceful stop through `cancel-request.json`.
- Queued work is dropped when its client has left.
- `POST /api/tools/custom/save` requires `revisions` and `supersedes` to preserve the reviewed edits.
- An empty `services.compose` or `services.start` means none, so the form preserves explicit empty selections.
