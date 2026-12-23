# JGates: the local interface

`jgates ui` opens the interface of JGates on this computer only (`127.0.0.1`; see [getting started](getting-started.en.md#the-interface) for the entry link). This page walks through what you see there: the guided setup, the container engine choice, the configuration screens, the YAML editor, the run and the result. The wizard shows terminal commands for key steps. For other workflows, check **Help and CLI** or the command’s help. Many editor and status operations are also available through `jgates api`.

The interface follows the language chosen in Preferences (Português do Brasil or English). Long screens are grouped and collapsed with counts, every disabled control says why it is disabled, every dialog starts on its first field, and every screen also works at 375 px wide and with the keyboard only.

During a validation, **Follow run** appears to the left of the branch in the top bar when you leave the live run page. Once the result is ready, **View results** opens the latest validation report. The shortcut disappears after you see the result, including when you watch the run finish on the live page.

## Home, Workspace and Environment

**Home** shows the active workspace and suggests the next step. The doctor card shows prerequisites that need attention, and recent results link back to their reports. The workspace switcher opens or changes workspaces.

The journey line marks where the project is, from what Home has read:

- **Prepare the environment** while the engine, the tools image or the dependencies are not ready.
- **Validate** when there is no validation yet, one is running, the last one did not finish (incomplete, invalid, cancelled or interrupted), or the project's commit is no longer the one it analyzed.
- **Review with AI** when the last validation was approved and no AI review followed it.
- **Fix and repeat** when the last validation was rejected, or the AI review that followed it asks for changes.

No step is marked while those facts are loading or could not be read, or when the last validation and the review after it both approved.

The environment is ready when the engine, the tools image and the dependencies are. Old or missing vulnerability data is a warning, not a missing prerequisite: Home shows it as "out of date" and says that a validation still runs but the checks that use the data end incomplete, and it is never the suggested next step. When the environment cannot be read, the card says so and offers to try again; it is not shown as ready.

**Project > Workspace** shows two tabs. **Components** lists detected and declared components, with evidence and controls for declaring or correcting them. **Detection and scope** sets discovery and the include and exclude rules. Open **Environment** from Workspace or Home to check the engine, tools image, vulnerability data, dependencies and CodeQL. Its texts name the container engine in use (Docker, Podman or the executable you chose). The vulnerability data lists each database with its age and the number of days after which it counts as old, with **Update now**. Actions show progress where preparation is available. In the terminal, use `jgates discover`, `jgates status` and `jgates setup`.

## The guided setup

A project without a JGates configuration opens on the **Guided setup** (the overview shows it until the setup ends). To reopen it in a configured project, select **Redo the guided setup** in **Project > Workspace**, choose a starting step at `#/setup` and select **Open the wizard**. The wizard opens with your current values and keeps Home available. The stepper on top shows the six steps; a step that is still locked says what unlocks it.

### 1. Docker

The doctor mascot examines the machine (examining, needs you, all set, could not examine) above a checklist, **What JGates needs**, with the values measured on this machine:

| Requirement | Recommended | What happens below it |
| --- | --- | --- |
| Container engine | answering | nothing runs without it: install or start it (the commands are shown, nothing runs without you) |
| Memory of the engine | 8 GB | a warning only: the larger checks may fail or take longer |
| Free disk | 15 GB | a warning only |
| CPUs | 2 | a warning only |

**The container engine executable** is a list: **Docker**, **Podman**, or **Another executable…** with its path. Each option says whether the executable was found on the `PATH`; **Test** checks that it answers and **Use this executable** saves it. The choice is saved as `containerRuntime` in `preferences.json` in the [data folder](data-folder.en.md) and is used by the interface and by every command from then on. The environment variable `JGATES_CONTAINER_RUNTIME`, when it is set, still wins over the saved choice.

The step checks again every 3 seconds while the page is open, so a Docker started from another window shows at once.

### 2. Tools

The step lists what will be downloaded, before anything is downloaded:

- the **tools image** (`jgates-tools`): its version, the download size and the space on disk, and the tools it carries, each with its version, licence and what it is used for;
- the six **security databases** (Trivy, OSV, Go vulnerability database, RustSec, Grype, Kubescape): where each comes from, its approximate size and which checks use it;
- the totals and the free space of the disk.

**Download the JGates tools** starts the download, with progress, speed and time left; it goes on in the background while you move on. When everything is ready the step says so and offers **Continue**.

### 3. Project

Each component discovery found is described in words: where it is, its language and framework, the package manager, the language version and the lockfile, with the files that showed it (the evidence). A component at the project root is named as such. Only what is ambiguous asks for a choice, and the package managers offered follow the chosen language. **Declare component** opens the same dialog as the Workspace screen, with a picker of the project's folders, without leaving the wizard. When the project has compose files, the step offers to use their [services](services.en.md).

### 4. Profile

Choose **Essential**, **Balanced** or **Strict** (and any profile you create), each card with how many checks run on this project. The quality mascot strip follows the selection.

The profile editor from **Project > Rules and configuration** is embedded in the step: the categories open into capabilities and tools, and each switch changes the counts at once. **Create a profile from this one** asks a name and a description and adds it to the cards. Until you confirm, everything is written to a draft kept in the data folder, never to the project: **Undo the changes** drops the draft, and **See the file before saving** shows exactly what will be written. **Save and continue** writes `jgates.yml` and `.jgates/profiles.yml` (in an existing configuration, only the files that changed).

### 5. Dependencies

One line per install unit: the manager, the lockfile, the language, what is installed (from the lockfile or from the manifest, with the commands), the volume and where it is mounted, and the network it uses (the package registry only, only while installing). The state comes from the last installation; when every unit is ready there is nothing to press.

### 6. Review

- **Gate and target**: which checks to run (quality, Semantic, or both) and on what (the full workspace, the last commit, the branch changes against a base, a comparison between two references, a pull request, or a folder), with lists of the branches, tags, recent commits and folders of the project. **Use as the project default** keeps the choice for the next validations (in `selection` of `jgates.yml`).
- **The plan by category**, named by what is checked.
- **What will not run**: each check that will not run is an item with the check and the tool, the reason and what to do, with a working button when there is an action (prepare, download, configure). A check that cannot apply to this project has no action.
- **Preparation**: what is still pending (tools image, security data, dependencies) is listed apart, one button each, and the step names exactly what it is waiting for.

**Run the first validation** starts it (or **Run as soon as it is ready** while something is being prepared).

## Rules and configuration

**Project > Rules and configuration** opens the profile editor and cards for Tools, Templates, Execution, Services, Dependencies, Extension image, AI review, Architecture, CI policy, Personal data and YAML files. **Project > Tools** opens the same tool catalog directly.

### How the forms work

The forms are derived from the schemas of the configuration files, so every key has a control, and they show whatever is in the file, keys you wrote by hand included (a key JGates does not know shows as a text field, never hidden). The control follows the value: a switch for yes or no, a radio or a list when the values are known, a number with its limits and presets (plus "Other value…"), a checklist, a list editor, or a picker (project files and folders, branches, tags and commits, compose services and ports, catalogue names) with "Other…" to type. Typing is the fallback, not the rule.

- Each value shows where it comes from: the file, the configuration, the profile, a template, the tool's defaults.
- **Back to inherited** removes the key from the file, so the inherited value applies again.
- **Edit in YAML** opens the YAML editor on the file, at that key.
- Every save writes one key and nothing else: the file's comments, order and other keys stay byte for byte. Before writing, a dialog shows the difference in the file; a switch saves at once. After a save, **Undo** puts the file back as it was.
- A file with an invalid key still opens: the screen lists the problem with file, key and line and a link to the YAML editor, instead of going blank.
- If the file changed on disk after the screen read it, nothing is written: the screen says so and offers **Reload the form**.

### Profile

The project's profiles, the categories of the selected one and, for each profile, the editor of `.jgates/profiles.yml` (**Edit** goes straight to it). **Create profile** asks the name (the id is derived from it) and a description; profiles can be duplicated, renamed, made the default and deleted (the default profile cannot be deleted, and the button says why). Every action shows that it is in progress and the screen keeps its content while it updates. A section edits the profile's selectors of personal data, architecture and components, and the category **Own checks** lists your own tools and offers **Add own tool**.

### Tools

**Tools in use in this project** lists what the plan runs, by category, with a link to each tool's page; your own instances are listed apart. The catalogue shows the tools of this project first (by its languages), can show all of them, and ranks a search by name. Each card says where the tool comes from once: shipped in the tools image (with its version and licence), your own, or supplied by the project. **Add tool** preselects by the project's language and goes on to the new instance's settings.

Every tool page shows its settings form, also for a tool a template brings, plus the memory, CPUs and time limit that apply with their origin. A tool that only a template declares, with no entry of its own in `.jgates/tools.yml`, shows the same limits and its command. A time limit set for the tool itself (`timeoutSeconds` under its key in `tools.yml`) wins over `execution.timeoutSeconds`, and the page says which one applies. An own tool can be edited in the same six steps that created it and tested with **Test now** (see [your own tools](extension.en.md)).

### Execution, Personal data, Policy, Dependencies, Extension image

- **Execution**: every key of `execution:` in `jgates.yml` (limits, data age, fail fast, extension image, trust in self-reported results) as controls; the changes are a draft until **Review and save** shows the difference and writes them together.
- **Personal data** (`#/tools/builtin-pii`): the entities table plus the form of `.jgates/pii.yml` (severity, tools, fix, hook mode).
- **Policy** (`#/policy`): the form of `.jgates/policy.yml`, created when it is missing; read-only, with the reason, when a CI policy governs the project.
- **Dependencies** (`#/config/dependencies`): the package managers JGates found and the form of `.jgates/dependencies.yml` (private registries name the secret, never the token).
- **Extension image** (`#/config/image`): the Dockerfile of your extension image, whether it is ready or outdated (with the cause) and **Rebuild**.

#### Execution budgets

`execution.budgets.totalSeconds` sets a deadline from the first execution phase. At the deadline, active checks stop, pending checks are blocked and the validation is incomplete. The separate per-check `execution.timeoutSeconds` defaults to 1,800 seconds. `execution.failFast` acts as `--fail-fast`. Results show where checking stopped and which checks were skipped. You can set `execution.dataMaxAgeDays` and `coverage.minimum`, including a minimum per component. Without an explicit coverage minimum, pytest uses the component's own `fail_under` when configured.

`execution.budgets.memoryMegabytes` and `execution.budgets.processes` cap each container JGates launches. The plan and result identify checks without a separate container and services whose limits come from the project's Compose file. `execution.budgets.logMegabytes` caps captured process logs in MiB across the validation. Truncated logs carry a notice and adapters still receive the output they need to determine results.

### Templates, Architecture and Services

- **Templates**: **Create template** is a stepper: what it checks (the capability, chosen by name), where it applies (languages and frameworks, added one at a time), the command (an executable plus a list of arguments) and a review with the difference of every file. Templates of the project can be edited and deleted; a template file that `jgates.yml` does not use is listed as **Not in jgates.yml** with **Use in this project**.
- **Architecture**: **Create architecture rules** or **Edit layers and rules** opens a stepper that proposes layers from the project's folders and rules from the layers, then shows the difference; saving changes only what changed, so comments and hand-written rules stay.
- **Services**: the compose files, the roles of the services, the target and the review are steps of the same stepper (see [services](services.en.md)).

## The YAML editor

**YAML files** (`#/config/yaml`) edits the text of `jgates.yml` and of the `.jgates` files. A link from any screen (**Edit in YAML**) opens the file with the cursor on the key; a key that is not in the file yet puts the cursor on its closest section.

- The structure is checked while you type: syntax, schema and references, with marks in the editor and a list of problems, each with the file, the key and the line (**Go to line**). Messages are in plain words (an allowed pattern, a limit, which shapes a value may take).
- **Save** is disabled while there are problems; **Save anyway** writes the text knowing that the plan will not be approvable until it is fixed.
- A configuration file that does not exist yet (architecture, personal data, dependencies, policy) is listed as **Not created**, with **Create**: it starts from a valid template.
- If the file changed on disk after you opened it, saving is refused until you look at the current version: nothing is overwritten.

## New validation and plan

Open **Validate > New validation**. In **What to validate**, choose the gates, target and profile. Customize checks for this run or save those choices as a profile or as project defaults where offered. **Plan** shows what will run, what is blocked, preparation actions and any waivers. Use the terminal command shown on the plan to reuse the selection, or use `jgates plan` to inspect it and `jgates run` to validate.

## History and sequences

**Validate > History** lets you filter results, open a run or select two to compare. A validation that is part of a sequence carries the mark **Sequence of gates** (**Sequence waiting for you** while it waits for the advance), which opens the sequence screen; the result and the run screen of that validation link to it too. Set or clear a baseline and preserve or unpreserve runs there. In the terminal, see `jgates help history` and `jgates help baseline`.

When a validation requests both gates, the sequence screen shows the two runs, the transition decision and their links. An AI review starts only after a complete, current, non-reduced validation approval. If manual advance was selected, advance from the sequence screen or use `jgates run --advance <seq_id>`. You can also cancel an active sequence from that screen. Each run keeps its own result.

History compares finished runs. An incomplete head supplies too little evidence to classify a missing finding as resolved. Comparison reports whether the recorded provenance matches, differs or is unknown, and distinguishes an unavailable check inventory from a recorded empty one. Finding filters match the same occurrence by default. Choose **Any finding** to let different occurrences in the run satisfy different filters.

## Running and reading the result

The run screen shows the five phases (sync, dependencies, services, checks, services down), each with its log closed until you open it, and the checks once, as they end. When the run ends, its state says the decision (a rejected run never reads just "finished") and **Open the result** leads to it. The result is also reachable from History (`#/validations`) and from the overview, whose next step after a run is the result.

The result screen:

- one card per check, with its own icon and word for each state: passed, failed, incomplete, blocked, not applicable, turned off; with the tool, the duration and the number of findings;
- one card per finding: severity, tool, rule, message, the fix when the tool gives one, and the `file:line`;
- **Waive** on each finding that can be waived: it asks for a reason and an end date, shows the exact entry first, and only then writes it to `.jgates/waivers.json` of the project. A waiver points at one occurrence of the finding;
- the project's waivers, listed in the review of the plan: each with its reason, its end date and its state (in force, expired or stale), and a way to remove it. An expired waiver, or one that no longer matches the code safely (stale), does not apply;
- a run that passes with waivers says "approved with N waivers" and lists which findings they cover;
- filters by severity, tool, category and component;
- **Export JSON**, **Export SARIF** and **Copy for the agent** (a safe summary to paste into an agent; nothing is sent);
- what the run used (JGates version, tools image, age of the security data, dependency keys, services).

The report of an AI review (`#/semantic/results/<run>`) has its own actions: each `needs-validation` finding of a method that reads source code has **Try to reproduce**, and the list has **Try to reproduce all (N)**. A confirmation first shows how many findings will be tried, the most model calls it may spend and that it runs the project's tests in a container without network; nothing starts before **Confirm and start**. Afterwards the finding shows **Confirmed by execution**, with a link to the reproduction run and the test with its masked output, or **Reproduction attempted** with the reason, still needing validation. The action is disabled, with the reason, when no supported test runner runs the finding's file, when there is no container engine ready, or when the dependencies are not prepared (with **Prepare dependencies**). See [the semantic gate](semantic-gate.en.md#trying-to-reproduce-a-finding).

A check that cannot run says why and what to do (see the [reason codes](troubleshooting.en.md#reason-codes)). Mutation testing, for example, is not applicable while the project's own tests fail, and runs once they pass.

Logs open in UTF-8 pages with sensitive values masked. Results and History use the component attribution saved with the run or its frozen plan. Attribution reconstructed for an older run is labeled. SARIF uses native baseline states when the comparison classifies all exported findings. A waiver's end date is a calendar date in UTC. Invalid dates in older records are shown as expired with a diagnostic.

## AI reviews and ASVS

Use **Review with AI > New review** to choose the provider, scope and methods and preview the review. **Review with AI > History** opens past reviews and reports. **Review with AI > Providers and keys** manages user-level defaults and connections. See [AI review setup](semantic-gate.en.md). **Validate > ASVS coverage** shows the evidence collected for each requirement. See [the ASVS coverage guide](asvs-coverage.en.md).

### Instructions of the review methods

**Review with AI > Instructions** shows what each review method is told and lets you change it for the project without editing files by hand. Choose a method on the left; its parts are listed in the order a review uses them: the objective, the criteria (the general review has them), each stage and the extra instructions of the method. **All methods** holds one text that every stage of every method gets. Each part says whether it uses the default text or is customized.

Open a part to read its default text and write yours. For a stage, choose between **Add after the default** and **Replace the default**; both can exist at once. Extra instructions are always added. **Save** writes the file, **Discard changes** drops what you typed, and **Restore the default** deletes the file after a confirmation. What you typed and did not save stays while you move between parts and methods, and is lost when you leave the screen.

The answer format of each stage and the safety limits cannot be changed, because JGates checks every answer against that format and relies on those limits to keep a review safe. A text the server refuses is not saved, and the reason appears beside the part. A file with a problem is listed at the top of the screen and blocks every AI review until you correct the text, restore the default or delete the file. A file that changed on disk after the screen read it is never overwritten. Each result records which parts were customized.

The files live in `.jgates/ai-review/` and are meant to be versioned with the project. In governed mode the screen is read-only. The preview of a new review says which methods have customized instructions and links to this screen. See [Customizing what the AI checks](semantic-methods.en.md#customizing-what-the-ai-checks) for the files and their rules.

## Preferences, Storage and About

**Preferences** sets the interface language and theme for this user. From there, open **Storage** to see use and retention, relink a workspace or preview cleanup. See [storage and cleanup](storage.en.md). **About** shows the version, mode and documentation and lets you check for updates. The corresponding terminal commands include `jgates gc --dry-run` and `jgates update --check`.

## Help and CLI

**Help and CLI** collects copyable commands and answers about profiles, cache, waivers, ASVS and governed mode. Run `jgates help` to list commands or `jgates <command> --help` for the usage and options of one command.

## Mascots

The doctor follows the machine's state (wizard step 1, the Environment screen and the overview), the quality mascot strip follows the categories of a profile (wizard step 4, Profile, Templates, the tools catalogue), and the AI review has six static 3D mascots, one per phase (see [Semantic mascots](semantic-mascots.en.md)).
