# Changelog

## Unreleased

### Fixed

- The smoke gate of the tools image failed on three cases in every release since 0.4.1 (`scan-links/bad`, `scan-links/clean`, `scan-secrets/bad`), so a release was approved by comparing the failures with a known list. lychee and trufflehog declare the network, a governed run leaves such a tool out unless the policy allows the network, and the policy the smoke writes did not: the links group had no tool left (`REQUIREMENT_UNCOVERED`) and trufflehog never ran. Both work offline on their fixtures (a broken local link; detection without the verification), so the policy of a group with such a tool now allows the network while the container still has none. The whole gate is expected to pass again. Only `scripts/image-gates.mjs` changed: no tool, no image.

## 0.5.3 (2026-12-11)

### Fixed

- An insecure-defaults review ended "incomplete" although its agent did all its work: "no artifact declared 1 file of the scope as read (tests/test_config.py)". JGates decides from file names which files the method must examine, and a name with `config`, `settings` or `defaults` made a test file a configuration file. The agent rightly did not list a test among the configuration files it read, and nothing else in its answer could say "read, and it is not configuration". Tests and fixtures are no longer configuration subjects of the method, whatever their name, and its reconnaissance now lists every file it read (`files_read`), so a file named like configuration that is not is still examined. The module is `insecure-defaults@2`.
- The same trap existed wherever a method is measured against every file it must examine, which is what made this kind of incomplete review come back release after release. Only the security audit had a stage that reads what the others left unread. The general review (`general-review@4`), insecure defaults and the differential review (`differential-review@2`) now share that stage: when files remain that no stage declared as read, a fresh context is given exactly those files, reads them and says in one line what each one holds for the method, or that it holds nothing; what it reports as a problem goes through the method's own challenge. The review is incomplete only when a file still ends unread, and the stage starts no context when nothing is left. Its instructions are customizable like the other stages (`coverage-pass.md`).
- A review whose model reported many minor points ended "incomplete" because the call budget ran out before the last nit was challenged (a real OpenCode run: 16 candidates on a 9-file project, the 16th a nit). Every candidate gets an independent challenge, and the challenges ran in the order the candidates were found. They now run the most severe first (blocking, important, suggestion, nit), and a suggestion or nit the budget leaves unjudged is listed as not validated (`MINOR_NOT_VALIDATED`, with the count on the stage) without making the review incomplete: it never blocks. A blocking or important candidate left unjudged, a stage the budget stopped or a token overrun still leave the review incomplete.
- Post-patch validation was measured against every file of the patch while it examines the changed code its reproducer exercises: a patch that also changed a README ended incomplete. It now declares that focus, and its own report says whether the validation is whole.

### Changed

- `npm run check:agent-clis` also runs the insecure-defaults review, and its project has a configuration reader with a test named after it (`tests/test_config.py`), the case above.

## 0.5.2 (2026-12-11)

### Fixed

- On Windows, every Codex review read no file: five of a queue of 11 methods ended "incomplete" with no file examined, and the general review ended **approved** although its agent had said it read nothing. Codex runs a command without asking a person only inside its sandbox, and on Windows that sandbox is off until a configuration turns it on. The person's own `~/.codex/config.toml` did; the Codex folder JGates uses since 0.5.0 did not, so Codex asked for an approval before every command and the headless session rejected each request (`Rejected("approval request failed")`). The `config.toml` JGates writes now sets `[windows] sandbox = "unelevated"`, the mode that needs no administrator and no setup: reads work, writes and the network are refused (checked with Codex 0.175.0). Nothing changes on other systems, and the login is kept.
- A Codex stage that could run no command, because each one waited for a person's approval, now stops the review there and says why, with the agent's log, instead of going through every stage to end with nothing examined. One command refused while the others ran does not stop the review: the stage keeps its answer and its record notes the command.
- The general review no longer counts a file as examined because the plan named it. Through an agent CLI the host sees no read, and the planning stage credited every file of the copy, so a review whose agent read nothing reported all files examined. A file now counts only when an artifact says it was read: the new `files_read` list of the plan, a reviewed path of an examined dimension, a candidate or the evidence of a verdict. And a review with a dimension left pending is incomplete, as the documentation already said; it used to end approved with the pending dimension only listed as a gap. A dimension the plan finds not applicable to the scope, with its reason, is reported as not applicable and is not work left undone. The module is `general-review@3`.

