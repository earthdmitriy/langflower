---
kind: work
owner: docs
covers: []
status: current
---

# 61 — Ship Langflower MCP

**Status:** **landed** 2026-12-12. Target form chosen the same day.
Build the separate `langflower-mcp` described under Target. Shapes A–F
and the score tables under Analysis are the history of that choice.

## Problem

`@langflower/mcp` is a private workspace package. Its bin `langflower-mcp`
is how this repo's Cursor config drives a running app
([`.cursor/mcp.json`](../../../../.cursor/mcp.json) runs
`packages/langflower-mcp/bin/langflower-mcp.js`). The published `langflower`
tarball does not contain that bin
([RELEASE](../../../guides/RELEASE.md): product `files` are `dist`, `bin`,
`ui-dist`, `vendor`, `docs/assets/public`). A person who installed the
product cannot register the same MCP server.

[ADR-024](../../../adr/024-dev-mcp-control-plane-over-internal-ws-bus.md)
scoped the server to dev agents in this repo. It is a stdio adapter over
the internal WebSocket bus. It does not start Langflower. The bus stays
internal. Shipping the adapter in the product build does not by itself
make the bus a stable public protocol.

## What "shipped" means

Someone with the product installed adds one command to an MCP host
(Cursor or the same kind of host). That command speaks MCP on stdout and
drives the local app through the existing allowlist (`workflow.*`,
`workflowSession.*`, `runner.*`, plus the tools already curated in the
package). The host does not need this git checkout or `npm run build -w
@langflower/mcp`.

## Target

A separate command, `langflower-mcp`, ships in the product tarball. The
root package `bin` map gains it next to `langflower`. The bin is a small
shim to an esbuild chunk of `@langflower/mcp`. The package stays private
and is not published on its own.

The host starts that command with the harness, the way it starts any
stdio server. Stdout is MCP framing only. Until the agent asks to
connect, the process is connected to nothing: no default port, no
WebSocket, no second Langflower. The command does not spawn Langflower.

An owned session is two steps, both done by the agent. It starts
`langflower` for that folder. Then it connects `langflower-mcp` to the
instance id. Closing the harness stops `langflower-mcp` and drops the
sockets. The Langflower process stays, so a long task can finish and a
later session can connect and check the result. The agent stops the
instance when the work is done. `langflower run` stays the one-shot
beside this: it exits with the process and does not write an instance
file.

### Instance file

One JSON file per instance, `.langflower/instances/<id>.json`. `id` is
minted at start, not the pid. The file holds `id`, `pid`, `port`,
`token`, `startedAt`, the canonical project path, `openedBrowser`, and
the workflow id last loaded.

`openedBrowser` is the start flag: this process launched a browser.
Closing the tab does not clear it. The process is still the person's
instance. A live "browser socket is connected" fact would need a client
role on the bus, because the MCP client is a WebSocket too. That role is
not part of this form.

The bus config snapshot does not carry the project path
(`buildLangflowerConfigSnapshot`). A port that accepts a socket is not
identity. The server answers `GET /api/instance` with `projectPath` and
`token`, mounted before the UI catch-all. The reader deletes a file when
the pid is dead, or when the pid is alive and the token does not match.

`connect` takes the instance id. The project path on the call defaults
to the canonical path of the MCP process cwd. `langflower start <dir>`
writes into the canonical path of `dir`. The same folder spelled as
`demo-project` and as an absolute path is one key.

### Second start

A plain `langflower start` with a live instance for this folder binds
nothing and exits non-zero. The existing process stays. The error names
that instance's id and port, so the caller can connect to it. The
configured port stays that instance's port.

`langflower start --no-open --new-instance` starts a headless sibling,
binds an ephemeral port, and writes a new instance file. `--port` still
pins a port when the caller wants one. Nothing live means a plain start
binds the configured port, as it does today.

### Sessions

A second instance creates a new session and writes that session.
`.langflower/sessions` stays the one directory. `WorkflowSessionStore.create`
already reads the next ordinal from disk and creates the file only when
that label is free (`createJsonExclusive`, `COPYFILE_EXCL`). Later writes
go to the session that instance created.

### Workflow files

Accepted tradeoff, operator 2026-12-12. Workflow JSON stays one directory,
`.langflower/workflows`. Any instance may save. The save that finishes
last is the file. There is no merge. A person and a background instance
writing the same workflow lose the earlier save.

Save today is `writeFile` in place (`WorkflowService.save`), so two
writers can tear the file. The accepted rule needs a replace: write
beside the file and rename over it, the same shape as `atomicWriteJson`.
A reader then sees the previous file or the new one.

### Connections

One `langflower-mcp` process. Each tool call names an instance id. The
process keeps a socket to every instance it has been asked to use, so
`wait_event` can be in flight on two runs at once.

