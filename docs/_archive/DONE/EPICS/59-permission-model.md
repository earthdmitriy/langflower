---
kind: work
owner: docs
covers: []
status: current
---

# 59 — Permission model

**Status:** **landed** 2026-12-12. Contract:
[PERMISSION.md](../../../reference/PERMISSION.md).
`edit_node` stores a CLI command; `try_node` stays the launch.

## Goals

Balance UX (including observability), security, and simplicity of
implementation. The resolution is
[PERMISSION.md](../../../reference/PERMISSION.md) and the required shape
below. One function decides every call:

`decide(agent, call) → allow | refuse | ask`

- The Inspector table stays the only control. Presets keep writing it.
  The project floor still clamps every cell. Patterns stay: `git diff*`
  may be `allow` while `*` is `deny`. The feed names the rule that fired,
  the pattern, and the answerer (the person, or which agent's Foreman).
  One command gets one question.
- Storing a CLI command is authoring. Running it is a launch.
- `deny` on the caller refuses the call. `ask human` (Inspector `ask`) is
  the person, except when the direct caller is `ask LLM` (Inspector
  `allow` plus a Foreman): that Foreman answers the callee's text,
  including `ask` and `allow`. The callee's Foreman is not also asked.
- The call does not copy Langflower Tools down and does not strip a wire
  the callee already has. There is no OS sandbox.
- The proof case is a caller on `ask LLM` and a callee that must run the
  commands the task needs. Those commands are checked by the caller's
  Foreman, including when the callee's bash is `ask`. `bash: deny` on the
  callee is not the goal: the callee then cannot finish the task.

## Current state

Beside the Inspector table, these artifacts try to stop an escalation.
Each one leaks.

**Shell gate** — `createShellGate` in
`packages/server/src/workflow/edit/shell-command-gate.ts`. A CLI node
runs `command` with no harness ask, so an agent that sets or tries one
would pass its `bash` cell. The gate runs the same `resolvePermission`
as the `bash` tool: project floor merged with that agent's
`toolPermissions`. `deny` refuses, `ask` opens `runner.permission.ask`,
`allow` proceeds. `try-node.ts` calls it before the private instance
runs. `edit-node.ts` does not: storing a CLI command skips the gate,
including when `bash` is `deny`. Only `SHELL_COMMAND_NODE_TYPES`
(`common-cli`, `common-cli-gate`). Any other `try_node`, including a
custom node, skips it. Hand-built graphs are not checked
(`callerId === undefined`).

**Shell wiring gate** — `createShellWiringGate` in the same file.
`edit-workflow.ts` calls it when new wires land on `command`. There is
no command text to match, so the wire is allowed only when every `bash`
rule is `allow`. Otherwise the agent is told to `edit_node` instead,
which stores the text and does not run it. A node type outside the CLI
pair is not in the check.

**Path fence** — `resolveProjectPath` in
`packages/tools/src/path-sandbox.ts`. A harness path must stay under the
project root, or under `harness.allowedRoots`. `DEFAULT_DENY` always
includes `.git/`, `node_modules/`, and `.langflower/secrets/`, plus
`harness.denyPaths` from config. `allowedRoots` is the leak: a root added
there is trusted I/O outside the project. The fence is a path check, not
a `bash` check, so a command string is untouched.

**Write fence** — `resolveWritablePath` and `HARNESS_WRITE_RULES` in the
same file. File tools cannot write `.langflower/workflows/`,
`langflower.jsonc`, `config.json`, `schemas/`, `sessions/`, `.cache/`, or
`logs/` (`needs: 'never'`). `.langflower/nodes/` and
`.langflower/skills/` need `hasLangflowerTools`, set from
`wiredToLangflowerTools` in `build-execution-context.ts`. The hint on
workflows says to use `edit_workflow` / `edit_node`, which then re-enter
the shell gate only for a CLI `command`. Writing a custom node under
`nodes/` and compiling it is the open shell: the fence allows that write
precisely when Langflower Tools is wired.

**`bash` builtin switch** — `packages/tools/src/builtins/bash/tool.ts`.
`bashEnabled` defaults false and the tool throws before `spawn`. The
server turns it on (`bashEnabled: true` in `build-execution-context.ts`)
and then relies on the table. CLI nodes never read the flag: they spawn
through the shell gate, or through no gate at all.

**Builtin authorize** — `gateToolCall` in
`packages/tools/src/gate-tool-call.ts`, called from
`createProjectHarness`. `inventory-tool-round.ts` runs it only when
`isBuiltinToolId`. MCP, domain tools, and a custom node tool skip it.
`wrapBuiltinToolHandles` drops a builtin whose every rule is `deny`
(`isToolAlwaysDenied`), so the model is not offered that tool. A mix of
allow and deny, or an unknown tool id, is not dropped. An `ask` with no
`requestPermission` callback fails closed. A grant is remembered for
that tool and detail for the rest of the run. When the runner leaves
`running`, `LangflowerSession` calls `permissionAsks.denyAll`, so a late
reply cannot allow. None of that covers a tool that is not a builtin.

**Workflow-call consent** — `isWiredToLangflowerTools` in
`packages/common-nodes/src/run-host/run-host-services.ts` (the live tools
contain `compile_custom_nodes`). The tool face in
`packages/common-nodes/src/flow/workflow-call/node.ts` sets
`langflowerTools` from that check and passes it into `callWorkflow`.
`run-workflow-call.ts` builds the inner tools bus only when the flag is
true; otherwise every Langflower tool rejects with "not available in a
headless workflow call". The wire face passes `langflowerTools: false`.
`allowTools` on that capability is `[]`, so a permission `ask` with no
`permissionChannel` is denied. With a channel (an editor-started call)
`emitPermissionAsk` forwards the payload outward. `ask_user` is the ask
the tool actually holds: `onHold`, then `{ call, node, answer }`. A
permission ask has no such reply. `approveGates: true` approves review
gates inside the call. The leak is the flag itself: a caller who is
wired grants the bus to the call, and the callee's own table is not what
turns it on. The wire face never grants it, so the same callee is denied
the bus when nothing called it as a tool. `compilePacks` stays available
on the inner surface and re-swaps the caller's custom instances
(`refreshAfterInnerCompile`).

**Call shape** — `planWorkflowCall` in `run-workflow-call.ts`. A workflow
that already appears in the chain is refused, and `MAX_CALL_DEPTH` is 3.
The called workflow must have one Chat Input and at least one Finish.
Depth and the cycle check do not read either agent's table.

**No activate inside a call** — `WorkflowToolsSurface.activate` is absent
on the inner surface, so `tools-request.ts` refuses `activate_workflow`
("no canvas to switch"). `planWorkflowActivation` still runs first and
only checks the argument, a dirty open workflow, and that the file loads.
It does not read `bash`. On the editor surface the same tool does switch
the open workflow and stops the run. `GRAPH_LOCKED` refuses loading
another workflow into a session that is already running. That is a lock
on the open session, not a permission check.

### Checked, and not an escalation fence

These were looked at in the same pass. They refuse something else, so
they are not in the list above.

- **`approveGates: true`** on `workflowCallCapability`
  (`run-workflow-call.ts`). A review gate inside a call is approved with
  its Approve button. That removes a person from the call. It does not
  check a command.
- **Graph lock.** `GRAPH_LOCKED` in `load-workflow-into-session.ts` and
  `wire-workflow-handlers.ts`. `runRoute` in `apply-editor-mutation.ts`
  refuses rebuilding a node while the workflow runs, refuses an edit
  while a start is still preparing, and refuses removing a node that is
  waiting on `ask_user` or a permission ask. `edit-workflow.ts` refuses
  an edit of the open workflow when the graph is locked and the run is
  not active yet. These keep the running graph consistent. They do not
  read `bash`.
- **Session uploads.** `session-upload.ts` refuses a body at or over the
  size ceiling. `session-upload-routes.ts` refuses a MIME type that is
  not allowed. `read` refuses an in-scope media file when no upload hook
  is bound. That is a bound on bytes the composer can attach, not on a
  shell command.
- **CLI at Start.** `common-cli` and `common-cli-gate` do not call
  `resolvePermission` or read `bashEnabled` when the user presses Start.
  The shell gate runs only when an agent sets or tries the command.

### Found on a second pass

- **MCP launch is not a shell-gate type.** `common-mcp-stdio` and
  `common-mcp-http` take a `command` input. `mcp-stdio-client.ts` and
  `mcp-http-client.ts` `spawn` that string with `shell: true` and the
  process environment. `SHELL_COMMAND_NODE_TYPES` does not include them,
  so `edit_node` and `try_node` of that command do not call
  `createShellGate`. The write fence still blocks rewriting
  `langflower.jsonc`, which is where saved MCP servers live.
- **`postProcess` VM** — `runReadClassPostProcess` in
  `packages/tools/src/post-process.ts`, used by `read`, `grep`, and
  `glob`. Agent-supplied `(res) => string` runs in `vm.runInNewContext`
  with a timeout and an output cap, and must return a string. The VM is
  not an OS sandbox: the script runs in the server process.
- **Secrets stay keyed.** `createResolveSecret`
  (`packages/node-sdk/src/node-factory/define-reactive-node/resolve-secret.ts`)
  resolves `lf_secret:ID` or `env:ID` and does not list the bag.
  `attachCapFields` in `build-execution-context.ts` puts `secrets` on the
  context as non-enumerable. `view_harness_settings` and the secrets bus
  payload omit values. `.langflower/secrets/` is in `DEFAULT_DENY`. A
  custom node that runs in-process and is given the secrets capability
  still receives the bag.
- **Search skip** — `langflowerExcludeDirNames` in
  `packages/tools/src/builtins/grep/search.ts`. `grep` skips
  `.langflower/` unless the path is that directory or inside it. The
  search itself is `spawnCapture`: an argument array, `shell: false`.
  `glob` does not skip `.langflower/`.
- **Custom-node load** — `load-cached-nodes.ts` `import()`s the compiled
  pack into the server process. There is no isolate. esbuild leaves
  `node:*` external. That is the hole behind the write fence allowing
  `.langflower/nodes/` when Langflower Tools is wired.
- **Memory paths** — `resolveMemoryFilePath` rejects an absolute path and
  `..` that leave `.langflower/memory/`, then calls `resolveProjectPath`.
  It is the path fence, not a second one.

## What the migration does with them

The inventory exists so the local rules can be deleted and `decide` is
the only decision. Three piles. A call site that must keep asking stays;
the comparison next to the table goes.

### The local rule goes

- **Shell gate.** `edit-node.ts` and `try-node.ts` both call
  `createShellGate`, which calls `resolvePermission` for `bash`. After
  the split, storing a command does not call it. `try_node` calls
  `decide`. Do not leave a second `resolvePermission` in the gate.
- **Wiring gate.** `createShellWiringGate` allows a wire onto `command`
  only when every `bash` rule is `allow`. That test becomes the no-text
  branch of `decide`. `edit-workflow.ts` does not keep its own copy.
- **`bashEnabled`.** The bash tool throws before `spawn` when the flag is
  false. The server sets it true and then trusts the table. One switch:
  the table. The flag goes.
- **Builtin-only authorize.** `inventory-tool-round.ts` calls `authorize`
  only when `isBuiltinToolId`. MCP, domain tools, and a custom-node tool
  never enter `gateToolCall`. A launch named in the recommendation enters
  `decide` at that call. Do not add a gate beside `gateToolCall`.
- **Call flag.** `isWiredToLangflowerTools` is copied onto the call
  (`langflowerTools`, then the inner bus in `run-workflow-call.ts`). The
  callee's own wire is the bus. The flag goes.
- **Write fence's privilege branch.** `resolveWritablePath` treats
  `needs: 'langflowerTools'` as protected when `hasLangflowerTools` is
  false. `needs: 'never'` stays (workflows, `langflower.jsonc`,
  `config.json`, `schemas/`, `sessions/`, `.cache/`, `logs/`). The
  Langflower comparison in the file fence goes. The path fence
  (`DEFAULT_DENY`, `allowedRoots`) is not this branch.
- **Control tools.** `createControlToolHandles` offers `handover` and
  `skill` only when the cell is `allow` or `ask`. A missing cell means
  off. `skill` on `ask` calls `confirm`, not `gateToolCall`. Same table,
  second reader, opposite of `isToolAlwaysDenied` (an unknown builtin is
  not dropped). One reader of the table.
- **`allowTools`.** `emitPermissionAsk` allows when the tool id is in
  `allowTools` and denies otherwise. The command text is not read. With
  a `permissionChannel` the same function forwards the ask and the
  comment says the person decides. `--allow` stays the headless answerer
  in the recommendation. It does not replace the cell. On the tool face
  the channel stops meaning "the person".

### No rule today. `decide` covers the call. Do not add a gate

- **MCP command.** `common-mcp-stdio` and `common-mcp-http` are not in
  `SHELL_COMMAND_NODE_TYPES`. The clients `spawn` with `shell: true`.
  The no-text branch covers that start. Do not grow
  `SHELL_COMMAND_NODE_TYPES` into a third gate.
- **Raising a table.** `edit_node` of `toolPermissions` runs
  `permissionProblems` (shape only) and does not read `bash`. The
  recommendation treats raising any table as a no-text launch.
- **Custom node.** `try_node` of a type outside the CLI pair skips the
  shell gate. `compile_custom_nodes` then `load-cached-nodes.ts`
  `import()`s the pack into the server process. Compile is the no-text
  launch. The import stays in-process; this epic does not add an isolate.

### Stays. Not a permission decision

Deleting these does not make one `decide`.

- Path fence: `resolveProjectPath`, `DEFAULT_DENY`, `allowedRoots`.
- Secrets: `createResolveSecret` by id, non-enumerable `secrets` on the
  context, redacted bus and `view_harness_settings`.
- `grep`'s skip of `.langflower/` unless the path points inside it,
  `spawnCapture`, and `commandExists`. Argument arrays, `shell: false`.
  Search defaults, not a policy beside the table.
- Memory paths, as the path fence.
- Graph lock, session upload size and MIME, `approveGates`.
- CLI at Start. The recommendation: the user pressing Start does not
  consult `bash`. Do not add a gate there.
- `isToolAlwaysDenied` in `wrapBuiltinToolHandles`. A builtin whose every
  rule is `deny` is not offered. A view of the table. A mix of `allow`
  and `deny` still offers the tool.
- Presets write `toolPermissions`. A Sub-Agent forwards the same
  `requestPermission` as the loop it runs in.
- `postProcess` (`vm.runInNewContext` on `read`, `grep`, `glob`) and a
  custom node that calls `child_process` (skeleton `git-diff.ts`,
  `review-gate.ts`). `decide` does not close them. The recommendation
  already says there is no OS sandbox. Do not delete them as if they
  were gates, and do not add a sandbox in this epic.

## Why this had to be revisited

These artifacts do not add up to the table. The shell gate is a real
block for two node types and for both landing and launching. The file
fence closes the JSON path and leaves the custom-node path open for the
same agent. The call flag copies the caller's bus down and does not give
the parent a way to answer the callee's permission `ask`. A Writer on
`deny` cannot finish a CLI task. A Writer on `ask` stops inside the call
with no reply slot. That is the gap this epic closes: one `decide`,
landing split from launching, and an answerer for `ask` on the tool face.

## Current problems

The checks were added separately and do not describe one rule.
[ADR-048](../../../adr/048-langflower-tools-is-the-highest-privilege.md)
is still what the code does: wiring Langflower Tools is the highest
privilege, and `bash` on that agent is visibility for a cooperating agent.

- **Landing and launching share one gate.** `edit_node` of a CLI
  `command` and `try_node` of that command both follow `bash`. A Writer
  on `deny` can build the graph and cannot put the command in it, so the
  task comes back unfinished.
- **`ask` inside a call has no answerer.** The tool result returns
  `ask_user` to the parent and does not return a permission ask. The
  person has no card for it either. A Writer on `ask` stops, and neither
  Teacher nor the person can let it continue.
- **The parent's privilege leaks down.** The tool face turns the
  Langflower Tools bus on when the caller is wired. The wire face never
  does. `bash` is already the callee's own cell.
- **A text cell does not cover a launch with no command text.** Compile,
  a custom-node probe, an MCP stdio start, `activate_workflow`, a further
  workflow call, a wire into `command`, and raising any table (including
  the caller's own) do not go through the `bash` text check.
- **Foreman does not review a command.** It observes, steers, pauses, and
  accepts answers. It does not see `runner.permission.ask`.
- There is no single `decide`. The shell gate, the file fence, and the
  tools bus each keep their own copy of the rule.

## Options

**Cost** is the code that stays and has to be kept true: each module
that decides, and each copy of that decision. The Inspector table
(`packages/tools/src/permission.ts`) is that control. It is not counted
again. The copies beside it today are:

- `shell-command-gate.ts` (162 lines) and `shell-command-gate.test.ts`
  (207). Own merge, own allow / ask / deny, for landing and for launching.
- `gate-tool-call.ts` (84). `inventory-tool-round.ts` calls it only when
  the id is a builtin.
- `bashEnabled` on the bash tool.
- `langflowerTools` on the workflow-call node and in `run-workflow-call.ts`.
- `hasLangflowerTools` in `resolveWritablePath`.
- `isControlToolEnabled` in `handover.ts` (a missing cell means off).
- `allowTools` inside `emitPermissionAsk` (allow or deny by tool id).
- `permission-channel.ts` (50), the relay that forwards an ask.

`postProcess` and an in-process custom node are not decision code. No
option below adds a sandbox for them.

### A. Leave ADR-048 as the rule

Langflower Tools means the agent is trusted as the user. `bash` stays
visibility. No new check.

**For.** Honest. No gate per node type. Matches the code.

**Against.** A weaker Writer with Langflower Tools can run a command the
user did not want run. The Teacher case has no check.

**Cost.** All of the copies above stay. A launch that is not one of them
(MCP stdio, MCP http, compile, raising a table) has no decision code, so
covering it means another copy, the way ADR-048 already priced "every
new node type".

### B. Writer `bash: deny`, and it never launches

The Writer may author and may store a command. Every launch is refused.

**For.** The weaker model cannot execute.

**Against.** The Writer cannot finish a task that needs a command. That
is already possible and is not the goal of this epic.

**Cost.** The copies stay. "Never launch" is a refuse at every spawn the
shell gate does not already see: the bash tool, both MCP clients,
compile, `activate_workflow`, a further call, and `edit_node` of a
table. Each new node type adds another refuse. That is more code than
A, in more files.

### C. A second control

One switch: on, the agent can do anything; off, only safe tools. The
checkbox was an example of one place to look, not a widget to add.

**For.** Easy to point at.

**Against.** The table already is that place. A second control drifts
from the table. Presets would have two things to write.

**Cost.** The copies stay, and each one also reads the new field. The
field is stored on the agent, written by every preset, merged in the
project floor, and drawn in the Inspector. Two values to keep aligned
in every reader.

### D. Foreman answers `ask`, or replaces `ask` and `allow`

A wired Foreman decides every command. `ask` and `allow` become the same
cell.

**For.** One checker, no person required.

**Against.** `ask` stops meaning "someone decides this command" and
`allow` stops meaning "run". The user keeps those apart: `ask` stays a
decision, and a Foreman only extra-checks a text launch that already
resolved to `allow`.

**Cost.** The copies stay. Foreman has no permission reply today, so
this adds one: `runner.permission.ask` in, Allow or Deny out, on the
Foreman node and on the bus. That protocol is supported beside the
copies.

### E. The person answers every `ask`, including from a subgraph

A permission ask inside a call is shown on the composer of the open run.
The person Allow or Deny. The reply returns to the Writer.

**For.** A person sees the command. The wire face has no calling agent,
so this is the only answerer there. Headless stays deny unless `--allow`
names the tool.

**Against.** Teacher is blocked inside the tool until the person clicks.
The stronger model is not the checker. An unattended Teacher run cannot
finish.

**Cost.** The copies stay. The tool-result hold for `ask_user` is
already on the workflow-call node, and `permission-channel.ts` already
relays an ask to the composer. The new code is that same hold for a
permission ask. The copies are still supported.

### F. Teacher answers the Writer's `ask`

The Writer's `bash` is `ask`. On the tool face the call is held and the
tool result gives Teacher the command, the same way `ask_user` gives it a
question. Teacher Allow or Deny, and the reply returns to the Writer.
Teacher may ask the person first, with its own `ask_user`. The person is
not required. `ask` is not sent to a Foreman.

**For.** The stronger model checks the weaker model's command. The Writer
can finish. No new control: the cell is the `ask` that is already there.
The person is optional, not required. Same hold shape as `ask_user`.

**Against.** Teacher can approve a bad command; its instructions are not
a harness guarantee. The wire face has no Teacher, so this path does not
exist there. A weak caller rubber-stamps.

**Cost.** The copies go. What is supported is `permission.ts`, one
`decide` (the sequencing in `gate-tool-call.ts`, plus the no-text
branch), and the workflow-call hold that already returns `ask_user`,
pointed at the calling agent. Call sites pass the call. They do not
merge permissions. `shell-command-gate.ts` and its test are not kept as
a second decision. The wire face has no caller, so the composer reply
from E is still that hold, with a different answerer.

### G. Foreman on the Writer, `bash: allow`

The Writer's `bash` is `allow` for the task's commands. A Foreman is
wired to the Writer, not to Teacher. A text launch that resolves to
`allow` is shown to that Foreman, which may refuse. `deny` never reaches
it. `ask` is not sent to it.

**For.** No person and no parent. The check sits on the agent that
launches. Works when the Writer runs without Teacher.

**Against.** A blanket `allow` also opens launches with no command text,
and the Foreman does not see those. Patterns are required: the task's
commands `allow`, the rest `deny`. The Foreman must be wired to the
Writer; a Foreman on Teacher does not see the Writer's tools. Foreman
does not do this today.

**Cost.** On its own, the copies stay and a Foreman review call is added
beside them. After F, that call is one branch inside `decide`: a text
launch that already resolved to `allow`. The Foreman node is already
supported for steer and pause. This adds the review call, not a second
policy module.

### H. A deny agent calls an agent whose table allows the command

The Writer stays `deny` and asks another workflow to run the command.
The callee's prompt says which commands are acceptable.

**For.** The caller's cell does not change.

**Against.** The callee launches, and it can ignore the prompt. That is
the weaker Writer executing. A new judge node type is the same idea with
a new box.

**Cost.** A prompt adds no decision code, and the copies stay. A judge
node adds a node type (definition, ports, tests) on top of the copies.

## Recommendation

Options A–H stay as the record of what was considered. The decision is
the required shape, written up in
[PERMISSION.md](../../../reference/PERMISSION.md). F (the calling agent
answers the callee's `ask`) is not the decision. The person answers
`ask human`. A Foreman answers `ask LLM`.

Supported afterwards: `permission.ts` (`decide` next to
`resolvePermission`), the existing permission-ask feed and composer, and
one Foreman review for the answerer the shape names. Not supported as
their own decisions: the shell gate's copy of `resolvePermission`,
`bashEnabled`, the `langflowerTools` copy-down flag, the Langflower
branch of `resolveWritablePath`, `isControlToolEnabled`, and `allowTools`
as an allow/deny list. `--allow` only answers a headless `ask human`. No
second control, no judge node, no sandbox module.

### Required shape

Target. Rows are the direct caller's policy. Columns are the callee's.
The cell is who decides the callee's text command.

A `deny` caller cannot call. `ask human` is the person, except when the
caller is `ask LLM`: that caller's Foreman answers the callee's text,
including `ask`. The callee's Foreman is not also asked. An `ask LLM`
callee with any other caller uses its own Foreman.

`ask human` is the Inspector cell `ask`. A person answers.

`ask LLM` is not a second Inspector cell. The Inspector shows `allow`,
and another model checks the command before it runs. Today that model
is a Foreman wired to that agent. Later it may be a decision model.
In the table, `ask LLM caller` is that caller's model. `ask LLM callee`
is the callee's own.

| Caller \ callee  | deny | ask human      | ask LLM        | allow          |
| ---------------- | ---- | -------------- | -------------- | -------------- |
| deny             | deny | deny           | deny           | deny           |
| ask human        | deny | ask human      | ask LLM callee | allow          |
| ask LLM          | deny | ask LLM caller | ask LLM caller | ask LLM caller |
| allow            | deny | ask human      | ask LLM callee | allow          |
| no calling agent | deny | ask human      | ask LLM callee | allow          |

### Build order

1. Land without launch. Done. `edit_node` stores a CLI `command`.
   `try_node` stays a launch.
2. One `decide`, called from the harness, `try_node`, the shell path, and
   the workflow call. No behavior change in this slice.
3. The feed names the rule, the pattern, and the answerer. `ask` is not
   mapped onto `allow`.
4. The required shape. `deny` cannot call or activate. `ask human` waits
   for the person, unless the caller is `ask LLM`: then that Foreman
   reviews the callee's text. No-text launches other than a workflow call
   still require every `bash` rule to be `allow`.
5. Do not start step 4 until step 2 is the only decision.

### Acceptance

- One `decide`. No second bash or Langflower comparison in the shell
  gate, the wiring gate, the file fence, `try_node`, or the workflow-call
  flag. `bashEnabled` is gone. `handover` / `skill` use the same reader.
  `--allow` answers a headless `ask human` and does not replace `deny`
  or skip a Foreman.
- `bash` denies the command text: `edit_node` still stores it; CLI
  `try_node` refuses and the feed names that rule.
- Any `bash` rule that is not `allow`: compile, a custom probe, MCP,
  `activate_workflow`, a wire into `command`, and raising any table
  refuse. A workflow call is refused only when the caller is `deny`.
- The required-shape table holds for a direct call, including caller
  `ask LLM` × callee `allow` or `ask human` → the caller's Foreman.
- The feed shows one verdict: rule, pattern, result, answerer.
- A parent with Langflower Tools does not grant that bus to a child whose
  graph has no such wire.
- Tests change in the slice that changes the outcome.
- Close-out: `npm run format`, then `npm run typecheck`, then `npm run test`
  or full `verify`.

## Implementation plan

# Specification: Permission decide

## 1. Executive Summary & Intent

- **Problem Statement:** An agent that must run a command either cannot finish (`deny` blocks the task) or runs it with no check the user can see. Several local gates each decide differently. A called workflow can escape the check the user put on the caller.
- **User Prompt Source:** Update this epic to the latest required shape and write the implementation plan. The product balances UX (including observability), security, and simplicity. The shape is locked in [PERMISSION.md](../../../reference/PERMISSION.md).
- **External Context:** No Jira or Confluence ticket. Figma is connected and was not used. This change does not start from a design file. The decision source is this epic and PERMISSION.md.

## 2. Codebase Guardrails & Local Alignment

- **Designated Base Folder:** `packages/tools/src`. `decide` lives next to `resolvePermission`. Call sites in server and common-nodes call it and do not grow a second policy.
- **Target Directories:** `packages/tools/src`, `packages/server/src/workflow`, `packages/server/src/workflow-call`, `packages/server/src/bridge`, `packages/common-nodes/src/flow/workflow-call`, `packages/common-nodes/src/ai/features/llm-loop`, `packages/ui/src/app/features/feed-folding`, `packages/ui/src/app/features/feed`, `packages/ui/src/app/features/composer`, `packages/shared/src/types`.
- **Architectural Patterns & Boilerplates Enforced:** One pure decision function. An expected refusal is a Result, not a throw. Call sites become callers of `decide`. The Inspector table stays the only control. One question per command. The feed names who answered. No new module for a single decision.
- **Pattern & Boilerplate Reference Baseline:**
    - `packages/tools/src/permission.ts` — `resolvePermission` and `mergeProjectAndNodePermissions`: floor, cell, and pattern match. `decide` calls these and does not reimplement matching.
    - `packages/tools/src/gate-tool-call.ts` — `gateToolCall`: ask-then-grant for a builtin. A text launch goes through `decide` first. The grant set stays run-scoped.
    - `packages/ui/src/app/features/composer/components/lf-composer-shell.component.ts` — Allow / Deny on a permission ask. `packages/ui/src/app/features/feed/components/lf-feed-row.component.ts` — `permission-ask` row. Extend the payload so the row shows the rule and the answerer. Do not add a composer widget.
    - `packages/shared/src/types/langflower-config.ts` — `RunnerPermissionAskPayload` and `RunnerPermissionReplyPayload`, and the bus names `runner.permission.ask` / `runner.permission.reply` in `packages/shared/src/langflower-bus-config.ts`.
- **Third-Party Dependencies & Packages:** None.
- **Frontend Presentation Strategy (If UI Affected):**
    - **Component Library Standards:** Existing Angular feed and composer. No new component kit.
    - **Styling & CSS Architecture Guardrails:** Existing component styles. The change is the ask text and the feed fact (rule, pattern, answerer).
- **Shared Utilities & Hooks:** `resolvePermission`, `mergeProjectAndNodePermissions`, `formatPermissionDeniedText`, `RunnerPermissionAskPayload`.
- **Internationalization (i18n) Mechanics:** UI copy stays English, as in the rest of the product. No new i18n library.
- **Environment Configuration (ENV):** None. Headless `--allow` stays the CLI flag already passed into `runWorkflowCall` as `allowTools`.

## 3. Deep System Mechanics & System Analysis

### A. Blast Radius & Impact Assessment

- **Affected Modules / Components:** Permission resolution, builtin authorize, CLI try and edit, workflow-call permission relay, one Foreman review of a command, feed folding, composer Allow/Deny.
- **Affected Files Inventory:**
    - **New Files:**
        - None. `decide` is a function in `packages/tools/src/permission.ts`.
    - **Changed Files:**
        - `packages/tools/src/permission.ts`: `decide` (merged permission, call kind, text, direct caller) → allow, refuse `{ rule, pattern }`, or ask the person or a named Foreman.
        - `packages/tools/src/gate-tool-call.ts`: `bash` calls `decide`. Other builtins keep `resolvePermission`.
        - `packages/tools/src/builtins/bash/tool.ts`: remove `bashEnabled`.
        - `packages/tools/src/path-sandbox.ts`: keep `needs: 'never'`. Remove `hasLangflowerTools`.
        - `packages/server/src/bridge/build-execution-context.ts`: drop the `bashEnabled` switch and the write-fence privilege on the Langflower Tools wire.
        - `shell-command-gate.ts`, `try-node.ts`, `edit-node.ts`: storing a command skips `decide`. Try and a wire into `command` call it. Raising a table is a no-text launch.
        - `run-workflow-call.ts` and `workflow-call/node.ts`: no `langflowerTools` copy-down. A `deny` caller refuses the call. Text uses the shape. `--allow` answers only `ask human`.
        - `handover.ts` and `inventory-tool-round.ts`: one permission reader. A `bash` answerer comes from `decide`.
        - `langflower-config.ts`: ask payload gains `rule`, `pattern`, `answerer`. Reply stays `allow | deny`.
        - Feed fold, `lf-feed-row.component.ts`, `lf-composer-shell.component.ts`: show the verdict. Person buttons only for `ask human`.
    - **Deleted Files:**
        - None. The local comparisons are removed in place. `shell-command-gate.ts` stays as the call site that knows the CLI node types.
- **Backward Compatibility Plan:** Saved cells stay. A wired Foreman on `allow` becomes `ask LLM`. No feature flag. Old clients still show `summary` and Allow/Deny.

### B. API, Data Contracts & DAL Strategy

- **Authoritative Source of Truth:** `RunnerPermissionAskPayload` and `RunnerPermissionReplyPayload` in `packages/shared/src/types/langflower-config.ts`, and the result type of `decide` in `packages/tools/src/permission.ts`. Persisted cells stay `toolPermissions`. A Foreman is the existing graph wire, not a new column.
- **Data Access Layer (DAL) Pattern:** No database. The graph and the project config are the read path.
- **Endpoints & Routes Impacted:** `runner.permission.ask`, `runner.permission.reply`, `runner.permission.accepted`. No new HTTP route.
- **Data Contracts (Schemas & Type Specs):** `decide` returns allow, or refuse `{ rule, pattern }`, or ask `{ answerer: 'person' }`, or ask `{ answerer: 'foreman', nodeId }`. The ask payload adds `rule`, `pattern`, and `answerer` beside `runId`, `askId`, `nodeId`, `toolId`, `detail`, `summary`. The reply stays `decision: 'allow' | 'deny'`.
- **Wrapper Strategy:** `gateToolCall` and `createShellGate` are amended to call `decide`. `emitPermissionAsk` still reaches the person for `ask human`. A Foreman answer does not go through `--allow`. No new wrapper.
- **Reverse Compatibility Risk Matrix:** A Foreman review that never opens the composer does not break older clients. Workflows with `bash: ask` still wait for the person. Workflows with `bash: allow` and a Foreman wired start waiting on that Foreman.

### C. Security, Identity & Compliance

- **Authentication & Authorization:** Local single-user app. The person at the composer answers `ask human`. The Foreman wired on the graph answers `ask LLM`. `deny` cannot call or activate. `--allow` does not override `deny` and does not skip a Foreman.
- **Data Privacy & Multi-Tenancy:** Command text is shown to the person or the Foreman that must judge it. Secrets stay out of this decision. No tenant boundary. Code that runs in the server process remains trust. This work does not add a sandbox.

### D. Dataflow Architecture & Evolution

- **State Lifecycle & Pipeline:** Merge the floor and the cell. `decide` classifies the call. A text launch inside a call applies the required shape using the direct caller. Refuse is a tool error that names the rule. Ask person emits `runner.permission.ask` and waits. Ask Foreman sends that Foreman the command text and waits. Allow runs the command. The feed records one verdict.
- **State Authority:** The merged permission, whether a Foreman is wired to that agent, and the direct caller when the run is inside a call. Grants stay in the run-scoped set in `gateToolCall`.
- **Schema Evolution & Migration:** No stored migration. A Foreman wire is read from the graph. In-flight asks in old sessions are not replayed.

### E. Validations & Boundary Conditions

- **Input Validation Schemas:** Command text is the string already taken from the bash argument or the CLI `command` input. A text launch with an empty command is the refusal the bash tool already returns for a missing argument. A no-text launch does not invent a string for a Foreman.
- **Zero / Empty States:** No direct caller uses the last row of the shape. Inspector `allow` with no Foreman is `allow`, not `ask LLM`. `ask human` on `langflower run` is denied unless `--allow` names the tool.
- **Extreme Constraints:** Call depth stays `MAX_CALL_DEPTH` of 3. The shape looks at the direct caller only and does not walk to an outer Foreman. One command, one question. A Foreman that has not answered when the run leaves `running` is denied by the existing `permissionAsks.denyAll`.

### F. Concurrency & State Collisions

- **Race Condition Mitigation:** `askId` and `runId` stay the identity of an in-flight question. One outstanding permission question per launch. A reply after the run has left `running` is ignored. The Foreman review is awaited inside that tool call and does not open a second person card.

### G. Error Handling & Resiliency

- **Expected Failure Modes:** No Foreman wired means the policy is `allow`, not `ask LLM`. A Foreman refusal is a tool refusal naming that Foreman. A Foreman error refuses the launch and the feed shows the error. The command does not run. Closing the client runs `denyAll` on dispose.
- **Graceful Degradation:** A refusal is a failed tool result the agent can read. The workflow stays up. `decide` does not retry.
- **Telemetry, Logging & Observability:** The feed fact is the observability: rule, pattern, result, answerer. No new tracing vendor. The server logs the same verdict at the level already used for permission asks.

## 4. Verification & Definition of Done (DoD)

### A. Testing Strategy Matrix

- [x] **Unit Testing:** `decide` rows, pattern match, required-shape cells, `edit_node` stores under `deny`, `--allow` does not override `deny`. Isolation: mock the graph, the Foreman, and the bus.
- [x] **Integration Testing:** Tool face, wire face, and `langflower run` for the shape. Caller `ask LLM` reviews callee `allow` and `ask human`. Isolation: mock the model provider only.
- [ ] **E2E / Smoke Testing:** No separate runner. The integration project covers the call.
- [x] **Manual Verification:** Composer and feed for one `ask human`, and the feed verdict for one Foreman refusal.

### B. Manual Verification Script

#### Test Case 1: Person sees ask human

- **Prerequisites:** An open workflow whose agent has `bash: ask` and no Foreman.
- **Step-by-Step Actions:**
    1. Start the run and let the agent call `bash` with a command.
    2. Read the composer card and the feed row.
    3. Press Deny.
- **Expected Inputs / Payloads:** One bash command string.
- **Expected Output / Observable Result:** One card. The feed names the `bash` rule and the person as the answerer. The command does not run. The agent receives a refusal.

#### Test Case 2: Caller Foreman reviews callee allow

- **Prerequisites:** A caller with `bash: allow` and a Foreman wired to that caller. A callee with `bash: allow` and no Foreman. The caller has a workflow-call to the callee.
- **Step-by-Step Actions:**
    1. Start the caller.
    2. Let the callee run a bash command.
    3. Read the feed.
- **Expected Inputs / Payloads:** The callee's command text.
- **Expected Output / Observable Result:** The person gets no card. The feed names the caller's Foreman as the answerer. A Foreman refusal means the command does not run. One verdict.

### C. Functional Requirements Checklist

- [ ] `decide` is the only permission decision. The shell gate, the write fence, and the workflow-call flag do not compare `bash` or Langflower Tools on their own.
- [x] `edit_node` stores a CLI command when `bash` would refuse that text. `try_node` of it does not.
- [ ] The required-shape cells hold, including caller `ask LLM` × callee `allow` and `ask human`.
- [ ] The feed shows rule, pattern, result, and answerer for one command, once.
- [ ] `npm run format`, then `npm run typecheck`, then `npm run test` or full `verify` are green. `verify --quick` is not the close-out.