### Added

- `npm run check:agent-clis` (in `jgates/`): the release check of the agent CLIs. It runs real reviews with the real CLIs and their real logins through the built JGates CLI, on a small project with one planted defect, and fails when a review is not whole or the general review does not report the defect. The last three releases each shipped a Codex review that read nothing while every stand-in test passed; only a real run shows that. It uses a temporary data folder, so the person's workspaces and history are not touched.

## 0.5.1 (2026-12-11)

### Fixed

- A review whose provider is an agent CLI (`claude-code`, `codex-cli`, `opencode`, `antigravity-cli`) that is not installed or not logged in as JGates runs it no longer starts: the login was checked only in the provider step, so a provider already saved in `jgates.yml` skipped it, and a queue of 11 methods ended with 7 reviews "incomplete", each saying "Codex is not logged in for JGates". The Semantic plan now carries one blocker (`SEMANTIC_AGENT_NOT_LOGGED_IN` or `SEMANTIC_AGENT_NOT_INSTALLED`) naming the agent and the exact login command, so the preview, `jgates semantic plan`, `jgates semantic run` and the start of a queue refuse it as a whole; the preview links to the provider step, where **Log in** is. The check reuses a fresh answer of the provider status, otherwise runs the CLI's own status command for at most 5 seconds; an unclear answer does not block, and the review's own check stays.
- The top bar's "Conferir resultados" offered the latest result of the history as soon as `jgates ui` opened, as the primary button of every screen. It now appears only for a validation that finished after this server started (started here or from the command line), until that result is opened; "Acompanhar a execução" still appears while a validation runs.

## 0.5.0 (2026-12-11)

### Reviews without the person's or the project's own agent instructions

With Codex allowed to read through its shell (0.4.2), a review followed the person's global Codex instructions (`~/.codex/AGENTS.md`), which told it to read files outside the review's folder, including a private rules file. Claude Code likewise loaded the person's `CLAUDE.md`. Now Claude Code starts every review in safe mode (`--safe-mode`: no `CLAUDE.md`, skills, plugins, hooks or MCP servers of the person or of the reviewed project; login, model, the tools JGates allows and permissions are unchanged). Codex has no such option, so JGates starts every Codex process with a Codex folder of its own (`CODEX_HOME` = `agent-cli/codex` in the JGates data folder), created by JGates with a `config.toml` that also keeps the reviewed project's `AGENTS.md` out.

#### Behaviour that changes for existing installations

- Codex needs one login for JGates: **Log in** in the AI review settings, or `codex login` with that `CODEX_HOME` (the interface shows the exact command). Until then a Codex review stops before any stage with "Codex is not logged in for JGates". Your own Codex and its login are untouched; the model set in your `~/.codex/config.toml` is still offered first.
- Claude Code 2.1.169 or newer is required (the first version with `--safe-mode`).

### Antigravity CLI as a review agent, in place of Gemini CLI

Google replaced the Gemini CLI with the Antigravity CLI (`agy`). The `gemini-cli` provider is gone and `antigravity-cli` takes its place, as a tool-enabled review agent like Claude Code and Codex: each stage starts the official `agy` as a separate process, without its interface, in a copy of the files in scope, and the agent reads them with its own tool.