## Usage scenarios

The host does not offer on-demand stdio MCP. Cursor starts every enabled
server when the project opens and stops it when Cursor quits. Claude Code
spawns a stdio server at session start and keeps it for the session. Tool
search hides schemas. It does not delay the process. A local Langflower
command therefore starts with the harness. Remote HTTP/SSE in Claude Code
can connect on first use. That does not apply to this command.

Who owns the run follows from whether Langflower for this folder is
already running. Each instance writes its file into that folder. The MCP
command reads the files when the agent asks to connect.

### 1. Visitor — the person already has Langflower open

The person is in the app, looking at a workflow. That instance has
written its file into the project directory. Cursor or Claude Code starts
because they asked an external agent for help. The MCP command comes up
with the harness and stays disconnected until the agent asks. The agent
then connects to a live id from this folder.

The agent edits, starts, answers, and activates on the open project. The
person still owns Start and Stop. Closing the chat disconnects the agent.
The canvas and any run stay. A second window does not open.

### 2. Owner — nothing was open

The person never launched Langflower. They work in Cursor or Claude Code.
The agent starts `langflower` for this folder. Nothing is live, so the
process binds the configured port, writes
`.langflower/instances/<id>.json`, and does not open a browser when
`--no-open` is set. The agent connects `langflower-mcp` to that id. The
run exists for the agent.

Closing the harness stops `langflower-mcp`. The Langflower process stays.
A long task can finish after the chat is gone. A later session reads the
instance files, drops the stale ones, connects, and checks the result.
The agent stops the instance when the work is done.

### 3. The same config has to do both

The person writes one MCP entry. They do not get a switch for "start only
when a tool is called," and they do not keep two configs for "I have the
UI open" and "I don't." `langflower-mcp` is that one entry. It does not
start Langflower. The agent reads this folder's instance files. A live
instance is scenario 1: a plain `langflower start` exits non-zero, names
the live id and port, and starts nothing. No live instance is scenario 2.
A second instance beside a live one is an explicit
`langflower start --no-open --new-instance`.

### 4. The person and the agent at the same time

The UI is open and a run is going. The agent is connected to that
instance. Stop in the UI stops the run the agent is driving. A tool from
the agent that stops or switches the workflow is something the person
sees happen. Workflow files stay the project's files.

### 5. Two harnesses, one app

Two Cursor windows, or Cursor and Claude Code, both list Langflower. Each
host spawns its own MCP process. Those processes connect to the same
instance when the agent picks that id. Neither starts a second server.
Quitting one harness drops that visitor. The app and the other harness
stay.

### 6. MCP disabled

The server is turned off in the host's MCP settings. Nothing starts, and
the tools are absent. That is the opt-out. It is not a way to start
Langflower on the first tool call.

### 7. Several instances, different folders and ports

When the harness starts, the person already has more than one Langflower
open. Each instance is a different project folder and a different port.
None of them is "the" Langflower. A busy default port is the wrong
signal: 4010 may be another folder, or this folder may be on another
port.

The command the host spawns belongs to the harness's folder. Each folder
keeps its own instance files, so a busy 4010 in another folder is not
this project. The agent connects to a live id in this folder and leaves
the other folders alone. Closing the harness does not stop that instance
or its run. If this folder has no live instance, the agent starts one,
as in scenario 2.

### CLI one-shot — not part of this epic

A separate case of scenario 2, where the external agent is the owner.
The harness does not use MCP. It runs one saved workflow with the
product CLI:

`langflower run <workflow> --input "<task>"`

That process is the run. It does not attach to the open app, it does not
take the port, and it does not show a canvas. Stdout is the Finish value,
not MCP framing. When the process exits, the run is over. The agent owns
it the whole time. A review gate or other needs-input stop exits with
code 2 so the harness can continue the same session with `--session` and
`--reply`.

This already ships (`langflower run`). It is not a shape to build here,
and it is not a substitute for browsing or editing the open project.
Several of those processes can run at once. Each owns its own workflow
and exits with it. They do not write an instance file and they do not
stay up for a later MCP session.

### Parallel sessions — several instances

Operator, 2026-12-12. Parallel work means parallel Langflower instances,
each with its own port and its own open run. One instance still runs one
workflow at a time: starting or activating another workflow in that
instance stops the one that was going. A second session at the same time
is a second instance.

The folder lists one instance file per live process. The agent starts
another with `langflower start --no-open --new-instance`, then connects
`langflower-mcp` to that id. The sibling creates a new session in
`.langflower/sessions` and writes that session. `langflower run` stays
the one-shot that exits with the run. It is not one of these instances.

## Kept

