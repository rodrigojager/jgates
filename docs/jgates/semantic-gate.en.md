# JGates: the semantic gate

The semantic gate is the AI review of JGates: an AI model examines the code for correctness, tests, security, maintainability, architecture and performance, reading the files itself with read-only tools, in stages that JGates controls. Every review is its own run, with its own findings and conclusion, and it never changes the decision of a validation.

## When it runs

A review runs only when you start one: from **Review with AI > New review** or with `jgates semantic run`. See [the two gates](gates.en.md) and [the AI review methods](semantic-methods.en.md) for scopes, queues and reports. A validation (`jgates run`) never calls a model.

A review also needs a provider: choose one in the interface (below) or in `extensions.semantic-gate` in `jgates.yml`. `jgates init` configures no provider.

```yaml
extensions:
  semantic-gate:
    provider: openai
    model: a-model
    apiKeyEnv: MY_API_KEY
    timeoutSeconds: 120
```

```bash
jgates semantic run
```

The block accepts these keys:

| Key | What it sets |
| --- | --- |
| `provider` | A provider of the table below, or the name of a [connection](#preferences-and-connections) of your preferences. |
| `model`, `reasoningEffort`, `variant` | The model and, where the provider supports them, its reasoning effort or (OpenCode) its variant. |
| `baseUrl`, `allowInsecureHttp`, `apiKeyEnv` | The address and the name of the key variable, when they are not the provider's own. The project's `baseUrl` follows the same rule as the preferences (`http` only for loopback; `allowInsecureHttp: true` confirms another host). |
| `excludes`, `include`, `masking` | What a review may read and what is masked before it reaches the provider (see [what the provider receives](#what-the-provider-receives)). |
| `timeoutSeconds` | The limit of each call to the provider (120 by default). |
| `maxCalls` | The call limit recorded for a review that sets no budget of its own (4 by default). What a review may spend comes from its rigor, or from the budget chosen when it starts (`--budget-calls`, `--budget-tokens`). |
| `command` | The executable of a command-line agent, when it is not the agent's own command name on the `PATH`. |
| `costPerCall` | What one call costs you; with it, the result carries the total cost (calls times the value). |
| `enabled` | `false` turns the AI review off without removing the rest. |
| `defaults` | The project's default for each [review option](#review-options). |

An unknown key is a problem of the block (state `invalid`), and no review starts until it is corrected.

## Choosing the provider in the interface

In `jgates ui`, the **Review with AI** area guides the choice. In **New review**, the first step, **Who reviews**, asks "Who will do the AI review?": pick an agent already on your computer or an API with a key. The choice applies to this project and is saved in its `jgates.yml` (`extensions.semantic-gate.provider`); it wins over your user-level defaults (below). In governed mode, where a policy fixes the configuration, the step is read-only.

- **Command-line agents.** The screen lists the agent CLIs it supports (`claude-code`, `codex-cli`, `opencode` and `antigravity-cli`) and checks each one on this computer: installed (and its version), logged in, and which models it offers. The state reads **Ready**, **Needs login**, **Login not confirmed** (the CLI's status command gave no clear answer; if you already logged in, you can use it), **Not installed** (with the command to install it, to run in a terminal and then **Check again**) or **Checking...**. Nothing needs a key: they use the login you already did in the CLI.
- **Logging in.** **Log in** opens a terminal running the CLI's own login command and waits; when you finish there and go back to the window, JGates checks again by itself. From your own terminal, use the provider’s command: `claude auth login`, `codex login`, `opencode auth login` or `agy login` and follow its sign-in prompts. JGates has no OAuth of its own: it never reads, copies or stores the CLI's tokens, it only asks the CLI whether it is logged in. A review (or a queue of several methods) whose provider is a CLI that is not installed, or not logged in as JGates runs it, does not start: the preview, `jgates semantic plan` and `jgates semantic run` show the blocker with the exact login command (when the CLI gives no clear answer in a few seconds, the review starts and checks again itself).
- **Codex has a login of its own for JGates.** JGates starts Codex with its own Codex folder (`CODEX_HOME` set to `agent-cli/codex` in the JGates [data folder](data-folder.en.md)), not your `~/.codex`: Codex has no option to skip the instructions in its folder (`AGENTS.md`), and a review must not follow your personal agent rules. JGates creates the folder and its `config.toml` (which also keeps the reviewed project's `AGENTS.md` out and, on Windows, turns on Codex's sandbox in the mode that needs no administrator: without a sandbox Codex asks a person before every command, and a review has nobody to ask, so it would read no file); you log in to it once, with **Log in** or from your terminal with `$env:CODEX_HOME = '<data folder>\agent-cli\codex'; codex login` (PowerShell) or `CODEX_HOME='<data folder>/agent-cli/codex' codex login`. The interface shows the exact command. Your own Codex and its login stay as they are; the model you set in your own `~/.codex/config.toml` is still offered first. `jgates uninstall` removes this folder with the rest of the data folder.
- **Antigravity runs as Google's own CLI, with your own login.** JGates starts the official `agy`, read-only, with a home folder of its own, and keeps the project's root `AGENTS.md`, `GEMINI.md` and `.agents/` out of what it reads. See [Antigravity CLI](#antigravity-cli) below.
- **OpenCode runs with your own login, without your own setup.** JGates starts OpenCode read-only, with a configuration folder of its own and without the project's configuration, so a review follows only what JGates gives it. See [OpenCode](#opencode) below.
- **APIs with a key.** Providers that charge per use on your account. The state says **Needs a key** or **Needs setup** (for example, a base URL) and links to **Providers and keys**, where the key is stored.
- **Model.** The model picker is fed by the models the CLI itself reports (or the provider's list, for an API); you can also type one.
- **Reasoning effort.** Codex CLI, the Anthropic API and OpenRouter report supported levels per model. Claude Code reports the levels its installed CLI accepts, with availability depending on the model and account. OpenAI and OpenAI-compatible gateways also accept an explicit effort on supported models. If the API does not list exact levels, enter a value you know the model supports or leave the provider default selected. Antigravity CLI names the effort in the model itself, so it has no effort setting.
- **Model variant.** For OpenCode, pick from the variants its catalog reports for the selected model, including variants from configured providers. A variant can set the reasoning level and other options together. Use the provider default to leave the variant choice to OpenCode.

Explicit choices are stored under `extensions.semantic-gate` as `reasoningEffort` or `variant`. They apply to the project's AI review. Selecting a different provider or model resets both controls. Discovering the options uses catalog and help commands and does not send a review prompt.

The same list is available in the terminal: `jgates providers list` shows the CLI providers with their installation and login state next to the API providers and connections. A tool or CLI you install while the interface is open is found when you check again (the server re-reads the `PATH` first).

### Antigravity CLI

`antigravity-cli` is Google's Antigravity CLI (`agy`). Each stage of a review starts the unmodified `agy` as a separate process, without its interface, and the agent does the review itself, reading the files with its own tool.

- **Why this use is allowed.** Google's [terms for Antigravity](https://antigravity.google/terms) (section 6) and the [Antigravity FAQ](https://antigravity.google/docs/faq) allow running the unmodified CLI through its supported interfaces, including "calling it as a tool or subagent from another harness" and "using the Antigravity CLI in headless mode". They forbid using its credentials (such as OAuth tokens) outside the official program, modifying or bypassing that program, using it as a raw model proxy for another agent loop, and sharing one person's plan among several people. JGates stays inside that: it runs the official `agy` with the login you did in `agy` itself, never reads or copies a token, and lets `agy` do the review with its own tools instead of taking model answers out of it. Use it with your own account, on your own machine.
- **Login.** Run `agy login` in a terminal, or use **Log in**, which opens that terminal. `agy` keeps the login in the keyring of the operating system. JGates asks `agy login --status` and keeps only the state and the login method, never the account.
- **Read-only, by the CLI's own permissions.** `agy` has no read-only mode, and on Windows 10 no sandbox. Each review session gets permission rules for that session only (`--settings`, never saved): reading is allowed inside the folder of the review; writing files, shell commands, URL access and MCP tools are denied; and the default mode is set, so nothing is approved automatically. With no one to approve, anything else is refused. `agy` ends a session at a refused tool call, so the review then stops with an error that names the call and the log of that session; what the agent had written is never read as an answer.
- **Your own agent setup is not loaded.** `agy` has no option to skip the rules, skills, hooks, plugins and MCP servers it loads from its home (`~/.gemini`, `~/.agents`). So JGates starts every `agy` process (a review, the login state, the model list) with a home folder of its own: `USERPROFILE` and `HOME` point at `agent-cli/antigravity-home` in the JGates [data folder](data-folder.en.md). Your login still applies, because it is in the keyring and not in that folder. This was verified on Windows. On macOS and Linux JGates does the same, but it was not tested there: if `agy` cannot find your login from that folder, the card shows **Needs login**.
- **The project's instruction files are left out.** `agy` always follows `AGENTS.md` and `GEMINI.md` of the folder it starts in and everything under its `.agents/` folder (rules, skills, hooks, plugins and MCP servers; also the older `.agent/`), and no option turns that off. A reviewed project must not give orders to its reviewer, so these files of the project root are not put in the copy the agent reads. They are withheld from this agent, as a sensitive file is withheld from every model: the result lists each one with the reason, and the review can still end complete. To have them reviewed, choose another provider. Files with those names in subfolders are ordinary files to `agy`, and are reviewed as usual.
- **The folders above the review.** `agy` also follows those files in the folders above the one it starts in, up to the root of a Git repository. The data folder is normally outside every repository. When yours is inside one that has such files, the review does not start and says which files: put the data folder elsewhere with `JGATES_HOME`.
- **Models.** The picker shows exactly what `agy models` lists for your account. The reasoning effort is part of each model name (for example `gemini-4-neon-high`), so there is no separate effort setting.
- **Version and install.** Antigravity CLI 1.5.28 or newer, the first with `agy login` and `agy login --status`; update with `agy update`. Install it with Google's script, from the [install page](https://antigravity.google/docs/install/): `irm https://antigravity.google/cli/install.ps1 | iex` in PowerShell, or `curl -fsSL https://antigravity.google/cli/install.sh | bash` on macOS and Linux.

### OpenCode

`opencode` is the OpenCode CLI. Each stage of a review starts `opencode run` as a separate process, on a server of its own (`--standalone`), and the agent does the review itself, reading the files with OpenCode's own tools.

- **Login.** Run `opencode auth login` in a terminal, or use **Log in**, which opens that terminal. OpenCode keeps its logins in its own data folder (`~/.local/share/opencode`, or the one `XDG_DATA_HOME` names), which a review shares with you. JGates asks `opencode auth list --standalone` and keeps only whether there is a login. Every OpenCode command JGates runs uses a server of its own (`--standalone`): it never starts or uses the background service of your OpenCode.
- **Read-only, by the CLI's own permissions.** Each review session runs as an agent defined for that session only (in the `OPENCODE_CONFIG_CONTENT` variable of the process, never saved). An OpenCode agent starts allowed to do everything, so the rules of this one first deny everything (editing, the shell, the web, subagents, skills, questions, MCP tools) and then allow three things inside the folder of the review: reading a file or a folder, finding paths and searching text. OpenCode reads outside the folder it starts in without asking, so that is denied too. Nothing is approved automatically and no rule asks, because nobody could answer. A denied tool is not offered to the model at all. When the model asks for a path outside the folder, OpenCode refuses the call and the session goes on; JGates does not use the answer of such a session: the review stops with an error that names the call and the log of that session.
- **Your own OpenCode setup is not loaded.** OpenCode has no option to skip its global configuration folder (`~/.config/opencode`: its `AGENTS.md`, its `opencode.json` with instructions, plugins and MCP servers, and its agents, commands and skills). So JGates starts every OpenCode process (a review, the login state, the model list) with a configuration folder of its own, which it keeps empty: `OPENCODE_CONFIG_DIR` points at `agent-cli/opencode-config` in the JGates [data folder](data-folder.en.md). It also sets `OPENCODE_DISABLE_CLAUDE_CODE=1` (no `CLAUDE.md`, and nothing of `~/.claude`), and passes on only the environment variables every JGates process gets and the ones that say where OpenCode keeps its data: your own `OPENCODE_*` variables do not reach it. OpenCode still finds the skills in `~/.agents/skills`; the review agent denies every skill, which hides them from the model. Two kinds of provider are therefore not available in a review: one you defined only in your own `opencode.json`, and one OpenCode reaches only through an environment variable (an API key, AWS credentials). Log in to the provider with `opencode auth login`.
- **The project's instruction files.** JGates sets `OPENCODE_DISABLE_PROJECT_CONFIG=1`, so OpenCode loads nothing from the folder it starts in or from the folders above it (`AGENTS.md`, `opencode.json`, `.opencode/`, `.agents/`, `.claude/`). Those files of the project stay in the copy the agent reads, as ordinary files to review. One case has no switch: when OpenCode reads a file or lists a folder, it attaches every `AGENTS.md` between that place and the folder it started in to the answer, as instructions. So an `AGENTS.md` inside a subfolder is not put in the copy. It is withheld from this agent: the result lists it with the reason, and the review can still end complete. To have it reviewed, choose another provider.
- **A configuration for the whole machine.** OpenCode also loads the configuration folder an administrator manages for every user (`%ProgramData%\opencode`, `/Library/Application Support/opencode` or `/etc/opencode`), and no variable turns that off. When that folder holds a configuration, the review does not start and says which file: choose another provider.
- **The folders above the review.** OpenCode takes the Git repository around the folder it starts in as its project, and its search tools read all of it. The data folder is normally outside every repository. When yours is inside one, the review does not start and says which: put the data folder elsewhere with `JGATES_HOME`.
- **Models.** The picker shows exactly what OpenCode lists in that same environment, so every model shown is one a review can use. Choose a variant of the model to set its reasoning effort.
- **Sessions.** Each stage is one OpenCode session. OpenCode stores it in its own data folder as an archived session named "Semantic gate review", so it stays out of your session lists.
- **Version and install.** OpenCode 2.3.0 or newer (OpenCode 1 is not supported); update with `opencode upgrade`. Install it with `npm install -g @opencode/cli` (the `opencode-ai` package is OpenCode 1). This was verified with OpenCode 2.3.0 on Windows. On macOS and Linux JGates does the same, but it was not tested there.

### Your defaults and the project's choice

The **Providers and keys** screen (`#/semantic/providers`, reached from the Review with AI area) holds **defaults for every project on this machine**: API keys, each provider's default model and the connections to a gateway. They live outside the projects. The project's own choice, made in the **Who reviews** step of a new review, is saved in its `jgates.yml` and wins over these defaults, field by field (see the precedence below). The screen says so at the top and links to that step.

## Configure the provider from a terminal

```bash
jgates api GET /api/providers/codex-cli/models --cwd . --json
jgates api GET /api/semantic --cwd . --json
jgates api PUT /api/config/semantic/provider --cwd . --body-file semantic-provider.json --json
```

In the body, set `expectedRevision` to the `form.revision` returned by `GET /api/semantic`, then pass `provider`, `model`, and the supported `reasoningEffort` or `variant`. Saving a provider does not switch a disabled project on: send `"enable": true` as well to turn the AI review on. Run `jgates api routes /api/config/semantic --json` for the write schemas. For a configuration kept in version control, write the same fields under `extensions.semantic-gate` in `jgates.yml`. Omit inherited fields. OpenCode uses `variant`; use the exact variant name that its catalog reports for the model.

The model catalog comes from the installed CLI or provider API. Codex and OpenCode report model-specific options. Claude Code's help lists options for the CLI as a whole. API providers expose per-model reasoning options when their catalog includes that information. A persistent local server caches successful lookups for up to 30 minutes. Use `--server` to share its cache from the CLI and `?refresh=1` to request a fresh catalog.

## The API key

The configuration keeps **only the name** of the variable (`apiKeyEnv`, or the provider's default name from the table below), never the value. There are three ways to give the key:

1. **CLI login.** The CLI providers (`codex-cli`, `claude-code`, `opencode`, `antigravity-cli`) use the CLI's own login and need no key; the **Who reviews** step shows whether each is installed and logged in, and **Log in** runs the CLI's own login command.
2. **Environment variable.** Set the variable in the environment that starts the AI review. In a pipeline, inject it as a secret into the step that runs `jgates semantic run`.
3. **User key store.** Store the key once through the **Review with AI > Providers and keys** screen of `jgates ui` or with `jgates secrets`, and it works for every project on your machine. The store is outside every project (see [security](security.en.md#the-user-key-store)), and the environment variable, when set, wins over the store.

```bash
jgates secrets set <NAME>
jgates secrets test <NAME>
jgates secrets unset <NAME>
```

`set` reads the value from the terminal without showing it, or from stdin when it is not a terminal (`printf %s "$KEY" | jgates secrets set <NAME>`); the value is never taken as an argument. `jgates secrets list` shows each name with its state (set or unset), its source (environment, store or none) and the date of the last write, never the value: the text shows `********`, and the JSON not even that. `test` lists the provider's models with the key, without sending a prompt or spending a token (for `openai-compatible`, with the address in `SEMANTIC_GATE_BASE_URL`).

On the screen, each provider and each connection shows its key with the state: `********` and the date it was saved, the environment variable in effect, or not set. **Save key** and **Change key** open a password field without autocomplete that is emptied after saving; **Remove key** asks for a confirmation; **Test** lists the provider's models with the key, without spending a token. When the environment variable is set, the screen says it takes precedence. The screen never shows the stored value, and in the governed mode or while editing the CI policy it only reads.

A stored value enters only the environment of what declares the name: the provider of a review (`apiKeyEnv` or the provider's default name) and the external PII tools that list the name in `passEnv`. No other process gets the value, and it does not appear in `result.json`, the logs or the events.

## The providers

The table was checked against each provider's official documentation on 2026-10-27. The example models were current ids on that date; use the one you have. Every provider runs the same kind of review: the model reads the code with read-only tools.

| Provider | What the semantic gate calls | What it needs | Example model |
| --- | --- | --- | --- |
| `openrouter` | `https://openrouter.ai/api/v1/chat/completions`, with tools | `OPENROUTER_API_KEY` | `anthropic/claude-sonnet-5.5` |
| `openai` | `https://api.openai.com/v1/chat/completions`, with tools | `OPENAI_API_KEY` | `gpt-6-astra` |
| `anthropic` | `https://api.anthropic.com/v1/messages`, API version `2026-10-21`, with tools | `ANTHROPIC_API_KEY` (or `CLAUDE_API_KEY`) | `claude-opus-5-5`, `claude-sonnet-5-5` |
| `openai-compatible` | `<baseUrl>/chat/completions`, with tools | `baseUrl` and `SEMANTIC_GATE_API_KEY` (or the variable in `apiKeyEnv`) | the name the server exposes |
| `opencode-api` | `https://opencode.ai/inference/openai/v1/chat/completions` (OpenCode Zen), with tools | `OPENCODE_API_KEY` | `kimi-k3` |
| `codex-cli` | `codex exec --sandbox read-only --skip-git-repo-check --cd <folder> [-m <model>] -` | Codex CLI 0.122.0 or newer, logged in | `gpt-6-astra` |
| `claude-code` | `claude --print --output-format json [--model <model>] --tools Read,Grep,Glob --strict-mcp-config --safe-mode` | Claude Code 2.1.169 or newer, logged in | `sonnet`, `claude-sonnet-5-5` |
| `opencode` | `opencode run --standalone --archived --agent semantic-gate-investigation [--model <model>[#<variant>]] --format json` | OpenCode 2.3.0 or newer, logged in to the model's provider (`opencode auth login`) | `opencode/kimi-k3` |
| `antigravity-cli` | `agy --input-format stream-json --output-format stream-json [--model <model>] --disable-slash-commands --settings <session permissions>` | Antigravity CLI 1.5.28 or newer, logged in | a name from `agy models`, such as `gemini-4-neon-high` |

- **Another server.** A server that speaks the OpenAI chat-completions format with tool calling (a gateway such as LiteLLM or vLLM, or Ollama under `/v1`) is reached with `openai-compatible` or with a [connection](#preferences-and-connections).
- **Temperature.** It is never sent: the model's default applies. Current reasoning models (OpenAI from GPT-5 on, Claude from 4.7 on) reject a value other than the default, and Anthropic API version `2026-10-21` removed the parameter.
- **OpenCode Zen.** `opencode-api` talks to the models Zen serves through chat completions (Kimi, GLM, DeepSeek, Qwen Max and the free ones). Zen's Claude, GPT and Gemini models use other API formats; for them, use the `opencode` CLI.
- **The CLI prompt goes through standard input.** A review prompt easily passes the limit of one argument (128 KiB on Linux; 32 KiB for the whole command line on Windows). `opencode` without a subcommand opens its interface; the headless mode is `opencode run`. `antigravity-cli` reads its prompt from standard input as one NDJSON message (`--input-format stream-json`); a prompt is never an argument.
- **CLI versions.** Before the review, JGates runs `<cli> --version`. When the CLI is not installed, its version cannot be read, or it is older than the minimum in the table, the review stops without calling the model (state `unavailable`), and the message gives the version found, the minimum and the command to update: `npm install -g @openai/codex@latest`, `claude update`, `opencode upgrade` or `agy update`.
- **The CLIs do not edit the project.** `claude-code` runs with read-only built-in tools only (`Read`, `Grep` and `Glob`; the editing, shell and network tools are denied) and no MCP servers. `opencode` runs as the `semantic-gate-investigation` agent, whose rules allow only reading inside the folder of the review (see [OpenCode](#opencode)). `codex-cli` runs with `--sandbox read-only`. `antigravity-cli` runs with permission rules of its own for each session: reading is allowed inside the folder of the review, and writing, shell commands, URL access and MCP tools are denied (see [Antigravity CLI](#antigravity-cli)).

## Preferences and connections

The provider preferences are yours, not the project's: they live in the global `config.json` of `semantic-gate`, next to the key store (`SEMANTIC_GATE_HOME`, else `%APPDATA%\semantic-gate` on Windows, else `$XDG_CONFIG_HOME/semantic-gate`), and apply to every project on the machine. They keep, per known provider, the base URL (the provider's own, replaceable by a proxy), the default model and the key name; and **named connections** of type `openai-compatible` (a gateway: LiteLLM, vLLM, a team proxy, Ollama under `/v1`), with a base URL, the key name in the store, a default model and extra headers with no secret. A project uses a connection with `provider: <name>`.

```bash
jgates providers set <provider> --base-url <url> --model <model> --key-env <NAME>
jgates providers add <name> --base-url <url> --model <model> --key-env <NAME> --header X-Team=core
jgates providers test <name>
jgates providers remove <name>
```

- `jgates providers list` shows each provider and each connection with the value of each field and where it comes from (your preference or the provider's default), and the state of the key (set in the environment or in the store, or missing), never its value. With `--json`, each field is `{ "value", "origin" }`.
- `set` changes a known provider or a connection; an empty value (`--model ""`) removes the field and goes back to the default. `remove` deletes a connection, or the preferences of a known provider.
- `test` lists the models of the provider or connection with the base URL, the headers and the key of the preferences, sending no prompt and spending no token.
- **Precedence, field by field:** the project's value (`jgates.yml`), then your preference, then the provider's default. A project may pin only the model and inherit the base URL and the key from your preferences. The state of the AI review (its card in **Project > Tools** and `semanticRun.outcome.effective` in the result of a review) shows where each value came from: `project`, `user`, `default` or `unset`.
- **Pipeline setup.** Run `jgates semantic run` in a dedicated step. For a pipeline without user-level connections, configure an OpenAI-compatible gateway with `provider: openai-compatible` and `baseUrl` in the project.
- **A connection name** has lowercase letters, digits and `-` (`^[a-z0-9][a-z0-9-]{0,62}$`) and cannot be the name of a known provider (`openai`, `claude`, `codex-cli`...). Its key is the variable of `--key-env`; without it, `<NAME>_API_KEY` (for `litellm-local`, `LITELLM_LOCAL_API_KEY`), and a connection with no key set calls the gateway without `Authorization`.
- **Security.** The base URL is `http` or `https`, with no user, password, query or fragment; `http` is accepted only for loopback (`localhost`, `127.0.0.0/8`, `::1`) or with the explicit confirmation `--allow-http`, because the key would travel in clear text. Changing the base URL drops the confirmation given for the old one. An extra header with a credential name (`Authorization`, `Cookie`, `*-key`, `*-token`, `*-secret`) or with a `Bearer ...` value is refused: the credential goes in the key store. Each refused field comes in the message with its name (`baseUrl`, `headers.X-Api-Key`, `name`), and nothing is written.
- **Through the interface.** The **Review with AI > Providers and keys** screen (defaults for all projects) does what `jgates providers` does, and also shows whether each CLI provider is installed and logged in and lets you pick its default model: Configure (base URL, default model, with the provider's model list when the key is set, key name and headers), Test, Add connection and Remove connection. In the project, the semantic gate card in **Tools** edits the essential fields of `extensions.semantic-gate` (on, provider or connection, model, limits and the optional base URL) with the forms engine: the file is the source, each change is a minimal patch of `jgates.yml`, and a file that changed meanwhile is a revision conflict. Masking stays in the file.

## A gateway (LiteLLM or another)

The semantic gate does not embed LiteLLM or any other gateway. It would bring Python and many dependencies into a tool that is dependency-free Node today, and it is one more server to run; LiteLLM has also had malicious versions published on PyPI (1.82.7 and 1.82.8, on 2026-03-24). If you want one central point for keys, quotas, logs or switching models, run the gateway on its own and create a connection for it (or point the `openai-compatible` provider at it in the project).

With the LiteLLM proxy, for example:

```yaml
# the proxy's config.yaml
model_list:
  - model_name: review
    litellm_params:
      model: anthropic/claude-sonnet-5-5
      api_key: os.environ/ANTHROPIC_API_KEY
```

```bash
litellm --config config.yaml   # listens on http://0.0.0.0:4000
```

Create the connection once, with the gateway's `model_name`, and store the gateway's key (the master key or a virtual key, not the vendor's) with `jgates secrets set LITELLM_API_KEY`:

```bash
jgates providers add litellm-local --base-url http://localhost:4000/v1 --model <model_name> --key-env LITELLM_API_KEY
```

`jgates providers test litellm-local` checks the address and the key by listing the models the gateway exposes. Each project then uses the connection by name:

```yaml
# jgates.yml
extensions:
  semantic-gate:
    provider: litellm-local
```

The project may pin a `model` other than the connection's default. Without a connection, the same goes in the project: `provider: openai-compatible`, `baseUrl: http://localhost:4000/v1`, `model: review` and `apiKeyEnv: LITELLM_API_KEY` (the CI way, which does not read the preferences). Any other gateway with OpenAI-style `/chat/completions` and `/models` works the same way.

Pin the gateway's version and check where its package or image comes from. The gateway receives the same context as the provider, already masked: trust it as you would trust the provider.

## What the provider receives

The model never receives the project in one piece. In each stage it asks to list, search or read files, and JGates decides every request before anything leaves (a command-line agent reads a copy that JGates prepares with the same rules). In this order:

1. a file outside the scope of the review is refused;
2. files that usually hold secrets (`.env`, `.npmrc`, keys and certificates, `~/.aws/credentials`) are never read, whatever the configuration says;
3. the `excludes` list removes whatever else you want, and the `include` list, when present, lets in only its paths;
4. recognized secrets (values of assignments such as `api_key`, `token` or `password`, and private keys) become a placeholder, always;
5. the enabled PII entities and your own patterns become `[MASKED:<label>]`.

The provider does not see a recognized secret nor a value of an enabled entity. The result lists every refused read with its reason.

### Why there is no "mask everything"

Masking requires recognizing what is sensitive, which is done only by patterns or by another program that reads the data (another third party). Masking every literal would make the review pointless. Like any masking by pattern, the one in JGates does not catch everything: the full guarantee is not sending the file, with `excludes` or with the `include` list.

### Configure the masking

```yaml
extensions:
  semantic-gate:
    provider: openai
    apiKeyEnv: MY_API_KEY
    include: ["src/**"]          # optional: only these paths go to the provider
    excludes: ["src/fixtures/**"]
    masking:
      pii:                       # each entity turns on and off; what is not here keeps its default
        cpf: false
        ip-address: true
      patterns:                  # your own regular expressions; the matched text becomes [MASKED:<label>]
        - id: employee-id
          regex: "EMP-\\d{6}"
          label: employee-id     # optional: defaults to the id
          flags: "i"             # optional: i, m, s and u
      onMatch: mask              # mask (default) or block
```

- `masking.pii`: `cpf`, `cnpj`, `credit-card`, `phone` and `email` are on; `ip-address` is off, because code holds many IPs that are not personal data. Any of them can be turned off. E-mail and IP are recognized only here: the PII detector of the gate does not know them yet. Edge cases: `@scope/package`, `package@1.2.3`, `user@localhost` and `icon@2x.png` are not e-mails; an SSH remote such as `git@host.com:org/repo.git` is masked, and so is a four-part version (`1.2.3.4`) when `ip-address` is on.
- `masking.patterns`: the `id` is unique; the regex may not match an empty text.
- Secrets and the exclusion of secret files cannot be turned off: patterns only add.
- `masking.onMatch: block`: a file in which the masking finds something is not sent at all, not even masked. The read is refused with `MASKING_BLOCKED`, the result lists the file, and the review goes on with what it may read.
- `masking.tools` names [external PII tools](#external-pii-tools). They work on a copy of whole files and cannot be applied to each read of a review: with a tool listed there, no review starts (`MASKING_TOOLS_UNSUPPORTED`) and nothing is sent.
- An invalid regex, a repeated id or a tool that does not exist in `.jgates/pii.yml` make the block invalid, with the field path (for example `extensions.semantic-gate.masking.patterns[0].regex`), and nothing is sent.
- The outcome of a review (`semanticRun.outcome.context.masked` in its `result.json`) carries the count per label (entities, `secret` and patterns), never the values.
- `jgates ci` does not run the semantic gate. A review accepts a configuration folder apart from the project, so that, in a governed use, `jgates.yml`, `.jgates/pii.yml` and the [instructions](#the-instructions-of-a-review) come only from the policy.

### External PII tools

An external PII tool serves `jgates pii check` and `jgates pii fix` (see [security](security.en.md)); an AI review cannot use one. A tool is defined once, in `.jgates/pii.yml`, and used by name:

```yaml
# .jgates/pii.yml
schemaVersion: 1
tools:
  corp-dlp:
    command: node
    args: ["{configDir}/tools/corp-dlp-adapter.mjs"]
    timeoutSeconds: 30           # default 60
    passEnv: [CORP_DLP_TOKEN]    # variables passed on, by name only
```

The tool runs without a shell, with a minimal environment (`PATH`, `HOME`, locale, temp folder) plus `passEnv` (a name missing from the environment comes from the [user key store](#the-api-key), for that tool only). The working directory is the copy, not the project: `{configDir}` in `command` and `args` becomes the configuration folder.

The contract:

- JGates writes a copy of the files in a temporary folder, with the same tree of relative paths, and runs the tool with that folder as working directory and in `JGATES_MASK_DIR`. `JGATES_MASK_FILES` points to a file, outside the folder, with one relative path per line. `JGATES_MASK_MODE` says the use: `check` (detect only: nothing may change) or `fix` (correct the copy of project files).
- The tool edits the files in place and, at the end, writes one JSON line to stdout, the status (schema in `jgates/schemas/pii/mask-tool-status.schema.json`):

  ```json
  {"jgatesMask":1,"status":"ok","detected":true,"changed":true,"counts":{"employee-id":3},"files":["src/app.js"],"message":"3 ids"}
  ```

  `counts`, `files` (the files where it found something) and `message` are optional. Success is exit code 0 with `status: "ok"`; any other exit code or `status: "error"` is an error. The message must not carry a sensitive value: JGates masks the built-in shapes (CPF, CNPJ, card, phone, e-mail) and secrets in it before showing it, but a value of your own format is not recognized, and the message is cut at 300 characters.
- JGates checks what the tool did: only listed files may change, no file is created or removed, no link; `changed` must match what changed, and `changed: true` requires `detected: true`. In `check` mode, any change is inconsistent.
- Several tools run in order, each one on the result of the previous one.
- Without a guarantee, nothing the tool did is used: an error, a timeout, output without the status, an invalid or inconsistent status, or a file outside the list touched give the code `MASKING_COMMAND_FAILED`; in `fix` mode, `detected: true` with `changed: false` gives `MASKING_UNRESOLVED` (the tool found something it did not treat).

An existing CLI that does not speak this status comes in through an adapter: a short script that calls the CLI and translates its result. An example in Node, without dependencies, for a hypothetical CLI `corp-dlp scan --json <file>` that answers `{"findings":[{"start":10,"end":21,"type":"employee-id"}]}`:

```js
// tools/corp-dlp-adapter.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const dir = process.env.JGATES_MASK_DIR;
const mode = process.env.JGATES_MASK_MODE; // check | fix
const files = fs.readFileSync(process.env.JGATES_MASK_FILES, "utf8").split(/\r?\n/).filter(Boolean);
const counts = {};
const found = [];
let changed = false;
try {
  for (const file of files) {
    const full = path.join(dir, file);
    const report = JSON.parse(execFileSync("corp-dlp", ["scan", "--json", full], { encoding: "utf8" }));
    if (report.findings.length === 0) continue;
    found.push(file);
    let text = fs.readFileSync(full, "utf8");
    // From the end, so the earlier positions stay valid.
    for (const f of [...report.findings].sort((a, b) => b.start - a.start)) {
      counts[f.type] = (counts[f.type] ?? 0) + 1;
      text = text.slice(0, f.start) + `[MASKED:${f.type}]` + text.slice(f.end);
    }
    if (mode !== "check") {
      fs.writeFileSync(full, text);
      changed = true;
    }
  }
  console.log(JSON.stringify({ jgatesMask: 1, status: "ok", detected: found.length > 0, changed, counts, files: found }));
} catch {
  console.log(JSON.stringify({ jgatesMask: 1, status: "error", detected: false, changed: false, message: "corp-dlp failed" }));
  process.exitCode = 1;
}
```

## The instructions of a review

What each method tells the model (its objective, its criteria and the instructions of each stage) is part of JGates, and a project can replace or extend it with files under `.jgates/ai-review/`. `jgates semantic prompts` lists every part and says which ones the project changed. See [customizing what the AI checks](semantic-methods.en.md#customizing-what-the-ai-checks).

## Review options

Besides the methods, rigor, budget, context limits and scope, a review has options, each with a fixed set of values and a default for each rigor. An option is a run choice: it is chosen when a review starts, it is not a setting of the provider. An option marked as saved can also have a project default, which is saved configuration in `jgates.yml`:

```yaml
extensions:
  semantic-gate:
    provider: anthropic
    defaults:
      <option>: <value>
```

The value a review uses is resolved once, in this order:

1. **Policy.** `.jgates/policy.yml` may require one value or forbid some. In governed use the policy folder decides; otherwise the policy of the folder the configuration is read from does. A policy can only make a review stricter. Each option orders its values from the least to the most strict (Test validation: `off`, `generate`, `validate`, `compare`; the two ways of assessing are equally strict). A required value takes effect when it is at least as strict as the value the review would use without it, and a request or project default below it is refused; a request may still choose a stricter value. A forbidden value takes effect while a value at least as strict stays allowed. A policy value that would make the option less strict (`require: off` on a deep review, forbidding `compare`) is accepted and not applied: the stricter value stays, and the preview, the result, `jgates semantic plan` and every copy of the report name it. A review that asks for a forbidden value, or a project default the policy refuses, does not start, with the code `SEMANTIC_POLICY_OPTION`. A policy that forbids an option's default without naming a value at least as strict to use is refused as `SEMANTIC_POLICY_INVALID`. The same rules apply to a Contributor review.
2. **Request.** What the person chose for this review.
3. **Project.** The default in `jgates.yml`.
4. **Default.** The option's own default at the chosen rigor.

```yaml
# .jgates/policy.yml
schemaVersion: 1
semantic:
  options:
    <option>:
      require: <value>      # or: forbid: [<value>, ...]
```

Where you see and set them:

- **Setup screen.** Each option is one choice. The first value, "inherit", sends nothing, and says which value applies and where it comes from. A choice is remembered as the default of the next setup. An option the policy fixes shows the value and the reason.
- **Preview and result.** Each option in effect, with its origin and any policy value that was not applied. The run keeps the same values in its `request.json` and in its `result.json`.
- **History.** Each review of **Review with AI > History** lists the options it ran with, one line each with its origin, as its `result.json` records them (`options` of each entry of `GET /api/semantic/runs`).
- **Semantic gate card.** One field per saved option, for the project default.
- **Terminal.** One flag per option, in `jgates semantic plan|run` and in a combined `jgates run --gates quality,semantic`. `jgates semantic plan` prints each option with its origin. An unknown option or value is refused, never ignored. `--resume` takes no option: the resumed review sends the options of the review it continues.
- **API.** `options` in the bodies of `POST /api/semantic/scope/preview`, `POST /api/semantic/runs`, `POST /api/sequence/plan` and `POST /api/sequences`, with only the chosen options. `GET /api/semantic/options` lists the options with the value a review inherits, its origin, the lock reason and the values allowed.

A review started from the interface is started with the plan it showed: when the policy, the settings or the files changed between the preview and the start, it does not start and says `SEMANTIC_PLAN_CHANGED`. Open the preview again. In a combined run (`jgates run --gates quality,semantic`) the options are part of the AI settings the run is bound to.

## The result

A review writes its own `result.json` (gate `semantic`), with its decision, its findings and, in `semanticRun.outcome`, how the review went. The state of the outcome is one of these:

| State | Means |
| --- | --- |
| `completed` | The review ran: the conclusion carries the verdict and the findings, each with its confirmation. |
| `not-configured` | No provider is configured, or the settings are invalid. |
| `unavailable` | The provider did not answer or refused, or the review cannot run as it is; `code` says why when the cause has one. |
| `timeout` | A call went past `timeoutSeconds`. |
| `budget-exhausted` | The review stopped before completing required work: its budget ended, or a stage or a finding was left unresolved. |
| `blocked` | The review was refused before it started: a file of the project's instructions cannot be used (`code: SEMANTIC_INSTRUCTIONS_INVALID`), or the run to resume no longer matches (`code: RESUME_NOT_APPLICABLE`). |
| `invalid` | The model answered, but its output was empty, malformed or failed validation. |

The codes of an `unavailable` review include `MASKING_TOOLS_UNSUPPORTED` (the project lists external PII tools in `masking.tools`) and `METHOD_NOT_APPLICABLE` (the method does not apply to this scope).

`semanticRun.outcome.effective` carries the provider in effect (`kind`: `provider`, `connection`, `other` or `unknown`), whether the preferences were read (`preferences`: `used` or `ignored`) and, for `baseUrl`, `model` and `apiKeyEnv`, the value and its origin (`project`, `user`, `default` or `unset`), plus the names of the extra headers of a connection.

Only a completed review that examined everything it had to and found nothing that blocks is favorable; any other state never is. A review never approves or fails a validation: its decision binds nothing outside its own run. The interface shows the state of the AI review in a card in **Project > Tools**, which edits the essential fields as described in [preferences and connections](#preferences-and-connections).

What the checkout does not hold is said out loud. A Git LFS pointer read as a pointer (in a commit, or in a checkout that never fetched the content), a submodule that is not initialized, a path the sparse checkout leaves out and a link (never followed) are each a gap `NOT_HELD_BY_CHECKOUT` of every method whose scope holds them. A file of the working tree that Git LFS already replaced with its content is an ordinary file. Except for a link, such an entry leaves a review incomplete only when it is in the method's focus. A shallow clone is a warning (`SCOPE_SHALLOW_CLONE`), not a blocker. The Trace card shows the units examined out of the total and the number of gaps; the section **What the review did not cover**, under Trace, counts units and files apart, each with its own total, lists those entries with the methods they affect, and the findings whose variant search did not run. A security audit that did not finish opens its `REPORT.md` with "X of Y units examined; A of B files read", and the report says that the method checked no dependency advisory: that belongs to the dependency checks of Quality and to the Supply-chain assessment method.

A Quality result written by an earlier version may carry a `semantic` block (the review that `jgates run` could attach then). JGates still opens those results; no run writes that block anymore.

## Trying to reproduce a finding

A finding a Semantic run could not settle stays `needs-validation`. Afterwards you can ask JGates to try to reproduce it: on the report of the AI review (the screen of the run when it ends, or **Review with AI > History**, then the run) each `needs-validation` finding of a method that reads source code has **Try to reproduce**, and the top of the list has **Try to reproduce all (N)**. Nothing starts at that click: a confirmation first says how many findings will be tried, the most model calls the attempt may spend, and that it runs the project's tests in a container without network. Only **Confirm and start** starts a Semantic run of the method `confirm-by-reproduction` (see [the Semantic methods](semantic-methods.en.md#confirm-by-reproduction)), which you follow like any other Semantic run. From the terminal: `jgates semantic run --method confirm-by-reproduction --from <sem_...> [--finding C1]`.

When it ends, the earlier result shows each finding it tried: **confirmed by execution**, with a link to the reproduction run, the test and its output (secrets masked), or **reproduction attempted** with the reason, still `needs-validation`. A failed reproduction never rejects a finding and never lowers its severity; the earlier run is not rewritten. The action is disabled, with the reason, for a finding whose file no supported test runner (pytest, `node:test`) runs, and for every finding when there is no container engine ready or the project's dependencies are not prepared (the screen then offers **Prepare dependencies**).

## Comparing two reviews

After a repair, compare the new review with an earlier one of the same project: in **Review with AI > History**, press **Compare with an earlier review** on the later review's row, then **Use as the earlier review** on the row of the earlier one. From the terminal: `jgates semantic compare <earlier> <later>` (a `sem_` ID, `run:<ID>` or `selection:<ID>`; `--json` for the whole comparison), or `GET /api/semantic/compare?earlier=<kind>:<id>&later=<kind>:<id>`; `jgates semantic report <later> --compare <earlier>` adds the comparison to the report and to the copy for the agent. Neither stored review is changed, and the Quality comparison of the history is a different thing.

The comparison shows both reviews side by side (runs, revision and local changes, base, methods, scope, settings, coverage) and says whether they can be compared at all. Each earlier finding gets one outcome with its reason: **Verified correction** only when the later review ran the method that found it, its scope covers the location, the file changed, and either a test of the finding's own assertion that reproduced it before passes now or the later review rejected it citing evidence it read. A passing control is never enough. The same rejection on code that did not change is **Withdrawn**: nothing was corrected. A finding still reported is **Still present** (or **Partly improved** with a lower severity). A missing method, an unfinished run, a location outside the scope, unknown changes, no match or an ambiguous match is an **Insufficient reassessment**. Each new finding is **Introduced by the repair** (on lines the repair changed, in a file the earlier review examined), an **Older problem found now** (on unchanged lines) or **New, origin unknown**. Findings are matched by their match key, then by category, guarantee and path with renames followed, each one once; a tie is listed apart, never guessed.

## Reviewing a series of changes

When one change builds on another (base → A → B → C), review them as a series: in **Review with AI > New review**, choose **Incremental**, give the base and list the references in order under **Series of changes**, one per line. From the terminal: `jgates semantic run --base main --series feature-a --series feature-b --series feature-c` (`--series` repeats, in order). Every reference is resolved to its commit once, before anything runs, and the queue, each review and its saved request record those commits, so a branch that moves later, or a rerun, reviews the same commits. A series reviews committed work only: uncommitted changes are left out, and the preview says so. Nothing switches a branch, fetches, or touches the index or the working tree.

A series of n references runs n steps (each change against the one before it) and, for more than one reference, the whole series against the base; one reference is one comparison. Each comparison is its own review of each chosen method, in a queue, so even one method makes a queue when there is more than one comparison. Each review gets the budget of one review divided by the number of comparisons (rounded down, at least one call); the preview shows each comparison with its commits, the share of each review and the total. A reference that names no commit, a repeated reference (by name or by commit), or a reference that does not contain the one before it is refused before anything runs; compare diverged history with an explicit base and target instead. Cancelling the queue leaves the comparisons that did not start as not run.

The queue shows one row per comparison with the review of each method inside it. A comparison reads done only when every review of it whose method applies completed; one with a cancelled, incomplete or not-run review keeps that state. The final report lists the comparisons with their state and how many of their reviews completed, and its six phase cards count comparisons, so with one comparison cancelled no card reads done. A problem seen in several comparisons is listed and counted once (its occurrences are linked by their match key), and its card says what the series observed: **first seen in** a comparison, **seen only in the whole series**, or **not seen at the tip**. These are observations, not causes: a review that did not finish, or that looked elsewhere, gives the same observation, so each is shown with the state of the comparison it rests on, and the attribution of the finding, when there is one, stays beside it. The terminal report, the Markdown export and the copy for a coding agent say the same.

## Resuming a review that stopped

A review runs in stages. When it stops before the last one (a time limit, a provider error, a cancel, a crash of the machine), the stages that completed are not lost: the result offers **Resume where it stopped**, and the terminal has the same action.

```bash
jgates semantic run --resume <run-id>
```

A resumed review is a new run, linked to the one it continues. The earlier run is never changed. The completed stages stand in the new run, marked as taken from the earlier one, and only the stages after them run. The stage that was interrupted starts again from its beginning. The new run uses the same choices (method, scope, rigor, Quality evidence) and a budget of its own; its result shows the model calls of both runs and their total.

JGates refuses to resume, and sends nothing, when the method, the provider, the model, the reasoning effort, the rigor or the files in scope changed since the earlier run: its stages were about something else. The result then says what changed, and a new review is the way forward. A run recorded before this feature, or one that stopped before any stage completed, has nothing to resume from.

A stage run by an agent command (Codex, Claude Code, Antigravity CLI or OpenCode) is one session in which the agent takes several steps, so its time limit is `timeoutSeconds` for each step the stage may take, inside the time the budget has left. When a stage is stopped at that limit, the result says the agent, the stage, the time it ran, the limit and where the agent's log is.

Codex reads files by running commands inside its sandbox. When it could run none in a stage, because each command waited for a person's approval that a review cannot give, the review stops at that stage and the result says so, with the agent's log: it happens when Codex's sandbox is not active on the computer. A single command Codex was refused while its other commands ran (an attempt to run the project's tests, for example) does not stop the review; the stage keeps its answer and its record notes the command.

During a review the agent runs without your own hooks: Codex with its hooks feature off, Claude Code with all hooks disabled, Antigravity CLI with a home folder of its own, where it finds none of yours, and OpenCode with a configuration folder of its own, where it finds none of your plugins. A review is a restricted, read-only session, and hooks would run outside it.

It also runs without your own instructions and without the reviewed project's: Claude Code starts in safe mode (`--safe-mode`: no `CLAUDE.md`, skills, plugins or MCP servers, yours or the project's; login, model, the tools JGates allows and permissions work as usual), and Codex with the JGates Codex folder (no `AGENTS.md` of yours, and `project_doc_max_bytes = 0` for the project's). Without this, an agent followed your personal rules in a review, for example reading files outside the folder of the review. Antigravity CLI has no option for either, so it gets a home folder of its own (none of your rules, skills, hooks, plugins or MCP servers) and the project's root `AGENTS.md`, `GEMINI.md` and `.agents/` are left out of the copy it reads: they are withheld from this agent, and the result names each one with the reason (see [Antigravity CLI](#antigravity-cli)). OpenCode has no option for either as well: it gets a configuration folder of its own (none of your instructions, agents, commands, skills, plugins or MCP servers) and the switches that stop it from loading the project's `AGENTS.md`, `opencode.json`, `.opencode/` and every `CLAUDE.md`, so those files stay in the copy as files to review; only an `AGENTS.md` inside a subfolder is left out: it is withheld from this agent, and the result names it with the reason (see [OpenCode](#opencode)).

## Limits

- The smoke with a real API provider has not been done yet; the command-line agents are checked with real reviews, and the automated tests use a fake provider and spend no tokens. See [limitations](limitations.en.md).
- The cost is yours: the budget of a review limits its calls and tokens, and `costPerCall`, when informed, makes the result carry the total cost (calls times the value).
- `SEMANTIC_DISABLED`: AI review is switched off in `jgates.yml`; turn it on in Tools (or send `"enable": true` when saving the provider).
- `SEMANTIC_CREDENTIAL_MISSING`: the provider needs its API key; set it in Providers and keys or in the environment.
- `METHOD_NO_SUBJECT_IN_FOCUS`: none of the selected subjects is within the method's focus, so the method does not apply to this scope.
- `REUSE_SUBJECT_CHANGED`: a subject changed against the comparison base, so an earlier review of it is not reused and it is examined again.

## Using it with an agent

The agent context and the fix cycle are in [agents](agents.en.md). The AI review complements them; it does not replace the deterministic gate.

## Running and sharing the review

The review preview uses its current choices without saving them as defaults. Enter a nonblank model or restore the defaults. A fresh catalog request supersedes older responses. A named gateway needs its configured credential. If reviews are off, the provider step asks for explicit enablement. A plan that has become stale may refuse start and show the refreshed blocker.

Provider requests receive the remaining time and cancellation signal. Budget admission checks the remaining token allowance, and an overrun reported by an agent CLI leaves the review incomplete. Telemetry shows provider turns and agent process calls separately, with an unknown turn count when the CLI cannot report one. A settled incomplete review can be copied or downloaded as Markdown or JSON, even with zero findings.