- **The terms it rests on.** Google's terms for Antigravity (https://antigravity.google/terms, section 6) and its FAQ (https://antigravity.google/docs/faq) allow running the unmodified CLI in headless mode and calling it as a tool or subagent from another program. They forbid using its credentials (OAuth tokens) outside the official program, modifying or bypassing it, using it as a raw model proxy, and sharing a plan. So JGates only starts the unmodified `agy` with the login the person did in `agy` itself, never reads a token, and lets the agent do the review with its own tools.
- **Read-only without a read-only mode.** `agy` has none, and no sandbox on Windows 10. Each session gets permission rules for that session only: reading is allowed inside the folder of the review; writing, shell commands, URL access and MCP tools are denied; the default mode is set, so nothing is approved automatically. `agy` ends a session at a refused tool call, with exit code 0 and often an empty answer: JGates reports that as an error naming the call and the log, never as a result.
- **The prompt goes on standard input** as one NDJSON message (`--input-format stream-json`). `agy -p` takes the prompt only as an argument, and a review prompt passes the 32 KiB of a Windows command line; a 150 KB prompt was checked on the stream.
- **None of the person's agent setup.** `agy` has no option to skip the rules, skills, hooks, plugins and MCP servers of its home, so every `agy` process JGates starts gets a home folder of its own (`agent-cli/antigravity-home` in the data folder). The login is in the system keyring and stays the person's own. Verified on Windows; the same approach on macOS and Linux is untested.
- **The project's `AGENTS.md` decision.** `agy` always follows `AGENTS.md`, `GEMINI.md` and everything under `.agents/` (and the older `.agent/`) of the folder it starts in, and no switch turns that off. A reviewed project must not instruct its reviewer, so those files of the project root are not put in the copy the agent reads. They are withheld from this agent the way a sensitive file is withheld from every model: the result names each one with the reason, no context is asked for them, and the review can still end complete. Another provider can review them. `agy` also loads such files from the folders above, up to a Git repository root: a data folder inside a repository that has them makes the review stop before the model is called.
- **Models and login state.** The models offered are exactly the ones `agy models` lists for the account; the effort is part of the model name, so there is no effort setting. The login state comes from `agy login --status`, of which only the state and the method are kept.

#### Behaviour that changes for existing installations

- A project whose `jgates.yml` names the provider `gemini-cli` has no valid provider any more. Choose another one; for Google's agent, `antigravity-cli`.
- Antigravity CLI 1.5.28 or newer is required (the first version with `agy login` and `agy login --status`).

### OpenCode as a review agent, without the person's or the project's OpenCode setup

With OpenCode a review could only send one prompt, to an agent with every tool denied. OpenCode is now a tool-enabled review agent like Claude Code, Codex and Antigravity CLI: each stage starts `opencode run` as a separate process on a private server (`--standalone`), in a copy of the files in scope, and the agent reads them with OpenCode's own tools. OpenCode's documentation does not cover `run`, so everything below was verified by running OpenCode 2.3.0 on Windows.

- **Read-only by the CLI's own permission rules.** The session runs as an agent defined for that process only (`OPENCODE_CONFIG_CONTENT`, in OpenCode 2's form: `agents` and an ordered `permissions` list). An OpenCode agent starts allowed to do everything, so the rules deny everything and give back `read`, `glob` and `grep`; a denied tool is not offered to the model at all. OpenCode 2 reads outside the folder it starts in without asking, so `external_directory` is denied, and so is `read` through `..`. No rule asks, and `--auto` is never used.
- **A refused call does not end the session.** OpenCode answers the call with "Permission denied", the model goes on, and the process ends with exit code 0 and a complete answer. JGates does not use the answer of a session that tried what a review may not do: the stage is an error that names the call and the log. A session that ends without a final answer, or with OpenCode's own error, is an error too.
- **None of the person's OpenCode setup.** OpenCode has no switch for its global configuration folder (instructions, `opencode.json` with plugins and MCP servers, agents, commands, skills). Every OpenCode process JGates starts (a review, the login state, the model list) gets a configuration folder of JGates that holds nothing (`OPENCODE_CONFIG_DIR` = `agent-cli/opencode-config` in the data folder), `OPENCODE_DISABLE_CLAUDE_CODE=1`, and of the person's environment only the variables every JGates process gets and the ones that say where OpenCode keeps its data. So none of the person's `OPENCODE_*` variables reaches it, nor `PWD` (which OpenCode takes as its working folder, instead of the folder it was started in), nor a Git variable. The login stays the one the person did in OpenCode itself: it is in OpenCode's data folder, which JGates never reads.
- **The project's instruction files stay reviewable, with one exception.** `OPENCODE_DISABLE_PROJECT_CONFIG=1` keeps the project's `AGENTS.md`, `opencode.json`, `.opencode/`, `.agents/` and `.claude/` from being loaded, so they are staged as ordinary files to review. No switch stops OpenCode's read tool from attaching the `AGENTS.md` of a subfolder, as instructions, to the answer of every read in that subfolder. Those files are not staged: they are withheld from this agent, named in the result with that reason, and the review can still end complete.
- **Two refusals instead of a leak.** A configuration in the machine-wide OpenCode folder (`%ProgramData%\opencode`, `/Library/Application Support/opencode`, `/etc/opencode`) is loaded whatever the variables say. And the Git repository around the folder OpenCode starts in is its project, which `glob` and `grep` read whole whatever the rules say about reading. In both cases the review stops before the model is called and says why (the data folder is normally outside every repository).
- **Models, variant and login.** The provider status asks OpenCode with the same environment, so the models offered are the ones a review can use. The variant chosen for the model reaches the review (`provider/model#variant`). The login state now reads OpenCode 2's "No authenticated integrations" as not logged in.
- **Never the person's background service.** `opencode auth list`, which the provider status ran, asks OpenCode's background service: it started that service with the person's whole setup when it was not running, and the service then kept the folder it was asked from in use, so the staged copy of a review could not be removed and a finished review ended as an error. Every OpenCode command JGates runs now uses a private server (`--standalone`), the login check included.
- **Usage.** `--format json` reports the tokens of each model answer; JGates adds them up (cache reads and writes as input, reasoning as output), so the usage of an OpenCode review is reported, not estimated.
- **Started without a shell.** The npm shim of OpenCode 2 starts a native program, not a script. JGates resolves the shim to that program, because a `.cmd` cannot be started without a shell and a review never uses one.