- The adapter stays in `packages/langflower-mcp`. Server code does not
  grow an MCP server. `GET /api/instance` is an identity fact on the
  existing HTTP server, mounted before the UI catch-all. The outbound
  workflow MCP client (`common-mcp-stdio` / `common-mcp-http`) stays a
  different thing.
- The adapter speaks the internal bus
  ([ADR-024](../../../adr/024-dev-mcp-control-plane-over-internal-ws-bus.md),
  [ADR-012](../../../adr/012-internal-websocket-bus-rest-for-bulk-escape-hatches.md)).
- The MCP process stdout is framing only. The product shim
  [`bin/langflower.js`](../../../../bin/langflower.js) writes
  `Starting Langflower...` on stdout unless the first argument is `eval`,
  `run`, `help`, or a help/version flag. `langflower start` then writes
  `LANGFLOWER_READY` on stdout
  ([`start-command.ts`](../../../../packages/cli/src/start-command.ts)).
  Either line breaks an MCP host. `langflower-mcp` never goes through
  that shim.
- One listener on a given port. One project folder can have several live
  instances, on several ports, one file each under
  `.langflower/instances/`.
- The adapter and the app are the same revision. Tool schemas still come
  from the bus registry plus the exposure policy.
- Release publishes the product tarball and `@langflower/node-sdk` only
  ([RELEASE](../../../guides/RELEASE.md)).
