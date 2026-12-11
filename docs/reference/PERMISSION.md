---
kind: reference
owner: docs
covers:
    - 'packages/tools/src/permission.ts'
    - 'packages/tools/src/path-sandbox.ts'
    - 'packages/server/src/workflow/edit/shell-command-gate.ts'
    - 'packages/server/src/workflow/edit/try-node.ts'
    - 'packages/server/src/workflow-call/run-workflow-call.ts'
    - 'packages/common-nodes/src/flow/workflow-call/node.ts'
    - 'packages/common-nodes/src/cli/shell-command-nodes.ts'
status: current
---

# Permission model

Who may run a command, and who answers when a command needs a yes or no.
One function, `decide(agent, call)`. The Inspector table is the only
control.

**Status:** current. `decide` is the permission decision. A Foreman wired to
an `allow` agent reviews that agent's command text. The person still answers
`ask`.

## What we balance

Three aims, pulled against each other. The [required shape](#required-shape)
is the resolution.

**UX, including observability.** The user looks in one place, the
Inspector table, and can tell who will decide before the run and who
decided after. The feed names the rule that fired, including the pattern,
and the answerer: the person, or which agent's Foreman. One command gets
one question. A task that needs a command can finish: `deny` is not how a
weaker agent is kept in line, because then the task comes back unfinished.

**Security.** A command runs only after the check the user set. A `deny`
agent cannot get the command run by calling someone else. A caller whose
commands are reviewed by a model still reviews the callee's command text
when the callee would otherwise run it or review it with its own, softer
model. A cell that asks a person is not satisfied by a model. There is no
OS sandbox. `allow` plus code that runs in the server process remains
trust.

**Simplicity.** One `decide`. The direct caller, which the call already
has. One recipient for a question, not two approvals joined together. No
second control, and no gate added per node type. The project floor and
bash patterns stay. Presets write the same table.

## Policies

The Inspector cell is `deny`, `ask`, or `allow`. The project floor clamps
every cell. The table cannot loosen the floor. Patterns stay: `git diff*`
may be `allow` while `*` is `deny`.

| Policy      | Inspector                                     | Who decides a text command                                                           |
| ----------- | --------------------------------------------- | ------------------------------------------------------------------------------------ |
| `deny`      | `deny`                                        | Nobody. The command is refused.                                                      |
| `ask human` | `ask`                                         | The person.                                                                          |
| `allow`     | `allow`, no Foreman on that agent             | The command runs.                                                                    |
| `ask LLM`   | `allow`, and a Foreman is wired to that agent | That Foreman. Later this may be a decision model. It is not a second Inspector cell. |

`ask LLM` reviews command text only. A launch with no command text has
nothing to show the model.

## decide

`decide(agent, call)` returns allow, refuse, or ask. The feed names the
rule.

| Call                                                                                                                                                                                                                                                                          | Result                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Builtins other than `bash`. Authoring, including `edit_node` storing a CLI command. A tool the user already wired, called without a shell-command argument. `try_node` of a builtin that does not run a command and does not start another workflow. The user pressing Start. | Allow. The file fence still applies. `bash` is not consulted.                                                                                                                                                                                                                                                                                                                                       |
| `bash`, CLI `try_node`                                                                                                                                                                                                                                                        | Resolve `bash` for that text, then the [required shape](#required-shape) if this agent was called. `deny` refuses. `ask human` waits for the person, unless the direct caller is `ask LLM`: then that caller's Foreman answers. `allow` runs inside the floor, and under an `ask LLM` caller that Foreman answers. `ask LLM` waits for that agent's Foreman, unless the direct caller is `ask LLM`. |
| No command text: `compile_custom_nodes`, custom `try_node`, MCP stdio start, `activate_workflow`, a wire into CLI `command`, raising any table including the caller's own                                                                                                     | Allow only when every `bash` rule is `allow`. Otherwise refuse. Nothing to ask, and nothing to show a Foreman.                                                                                                                                                                                                                                                                                      |
| A further workflow call                                                                                                                                                                                                                                                       | `deny` on the caller refuses the call. Any other caller policy may call. Commands inside the callee then follow the required shape.                                                                                                                                                                                                                                                                 |

Storing a CLI command is authoring. Running it is a launch. `edit_node`
stores the text. `try_node` of that command is the launch.

A user-placed node, and a CLI command the user typed, are the author's.
The harness does not read a custom node body and prove it safe. Compiling
that node, or probing it with `try_node`, is a no-text launch.

### File fence

Paths stay under the project root, or under `harness.allowedRoots`.
`DEFAULT_DENY` always includes `.git/`, `node_modules/`, and
`.langflower/secrets/`, plus `harness.denyPaths`. File tools cannot write
`.langflower/workflows/`, `langflower.jsonc`, `config.json`, `schemas/`,
`sessions/`, `.cache/`, or `logs/`. This is a path bound. It is not a
second permission decision, and it does not read `bash`.

### Headless

`langflower run` has no person. `ask human` is denied unless `--allow`
names the tool. `--allow` does not turn `deny` into allow, and it does not
skip a Foreman on `ask LLM`.

## Required shape

Who decides the callee's text command. Rows are the direct caller's
policy. Columns are the callee's. One level.

| Caller \ callee  | deny | ask human      | ask LLM        | allow          |
| ---------------- | ---- | -------------- | -------------- | -------------- |
| deny             | deny | deny           | deny           | deny           |
| ask human        | deny | ask human      | ask LLM callee | allow          |
| ask LLM          | deny | ask LLM caller | ask LLM caller | ask LLM caller |
| allow            | deny | ask human      | ask LLM callee | allow          |
| no calling agent | deny | ask human      | ask LLM callee | allow          |

`ask LLM caller` is the caller's Foreman. The callee's Foreman is not also
asked. `ask LLM callee` is the callee's own Foreman. `ask human` is the
person on the open run's composer. When the direct caller is `ask LLM`,
that caller's Foreman answers instead, including a callee whose bash is
`ask`.

A `deny` row does not run the callee. The call is refused.

The same workflow started by itself uses the last row. Started under an
`ask LLM` caller, its text commands are reviewed by that caller. Started
alone, `ask human` waits for the person.

## Observability

Every decision shows up in the feed:

- the rule that fired, including the pattern when one matched
- the result: allow, refuse, or waiting
- the answerer, when there is one: the person, or which agent's Foreman

A refusal names the rule. An `edit_node` refused for setting `rolePreset`
or `toolPermissions` also names those settings, and names any other fields
in that call that were left unchanged. Two models are not asked about the
same command, so the feed has one verdict to show.

## Related

- [ADR-048](../adr/048-langflower-tools-is-the-highest-privilege.md) — the
  code until this page is implemented. In-process code stays trust. This
  page does not add a sandbox.
- [FOREMAN](FOREMAN.md) — observation and steer. A wired Foreman also
  reviews command text when the agent's bash cell is `allow`.
- [Langflower Tools](../../packages/common-nodes/src/langflower-tools/NODE.md),
  [CLI](../../packages/common-nodes/src/cli/cli/NODE.md),
  [Workflow call](../../packages/common-nodes/src/flow/workflow-call/NODE.md).
- [Workflow call reference](WORKFLOW_CALL.md) — the call faces.
- [Permission escalation ops](../product/use-cases/permission-escalation-ops.md)
  — explore, write, and bash as separate graph stages.