#### Behaviour that changes for existing installations

- OpenCode 2.3.0 or newer is required: `npm install -g @opencode/cli` (the `opencode-ai` package is OpenCode 1, which is no longer accepted).
- A provider you defined only in your own `opencode.json`, or one OpenCode reaches only through an environment variable (an API key, AWS credentials), is not offered and cannot be used in a review. Log in to it with `opencode auth login`. The model named in your own `opencode.json` is no longer preselected.
- OpenCode stores each stage of a review as an archived session named "Semantic gate review", in its own data folder.

### General review: the full review criteria, and reviewing the change in an incremental scope

The general review now carries every criterion the prompt-only review's rubric had, so the tool-enabled review is the one place where they live: each of the six dimensions lists all the things that must hold (state consistency, error responses that reveal internals, confused-deputy behavior, unjustified dependencies, refactors that only move complexity, circular ownership, pagination, blocking work in hot paths, idempotency, needless re-rendering, tests that lower confidence, and the rest); the agent is told what belongs to the deterministic checks and is not its to report; generated code gets its own list of things to distrust; and severity has a scale that says what is blocking, important, a suggestion or a nit, where the model used to decide it without one. Every problem cites file and line and names the smallest fix. The module is version 2.

In an incremental scope the general review was given the changed files and read them whole, so it could report old problems in lines the change never touched, and it did not know what the change removed. It now also receives the change itself, computed by the host against the base as the differential review computes it (added line ranges, removed lines with their text, the functions touched, their callers and related tests), and is told to review the change and what it affects. Full and selected scopes are unchanged.

### Customizing what the AI checks

Until now nobody outside JGates could change what a review method tells the model: the objective, the instructions of each stage and the criteria were fixed in the code. A team with rules of its own (money in cents, a house architecture, what counts as blocking) had no way to make the review check them. Now a project can replace any of that text and add criteria of its own, for every method and every stage, with Markdown files under `.jgates/ai-review/`:

- `extra.md` is added to every stage of every method, and `<method>/extra.md` to every stage of one method. This is the file for a team's own criteria.
- `<method>/<stage>.md` replaces the instructions of a stage and `<method>/<stage>.append.md` is added after them; `<method>/objective.md` replaces the objective; `<method>/criteria.md` replaces the criteria.
- Added text reaches the model under a fixed line that says it is the project's own additional instructions.
- `jgates semantic prompts` lists every method and its parts with their state (default or customized) and the file that decides each; `--export <dir>` writes the default text of every part in that same layout, with a `README.md`, so a copied file reproduces the default exactly. It never overwrites a file without `--force`.

**Criteria as one block.** The general review's criteria (the six dimensions, what belongs to the deterministic checks, the scrutiny of generated code, the severity scale, how to report) are one block of the method, given to the planning and the hunting stages after their instructions, so a project replaces them in one file. Before, the dimensions travelled in the brief of those two stages. The stage instructions describe only the stage's procedure, and the brief keeps only what the host computes. The six dimension ids stay fixed, because the answers are validated against them: a custom `criteria.md` must still name each one.