- Headless browser and screenshots stay
  [TBD-006](../../../_work/TBD.md#tbd-006--headless-ui-access-for-agents).

## Out

- A stable public protocol for the bus, or a REST control plane.
- Headless UI, screenshots, Playwright (TBD-006).
- Remote or multi-tenant control
  ([TBD-003](../../../_work/TBD.md#tbd-003--hosted-multi-tenant-cloud-product)).
- Changing the exposure allowlist, except to document the same tools plus
  the instance id on each call.
- The outbound MCP client inside a workflow.
- `langflower run`. That path already exists. It is not a shape to build
  in this epic.

## Acceptance

- `langflower-mcp` is in the product tarball from `pack-release`.
  `@langflower/mcp` is not its own npm package.
- An MCP host can drive a local app of the same build. Stdout of
  `langflower-mcp` has no `Starting Langflower...` and no
  `LANGFLOWER_READY`. Before the agent connects, the process has no
  WebSocket.
- `connect` takes an instance id. The default project path is the
  canonical cwd of the MCP process. A tool call can name a second id
  while `wait_event` is in flight on the first.
- `GET /api/instance` returns `projectPath` and `token`. A file whose pid
  is dead, or whose token does not match the live process, is removed.
- A plain `langflower start` when this folder already has a live instance
  exits non-zero, does not bind a port, and the error names that
  instance's id and port.
- `langflower start --no-open --new-instance` writes a new instance file,
  opens no browser, and listens on an ephemeral port unless `--port` is
  set. The new process creates its session under `.langflower/sessions`.
- A workflow save replaces the file by rename. The save that finishes
  last is the file.
- Closing the MCP process does not stop Langflower. A later MCP process
  reads the instance files and connects to the same id.
- `langflower run` is unchanged and writes no instance file.
- [LANGFLOWER_MCP](../../../reference/LANGFLOWER_MCP.md) and
  [ADR-024](../../../adr/024-dev-mcp-control-plane-over-internal-ws-bus.md)
  say the consumer is a product install. The adapter still does not start
  Langflower.

## Verify

- **Close-out (required):** `npm run format`, then `npm run typecheck`
  and `npm run test` or full `verify`.

## Analysis

History, 2026-12-12. This is how the target was reached. It is not a
second product to build.

The host starts every enabled stdio server when the session starts and
stops it when the session ends. There is no on-demand spawn. Whatever
command is in the MCP config therefore comes up with the harness. A
visitor is an agent on a Langflower the person already opened: closing
the chat must leave the canvas and the run. An owner is an agent that
started Langflower because nothing was open. An owned process stays up
after the harness exits, so a long task can finish and a later session
can check it. One MCP config has to cover both, because the host has one
entry and no lazy-start switch.

Several Langflower processes can already be open, on different folders
and ports. A busy 4010 is the wrong signal. Parallel work, clarified the
same day, means several instances of one folder, each with its own port
and its own open run. One instance still runs one workflow at a time.
`langflower run` already covers one owned run that exits with the
process, and several such processes cover side-by-side runs that do not
stay up. It does not browse or edit the open project.

### Shapes that were compared

### A. `langflower mcp` — attach only

A subcommand on the product CLI, loaded the way `eval` is loaded: a
dynamic import and its own esbuild chunk, so `langflower start` does not
carry the adapter. The shim skips the heartbeat when the first argument
is `mcp`. Stdout is MCP framing. The command connects to
`ws://127.0.0.1:<port>/ws` and exits if nothing is listening.

The person starts the app themselves (`langflower start --no-open`, or
the desktop app). The host config is one command: `langflower mcp`.
Closing the host does not stop the app. A free port means the tools are
dead until the app is open. A fixed port can be another folder.

### B. `langflower mcp` — start or attach

Same subcommand and the same clean stdout. If the port is free, the
process starts the server as a child with `--no-open`. The child's logs
stay off the MCP stdout. If the port is taken, it attaches and does not
spawn.

This was the score winner while parallel work meant one app that stays
up and switches workflows, and while closing the harness was supposed to
stop the child once nothing else was attached. Both readings were
dropped. The child would die with the host, and a taken port is not this
folder. The target keeps the separate lifetimes and lets the agent start
Langflower itself.

### C. Second bin `langflower-mcp` in the product tarball

The root package `bin` map gains `langflower-mcp` next to `langflower`.
The package stays private. The command does not start the app and never
prints the start banner. The target is this binary, plus connect-on-ask,
instance files, and the agent starting `langflower` for an owned or
parallel session.

### D. `langflower start --mcp` in the same process

One process serves HTTP, the WebSocket bus, and MCP on stdout. Logs and
`LANGFLOWER_READY` would have to move to stderr. Closing the host stops
the app, so a visitor and a long task that outlives the chat are both
gone. An operator reading the same day — a headless mode with no
WebSocket means MCP is part of the main package, not a separate adapter —
is a reading of this shape. It did not close the others.

### E. Publish `@langflower/mcp`

Drop `private` and publish the workspace package. Release forbids
publishing workspace packages other than `@langflower/node-sdk`. The bus
and the adapter would be two version lines that must match.

### F. Desktop launcher only

The Rust launcher starts the server and a sidecar MCP process. That
ships MCP for the desktop app. It does not put a command on `PATH` for
`npm install langflower`.

### Comparison

| Shape                                     | Starts the app             | MCP stdout stays clean                             | Host kill stops the app | Product bundle change                          |
| ----------------------------------------- | -------------------------- | -------------------------------------------------- | ----------------------- | ---------------------------------------------- |
| A. `langflower mcp`, attach               | no                         | yes, if the shim skips the heartbeat               | no                      | one lazy chunk on the existing bin             |
| B. `langflower mcp`, start or attach      | yes, unless the port is up | yes, if the child does not write the parent stdout | choose                  | same chunk, plus a child `langflower start`    |
| C. second bin `langflower-mcp`            | no                         | yes, this bin has no start banner                  | no                      | second `bin` entry and a chunk                 |
| D. `langflower start --mcp`, same process | yes                        | only if start logs leave stdout                    | yes                     | MCP code inside the start process              |
| E. publish `@langflower/mcp`              | no                         | yes                                                | no                      | a second npm package, against the release rule |
| F. launcher sidecar                       | yes                        | yes, sidecar stdout                                | launcher decides        | none in the npm tarball                        |

The next table scored an earlier reading of parallel work: one app stays
up, and the agent switches workflows inside it. That reading was
withdrawn the same day. The rows are the score against it. Scenario 6,
the host's disable toggle, did not separate the shapes.

| Shape                | 1 Visitor                | 2-run (CLI)  | 2-session               | 3 One MCP config         | 4 Together                         | 5 Two harnesses                   |
| -------------------- | ------------------------ | ------------ | ----------------------- | ------------------------ | ---------------------------------- | --------------------------------- |
| CLI `langflower run` | no                       | yes, already | no                      | no                       | no                                 | no                                |
| A                    | yes                      | via CLI      | no                      | visitor only             | yes, if the app is already up      | yes                               |
| B                    | yes                      | via CLI      | yes                     | yes, including 2-session | yes                                | yes, with the last-departure rule |
| C                    | yes                      | via CLI      | no                      | visitor only             | yes, if the app is already up      | yes                               |
| D                    | no                       | via CLI      | yes                     | owner only               | only while this process is the app | no                                |
| E                    | same as A                | via CLI      | no                      | visitor only             | same as A                          | same as A                         |
| F                    | only for the desktop app | via CLI      | no for a harness config | no                       | only inside the desktop app        | no                                |

### What the target added on top of C

C alone attaches and does not start anything, so an owned sitting and a
second session depended on the model remembering a port. The target adds
the rules under Target: a file per instance so the agent can tell the
person's window from yesterday's task, a plain start that errors while a
live instance is up, `--new-instance` for a sibling, shared sessions because
`create` already takes the next free label, last-finished workflow save
with a rename replace, and a socket per instance so two waits can be in
flight. The flag on the second start is the cost of not opening a twin
when the model starts Langflower beside an app that is already open.
