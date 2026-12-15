---
kind: guide
owner: server
covers:
    - 'packages/server/**'
status: current
---

# @langflower/server

Express static shell + **event-driven WebSocket bridge** on
`langflowerWsConfig` (`@langflower/shared/langflower-bus-config`).

## Boundary — keep this package thin

Regression gate: [`tests/unit/package-boundaries/`](../../tests/unit/package-boundaries/).

Server is **transport + project wiring + secrets**. It must **not** grow domain
implementations for agent runtime, KB, crawl, MCP, or LLM providers.

| Server may own                                                                  | Server must **not** own                                   |
| ------------------------------------------------------------------------------- | --------------------------------------------------------- |
| WS bridge / session / HITL pause-reply                                          | Builtin tool handlers, path fence, `postProcess`          |
| Workflow CRUD, palette, bootstrap                                               | KB store / chunk / embed / search                         |
| Config + credential resolve                                                     | SSRF policy, `webFetch`, crawl page persist               |
| Workflow sessions under `.langflower/sessions/` (points at explicit boundaries) | MCP stdio client / tool inventory merge                   |
| Skills read under `.langflower/skills/`                                         | OpenAI (or other) HTTP client adapters                    |
| `buildExecutionContext` **composer** (inject only)                              | Re-implementing factories that belong in tools/nodes      |
| Thin binds (`bind-llm-context.ts`, `bind-embed-context.ts`)                     | New `src/kb/`, `src/crawl/`, `src/mcp/`, `src/llm/` trees |

**Placement rule (agents):** before adding a file under `packages/server/src/`,
ask “is this WS/session/config/secrets, or is it project runtime / provider
logic?” If the latter → put it in `@langflower/tools` or
`@langflower/common-nodes` and **inject** from
[`bridge/build-execution-context.ts`](src/bridge/build-execution-context.ts).
Builtin `ToolHandle[]` wrapping lives in `@langflower/tools`
(`wrapBuiltinToolHandles`); do not restore `bridge/wrap-builtin-tool-handles.ts`.

