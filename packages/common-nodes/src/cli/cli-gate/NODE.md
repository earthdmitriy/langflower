---
kind: guide
owner: common-nodes
covers:
    - 'packages/common-nodes/src/cli/cli-gate/**'
    - 'packages/common-nodes/src/cli/command-events.ts'
status: current
---

# CLI Gate

|              |                   |
| ------------ | ----------------- |
| **Type**     | `common-cli-gate` |
| **Category** | CLI               |

## Summary

A hard gate: each `trigger` runs `command` once in the project folder.
Exit 0 passes `trigger` on `ok`; any other exit sends the exit code and the
end of the output on `fail`. `progress` streams the output to the work log
in batches.

`command` runs in the system shell (`sh`, or `cmd.exe` on Windows). Each
line is a step: a line that does not end with `&&`, `||` or `|` is chained
to the next with `&&`, so a failing step stops the rest.

While a pass runs, the composer shows **Steer**. Sending it kills the
process tree and sends the text on `fail`. Steer applies to the current
pass only. A new `trigger` or Stop also kills the command in flight.

The command runs with the user's rights and no permission ask, like an MCP
stdio command: the workflow's author sets it. When an **agent** sets or tries
the command through Langflower Tools (`edit_node` `inputs.command`, or
`try_node`), the agent's own `bash` permission decides: `deny` refuses it,
`ask` asks the user first (`runner.permission.ask`, showing the command),
`allow` runs it. Adding the node with `edit_workflow` sets no command, so it
asks nothing; wiring a value into `command` is refused unless the agent's
`bash` is `allow` for every command, because the text cannot be asked about. Workflows built by hand are not checked. This check shows a cooperating
agent's commands to the user; it is not a security boundary, because an agent
with Langflower Tools has the highest privilege
([ADR-048](../../../../../docs/adr/048-langflower-tools-is-the-highest-privilege.md)).

## Inputs

| Port      | Type    | Notes                                                     |
| --------- | ------- | --------------------------------------------------------- |
| `trigger` | dynamic | Required. Each value runs the command                     |
| `command` | string  | Inline multiline. One step per line, or chained with `&&` |
| `steer`   | string  | Hidden HITL textarea (`closeOnOutput`)                    |

## Outputs

| Port       | Type                  | Notes                                                      |
| ---------- | --------------------- | ---------------------------------------------------------- |
| `ok`       | passthrough `trigger` | On exit 0                                                  |
| `fail`     | string                | Exit code and the last 8,000 characters, or the Steer text |
| `progress` | string                | Live output for the work log; do not wire it to an agent   |
