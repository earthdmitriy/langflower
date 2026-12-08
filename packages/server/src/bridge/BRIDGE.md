---
kind: guide
owner: server
covers:
    - 'packages/server/src/bridge/**'
status: current
---

# WS bridge — call stack

Transport wiring for `langflowerWsConfig`. Domain logic for workflows lives in
`session/`, `workflow/`, `palette/`, `config/` — this folder mostly
subscribes to bus intents and emits snapshots / deltas.

**Thin server:** do not reintroduce KB/crawl/MCP/LLM implementations under
`packages/server/src/`. Inject from `@langflower/tools` /
`common-nodes` via [`build-execution-context.ts`](build-execution-context.ts)
and [`bind-llm-context.ts`](bind-llm-context.ts). See
[server AGENTS.md](../../AGENTS.md) and
[PRINCIPLES.md § Thin server](../../../../docs/architecture/PRINCIPLES.md#thin-server--do-not-grow-domain-here).

## Entry

```
create-server.ts
  → createServerContext
  → warm custom palette (compile packs or applyEmptyOk)
  → createWsBridge(langflowerWsConfig)
  → attachLangflowerBridge(bridge, context)
  → listenHttpServer  (CLI opens browser only after this returns)
```

Read [`attach-langflower-bridge.ts`](attach-langflower-bridge.ts) first —
it is the composer entry (sibling wire steps, explicit order). Pattern:
[PRINCIPLES.md](../../../../docs/architecture/PRINCIPLES.md) § Composer entry points.

## Attach order

0. **Diagnostic JSONL** — [`bridge-event-log.ts`](bridge-event-log.ts), gated
   by effective `serverLogs`. Writes before other wires so bootstrap frames
   are recorded.
1. **Always-on runner composer** — one `events$` subscribe:
   [`forward-runner-event.ts`](forward-runner-event.ts) (raw frames) →
   session point append ([`wire-runner-handlers.ts`](wire-runner-handlers.ts)
   `appendSessionPointFromRunnerEvent`, only when a workflow session is bound
   and an explicit checkpoint boundary is crossed) → head flush on `done` →
   `onRunSettled`. Independent of connections/runs so initial `pending`
   events during `runner.start()` are not dropped (`events$` is a
   non-replaying Subject). Late clients get backlog via
   `executionFeed.snapshot`.
   See [FOUND_BUGS.md](../../../../docs/bugs/README.md) (pending race).
2. **Connect / disconnect** — [`client-index.ts`](client-index.ts) +
   [`emit-bootstrap.ts`](emit-bootstrap.ts).
3. **Intent handlers** (bus namespaces, in attach order):
    - [`wire-workflow-handlers.ts`](wire-workflow-handlers.ts)
    - [`wire-palette-handlers.ts`](wire-palette-handlers.ts)
    - [`wire-custom-palette-handlers.ts`](wire-custom-palette-handlers.ts)
    - [`wire-config-handlers.ts`](wire-config-handlers.ts)
    - [`wire-project-bootstrap-handlers.ts`](wire-project-bootstrap-handlers.ts)
    - [`wire-editor-handlers.ts`](wire-editor-handlers.ts)
    - [`wire-workflow-session-handlers.ts`](wire-workflow-session-handlers.ts)
    - [`wire-runner-handlers.ts`](wire-runner-handlers.ts)

Broadcast uses [`bridge-outbound.ts`](bridge-outbound.ts) `bridgeEmit`.
Unicast (this tab) uses `clientEmit` plus [`client-index.ts`](client-index.ts).

Detach: unsubscribe root + per-client subs, `clearClientIndex`,
`session.dispose()`.

## Diagnostic bridge logs

When effective `serverLogs` is enabled (merged project > global; omitted
defaults to on), every server process writes an append-only JSONL trace to
`.langflower/logs/<UTC timestamp>-<pid>-<id>.jsonl`. The server attaches this
observer before bootstrap and domain wires, so it records decoded client
intents, broadcast and client-targeted outbound frames (including bootstrap),
connection lifecycle, bridge status, and normalized bridge errors. Settings
Save updates the live enable gate without restart; when disabled, channel
subscriptions stay attached but writes are skipped (no log file until
enabled).

Outbound `runner.port` frames go through `foldFeedLogEvent`. Consecutive
streaming chunks on one lane (`reasoning`, `progress`, `draft`, `shell`,
string `value`) stay in memory as one tuple. The writer appends that line
when the next frame does not merge (including `runner.done` and any other
bus line). `writeServerClosing` and `flush` drop the open series, so a kill
mid-stream omits it. Other bus lines stay one JSONL record each.
`executionFeed.snapshot` is not folded again.

The logger writes `langflower.secrets.save.requested` with payload
`"REDACTED"` (the frame is present so the redact is visible; values and
ids from that payload never hit disk). On `langflower.config.save.requested`
it replaces `apiKey` / `providerApiKeys` the same way. Ordinary fields such
as `token` are not matched. Runtime `ExecutionContext` and credential
resolve never ride this bus — JSONL only records typed bridge frames.
Prompt and tool text remains diagnostic data,
so do not share a log without reviewing it. If the directory or file cannot
be written, the server continues serving and prints one concise stderr
diagnostic instead.

## Bootstrap emit order (connect / reconnect)

Authoritative implementation: [`emit-bootstrap.ts`](emit-bootstrap.ts).

1. `session.state.snapshot` (version + dividers + paletteVisible + selected node + settings; slim — not fat feed)
2. `runner.snapshot`
3. `executionFeed.snapshot`
4. `toolConfig.snapshot`
5. `workflow.list.snapshot`
6. `workflow.current.snapshot` (includes graph + `viewport` when a workflow is active)
7. `workflowSession.list.snapshot`
8. `workflowSession.current.snapshot`
9. `session.ready`
10. `langflower.config.snapshot`
11. `langflower.models.catalog.snapshot` (async after config — does not block palette)
12. Replay in-flight `runner.permission.ask` / `runner.askUser.ask` (if any)
13. `palette.snapshot` (system catalog)
14. `customPalette.snapshot` (warm emit from createServer compile —
    no compile-on-connect; `compiling` only on explicit
    `customPalette.update.requested` / project bootstrap seed)

There is no `runner.checkpoints.snapshot`. Workflow session snapshots follow
`workflow.current.snapshot`.

There is no separate `viewport.snapshot` event — pan/zoom reconnects from
`workflow.current.snapshot` / live `editor.viewport.delta`.

## Intent → wire → domain → outbound

| Intent                                                  | Wire file                         | Domain                                                                            | Typical outbound                                                                  |
| ------------------------------------------------------- | --------------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `workflow.list.requested`                               | `wire-workflow-handlers`          | `workflowService.list`                                                            | `workflow.list.snapshot`                                                          |
| `workflow.load.requested`                               | `wire-workflow-handlers`          | `loadWorkflowIntoSession`                                                         | `workflow.current.snapshot` (+ `workflow.load.failed` / `workflow.load.repaired`) |
| `workflow.saveCurrent.requested`                        | `wire-workflow-handlers`          | `buildSaveCurrentPayload` + save                                                  | current (+ list if catalog changed)                                               |
| `workflow.renameCurrent.requested`                      | `wire-workflow-handlers`          | `renameActiveWorkflow`                                                            | current (+ list)                                                                  |
| `workflow.create.requested`                             | `wire-workflow-handlers`          | `createEmptyWorkflowInSession`                                                    | `workflow.current.snapshot`                                                       |
| `workflow.copy.requested`                               | `wire-workflow-handlers`          | `copyWorkflowToSession`                                                           | current (+ list)                                                                  |
| `workflow.delete.requested`                             | `wire-workflow-handlers`          | `workflowService.delete`                                                          | current + list                                                                    |
| `palette.reload.requested`                              | `wire-palette-handlers`           | `paletteService.reload`                                                           | `palette.snapshot` (system)                                                       |
| `customPalette.update.requested`                        | `wire-custom-palette-handlers`    | `compileAndHotSwapCustomNodes` (UI Update + Langflower Tools RPC)                 | `editor.deleteEdges` + status (if pruned), then `customPalette.snapshot`          |
| `langflower.config.save.requested`                      | `wire-config-handlers`            | `writeSettings` + merge                                                           | `langflower.config.snapshot` + `langflower.models.catalog.snapshot`               |
| `langflower.secrets.save.requested`                     | `wire-config-handlers`            | `writeSecrets`                                                                    | `langflower.config.snapshot` (`secretIds` + `secretsPath`)                        |
| `project.bootstrap.requested`                           | `wire-project-bootstrap-handlers` | `bootstrapProject` force seed                                                     | `project.bootstrap.result` + workflow/customPalette snapshots                     |
| `editor.addNode.requested`                              | `wire-editor-handlers`            | `applyEditorAddNode`                                                              | `editor.addNodes`, status                                                         |
| `editor.updateNode.requested`                           | `wire-editor-handlers`            | `applyEditorUpdateNode`                                                           | `editor.updateNodes`, status, selection                                           |
| `editor.arrange.requested`                              | `wire-editor-handlers`            | `applyEditorArrange` (shared `arrangeWorkflow`; UI button, Langflower Tools, MCP) | `editor.updateNodes` (moved nodes or `[]`), status                                |
| `editor.addEdge.requested`                              | `wire-editor-handlers`            | `applyEditorAddEdge`                                                              | add/delete edges, status                                                          |
| `editor.paste.requested`                                | `wire-editor-handlers`            | `applyEditorPaste`                                                                | `editor.addNodes` then `addEdges`, status                                         |
| `editor.removeEdge.requested`                           | `wire-editor-handlers`            | `applyEditorRemoveEdge`                                                           | `editor.deleteEdges`, status                                                      |
| `editor.removeNode.requested`                           | `wire-editor-handlers`            | `applyEditorRemoveNode`                                                           | `editor.deleteNodes`, status                                                      |
| `editor.viewport.requested`                             | `wire-editor-handlers`            | session graph viewport                                                            | `editor.viewport.delta`, status                                                   |
| `editor.dividers.requested`                             | `wire-editor-handlers`            | session + config persist                                                          | `editor.dividers.snapshot`                                                        |
| `editor.paletteVisible.requested`                       | `wire-editor-handlers`            | session + config persist                                                          | `editor.paletteVisible.snapshot`                                                  |
| `editor.settings.requested`                             | `wire-editor-handlers`            | session settings chrome                                                           | `editor.settings.snapshot`                                                        |
| `editor.selectNode.requested`                           | `wire-editor-handlers`            | `buildSelectedNodePayload`                                                        | `editor.settings.snapshot` (if closing) + `editor.nodeSelected`                   |
| `runner.start.requested`                                | `wire-runner-handlers`            | `runner.start`                                                                    | `runner.started` (broadcast) + live, or `runner.start.failed` (unicast)           |
| `runner.startNode.requested`                            | `wire-runner-handlers`            | `runner.startNode`                                                                | `runner.startNode.started` (broadcast) or `runner.start.failed` (unicast)         |
| `runner.interrupt.requested`                            | `wire-runner-handlers`            | `runner.interrupt`                                                                | `runner.interrupted` (broadcast)                                                  |
| `runner.hitl.event`                                     | `wire-runner-handlers`            | `pushIntoInput`                                                                   | runtime events (+ cold-start `started`)                                           |
| `runner.permission.reply`                               | `wire-runner-handlers`            | `permissionAsks.reply`                                                            | (ask cleared)                                                                     |
| `runner.resume.requested`                               | `wire-runner-handlers`            | resume the bound session point `{ pointId }`                                      | `runner.resume.started` (broadcast) or `runner.resume.failed` (unicast)           |
| `runner.executionFeed.clear.requested`                  | `wire-runner-handlers`            | `clearEventLog` (idle only); also starts an empty feed-log run                    | `executionFeed.snapshot`                                                          |
| `workflowSession.create.requested`                      | `wire-workflow-session-handlers`  | create from the saved workflow file                                               | `workflowSession.list.snapshot` + `.current.snapshot`                             |
| `workflowSession.select.requested`                      | `wire-workflow-session-handlers`  | bind a session, or leave when `sessionId` is null                                 | current snapshot + `executionFeed.snapshot` (latest feed-log run, or `null`)      |
| `workflowSession.delete.requested`                      | `wire-workflow-session-handlers`  | delete one session file                                                           | list + current                                                                    |
| `workflowSession.discardPoint.requested`                | `wire-workflow-session-handlers`  | drop one point                                                                    | `workflowSession.current.snapshot`                                                |
| `workflowSession.replaceSnapshotFromWorkflow.requested` | `wire-workflow-session-handlers`  | load the saved workflow file into the session snapshot                            | current snapshot                                                                  |
| `workflowSession.writeSnapshotToWorkflow.requested`     | `wire-workflow-session-handlers`  | write the session snapshot to the workflow file                                   | current snapshot                                                                  |

Lifecycle gate (`runner.started` / `startNode.started` / `interrupted` /
`resume.started`) uses **`bridgeEmit`** so every open tab updates Run/Stop.
`runner.resume.failed`, `runner.start.failed` and `workflow.load.failed` stay
**`clientEmit`** (error to the requester). `runner.start.failed` carries
`busy`, `session`, `chat-entry` (every part starts at a chat input; start it
with `runner.hitl.event` instead) or `missing-node`.

Exception — agent activation (`activate-workflow-switch.ts`, scheduled from
the Langflower Tools RPC `workflow.activate` case after the tool result
returns): there is no browser requester, so `workflow.load.failed` /
`workflow.load.repaired` **broadcast** on that path. The switch mirrors the
topbar stop-then-load sequence server-side (stop run → leave session → load →
fresh session → `setCurrentWorkflowId` → full snapshot sync incl. catalog).

Outbound helpers: [`bridge-outbound.ts`](bridge-outbound.ts)
(`clientEmit` / `bridgeEmit`).

## Shared siblings

| File                         | Role                                    |
| ---------------------------- | --------------------------------------- |
| `inbound-guards.ts`          | `isInboundEvent`                        |
| `client-index.ts`            | WeakMap of connected clients            |
| `langflower-bridge.types.ts` | `LangflowerBridge` / `LangflowerClient` |

Protocol registry:
[`packages/shared/src/langflower-bus-config.ts`](../../../shared/src/langflower-bus-config.ts).
High-level sync model: [docs/architecture/ARCHITECTURE.md](../../../../docs/architecture/ARCHITECTURE.md)
§ WebSocket Protocol.