Normative ownership: [ADR-014](../../docs/adr/014-project-root-harness-i-o.md),
[PRINCIPLES.md § Thin server](../../docs/architecture/PRINCIPLES.md#thin-server--do-not-grow-domain-here).

All application network I/O goes through `@langflower/websocket-bridge`.
HTTP serves the UI shell and two
[ADR-012](../../docs/adr/012-internal-websocket-bus-rest-for-bulk-escape-hatches.md)
bulk hatches: `POST /api/session-uploads` and
`GET /api/session-uploads/:fileId`. Those bytes do not ride the WebSocket.
Skeleton workflows that start from Chat Input wire `message` to `userPrompt`.
Chat Loop `feedback` wires to `feedback`. Both LLM ports accept
`string | user-turn`.

**MCP stdio env.** Config parsing (`config/langflower-config.service.ts`)
accepts an optional `env` object on jsonc `mcp.servers.<id>` with
`kind: "stdio"`; values may hold `{lf_secrets:ID}` / `{env:VAR}` refs. The
server only maps config/secrets: interpolation happens in
`@langflower/tools` (`resolveMcpStdioEnv`) at connect time.
`view_harness_settings` redacts those entries to `envKeys` (names only —
never values or refs), like HTTP `headerKeys`.

## Entry

No `index.ts` — import concrete modules via `package.json` exports:

```typescript
import { createServer } from '@langflower/server/create-server';
import { bootstrapProject } from '@langflower/server/bootstrap';
import { createServerContext } from '@langflower/server/server-context';
```

- `createServer({ projectDir, port?, uiDistPath? })`
- `bootstrapProject(projectDir, { mode?: 'create' | 'force', seedCustomNodes?: boolean })`
- `hasLangflowerProject(projectDir)` — CLI first-run gate
- `createServerContext(projectDir)` — test / advanced wiring

## Layout

```
src/
├── bridge/                          # WS transport + ctx composer
│   ├── attach-langflower-bridge.ts  # ENTRY — subscription order
│   ├── build-execution-context.ts   # inject harness/kb/crawl/llm binds
│   ├── bind-llm-context.ts          # secrets → common-nodes openai factories
│   ├── wire-*-handlers.ts
│   └── …
├── harness/pending-permission-asks.ts  # WS permission HITL only
│   harness/pending-ask-user-asks.ts    # WS ask_user HITL only
├── checkpoint/                      # boundary resolver + run progress; no file store
├── workflow-sessions/               # `.langflower/sessions/` files, actions, autosave
├── api/                             # ADR-012 bulk hatches (`session-upload-routes.ts`)
├── bootstrap/
├── config/
├── session/
├── skills/
├── workflow/
├── palette/
└── create-server.ts
```

**Forbidden layout (do not recreate):** `src/kb/`, `src/crawl/`, `src/mcp/`,
`src/llm/` for domain logic. Those lived here once and were moved out.

Call stack / intent map: [`src/bridge/BRIDGE.md`](src/bridge/BRIDGE.md).

**Arrange.** `editor.arrange.requested` is handled by `applyEditorArrange`
(`workflow/apply-editor-mutation.ts`). The server only composes: it resolves
node definitions, calls the pure `arrangeWorkflow` from `@langflower/shared`,
upserts moved node positions, and broadcasts `editor.updateNodes`. The layout
algorithm does not live here. The Langflower Tools RPC
(`bridge/langflower-tools-rpc.ts`) injects the same intent in-process.
Arrange changes positions only, so it also runs during a run.

**One edit path.** Every change to the open workflow goes through
`applySessionGraphEdit` (`workflow/apply-editor-mutation.ts`): run policy →
runtime instances → one `editor.apply` transaction → the saved workflow follows
the editor. All or nothing. The canvas composers (`applyEditorAddNode`,
`…AddEdge`, `…Paste`, `…UpdateNode`, `…RemoveEdge`, `…RemoveNode`) and the
custom-node hot swap only build a batch for it. A changed input value connects
that input of the same instance to the new value (`connectInputValue`, the
path a new node's values take too); a wired input keeps its wire. Outside a
run, settings alone change the saved node only (the next start builds the
context); the hot swap rebuilds instances.

**Edits during a run.** `applySessionGraphEdit` routes each edit by the run
route. Labels, positions and input values change now: an input value reaches
the running node as its next value. Changed settings reach it as a new run
context (`connectChangedSettings`, built by the run's `contextOf`). An agent
keeps its conversation and uses them from its next turn
(`createLlmSessionCycle$` tells a same-run context change from a new run); a
node without a conversation runs again on its current inputs, as for an input
edit. Rebuilding nodes is refused. Every other graph
edit, such as an output → gate → preview branch or a loop handle that runs a gate,
goes to `runner.applyLiveEdit`, which wires what joins the run now and removes
only nodes added during the run. Agent `tools` wires are passed as `readsLive`
(`@langflower/shared/workflow/live-tool-edit`): agents read them from the live
graph, so the runner records them without wiring them. Removing a node with an
open ask-user or permission question is refused. A new node's context seed is
built lazily from the run's `RunResources` (set by `buildContextSeeds` at start,
released when the run ends).

**Workflow editing tools.** `workflow/edit/` serves the Langflower Tools
`list_workflows`, `read_workflow`, `describe_node_types`, `edit_workflow`,
`read_node` and `edit_node`. `edit_workflow` is topology only.
`parseWorkflowEdits` checks the batch shape; `planWorkflowEdits` checks every
edit on a scratch `RuntimeEditor` (the canvas checks plus the run rules) and
returns a reason per failure; `editWorkflow` then writes the file of a workflow
that is not open, or sends the open one the difference between its graph and
the checked one as one `applySessionGraphEdit`, with the planner's node and
wire ids. Nothing changes unless every edit passes. During a run the result
also names the tools the edit gave the calling agent or took from it
(`callerId`, read through `getLiveWiredTools`). The RPC
broadcasts the open workflow's diff to every tab, then `editor.fit` when nodes
came or went. `readNode` / `editNode` (`workflow/edit/edit-node.ts`) read and
change one node as the inspector does: `uiSchema` settings with their resolved
options, the tool permission table (`buildToolPermissionTableRows`, shared with
the inspector) and inline input values; the open workflow goes through
`applyEditorUpdateNode`, another workflow is saved to its file.
`describeNodeTypes` gives a palette type in full, or only the `parts` asked
for.
`tryNode` (`workflow/edit/try-node.ts`) serves `try_node`: a private instance of
one custom node with a context from `buildExecutionContext`, never added to the
session runtime.

Handler and service code: follow [PRINCIPLES.md](../../docs/architecture/PRINCIPLES.md)
(helpers must shrink call sites — inline trivial one-liners;
[§ Composer entry points](../../docs/architecture/PRINCIPLES.md#composer-entry-points);
[§ Functional error handling](../../docs/architecture/PRINCIPLES.md#functional-error-handling)
— expected failures return `{ ok: false, message }`, do not throw).

## Build

```bash
node build/tools/agent-run.mjs build-package server
```
