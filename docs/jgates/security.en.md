# JGates: security

JGates reads and runs tools over code that may not be trusted, and it has a local interface. This page says what it protects, how, and what it does **not** promise. The limits that still exist are in [limitations](limitations.en.md).

## Untrusted repository

- Discovering and editing the configuration **does not run code** from the project. Reading an `eslint.config.js` is only parsing text.
- Before any execution the plan shows which steps run project code (tests, ESLint, Vitest, pytest). Such a step never comes from the cache.
- Every check runs in a container of the JGates tools image, never on your machine, and a step that would run outside the container is refused (`HOST_EXECUTION_REFUSED`). The project is copied into a volume of its own and is never written; the only folder of your machine that a step sees is the output folder of the run, mounted at `/output`.
- A step container has a read-only root file system and a small `/tmp`, `--cap-drop ALL`, `no-new-privileges`, a limit of processes, memory (4 GB by default) and CPUs (2), the network off unless the plan item declares it, an unprivileged user (`10001:10001`, or your own user and group on Linux) and only the environment variables it declares. JGates refuses `--privileged` and `docker.sock`.
- A container is not a perfect sandbox: it shares the kernel of your engine. Strong isolation against the code author exists only in the external policy and in [governed mode](#governed-mode).
- The tools image is pinned by digest in the release record and the engine never pulls during a run (`--pull never`); an image of another version is refused (`IMAGE_VERSION_MISMATCH`).

## Git on your repository

A repository can name programs that git starts by itself, also during commands that only read: a file monitor (`core.fsmonitor`), an external diff, text conversions and diff drivers, content filters (clean, smudge, process), merge drivers, hooks, a transport (`core.sshCommand`, an upload pack, the lazy fetch of a partial clone) and a pager. JGates starts git on your repository only through one guarded helper, which keeps all of them from running:

- Every call carries, in git's environment configuration and never in the repository, overrides that win over the repository's: file monitor off, hooks path set to the null device, no external diff, no transport allowed (`protocol.allow=never`), no pager. It also sets no pager, no terminal prompt, no optional locks, no lazy fetch (`GIT_NO_LAZY_FETCH=1`) and no allowed protocol, and removes inherited variables that would start a program or hide the configuration (`GIT_CONFIG`, every `GIT_CONFIG_*` except the three below, `GIT_EXTERNAL_DIFF`, `GIT_SSH`, `GIT_SSH_COMMAND`, `GIT_ASKPASS`, `GIT_ATTR_SOURCE`).
- `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM` and `GIT_CONFIG_NOSYSTEM` are kept: they only choose which file git reads as your own or the system's configuration, so a `safe.directory` you or your CI keep in such a file still applies. The helper reads its list with the same variables, so every driver that file names is overridden like the repository's.
- `diff`, `show` and `log` always run with `--no-ext-diff --no-textconv --no-color`.
- `status`, `diff`, `diff-files` and `diff-index` always run with `--ignore-submodules=dirty`: git would otherwise start another git inside each submodule to see whether its work tree changed, and that git reads the submodule's own settings, whose drivers the helper never read. A submodule whose recorded commit changed is still reported; changes inside a submodule's work tree are not.
- Before each command, the helper reads the repository's settings (`git config --list`, includes and the configuration of a linked worktree included) and overrides every content filter, diff driver and merge driver it names with an empty command, which git does not run. The list is read again when a configuration file git reported changes size or time. When that read fails or is cut, the command is refused (`GIT_GUARD_UNREADABLE`); it never runs with an empty list.
- A repository whose `core.worktree` names another directory is refused (`GIT_FOREIGN_WORKTREE`), with the setting in the reason.
- There is no setting that turns the guard off, and code of JGates cannot set a guarded key with its own `-c` (`GIT_GUARD_OVERRIDE`).
- A git older than 2.45 lacks what the guard relies on (configuration through the environment, the switch that stops a lazy fetch) and is refused (`GIT_TOO_OLD`).
- Content filters are off, so a snapshot of a commit holds a Git LFS pointer where the file is kept by LFS.
- A refused repository (`GIT_FOREIGN_WORKTREE`, `GIT_TOO_OLD`, `GIT_GUARD_UNREADABLE`) is a blocker with its reason and the next step, in your language: on the panel's start screen, in a Quality plan that compares revisions, in the scope of an AI review, and in the approval line of a run, which then applies to the folder contents, not to a commit. The legacy Quality gate stops with the same code and text (exit code 3).

What the guard covers is a repository received with hostile settings already in it. It does not cover a process that rewrites those settings while JGates runs: such a process already has your rights. Nor does it cover programs a tool runs inside a JGates container on the synchronized copy of the project: those are bounded by the container, not by this guard.

Every place JGates starts git, and how:

| Where | Command | Reads or writes | Route |
|---|---|---|---|
| Workspace facts, branch and commit pickers, snapshots, scopes, review file views, regressions fixture, differential review, sync of the source volume | `rev-parse`, `symbolic-ref`, `status`, `ls-files`, `ls-tree`, `cat-file`, `check-ignore`, `rev-list`, `diff`, `log`, `read-tree`, `checkout-index` | reads (a snapshot writes only its private index in the data folder) | the guarded helper |
| `jgates hooks install` / `uninstall` | `rev-parse`; your `core.hooksPath` read without the guard's own value | reads | the guarded helper |
| `jgates update`, on a clone of JGates | `rev-parse HEAD`, `status` on the JGates folder | reads | the guarded helper |
| `jgates pii fix --staged` and its `--undo` | `check-attr filter`, then `add` of the files it changed | writes the index | the guarded helper |
| `jgates update` | `ls-remote` of the JGates repository | reads the network | named exception: started in the JGates data folder, never in your repository, with every inherited `GIT_*` variable removed and no terminal prompt |
| Prerequisites screen, at your request | `config --global --add safe.directory <folder>` | writes your own git configuration | named exception: it changes only what you asked for |

A test reads the source and fails when a git process is started anywhere else.

`pii fix --staged`, on apply and on undo, does not stage a file whose attributes name a content filter (`filter=...` in `.gitattributes`): staging it with the filters off would store other bytes than the file holds, and with them on would run the repository's program. The fix lists each such file and ends with exit code 1, because the earlier bytes are still in the index: `pii check --staged` keeps failing until you check the file and stage it yourself.

The review file views and the regressions fixture read your workspace through one safe read that never follows a link and never leaves the workspace. A symbolic link, a Windows junction or another reparse point is never read, whether it points inside or outside the workspace: a view lists it with its target text, and a commit lists a link (mode `120000`) and a submodule (mode `160000`) the same way, without reading either. The fixture never copies a link. When Git is missing, refuses or fails in a repository, the fixture is refused with the reason; it no longer walks the whole folder, which would copy ignored files into a test's tree. A path that changes between the check and the read is outside what this covers.

## Shared caches and install scripts

- **Install scripts run, in the container.** To run tests and builds JGates installs the project's dependencies into a volume, and the install scripts of the packages (npm `postinstall`, Python build backends) run in that step, with the network on, isolated from your machine and your project. The review shows this effect, and the supply-chain capability still reports install scripts as findings.
- **The caches are shared.** The package caches (`jgates-cache`) and the language versions (`jgates-toolchains`) are shared by every project on the machine, so a package fetched for one project can be reused by another. Integrity comes from the lockfiles. After validating a repository you do not trust, `jgates clean --caches` removes the caches (see [storage and cleanup](storage.en.md)).
- **Registry tokens.** A token for a private registry reaches only the install container, through its standard input, and is masked in logs, but the install scripts of that component run in the same container and can read it. Use a token with read-only scope.
- **Governed mode** installs with frozen lockfiles only.

## Project services

The compose services of the project run with your engine like any compose stack, and JGates adds no privilege. The review lists the settings that reach your machine (bind mounts, `privileged`, host network or PID, devices, `cap_add`) before the first run, project folders are mounted read-only unless you opt in with `writableBinds`, and governed mode refuses all of that unless the policy allows it. See [services](services.en.md).

## Local server and interface

`jgates ui` starts a server on loopback only (`127.0.0.1`). On every request it validates:

- the `Host` header (421 if unexpected), the origin and `Sec-Fetch-Site` (403);
- the session, through an `HttpOnly`, `SameSite=Strict` cookie, obtained with a single-use link inside a launcher file (`0600`); the secret is never printed to the terminal;
- the anti-CSRF token in the `X-JGates-CSRF` header on every mutation (403);
- the type, the size and the JSON schema of the body (415, 413, 400).

The content policy (`script-src 'self'`, `style-src 'self'`) forbids inline script and style. The interface never renders HTML coming from a report or a log: the content is escaped.

The interface does not receive free paths. Each editable file has a binding id, resolved on the server to a canonical path; a binding outside the workspace, a symlink that escapes it and an undeclared external root are refused, and saving checks the revision (409 `REVISION_CONFLICT` if the file changed).

## Secrets and personal data

- Secrets never enter the configuration. The semantic gate receives only the **name** of the environment variable (`apiKeyEnv`); the value comes from the environment or from the [user key store](#the-user-key-store).
- Secret and PII findings do not carry the raw value: it is masked in the adapter, in `result.json`, in SARIF and in the agent context.
- What an AI review reads is masked before it leaves the machine: secrets and secret files always; the PII entities and the patterns as the project configures them (`extensions.semantic-gate.masking`). See [the semantic gate](semantic-gate.en.md#what-the-provider-receives).
- **Personal data** configures detection in `.jgates/pii.yml` for `jgates pii check`, `jgates pii fix` and the hook. Configure the masking of model inputs in `extensions.semantic-gate.masking`. The external tools defined in `.jgates/pii.yml` serve `jgates pii check` and `jgates pii fix`; an AI review cannot use them.
- The [data folder](data-folder.en.md) is permissioned for the current user only (`0700` folders, `0600` files on POSIX systems). There is no debug copy with secrets.
- The configuration is read with limits: 1 MiB, 64 levels, 50 aliases, YAML without executable tags and without command interpolation.

## The user key store

API keys stored through the **Review with AI > Providers and keys** screen of `jgates ui` or with `jgates secrets set` live in a single file of the user, **outside every project** and outside the [data folder](data-folder.en.md): `secrets.json` in the semantic-gate configuration folder (`SEMANTIC_GATE_HOME`, else `%APPDATA%\semantic-gate` on Windows, else `$XDG_CONFIG_HOME/semantic-gate`, by default `~/.config/semantic-gate`). The folder is `0700` and the file `0600` on POSIX systems; the write is atomic (a temporary file renamed over it).

- None of these keys goes to the project, to results, logs, cache, drafts, history or undo.
- The environment variable wins over the store, and the listing says where each value comes from. `jgates ci` never reads nor writes the store: in CI only the environment counts.
- The value enters only the environment of the process that declares the name (the provider through `apiKeyEnv` or the default name; a PII tool through `passEnv`).
- No output returns the value, not even part of it: listings show name, state, source and date.
- On the screen, the value is typed in a password field without autocomplete that is emptied after saving, and it stays neither in the page nor in the browser storage; a stored key shows as `********` with its date. The local server does not log the body of these requests and no answer repeats the value. A write needs the session, the origin and the CSRF token like the other routes, and it is refused in the governed mode (`JGATES_POLICY_DIR`) and while the CI policy is edited (`jgates ui --policy <folder>`).
- A `0600` file **is not** an operating system keychain: any program running as your user can read it, and it goes along in a backup of your home folder. On a shared machine or one without disk encryption, prefer the environment variable fed by a secrets manager. Keychain, Credential Manager and libsecret support is in the backlog.

## Personal data in the project files

So that personal data (CPF, CNPJ, card, phone, or what a tool of yours recognizes) does not reach git, JGates checks and fixes the project files, always through an explicit command. `jgates run` still does not touch the project.

```bash
jgates pii check
jgates pii check --staged
jgates pii fix --dry-run --diff <path>
jgates pii fix --yes <path>
jgates pii fix --undo <fixId>
```

- **Scope.** Without an option, what goes into the next commit: the changed files and the untracked ones. `--staged` covers only what is in the index, `--changed` only the changed tracked files, `--all` the whole project (except what Git ignores), and paths cover the files named (a folder covers what is in it). Binary files and files larger than 8 MiB are left out, and listed.
- **`jgates pii check`** detects with the built-in detector (the entities turned on in `pii.yml`) and with the tools of `fix.tools` in `check` mode, on a temporary copy, changing nothing. It exits 0 without findings, 1 with findings and 2 when a detector did not complete, with the files and the count by label. The value found never appears in the output, in the JSON (`--json`) or in a log. With `--staged`, it reads the content of the index, which is what goes into the commit.
- **`jgates pii fix`** corrects only through a tool named in `fix.tools`: the built-in detector only detects. Without a configured tool, the command says so, exits with 3 and changes nothing. With a tool:
  1. it copies the files of the scope to a temporary folder inside the [data folder](data-folder.en.md) and runs the tools there, in order, in `fix` mode, with the [protocol of the external PII tools](semantic-gate.en.md#external-pii-tools);
  2. it shows the files that would change and the count by label; `--diff` shows the diff on the terminal (never written to a log or a result) and `--dry-run` stops there;
  3. it asks (or takes `--yes`) and applies file by file, by atomic write, only if the project file still has the bytes of the copy; a file that changed in the meantime is skipped and listed;
  4. it keeps the originals for `jgates pii fix --undo [<fixId>]`, which restores them byte for byte (a file changed after the fix is not overwritten).
- **Nothing is applied** if a tool fails, times out, prints no status, prints an invalid or inconsistent status, touches a file outside the list, creates, removes or replaces a file with a link, or changes a project file outside the copy while it runs. The command exits with 2 and says why.
- **Exit codes of `pii fix`.** 0 when everything was applied or there was nothing to fix; 1 when something is left (a preview with `--dry-run`, a change not confirmed, a file skipped or refused); 2 when a tool failed and nothing was applied; 3 for usage or configuration (including no `fix.tools`). Without `--yes` and without a terminal (a script, an agent) nothing is applied: the command shows the summary and exits 1.
- **`--staged`** refuses, and lists, a file with part of its changes outside the index: the part in the index cannot be fixed alone without risk. The fixed files go back to the index (`git add` of those only), and the `--undo` of that fix puts the previous content back in the index.
- **The originals hold the personal data.** They stay in `workspaces/<id>/pii-fix/<fixId>/`, readable by the user only, for 7 days (`fix.backupRetentionDays`); after that `jgates gc --yes` deletes them, and so does the next `jgates pii fix` of the same project.
- **The git history is not cleaned.** Fixing the file does not remove from the history a value that was already committed: it stays in the earlier commits and in every clone. To rewrite the history, use [`git filter-repo`](https://github.com/newren/git-filter-repo) and treat the data as exposed.

```yaml
# .jgates/pii.yml
schemaVersion: 1
tools:
  corp-dlp:
    command: node
    args: ["{configDir}/tools/corp-dlp-adapter.mjs"]
    timeoutSeconds: 60
fix:
  tools: [corp-dlp]        # in order; empty: pii fix changes nothing
  includes: ["**"]
  excludes: ["vendor/**"]  # apply to pii check and pii fix
  backupRetentionDays: 7
```

## Git hook before the commit

Optional: a `pre-commit` hook (`<hook>` is `pre-commit`) that stops (or fixes) a commit that carries personal data in the staged files. It is off until you install it.

```bash
jgates hooks install <hook>
jgates hooks uninstall <hook>
```

- **`hook.mode`** in `.jgates/pii.yml` decides what the hook does, read when you run `install`: `block` (the default) runs `jgates pii check --staged` and stops the commit with the list and the hint `jgates pii fix --staged`; `fix` runs `jgates pii fix --staged --yes`, puts the fixed files back in the index and lets the commit go on; `off` writes no hook. In `fix` mode without a correction tool (`fix.tools`), the hook says so and falls back to the `block` behavior: personal data never goes through silently.
- **It never replaces yours.** With a `pre-commit` hook that jgates did not write, or with `core.hooksPath` set, `install` changes nothing and shows the line to add to your own hook.
- **The mark.** The hook has the line `# jgates-hook: pre-commit`; `uninstall` removes only a hook with that mark.
- **Which jgates runs.** The hook holds the absolute path of the node and of the CLI file that ran `install` (no `PATH` lookup), so it runs the same jgates that installed it. If that file is gone, the hook blocks the commit and tells you to run `install` again or `uninstall`. Move or update jgates, then run `install` again.
- **Windows.** The hook is a `sh` script, which Git for Windows runs in Git Bash; the paths are written with forward slashes.
- `git commit --no-verify` skips the hook, as with any Git hook.

## Agent configuration and environment files

Coding agents act on what the project tells them: which MCP servers start, which commands run without asking, which hooks fire, which skills and instructions they read. The project's env files feed its builds. Two checks of JGates read these files: `agent-config` (capability **Agent configuration**, category security) and `env-files` (capability **Secrets**). Both are in the base template and on in every profile, run inside the JGates process (no container, no network, no project code) and only read.

**What is read.** Only the project, never your own agent configuration in your home folder. The walk skips version control folders, `node_modules`, `vendor`, `dist`, `build`, `target`, `obj`, virtual environments, tool caches, framework build output (`.next`, `.nuxt`, `.svelte-kit`, `.output`, `coverage`), `.jgates` and the project's `workspace.exclude` (agent-config still enters such a folder inside an agent tree, for example `.claude/skills/build/`; env-files also skips minified bundles such as `*.min.js`), enters the other dot folders and does not follow symbolic links.

- `agent-config`: MCP server lists (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, `.gemini/settings.json`, `opencode.json` and the like), Claude Code settings (`.claude/settings*.json`), Codex (`.codex/config.toml`) and Zed (`.zed/settings.json`) settings, skills (`SKILL.md`, `.claude/skills/`, `.agents/skills/`), and instruction files, commands and hooks (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursorrules`, `.github/instructions/`, `.claude/commands/`, `.claude/hooks/`, `.cursor/rules/`, `.kiro/steering/` and the like) of Claude Code, Codex, Cursor, VS Code and GitHub, Gemini CLI, OpenCode, Windsurf, Cline, Roo Code, Kiro and Zed. The `instructionFiles` setting adds path patterns of your own instruction files.
- `env-files`: env files (`.env`, `.env.*`, `*.env`, `.envrc`), their templates (`.env.example`, `.sample`, `.template`, `.dist`), the root `.gitignore` and the front-end code that reads public variables. The `publicPrefixes` setting adds build prefixes to `NEXT_PUBLIC_`, `VITE_`, `EXPO_PUBLIC_` and the other defaults.

**The rules.** High and medium findings block, like the other security tools; a finding under **To review** does not.

| Check | Rule | Severity | Finds |
| --- | --- | --- | --- |
| `agent-config` | `bypass-permissions` | high | An agent set to run every action without asking. |
| `agent-config` | `mcp-auto-approve` | high | Claude Code set to start every project MCP server without asking. |
| `agent-config` | `remote-script` | high | A script downloaded and piped straight into a shell or interpreter. |
| `agent-config` | `prompt-injection` | To review | Instruction text that tells the agent to override its rules or hide actions. |
| `agent-config` | `sensitive-file-access` | high | Agent instructions that read credential files (SSH keys, cloud credentials, password stores). |
| `agent-config` | `hidden-unicode` | high | Invisible or text-direction characters in an agent file. |
| `agent-config` | `unrestricted-shell` | high | Claude Code permissions that pre-approve every shell command. |
| `agent-config` | `mcp-unpinned` | medium | An MCP server started from a package or image with no exact version. |
| `agent-config` | `mcp-plaintext-secret` | high | An MCP server credential written in plain text instead of a variable reference. |
| `agent-config` | `mcp-insecure-url` | high | A remote MCP server reached over `http://` or `ws://`. |
| `env-files` | `public-env-secret` | high | A variable whose name says it is a secret behind a public build prefix. |
| `env-files` | `env-example-value` | high | An example env file that holds what looks like a real secret value. |
| `env-files` | `env-file` | high | An env file with a secret value that Git tracks or does not ignore. |
| `env-files` | `not-ignored` | medium | A project with env files whose root `.gitignore` does not ignore `.env`. |

`env-files` judges names and context, never the shape of a key: the secret scanners (Gitleaks) judge that. No finding, log, result, export or summary for the agent carries a secret's value: a finding names the variable or the key, and its evidence is masked.

**Switch a rule off.** In **Project > Rules and configuration**, the profile editor lists the rules of each check under its tool; switching one off writes the selector to `.jgates/profiles.yml`. The tool page shows the rules and links there. In YAML:

```yaml
checks:
  rule:agent-config/hidden-unicode: { enabled: false }
  tool:env-files: { enabled: false }   # the whole check
```

`--skip rule:agent-config/hidden-unicode` turns a rule off for one run only (the run is `reduced` when the profile requires it).

**Make prompt-injection block.** Its findings are Review findings, because such text is often a warning against injection. A policy can raise them to blocking in `.jgates/policy.yml` (or in its form on the **Policy** screen, `#/policy`):

```yaml
rules:
  rule:agent-config/agent-config.prompt-injection:
    severity: error
```

In a policy the rule part of the key is the finding's full rule id (`agent-config.prompt-injection`), while profiles and `--skip` use the short name (`rule:agent-config/prompt-injection`). `security.block-from` does not reach these findings: it applies to category `security`, and these checks report categories `agent-config` and `secrets`; use a `rule:`, `tool:` or `category:` key instead.

**Waive one occurrence.** **Waive** on the finding (or **Mark as reviewed** for a Review finding, or `jgates waivers add`) writes a per-occurrence waiver with a reason and an end date to `.jgates/waivers.json`. The occurrence is identified by the tool, the rule, the file and what the rule matched, never by a value, so it stays waived when unrelated lines move. Governed CI applies only the waivers of the pinned policy.

**Limits** (ADR-0033). These checks read files anyone could have written, so they bound their work: a file is read up to 2 MiB, a line up to 64 KiB, JSON, JSONC and TOML up to 64 levels of nesting, and the whole check has a 10-second budget. A file past a limit, a configuration that does not parse, or files not reached in the budget are not findings and are never passed in silence: they are named with the reason, and the stage is incomplete (a required check then makes the run incomplete). Every regular expression these checks run on project text is declared in their code, written for JavaScript's backtracking engine, and proven safe by an automaton analysis in the test suite; a rule that needs more than one line is a parser step, not a pattern.

The rules are derived from [safe-anything](https://github.com/erkamyaman/safe-anything) v1.2.0, with a few forms of its later commit `e62c6a7` (MIT), credited in `THIRD_PARTY_NOTICES.md`; their texts, ids and fingerprints are JGates's own.

## Supply chain

Direct dependencies sit at versions pinned in the lockfile, with origin and integrity checked; the Python tools use `==`; the tools image has its base by digest and every binary downloaded while it is built is checked with `sha256`. The test `jgates/tests/server-routes-security.test.js` checks these pins (lockfile, image digests, Python versions), and the licenses are in `THIRD_PARTY_NOTICES.md`. Install the CLI from the GitHub repository or a release. Setup downloads the matching tools image from GitHub Container Registry by digest.

## False or old result

A result is bound to the plan, the configuration and the state of the code (`analyzed`, `provenance`). If an analyzed file changes during the run, the result is marked `stale` and a `passed` becomes `incomplete` (`INPUTS_CHANGED`). A reduced run (`reduced`, by `--skip`, for example) never shows up as equivalent to a complete one. Local logs and hashes do not replace trust in the executor.

## Governed mode

`jgates ci` is the governed mode: the rules come from an external policy checked by SHA-256, the commit is analyzed in a clean copy and the job does not choose its own rules (no `--skip`, `--waiver`, `--no-waivers`, `--plan` and the like; only the waivers of the pinned policy apply, never the project's `.jgates/waivers.json`). JGates does not loosen this mode and the interface, when it detects it, blocks editing. The scanners that read configuration from the analyzed tree stay out of `jgates ci` (the hardened bridge covers them), what comes from tools that execute project code is marked self-reported, and the policy can forbid or pin the project's own images (`execution.extensionImage`) and the services' host effects. Details in [CI](ci.en.md). To stop the code author from changing the gate, use the external policy and a controlled runner.

## Telemetry

JGates sends no telemetry. Semgrep runs with `--metrics=off`; for third-party scanners, JGates does not claim a control it does not have.

## Reporting a problem

Do not put secrets in issues. Describe the command, the output of `jgates status` and the `runId`.

```bash
jgates status
```