**What stays out of reach, and why.** The boundary paragraph, the shape of the answer of each stage, the note on how each provider reads files and the brief are not editable: the host's safety and its validation depend on them.

**Never a silent no-op.** A folder that is no method's, a file name that matches no stage (the message names the valid ones), an empty file, a file that is not UTF-8 text or is above 64 KiB, a path that leaves the folder through a link and a general-review `criteria.md` without a dimension id each block the plan with a code (`SEMANTIC_INSTRUCTIONS_...`) and the name of the file; the run checks again before anything is sent. A review never runs with instructions the person believes are customized and are not.

**What a run records.** The plan shows the customized parts per method. The outcome and `evidence/investigation.json` list them with the file and the SHA-256 of the text, never the text. The methods adapted from Cloudflare and Trail of Bits say `customized: true` in their provenance, and the security audit's own report and metadata say it too, instead of claiming the upstream text unchanged. The instructions in effect are part of what identifies a run, so a stopped review is not resumed after an instruction file changed.

**Governed use.** The files are read from the folder the review's configuration is read from: with a CI policy folder apart from the project, only the policy's files apply and the project's own are ignored.

**In the local interface.** Writing those files by hand asked a person to know the folder, the method IDs and the stage names. The screen **Review with AI > Instructions** lists every method with its parts in the order a review uses them, shows the default text of each and saves or removes the project's text: replace or add for a stage, add for the extra instructions of a method or of all methods, restore the default after a confirmation. A text the validation refuses is not saved and says why beside the part; a file with a problem is named at the top of the screen and in the preview of a new review, which also says which methods have customized instructions. A save never overwrites a file that changed on disk since the screen read it. The governed mode makes the screen read-only.

#### Behaviour that changes for existing installations

- A general review that stopped before this version is not resumed by it: its instructions changed (the fuller criteria, sent as one block to the planning and the hunting stages; module version 2). Start a new review.
- A project that already has a folder `.jgates/ai-review/` for something else gets a blocked plan until the folder holds only instruction files.

### One AI review path: the prompt-only review, its settings and the `semantic-gate` command are gone

JGates had two ways a model reviewed code. One is the staged review of **Review with AI** and `jgates semantic run`: the model reads the files itself with read-only tools, stage by stage, and JGates checks what it read and validates each answer. The other was older: JGates packed the changed files into one prompt and took back approve or reject with a score from 0 to 100. That second review had settings, prompt files, a command (`semantic-gate`) and providers of its own, and it was also what the general review silently became when the chosen provider could not use tools, so one method gave two different kinds of answer. Everything that uses a model now goes through the staged review only. The criteria of the old review's rubric are now the criteria of the general review (see "General review" above).

- `jgates run --semantic` and the advisory `semantic` block it attached to a Quality result are gone. A Quality run never calls a model.
- The prompt-only review and the fallback of the general review to it are gone. Every provider JGates still offers runs the staged review with tools.
- The settings that only that review read are gone, with the old prompt customization (`extensions.semantic-gate.prompts`, the packaged system prompt and rubric) and the minimum score field of the AI review card. What a method tells the model is customized under `.jgates/ai-review/` (see "Customizing what the AI checks" above).
- The `semantic-gate` command is gone, with its `.semantic-gate.json`, its `.semantic-gate.ignore`, its reports, its interactive setup and the `use-jgates-semantic` skill. The `semantic-gate` package stays as the provider library JGates loads: tool-enabled model turns, the invocations of the agent commands, model listings and the reading of the key store.
- The providers `gemini` (the API with a key), `ollama` and `command` are gone: none of them could run a review with tools.
- The external PII tools (`.jgates/pii.yml`) lose their `context` mode, in which they masked the prompt of the old review. They keep serving `jgates pii check` and `jgates pii fix`.

A result written by an earlier version that carries a `semantic` block still opens in the history and in the interface.

#### Behaviour that changes for existing installations

