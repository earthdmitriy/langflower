---
kind: guide
owner: shared
covers:
    - 'packages/shared/**'
status: current
---

# @langflower/shared

Langflower's domain kernel: co-versioned WS protocol/config, persisted workflow
and workflow-session shapes, project configuration types, and small deterministic
helpers shared by server, UI, CLI, MCP, and tests. **No filesystem/network I/O,
Angular, or server orchestration,** except
[`instance-files.ts`](src/instance-files.ts). That module reads and writes
`.langflower/instances/` and probes `GET /api/instance`. It lives here because
the package DAG lets neither `@langflower/server` nor `@langflower/mcp` depend
on the other, and both must share one registry.

This package integrates domain shapes owned by lower-level packages; it does not
own every type it references. Node authoring contracts and palette definition
shape originate in `@langflower/node-sdk`; runner event/status and graph
identity types originate in `@langflower/runtime`; frame transport originates in
`@langflower/websocket-bridge`.

## Entry point

**No `index.ts`** — barrels are forbidden ([PRINCIPLES.md](../../docs/architecture/PRINCIPLES.md)).
Import concrete modules from `src/` by path within the package or via
`package.json` `exports` (`@langflower/shared/types/langflower-workflow`,
`@langflower/shared/langflower-config/settings-draft`,
`@langflower/shared/langflower-bus-config`, …). Do not restore
`src/langflower.ts`.

## Dependencies and owners

Actual runtime dependencies:

- `@langflower/node-sdk` — reactive definition and UI-schema option
  types used by palette/config projections.
- `@langflower/runtime` — `NodeId` / `RunId`, persisted edge shape, runner
  status/events, and seed/runtime protocol types.
- `@langflower/websocket-bridge` — typed bus registry and client API.
- `rxjs` — pure request/wait composition in `langflower-ws-waits.ts`.

Ownership outside this package:

- Node factories, port metadata, passthrough/bypass authoring contracts:
  `@langflower/node-sdk`.
- Runtime graph binding, runner behavior, event production:
  `@langflower/runtime`.
- Built-in node implementations and provider adapters:
  `@langflower/common-nodes`.
- Filesystem, session state, workflow CRUD, palette compilation, secrets, and
  bridge handler orchestration: `@langflower/server`.
- UI projections and ngDiagram conversion: `@langflower/ui`.

Do not import `@langflower/common-nodes`, server, UI, CLI, or MCP from production
shared code.

## WebSocket bus types

[`langflower-bus-config.ts`](src/langflower-bus-config.ts) uses `@langflower/runtime`
types **as-is** in `message<>()` — no mirror interfaces, no payload type aliases.
This is deliberate: runtime method shape changes should fail fast at compile time
across server and UI instead of being hidden behind DTO adapters that can drift.

The bus registry is an **internal, co-versioned** protocol for Langflower packages,
not a public stable WebSocket API. Keep transport defaults (`/ws`, port `4010`)
with the registry so client and server share one source of truth. Each partial
config owns a unique event namespace prefix (`editor.*`, `runner.*`,
`session.*`, `palette.*`, `workflow.*`, `workflowSession.*`) before the
final route merge.

**Workflow manager (`workflowManagerConfig`):** several tabs can share one server
session. Workflow state sync uses **broadcast snapshots**
(`workflow.list.snapshot`, `workflow.current.snapshot`) — not command-reply events.
See JSDoc on `workflowManagerConfig` in `langflower-bus-config.ts`.

**State sync overview** (on `langflowerWsConfig`): session, workflow,
workflow sessions, and palette are **snapshot-only** (full slice replace).
Runtime execution on the graph uses **snapshot + event-sourcing** —
`executionFeed` on reconnect, then live `runner.*` events only.

`SessionReadyPayload` and `ExecutionProgressStatus` live in
[`types/langflower-server.ts`](src/types/langflower-server.ts). Snapshot payloads
live in [`types/langflower-bootstrap.ts`](src/types/langflower-bootstrap.ts);
workflow, editor, palette, config, and workflow-session
payloads stay in their corresponding `types/` modules. JSON conversion and
the workflow fingerprint stay under `checkpoint/`.

**WS wait helpers** ([`langflower-ws-waits.ts`](src/langflower-ws-waits.ts)): pure
RxJS request/wait helpers over a `langflowerWsConfig` client (no filesystem).
Used by integration tests and `@langflower/mcp`. Workflow intents share one
internal composer (subscribe → `next` → evidence `filter` → `take(1)`). Save
waits for pristine active current; delete waits for id-absent list;
`requestWorkflowLoadSnapshot` is the documented next-emission exception.

## Layout

