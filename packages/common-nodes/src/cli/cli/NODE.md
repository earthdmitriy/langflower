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
on Windows), one step per line or chained with `&&`, no permission ask.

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
