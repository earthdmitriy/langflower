---
kind: guide
owner: mcp
covers:
    - 'packages/langflower-mcp/**'
status: current
---

# @langflower/mcp

**stdio MCP server** so Cursor (and similar hosts) can observe and drive a
**running** local Langflower instance over the internal WS bus
([ADR-024](../../docs/adr/024-dev-mcp-control-plane-over-internal-ws-bus.md)).
The same bin ships in the product tarball as `langflower-mcp`. It does not
start Langflower. It opens no WebSocket until a tool call names an instance
id from `.langflower/instances/`.

**Agent how-to:** [docs/reference/LANGFLOWER_MCP.md](../../docs/reference/LANGFLOWER_MCP.md)
(connect, observe, run, HITL, troubleshooting).

## Boundary

- **Owns:** MCP stdio handshake, exposure policy, codegen of tool meta from
  `langflower-bus-config.ts`, wait/correlation for broadcast intents
  (`intent-wait-map.ts` + `intent-wait-predicate.ts` field predicates).
- **Must not:** grow server domain logic; start/stop Langflower by default;
  expose `editor.*` canvas mutations (policy deny) except the single
  `ACTION_INTENT_ALLOWLIST` entry `editor.arrange.requested`.
- **Depends on:** `@langflower/shared` (`langflowerWsConfig`, waits, feed /
  runner snapshot payload types), `@langflower/websocket-bridge`
  (`createClient`). No direct `@langflower/runtime` — runner event/status
  types come from shared payload indexed aliases (`runtime-event-types.ts`).
- **Not** the outbound MCP client used inside workflow runs
  (`common-mcp-stdio` / `common-mcp-http` / jsonc `mcp.servers`).

## Usage (short)

1. Start Langflower: `langflower start ./demo-project` (or `npm run dev`).
   A second start in that folder exits with an error that names the live
   id and port. `--new-instance` starts another headless process.
2. Cursor MCP entry (see repo `.cursor/mcp.json`) runs `langflower-mcp`.
   The process stays idle until a tool names an instance.
3. Call `list_instances`, then `ensure_connected` with that `instanceId`.
   Every other tool takes the same `instanceId`.
4. For run telemetry prefer `get_execution_feed_tail` over
   `wait_event(mode=next)`.

Do **not** add a `wait_session_ready` tool. `ensure_connected` already
waits once; a second `waitSessionReady` on the hot `session.ready`
Subject hangs (BUG-2026-07-14).

Stdio accepts **Content-Length** (CRLF and LF header ends) and **newline JSON**;
replies echo the peer's last inbound framing (Cursor host uses newline).
The parse path is a DAG twin of `@langflower/tools` `mcp-stdio-frame-parser.ts`
— do not import tools here. Parity:
`packages/tools/src/mcp/mcp-stdio-frame-parser.parity.test.ts`.

The WebSocket URL comes from the instance file (`port` in
`.langflower/instances/<id>.json`). `projectPath` on a tool overrides the
process cwd. There is no default port.

After rebuild: restart the Cursor MCP server `langflower`.

## Auto-expose

Allowlisted client→server keys (`workflow.*`, `workflowSession.*`, `runner.*`) become tools after
`npm run build -w @langflower/mcp` (codegen + `Object.keys` reflection). Expand
or shrink surface in `src/mcp-exposure-policy.ts` only.

## Headless UI

Playwright / screenshots: [TBD-006](../../docs/_work/TBD.md#tbd-006--headless-ui-access-for-agents).