```
src/
├── checkpoint/
│   ├── json-value.ts                 # JSON-safe conversion for points and node state
│   └── workflow-fingerprint.ts       # deterministic workflow fingerprint
├── constants/
│   └── defaults.ts                   # port, tool config, divider defaults/clamps
├── execution/
│   └── derive-run-settle-outcome.ts  # pure execution terminal-status helpers
├── langflower-config/
│   ├── merge-langflower-config-layers.ts
│   ├── merge-provider-model-options.ts
│   ├── parse-default-chat-model.ts
│   ├── resolve-server-logs-enabled.ts
│   ├── resolve-ui-schema-options.ts
│   ├── resolve-wired-tool-options.ts
│   ├── secret-id.ts
│   └── settings-draft.ts
├── types/
│   ├── config.ts
│   ├── langflower-bootstrap.ts
│   ├── langflower-config.ts
│   ├── langflower-custom-palette.ts
│   ├── langflower-editor.ts
│   ├── langflower-palette.ts
│   ├── langflower-project-bootstrap.ts
│   ├── langflower-server.ts
│   ├── langflower-workflow.ts
│   └── workflow-session.ts           # session file, points, bus payloads
├── workflow/
│   ├── arrange/                      # arrange-workflow.ts: pure canvas auto-layout
│   └── is-same-workflow-document.ts  # equality ignoring graph.viewport
├── langflower-bus-config.ts          # typed internal WS registry
├── langflower-ws-waits.ts            # pure request/wait helpers (tests + MCP)
```

## Workflow arrange

[`workflow/arrange/arrange-workflow.ts`](src/workflow/arrange/arrange-workflow.ts)
is a self-contained pure module: persisted workflow graph (+ node definitions
for port metadata) in, the same graph with new `ui.position.x/y` out. It
imports only types; nothing else in the package depends on it.

- Sizes and port anchors are **modelled** from persisted size, the definition's
  port configs and a row-height model (`node-geometry.ts` owns every constant);
  nothing is measured. Wires are modelled as rectilinear polylines
  (`layout-metrics.ts`) and used only to count crossings.
- Pipeline: weakly connected components → strongly connected components
  (loops, nested recursively, `block-layout.ts`) → layered layout of the
  condensed DAG (`layered-layout.ts`). A loop's return nodes go to a lane below
  its main row. Two lane placements and each plausible loop entry are tried;
  the fewest overlaps, then crossings, wins.
- Deterministic (ids break every tie, input order is irrelevant), idempotent,
  never resizes nodes, and keeps the input's top-left corner. It always
  arranges (no quality gate): a button that silently does nothing reads as
  broken, so `report.before` / `report.after` only inform.
- A loop is entered through the member whose returning wires land on
  multi-input ports (feedback), not on a single data port.
- Corpus test over the shipped workflows with real definitions:
  `packages/server/src/workflow/arrange-corpus.test.ts`.

## Project configuration types

[`types/langflower-config.ts`](src/types/langflower-config.ts) owns the
`langflower.jsonc` shapes. `LangflowerMcpStdioServerConfig` carries an
optional `env` (variable → value map; values may hold `{lf_secrets:ID}` /
`{env:VAR}` refs), mirroring HTTP `headers`. It is a structural twin of
common-nodes `SystemMcpStdioEntry` (package DAG); parsing lives in server,
interpolation in `@langflower/tools` (`resolveMcpStdioEnv`) — shared only
holds the type.

## Package boundary

- Production shared code may import only its declared runtime dependencies and
  relative in-package paths.
- Do not move catalog lookup, node implementation, runtime graph behavior,
  server session orchestration, or UI projection logic into shared.
- Keep `langflower-bus-config.ts` payloads expressed in the owning domain types;
  do not add mirror DTOs.

## Type safety

- Prefer **utility types** and **type guards** over `as`.
- Every `as` cast needs a strong, reviewable reason (see [docs/architecture/PRINCIPLES.md](../../docs/architecture/PRINCIPLES.md)).
- **Reuse existing types** — do not add parallel shapes that mirror an exported type.
  Extend with intersection (`OriginalType & { readonly extra: T }`) when a field is
  genuinely local.
- Exception: DAG-forced twins of tools/compiler contracts stay copies until
  the DAG flips
  ([ADR-039](../../docs/adr/039-dag-forced-twins-stay-copies-until-the-dag-flips.md)).
  Do not import tools or compiler from shared to collapse them.

## Rules

- All exported shapes use `readonly` fields.
- **WebSocket:** keep frame typing in `langflower-bus-config.ts` and decode through
  `@langflower/websocket-bridge`; add service-boundary guards where payloads cross
  into filesystem, runtime, or UI state.
- Change the owning type and every affected co-versioned consumer in the same
  change; do not introduce a temporary parallel payload.
- **Found bugs:** execution/domain bugs fixed here → log in
  [docs/bugs/README.md](../../docs/bugs/README.md).

## Build

```bash
node build/tools/agent-run.mjs build-package shared
```
