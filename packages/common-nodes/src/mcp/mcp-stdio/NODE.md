---
kind: guide
owner: common-nodes
covers:
    - 'packages/common-nodes/src/mcp/mcp-stdio/**'
status: current
---

# MCP stdio

Owns **stdio MCP** connect/close. Emits live **`ToolHandle[]`** on `tools` for
LLM / Sub-Agent `tools` ports. Agents consume the tools — they do not spawn or
initialize MCP.

Server `name` = MCP `initialize` `serverInfo.name`. Tool names come from the
server `tools/list` (full inventory). Tool ids: `<mcp_name>__<tool>`. The live
session stays in `invoke` closures. Connect/initialize/build failure → output
port **error** (not silent `EMPTY`). Empty `command` stays inactive.

The node has one field, `command` (multiline text): the full shell CLI used to
launch the server (e.g. `npx ts-scan -mcp`).

`command` may include `{lf_secrets:ID}` (Settings → Global → Secrets) or
`{env:VAR}` (Langflower process environment), for example
`npx some-mcp-server --token {lf_secrets:MY_TOKEN}`. Placeholders are
interpolated before launch; a missing secret or env var fails connect (output
port **error**) without echoing resolved values.

## Ports

| Direction | Port      | Wire type   | Notes                                                                             |
| --------- | --------- | ----------- | --------------------------------------------------------------------------------- |
| In        | `command` | string      | Multiline field. Full shell CLI to launch MCP; `{lf_secrets:ID}` / `{env:VAR}` OK |
| Out       | `tools`   | tool-handle | Wire into LLM `tools` (fan-out OK)                                                |

## Trust

Wiring this node into an agent **is** permission to use it. There is no
Inspector checklist for wired MCP — remove the wire to disable. System MCP from
`langflower.jsonc` is separate (Inspector **Enabled MCP**).
