---
kind: asset
owner: docs
covers: []
status: current
---

# Getting started

## Requirements

- **Node.js ≥ 22**
- A project folder on your machine (code, docs, or any workspace you want
  Langflower to work in)

To install Node (latest LTS when missing or too old) and the global CLI in
one step, download a single script from
[install/](../../../install):
[windows.ps1](../../../install/windows.ps1),
[linux.sh](../../../install/linux.sh), or
[macos.sh](../../../install/macos.sh).

## Install and run

```bash
npm install -g langflower
langflower
# or point at a folder:
langflower ./my-project
```

Langflower starts a local server and opens the UI in your browser (default
`http://127.0.0.1:4010`). An optional desktop **launcher** can pick folders
and start the same CLI without a terminal — several projects at once, each
on its own port. User manual:
[Desktop launcher](launcher.md). Unsigned
Windows and macOS zips are on
[GitHub Releases](https://github.com/earthdmitriy/langflower/releases)
(tags `launcher-v*`, not the npm `v*` tags). You still need Node.js and
`npm install -g langflower`. On macOS, right-click **Langflower.app** →
Open.

Stop the process with Ctrl+C when you are done. There is no cloud account and
no background daemon.

### Several projects at once

Each folder has one Langflower unless you ask for another. A second
`langflower` in a folder that is already running exits with an error that
names the live instance and its port. `--new-instance` starts another
headless process in that folder.

Different folders use different ports:

```bash
langflower ./project-a -p 4010
langflower ./project-b -p 4011
```

You can also set a port in `.langflower/config.json`; a CLI `-p` / `--port`
overrides that for the current run only.

### Run a workflow without the UI

```bash
langflower run <workflow> --input "<task>"
```

This runs a saved workflow and prints what reaches its Finish node. A run
that stops at a review gate exits with code `2`; continue it with
`--session <id> --reply <node>.<port>`. Questions from `ask_user` are
answered for the agent. Tools that ask for permission are denied unless
you pass `--allow <tool>`. Add `--json` for the whole outcome, and
`--no-session` to keep no session file. Ctrl-C stops the run (exit code
`130`).

## First run in a folder

If the folder has no `.langflower/` directory yet, Langflower creates one with:

- Default config and schemas
- Starter workflows (default open: **starter**)
- Helper skills and a seed custom-node pack under `.langflower/nodes/my-nodes/`

Your own project files are left alone. Later starts reuse the existing
`.langflower/` data.

## Add an LLM provider

Simple nodes and the Fake LLM work without a provider. Live agent runs need an
OpenAI-compatible provider (OpenAI, LM Studio, or similar).

1. Open **Settings** (gear) in the UI.
2. Add a provider and model.
3. Keep API keys in environment variables and reference them from config as
   `{env:VAR_NAME}` — see [Configuration](configuration.md).

## Next steps

- [Using the editor](using-the-editor.md) — run a workflow and answer reviews
- [Workflow ideas](workflows.md) — what to build next
- [Configuration](configuration.md) — providers and permissions
