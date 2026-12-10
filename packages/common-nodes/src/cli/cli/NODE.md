---
kind: guide
owner: common-nodes
covers:
    - 'packages/common-nodes/src/cli/cli/**'
status: current
---

# CLI

|              |              |
| ------------ | ------------ |
| **Type**     | `common-cli` |
| **Category** | CLI          |

## Summary

Runs `command` in the project folder on Start, and again on each `run`
value; a newer run stops the one in flight. Exit 0 sends the standard
output on `output`. Any other exit is the node's error, with the exit code
and the end of the output. To branch on a failure, use
[CLI Gate](../cli-gate/NODE.md).

`command` follows the CLI Gate rules: the system shell (`sh`, or `cmd.exe`
on Windows), one step per line or chained with `&&`, no permission ask. When
an agent sets or tries the command through Langflower Tools (`edit_node`,
`try_node`), its own `bash` permission decides: `deny` refuses it, `ask` asks
the user first. An agent cannot wire a value into `command` with `edit_workflow` unless its
`bash` is `allow` for every command: the text cannot be checked, so it sets the
command with `edit_node`. Workflows built by hand are not checked. This check shows a cooperating
agent's commands to the user; it is not a security boundary, because an agent
with Langflower Tools has the highest privilege
([ADR-048](../../../../../docs/adr/048-langflower-tools-is-the-highest-privilege.md)).

## Inputs

| Port      | Type    | Notes                                                     |
| --------- | ------- | --------------------------------------------------------- |
| `command` | string  | Inline multiline. One step per line, or chained with `&&` |
| `run`     | dynamic | Optional. Each value runs the command again               |

## Outputs

| Port       | Type   | Notes                                                  |
| ---------- | ------ | ------------------------------------------------------ |
| `output`   | string | Standard output on exit 0, trailing whitespace trimmed |
| `progress` | string | Live output for the work log                           |
