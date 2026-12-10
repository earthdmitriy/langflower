---
kind: adr
owner: docs
covers:
    - 'packages/common-nodes/src/langflower-tools/**'
    - 'packages/server/src/workflow/edit/shell-command-gate.ts'
status: current
id: ADR-048
supersedes: []
superseded-by: []
package: docs
---

# ADR-048 — Langflower Tools is the highest privilege in the harness

**Status:** accepted · **Date:** 2026-12-10

**Context:** Langflower Tools (`common-langflower-tools`) gives an agent the
workflow tools (`edit_workflow`, `edit_node`, `try_node`, `activate_workflow`)
and `compile_custom_nodes`. While probing the Live edit epic (2026-12-09), we
found that an agent wired to it can get past its own `bash: ask` or `deny`:

- it can raise its own `toolPermissions` with `edit_node`, up to the project
  floor;
- it can add an agent node (the `custom` preset allows every builtin) and hand
  it the work;
- it can `try_node` a node that runs commands.

On top of that, Langflower Tools also lets an agent:

- write a custom node pack and compile it, and a custom node runs as plain Node
  code in the server process;
- start MCP stdio servers with any `command`;
- call another workflow with its own agents;
- with file tools, write workflow JSON or `.langflower/langflower.jsonc`
  directly.

**Alternatives considered:**

- **Cap everything an agent sets, adds or tries at its own permissions.**
  Rejected. The `edit_node`, new-agent and `try_node` paths cost about two to
  three days, and every new node type adds to that. Custom node code, MCP
  stdio commands, workflow calls and direct file writes stay open without an
  OS-level sandbox, so the caps would look like a boundary without being one.
- **An OS-level sandbox for agent-built code and commands.** Deferred. It is
  the only real containment, but it is a platform project of its own, not a
  fix inside the workflow tools.
- **Remove the CLI shell gate shipped 2026-12-09.** Rejected. It cannot stop
  a determined agent, but it shows a cooperating agent's commands to the user
  as `bash` asks, which is what the probes needed.

**Decision:** Connecting Langflower Tools to an agent is the highest privilege
in the harness. Such an agent can do what the user can do in the project:

- change workflows and the permissions of other agents, its own included;
- write, compile and run custom node code;
- start MCP servers and run shell commands.

Wire it only to an agent you trust as much as yourself. On such an agent,
`toolPermissions` (`bash: ask` included) give the user visibility and a chance
to say no to a cooperating agent. They are not a security boundary.

The CLI shell gate stays as a visibility feature. A `command` an agent sets with
`edit_node` or tries with `try_node` on a CLI or CLI Gate node follows the
agent's `bash` permission, and so does a wire it adds into `command`.

The boundary that holds is the one below Langflower Tools. An agent without it
cannot read or edit workflows through the workflow tools.

**Tradeoffs accepted:**

- **Gain:** one honest rule instead of caps that look like protection. No
  upkeep for every new node type.
- **Gain:** the docs and the Inspector can say plainly what wiring Langflower
  Tools means.
- **Cost:** a user who wires Langflower Tools to an agent they do not fully
  trust has no protection from the harness. `bash: ask` on that agent is a
  courtesy.
- **Cost:** an agent without Langflower Tools but with `write` allowed can
  still edit files under `.langflower/` (workflow JSON, the config and its
  permission floor). This ADR does not close that path.

**Consequences:**

- Docs say "highest privilege" where Langflower Tools is described:
    - [Langflower Tools NODE.md](../../packages/common-nodes/src/langflower-tools/NODE.md);
    - [node library § Security & permissions](../product/features/node-library.md);
    - the helper skill's Can / Cannot (skeleton, demo and dogfood copies).
- The [CLI](../../packages/common-nodes/src/cli/cli/NODE.md) and
  [CLI Gate](../../packages/common-nodes/src/cli/cli-gate/NODE.md) docs call the
  shell gate a visibility feature, not protection.
- No new caps on `edit_node`, new agent nodes or `try_node`.
- **Revisit when:** Langflower runs agents for people other than the project
  owner (a shared or hosted server), or an OS-level sandbox lands. Either makes
  real containment needed and possible. A separate change may restrict plain
  file tools from writing under `.langflower/`.
