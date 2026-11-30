# JGates: storage and cleanup

Everything JGates creates on your machine is either in the [data folder](data-folder.en.md) or in the container engine, and every engine object carries the label `org.jgates.managed=true`. Cleanup selects objects by that label, never by name: an image or a volume without the label is never touched, even if its name looks like JGates's.

## What takes space

| What | Where | Comes back with |
| --- | --- | --- |
| The JGates tools image | the engine (an image) | `jgates setup` |
| Advisory data (vulnerability databases) | the volume `jgates-data` | `jgates tools update-data` |
| Language versions and browsers a project pins | the volume `jgates-toolchains` | `jgates deps prepare` |
| Package caches | the volume `jgates-cache` | the next install |
| The CodeQL bundle (if you prepared it) | the volume `jgates-codeql` | `jgates tools prepare-codeql` |
| Each project's synchronized copy | the volume `jgates-<workspace>-src` | the next run |
| Each component's dependencies | the volumes `jgates-<workspace>-deps-<component>` | `jgates deps prepare` |
| Your own images | the engine (an image per workspace) | `jgates tools build-extension` |
| Runs, logs, drafts, plans | the data folder | not recreated |

The image is the biggest item: about 5 GB to download and around 13 GB unpacked, as the last image build measured it. `jgates setup` checks that the disk has room for both, plus a margin, before it downloads, and answers `DISK_LOW` when it does not.

The pinned Linux amd64 image measures 4.52 GB compressed and 12.52 GB unpacked. These totals cover the image layers, before project dependencies and advisory data.

## See the numbers

```bash
jgates status
```

The last line shows the disk JGates uses and what is free. The **Storage** screen of the interface (`#/preferences/storage`) shows the same by category, counts shared image layers once, and offers the buttons below.

## Clean what is not in use

```bash
jgates clean --dry-run
jgates clean --yes
```

Without a scope, `clean` removes everything that is not in use: the images of other JGates versions, the volumes and own images of workspaces whose folder no longer exists, stopped JGates containers, networks left by runs, old runs (the retention of [`gc`](data-folder.en.md#inspect-and-clean)) and the old tools folder of earlier versions. It always lists every object with its size and the reason first, and removes nothing without `--yes` (or your answer on a terminal). Without a terminal and without `--yes` it stays a dry run.

An object that is in use is skipped and shown as "in use": the image this JGates version pins, a running container, a volume that a running JGates container uses, a run in progress. Each removal is reported line by line with the space freed; the exit code is 2 when something was left.

A scope limits what is cleaned:

```bash
jgates clean --images --dry-run
jgates clean --toolchains --dry-run
jgates clean --caches --dry-run
jgates clean --data --dry-run
jgates clean --orphans --dry-run
jgates clean --runs --dry-run
jgates clean --workspace <id> --dry-run
```

- `--images`: JGates images that are not in use (they come back with `jgates setup`);
- `--data`: the advisory data volumes (the checks that need them become `incomplete` with `DATA_MISSING` until `jgates tools update-data`);
- `--toolchains`: the language and browser versions volume;
- `--caches`: the shared package caches;
- `--workspace <id>`: the volumes and own images of one workspace (the id is `ws_` followed by 16 hexadecimal digits; see `jgates workspaces list`);
- `--orphans`: the objects of workspaces whose folder is gone or that were relinked to a new path;
- `--runs`: only the runs retention.

In **Preferences**, open **Storage** to see space by workspace and category, relink a moved workspace or remove the stored artifacts of a missing workspace after reviewing the preview. The general cleanup shows what it would remove before confirmation. The retention section shows the current limits, any environment overrides in use and the projected cleanup. Use the environment variables listed in [the data folder guide](data-folder.en.md) to configure limits, or pass limit flags to `jgates gc` for a single cleanup.

After updating JGates, run `jgates setup` to prepare the matching tools image. The sidecar image of the old standalone quality gate (`jgates/quality-sidecar:latest`) was built by hand and has no JGates label, so it is never removed by default. It is listed separately, and `jgates clean --legacy-sidecar --yes` removes it.

## Remove everything JGates created

```bash
jgates uninstall --dry-run
jgates uninstall --yes
```

`uninstall` removes every object JGates labeled (containers, networks, volumes and images), the old tools folder and the data folder (runs, history, drafts). Without `--yes` it only lists. Before it removes the data folder it checks that it really is one (not your home folder, a drive root, a link or a folder that holds a project).

- `--keep-config-notes` keeps the preferences and the list of known workspaces in the data folder.
- The API key store (the user's `secrets.json`, see [security](security.en.md#the-user-key-store)) is removed only with `--include-key-store`, and only after a separate confirmation on a terminal.
- **Your projects are never touched.** `uninstall` lists what JGates left in them (`jgates.yml`, `.jgates/`, an installed Git hook, with the command that removes the hook) and leaves that to you.
- The last line tells how to remove the `jgates` program itself, according to how it was installed.

```bash
jgates uninstall --keep-config-notes --dry-run
jgates uninstall --include-key-store --dry-run
```

In the interface, **Remove everything from JGates…** on the Storage screen asks you to type the word shown before it removes anything.

## Runs retention

`jgates gc` applies the retention to the runs of the data folder (30 days, 2 GiB per workspace, 10 GiB in total by default) and is the runs part of `clean`; see the [data folder](data-folder.en.md#inspect-and-clean).

## Linked evidence and cleanup receipts

Relinking gives old workspace history one owner. History and archived results, including their mascot checks, stay available from the new workspace. A missing workspace offers a link to Storage and a relink command for its ID.

Retention previews inventory linked Quality runs, AI reviews, caches and other evidence. Apply rechecks identity, protection, baselines and active use before removing a target. The receipt distinguishes removed, already absent, refused and failed items, and credits only measured removals. Storage refreshes usage after cleanup, including when an in-use resource is retained.

Cache entries that depend on the environment through runtime configuration are bypassed. Reuse checks the original evidence before copying it. If the original log or evidence has gone, JGates reruns the check and reports `EVIDENCE_LOST`.