- `jgates run --semantic` is refused as an unknown option. Start a review with `jgates semantic run` or in **Review with AI**; `jgates run --gates quality,semantic` still runs the two gates in sequence.
- These keys of `extensions.semantic-gate` in `jgates.yml` are no longer known: `threshold`, `prompts`, `scope`, `paths`, `objective`, `maxContextChars`, `commandArgs`, `commandPromptMode` and `commandOutput`. A block that still has one of them is invalid ("is not a known option") and no review starts until the key is removed. `command` stays: it names the executable of an agent command. The scope of a review is chosen when it starts (`--scope`).
- `provider: gemini`, `provider: ollama` and `provider: command` are refused as unknown providers, and a preference saved for `gemini` or `ollama` in the user's `config.json` is listed as a problem (`UNKNOWN_PROVIDER`). `GEMINI_API_KEY` is no longer a key name JGates knows: a stored value stays in the key store as a name of your own, and `jgates secrets test` does not test it. Gemini models are reached with `antigravity-cli`, with `openrouter` or with a gateway. A local Ollama server is reached through its OpenAI-compatible address, with a connection (`jgates providers add <name> --base-url http://localhost:11434/v1`) and a model that supports tool calling. `ollama` and `command` are free to be connection names.
- The external tools named in `extensions.semantic-gate.masking.tools` were applied only by the removed review. A project that lists them gets `MASKING_TOOLS_UNSUPPORTED` from every review, as it already did from the staged ones.
- The `semantic-gate` command no longer exists (`npx semantic-gate`, `semantic-gate run`, `status`, `auth`, `models`, `prompts`, `config`, `setup`), and the package ships no README, templates, examples or result schema. Keys are stored with `jgates secrets` and providers are configured with `jgates providers`.
- `GET /api/semantic` no longer returns `scope` and `requestFlag`, its `limits` has no `maxContextChars`, and its form has no `scope`, `paths`, `threshold` and `maxContextChars` fields. `jgates run --dry-run --json` has no `advisoryReview`. The `settings` of a Semantic plan have no `scope` and its `limits` no `maxContextChars`, so the plan hash of an unchanged project differs from the one an earlier version computed.

### Interface

- **A shortcut to the run and the result in the top bar.** While a validation runs, "Acompanhar a execução" leads to it from any screen, also when it was started from the command line or before the server restarted (the shell now reports the stored run). After it ends, "Conferir resultados" leads to the last result until it is opened; whether it was opened is remembered per browser. It is the primary button of the screen, except where the screen's own primary action already goes to the same result (the next step of Início): there it is a secondary button, so a screen keeps one primary action.
- **The menu and the page scroll together on desktop.** The menu no longer has a scrollbar of its own: a tall menu makes the page scroll, its last links stay next to the others on long pages, and opening another screen starts at its top with the focus on its content. On narrow screens the drawer scrolls when it is open.
- **Checkboxes and radio buttons** have a 16 px indicator inside a 24 px click target, in the theme's colors, and keep the platform's indicator in forced-colors mode.
- **A gear for Regras e configuração, the sliders for Preferências, and service marks beside provider names.** The menu item, the page headers of Regras e configuração, of its guided form and of the AI review settings, the guided form's card and the links that open them show a proper gear (the old sun-like `settings` icon is redrawn as one, so every "Configurar" button shows it too); Preferências takes the sliders. Provider cards (Quem revisa, Provedores e chaves) and the provider line of reviews, history, Início and the AI settings show each service's own mark, so the person sees at a glance which service will run: the OpenAI mark (Codex CLI, OpenAI API), the OpenRouter glyph, the Claude spark (Claude Code, Claude API), the Google Antigravity arch (Antigravity CLI) and the OpenCode logo (OpenCode CLI, OpenCode Zen API), unaltered and in the vendors' light and dark variants; openai-compatible connections show a neutral icon. The marks only identify the service and imply no affiliation (sources in THIRD_PARTY_NOTICES.md).
- **Distinct export icons:** braces for JSON and an M with a down arrow for Markdown, in the AI review report and the validation result.
- The validation count of the menu and the history now read the stored runs the same way (`GET /api/shell` counts the runs of the workspace from their stored heads).

## 0.4.2 (2026-12-10)

### Security audit coverage pass with Codex CLI

The coverage pass of the security audit could end without reading anything on Codex CLI: its instructions asked for the host tool `read_file`, which only the provider tool loop registers, and the agent-CLI note said "run nothing", while Codex reads only through its shell. Codex answered, with exit code 0 and a valid artifact, that it had read none of the listed files, and the audit stayed incomplete. The pass's shared instructions now say what to read, not with which tool; each backend says how: the provider tool loop names `read_file`, `list_files` and `search_files`; Claude Code is told to use Read, Grep and Glob and has no shell; Codex may run commands whose only purpose is to read or list the files of its staged folder, and is still forbidden to run, build or test the project's code, install dependencies, change files or access the network. Both CLIs are told that host tools named in other stages' instructions are not registered in their session. The read-only sandbox, the staged scope, masking and artifact validation are unchanged, and a file no artifact declares as read still leaves the audit incomplete.

## 0.4.1 (2026-12-09)

### CodeQL database creation on Docker Desktop

CodeQL now creates and analyzes its temporary database in a Docker volume dedicated to the check. This avoids the Windows bind-mount I/O error that could stop database creation during TRAP import. JGates removes the database volume when the check ends and keeps the logs and SARIF report in the validation history.

### Tools image security updates

The bundled tools image updates the Debian packages and transitive Node dependencies flagged as critical by the release scan, including the dependencies shipped with Salesforce CLI.

## 0.4.0 (2026-12-02)

### Agent configuration and environment files

Two blocking checks were added, on in the base template and in every profile: `agent-config` (new capability Agent configuration, category security) and `env-files` (capability Secrets). The files that set what coding agents may do in a project (MCP server lists, agent settings, hooks, skills, commands and instruction files) and the project's env files were the one surface no check looked at, so a change that added an MCP server with a plaintext token, a hook that pipes `curl` into a shell, or a `NEXT_PUBLIC_` secret passed every check. `agent-config` finds permission bypasses, pre-approved shells, MCP servers that auto-start, are unpinned, use plain HTTP or hold plaintext secrets, remote scripts piped to a shell, instructions that read credential files, invisible Unicode and prompt-injection text; `env-files` finds secrets behind public build prefixes, real values in example env files, committed env files and an ignore file that does not cover them. Both read only the project, in the JGates process, within size, line, nesting and time limits; a file they cannot read leaves the check incomplete, and no secret value leaves them. Their rules are derived from safe-anything v1.2.0 (MIT).

#### Behaviour that changes for existing projects

- A project with one of these problems now fails: high and medium findings block. Prompt-injection findings appear under To review and block only when a policy raises them (`rule:agent-config/agent-config.prompt-injection` with `severity: error`).
- To turn off a rule, switch it off in the profile editor or add `rule:agent-config/<rule>: { enabled: false }` (or `rule:env-files/<rule>`) to the profile's `checks` in `.jgates/profiles.yml`; `tool:agent-config` and `tool:env-files` turn off a whole check. To accept one occurrence, waive the finding (**Waive**, or `jgates waivers add`) with a reason and an end date.
- New tool settings: `instructionFiles` (extra instruction files for `agent-config`) and `publicPrefixes` (extra public build prefixes for `env-files`), in the tool page form.
- Build output is not read: both checks skip the folders file-size skips plus `.nuxt`, `.svelte-kit`, `.output` and `coverage` (`agent-config` still reads such folders inside agent trees, for example `.claude/skills/build/`), and `env-files` skips minified bundles (`*.min.js`), so a generated file past the line limit does not leave the check incomplete.
- In a policy, the rule part of a `rule:` key is the finding's full rule id (`agent-config.prompt-injection`); `security.block-from` does not reach these checks, whose categories are `agent-config` and `secrets`.

#### Also in this change

- The tool page of both checks shows their rules, severities, what they read and the origin of the rules (new read-only route `GET /api/tool-rules/:adapter`).
- New runtime dependency `smol-toml` 1.9.1 (BSD-3-Clause) to read Codex's TOML in-process; development dependency `lagune` 0.21.0 proves every regular expression of these checks safe in the test suite.
- A few rule forms come from safe-anything's later commit `e62c6a7` (Arabic injection phrases, PowerShell downloaders, the wider hidden-Unicode class, wrapped commands and Python pinning in `mcp-unpinned`), credited in `THIRD_PARTY_NOTICES.md`.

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
