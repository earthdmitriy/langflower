---
kind: work
owner: docs
covers: []
status: current
---

# Dynamic agent swarm (runtime agent registry)

**Status:** unscheduled. No epic number until the open questions below are
answered and a spike (option C) has a verdict. Part of
[Multi-agent patterns](multiagent-patterns.md) (Tier B). This is the
foundation epic for runtime-spawned agents. [Dynamic pipelines](dynamic-pipelines.md)
option H (subgraph call) needs the same run-host extraction as option D below. Handover to a pre-drawn agent is a loop handle without a
`taskResult` wire (epic 52, landed); to a runtime-spawned agent it is not
planned. Context handover is epic 53 (landed). Both are archived in
`docs/_archive/DONE/EPICS/`.

## Problem statement

The author wants a **pragmatic swarm**: a multi-agent shape that earns its
place by measurable results, not a swarm for its own sake. The bar is the
composition that already ships, **one agent plus Sub-Agents** (agents as tools,
optionally loop handles). A swarm shape is worth building only if, on the same
tasks, it does one of:

- **higher quality** than that composition at a comparable cost, notably with
  small models; or
- **lower cost** than that composition at comparable quality, notably with big
  models.

A shape that only adds agents, messages or autonomy without moving one of
these two numbers is out of scope, however common it is in multi-agent
write-ups. Peer messaging and runtime spawning are candidate mechanisms, kept
only where they serve an outcome (see [Two target outcomes](#two-target-outcomes)).

Today the set of agents is exactly the nodes drawn before Start
([agent-swarm](../../../product/use-cases/agent-swarm.md): "a topology the run
grows or rewires by itself is not a current promise").

Why the existing pieces stop short:

- `common-sub-agent` is a canvas node with its own LLM loop, registered as one
  `ToolHandle` and called as a tool. Calls to one sub-agent are serialized by
  a per-node promise chain (`invokeTail`), and a call returns a string to the
  caller. There is no peer messaging.
- Nothing blocks a sub-agent from being wired into another sub-agent's
  `tools` (ADR-022 L2), but there is no depth cap or recursion guard. A cycle
  A↔B deadlocks on `invokeTail`. The parent's abort signal is not propagated
  to the child, and the sub-agent's `steerControl` is separate.
- The graph is locked while a run is active. `RuntimeEditor.addNode`,
  `addEdge`, `replaceEdge`, `removeNode`, `removeEdge` return `false`; server
  `applyEditor*` early-returns when `isGraphLocked()`; only `swapNode`
  (custom-node hot swap, epic 40) is allowed. TBD-011 records why a mid-run
  edit is hard (see Mechanics).
- A node can reach the editor only through the `editorBus` capability, and
  `createLangflowerToolsRpc` allows two intents: `customPalette.update.requested`
  and `editor.arrange.requested`.
- Feed frames identify the producer by `nodeId` only. No parent id, no
  nesting. A run has one `RuntimeFacade` per session, one run at a time.
- There is no sub-workflow or workflow-as-a-node. `workflow.*` and `runner.*`
  intents are exposed to the external MCP and the UI, not to nodes.

## What already ships

- Per-node `ExecutionContext` built at start from `session.activeWorkflow`
  (`buildContextSeeds` / `buildExecutionContext`), with permission and ask hooks
  keyed by `hooks.nodeId`.
- Tools re-read every loop round via `getLiveWiredTools`, so tool lists can
  change without resetting a session (ADR-016).
- `pushIntoInput` (`runner.hitl.event`) delivers a value into an unwired
  single-mode input of a node in scope while the run is active.
- Self-describing feed frames (epic 47): the UI fold needs no palette lookup,
  and a synthetic `nodeId` still renders as a card with the raw id as title.
  Other consumers know only graph nodes: `execution-chrome-fold`,
  `execution-live-graph-fold`, `execution-hitl-fold`, permission asks.
- `common-memory-tools` and the Tool collection give agents shared state.

## Goal

Two measurable outcomes, each against the agent + Sub-Agent baseline: better
results from small models, and cheaper results from big models. A mechanism
ships only with a task-set result that shows its outcome. Where a mechanism
needs it, a lead agent can address other agents by name, and, in a later
phase, create new agent instances during the run. Limits (count, depth,
budget) are explicit, every instance is visible in the feed and stoppable, and
the run still ends deterministically.

## Two target outcomes

The swarm has to deliver two separate, measurable outcomes: better results
from small models, and cheaper results from big models. Mechanisms, evidence,
source notes, Langflower gaps, patterns and acceptance tests are in
[Swarm outcomes](swarm-outcomes.md). In short: neither outcome needs a mailbox.
Outcome 1 is fan-out plus vote or verify; outcome 2 is tiering plus escalation
(an `advise` control tool, cascades) and needs usage accounting first. Both
are code-driven, which is where the research finds multi-agent gains reliable.

## Patterns and practice from outside (checked 2026-10-30)

Condensed from vendor engineering posts, framework docs and two studies. Vendor
and blog numbers are examples, not benchmarks; where a figure comes from a
secondary summary it says so.

### Topologies in use

| Pattern                      | How it works                                                                                            | Seen in                                          | Fits Langflower as                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ---------------------------------------- |
| Orchestrator-worker          | A lead plans, delegates in parallel, workers return results, the lead synthesizes                       | Anthropic research system; Claude Code subagents | Sub-Agent tools, loop handles            |
| Supervisor (in the loop)     | Like the above, but the supervisor reviews after each step and can replan                               | Magentic-One (task ledger + progress ledger)     | A lead with a review gate                |
| Agents as tools              | A manager keeps control and calls specialists; the manager owns the final answer                        | OpenAI Agents SDK `as_tool()`                    | Sub-Agent, loop handle (call/return)     |
| Handoff                      | Control moves to a specialist, which answers directly                                                   | OpenAI Agents SDK handoffs; LangGraph swarm      | Loop handle with an unwired `taskResult` |
| Swarm / peer messaging       | Named agents with inboxes, a shared task list that agents claim from, direct messages                   | Claude Code agent teams                          | Option A below (pool + mailbox)          |
| Debate / competing views     | Several agents test rival hypotheses and try to disprove each other                                     | Claude Code agent teams (hypothesis example)     | Peers with a mailbox and a judge         |
| Code-driven chain / parallel | The program, not the model, fixes order; independent agents run in parallel; loop on evaluator feedback | OpenAI Agents SDK "code-driven"                  | Drawn graph (the canvas itself)          |

Two control styles recur: **LLM-driven** (the model plans and delegates) and
**code-driven** (the graph fixes order, cost and speed become predictable).
The canvas is the code-driven style already; an agent swarm adds the LLM-driven
style on top. Mixing both is the usual advice.

### When it pays off, and when it does not

- **Parallelizable, breadth-first work wins.** Anthropic's lead + subagents
  beat a single agent by 90.2% on an internal research eval, at about 15x the
  tokens of a chat (agents alone about 4x). Token spend explained roughly 80% of
  quality variance on BrowseComp, so extra context windows are part of the
  benefit.
- **Sequential or tightly coupled work loses.** A Google/MIT study of 180
  configurations found centralized coordination raised a parallelizable finance
  task by 80.9%, while every multi-agent variant cut a sequential planning task
  by 39-70%. Coordination cost also rises with tool count (a coding agent with
  16+ tools is the cited example). Secondary summaries add that gains shrink
  when a single agent already scores above roughly 45%; treat that as
  unverified.
- **Shared-context tasks such as most coding are a poor fit** (Anthropic says
  so; Cognition's "Don't build multi-agents" argues the same). Their reason:
  every action carries implicit decisions, and parallel workers that cannot see
  each other's decisions produce parts that do not fit (two halves of one game
  with different art styles). Their default is one linear agent; narrow
  subagents that answer a well-defined question without writing code are fine.
- **Topology controls error spread.** Independent agents amplified errors up to
  17.2x; with an orchestrator as a "validation bottleneck" it was 4.4x (Google
  Research, Jan 2026). A central check beats a free-for-all.

### How it fails (MAST, 14 modes in 3 groups)

From Cemri et al., "Why Do Multi-Agent LLM Systems Fail?" (1,600+ annotated
traces, 7 frameworks). Per-mode shares are from the paper; group totals are
sums, not reported figures.

| Group                           | Modes (share of annotated failures)                                                                                                                   |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| System design (~44%)            | step repetition 15.7, unaware of termination 12.4, disobey task spec 11.8, loss of history 2.8, disobey role 1.5                                      |
| Inter-agent misalignment (~32%) | reasoning-action mismatch 13.2, task derailment 7.4, no clarification asked 6.8, conversation reset 2.2, ignored input 1.9, information withheld 0.85 |
| Task verification (~24%)        | incorrect verification 9.1, none or partial verification 8.2, premature termination 6.2                                                               |

Reading for a swarm: the biggest single causes are **repetition, not knowing
when to stop, and weak verification**. Role and prompt fixes gave only modest
gains (+9.4% from clearer roles and a final decider; +15.6% from adding a
task-objective verification step in one case). The authors argue lasting fixes
are structural: termination rules, multi-level verification, and a defined
communication protocol. This lines up with the cross-cutting design below.

### Practices that repeat across sources

Delegation

- Each worker gets an **objective, an output format, tool guidance and
  boundaries**. One-line tasks caused duplicated searches and gaps (Anthropic).
- Put **effort rules in the lead's prompt**: simple fact-finding is one agent
  with a handful of calls, a comparison is 2-4 workers, complex research is
  10+. Without them leads over-spawned for trivial queries.
- Start with 3-5 workers; more brings diminishing returns and more conflicts
  (Claude Code agent teams). Task size matters: too small and overhead wins,
  too large and workers drift without check-ins; about 5-6 tasks per teammate
  keeps everyone busy.
- A worker does not inherit the lead's history. Pass what it needs in the spawn
  prompt; sharing full traces is the strongest (and most expensive) form.

State and handoff

- **Plan outside the window.** Save the plan to external memory because the
  window gets truncated; summarize finished phases before moving on; spawn
  fresh workers with clean context and hand over by summary (Anthropic). This
  is the context handover of epic 53 applied to a swarm.
- **Artifact references, not relays.** Workers write results to a file or store
  and return a reference, so the lead does not copy big outputs through its own
  context and nothing is lost in a game of telephone.
- A **shared task list** with states (pending, in progress, done), dependencies
  that block until met, and **claiming under a lock** so two workers do not take
  one task (Claude Code agent teams). Workers without the task tools coordinate
  by messages only.
- **Mailbox per agent**, delivery reported as sent only when the write
  succeeded; idle workers notify the lead and include their final answer;
  names are assigned by the lead and are the address.
- **Ownership rules:** two agents editing one file overwrite each other, so give
  each worker its own files or its own working copy. One team per session, no
  nested teams, a fixed lead, in-process workers not restored on resume
  (Claude Code limitations, worth copying as v1 limits).

Control and safety

- **Hop and turn caps.** Refuse a handoff after N hops (one source uses 3 as an
  example); cap turns or calls per request; a watchdog looks for repeated
  patterns and stops runaways.
- **Progress ledger and stall counter** (Magentic-One): each turn the
  supervisor answers "done? looping? progress? who next? what to tell them?".
  A stall counter increments on a loop or no progress, and past a threshold the
  supervisor revises the plan. Implementations differ (the paper's threshold,
  and a "leaky" counter in Microsoft's port), so make the rule explicit and
  testable.
- **Quality gates by hooks:** run a check when a worker goes idle and when a
  task is created or completed; a non-zero result sends feedback and keeps the
  worker going (Claude Code hooks `TeammateIdle`, `TaskCreated`,
  `TaskCompleted`).
- **A worker cannot grant consent.** Messages between agents are marked as from
  another agent; an approval claim relayed by an agent is untrusted, and a
  denied action cannot be bypassed by asking a peer. Permission prompts from
  workers surface to the human at the lead.
- **Plan before write** for risky tasks: a worker works read-only until its plan
  is approved.
- **Start with research and review**, tasks with clear boundaries and no
  parallel writes; add parallel implementation later.

Quality and operations

- **Resumable runs.** Restarting a long agent run is expensive; checkpoint and
  continue, and combine model adaptability (tell the agent a tool failed) with
  deterministic retries (Anthropic).
- **Judge outcomes, not paths**, with a small set (about 20) of representative
  tasks and an LLM judge on a rubric (accuracy, completeness, tool efficiency);
  humans find failures the judge misses.
- **Trace the interaction structure**, not message contents.
- **Rainbow deploys** so updates do not break in-flight stateful agents.
- **Synchronous lead-worker execution is a bottleneck** (the lead cannot steer,
  one slow worker blocks all); async fixes it and brings result coordination,
  state consistency and error propagation problems. Mailboxes are the async
  answer, with the termination and verification rules above.
- Let an agent test and rewrite a flawed tool description; Anthropic reports a
  40% cut in task time for later agents.

### What this means for the options below

- **Option A (pool + mailbox) matches the swarm pattern that exists in
  practice** (named agents, inboxes, shared task list), with the same limits
  those products chose. Add a **task list with claim-under-lock** and
  dependencies; the mailbox alone is not enough.
- **Keep the lead as the validation bottleneck.** Free peer-to-peer mesh is the
  topology with the worst error amplification. Peers may message each other,
  but results flow to a lead (or a verifier node) that checks them.
- **Termination, repetition and verification are most of the failures**, so
  they belong in v1: quiescence rule, hop and message caps, stall detection and
  a verification step before the lead finishes.
- **Spawning (option B) is the least evidenced part.** Published systems cap
  workers (3-5 typical, no nested teams) and spawn from named templates. Copy
  that: a fixed `maxInstances`, no worker-spawns-worker.
- **Coding swarms need file ownership.** Without it, the safest swarm for
  writing is a lead plus read-only researchers and reviewers.
- **Use the right primitive per need:** handoff is a loop handle without a
  `taskResult` wire; call/return is a loop handle with one; context reset is
  `handover`. A swarm is only for peers that must talk while running.

Sources: [Anthropic, multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system);
[Cognition, Don't build multi-agents](https://cognition.com/blog/dont-build-multi-agents);
[OpenAI Agents SDK, orchestrating multiple agents](https://openai.github.io/openai-agents-python/multi_agent/);
[Claude Code, agent teams](https://code.claude.com/docs/en/agent-teams);
[MAST, Why Do Multi-Agent LLM Systems Fail?](https://arxiv.org/abs/2503.13657);
[Google Research, scaling agent systems](https://research.google/blog/towards-a-science-of-scaling-agent-systems-when-and-why-agent-systems-work/);
Magentic-One and orchestration-pattern guides via secondary summaries
([agentpatterns.ai](https://agentpatterns.ai/patterns/multi-agent/magentic-orchestration/),
[AWS CLI Agent Orchestrator](https://awslabs.github.io/cli-agent-orchestrator/docs/core-concepts/orchestration-patterns)).

## System mechanics: options

### Option A — Pool of dormant canvas agents plus a mailbox

Topology stays static; communication becomes dynamic.

- The author draws N worker agents in a swarm group. Each carries
  `capabilities: { swarmMember: { name, description } }`.
- A new tool pack, `swarm_tools`, is wired into every member's `tools`:
  `list_agents`, `send_message({to, text})`, `read_messages()`,
  `broadcast`, `wait_for({from?, timeoutMs})`.
- State lives in a run-scoped **mailbox service** in the runtime (not in a
  node): `Map<AgentName, Queue<Message>>`, created in `runScope`, torn down in
  `teardownRun`, and observable as a `swarm.*` fact stream.
- A message to a dormant member wakes it: the service pushes into that node's
  unwired `feedback` input via `pushIntoInput`. Members still run their own
  loops, so replies are asynchronous (no `invokeTail` blocking, no recursion
  deadlock).
- Pros: no editor mutation, no new node IDs, UI works unchanged (all nodes are
  canvas cards), permissions per node as today. Fits the lifecycle of one
  `runScope`.
- Cons: the swarm size is fixed by the canvas. "Spawn a new worker" is
  impossible. Needs termination rules (below).

### Option B — Runtime-only agent instances from a template

`spawn_agent({ template, task, name? })` creates an instance that is not in the
editor graph.

- A template is a canvas agent (`common-sub-agent` or LLM node) marked
  `capabilities: { swarmTemplate: { maxInstances } }` that never runs on its
  own. Its params (provider, model, skills, `toolPermissions`) seed the
  instance.
- The registry creates an ExecutionContext for a synthetic `nodeId`
  `template#n`, runs the same node `bind()` in an isolated stream scope
  (`runScope` extension), and returns a handle: `{agentId, send, stop}`.
- Runtime changes:
    - `RuntimeRunner` grows a second scope kind: instances created after
      `wireScope`, torn down with the run. The editor stays locked and unchanged.
    - Frames use the synthetic `nodeId`. Add optional `parentNodeId` to the
      feed meta (slot 6 of `PortTelemetry`) so the UI can group, plus a label
      source for instance ids (`nodeLabel` currently reads the workflow snapshot).
    - Permissions: instance ExecutionContext = template node posture clamped to
      the **spawner's** posture (never wider), plus the project floor.
    - New facts on the bridge: `swarm.agentSpawned`, `swarm.agentRetired`
      (ADR-012, facts only; spawning is a tool call, not a client intent).
    - Abort: the parent signal is propagated to children (fixes the current gap).
- Pros: real dynamic swarms; canvas stays truthful because instances are not
  drawn; fits TBD-011's recommended safe design.
- Cons: biggest runtime change; UI consumers (live graph, HITL, permissions,
  `nodeIdsKey` document-switch rule) must tolerate nodes not in the workflow.

### Option C — Mid-run editor mutation (TBD-011 spike)

Let the runner adopt edges and nodes while running (`adoptEdge` / `dropEdge`
into `activeRun`, no teardown), so spawned agents are real canvas nodes.

- Blockers recorded in TBD-011 and the code: `wireScope` snapshots edges once;
  per-node EC seeds are built only at start from `session.activeWorkflow`, so
  a new node has no ctx and `combineInputs` would stall; `RunProgressAccumulator`
  and `resolveCheckpointBoundary` read the workflow snapshot; the `editorBus`
  allowlist lacks add/remove intents and their handlers demand a `clientId`.
- Pros: the user sees and can edit the result; the graph is the truth.
- Cons: touches locking, sessions, checkpoints and the UI run-lock chrome.
  High risk. Use as a **spike only**, deciding whether B is enough.

### Option D — Agents as workflow sessions

Each swarm agent is a separate workflow session run concurrently.

- Blocked: the server is hard-bound to one session (`binding`), `runner.start`
  returns `false` while running, and nothing lets a node call `workflow.*` or
  `runner.*`. Needs multi-facade hosting. Reject for this epic; revisit only
  with a sub-workflow epic.

### Cross-cutting design (needed by A and B)

- **Addressing:** stable names (`Writer`, `Writer#2`), unique per run.
- **Termination:** a run ends only through a `stopsRun` node today. Add a
  swarm quiescence rule (no running agent, empty mailboxes, lead finished) as
  a fact the Finish node can wait for, plus hard limits: `maxAgents`,
  `maxDepth`, `maxMessages`, `maxWallClockMs`. Exceeding a limit returns a tool
  error, never a silent drop.
- **Deadlock:** async mailboxes, no blocking calls between agents; reject a
  cycle of `wait_for` with a timeout.
- **Task list:** shared tasks with pending / in progress / done, dependencies
  that block, and an atomic claim so two agents never take one task. The
  mailbox carries talk, the task list carries work.
- **Stall and repetition:** a per-run stall counter (no new task done, no new
  artifact, repeated message pattern) that makes the lead replan, then stop;
  hop cap per message chain. See the MAST failure shares above.
- **Verification before finish:** the lead (or a verifier node) checks results
  against the original request before the quiescence fact is allowed to end
  the run. Reuses Review / Critique semantics.
- **Handoff by reference:** results go to a file or store and travel as a
  reference; long worker histories are replaced with `handover` rather than
  forwarded.
- **Ownership:** each agent declares the paths it may write; a write outside
  them asks the user. Read-only roles need no declaration.
- **Budget:** a shared token budget tracker; each instance reports usage.
- **HITL:** `ask_user` and permission asks from instances carry the instance id
  and queue in the existing composer.

## Recommendation

Deliver the two outcomes before peer messaging; they are cheaper to build and
better evidenced.

1. **Usage accounting** in the LLM loop (prerequisite for both, and for the
   budget). Small, and useful on its own.
2. **Outcome 2 first step: the `advise` control tool** plus `Pattern - Advisor`
   and `Pattern - Cascade`. Reuses the control-tool machinery of epic 53.
3. **Outcome 1: fan-out and vote nodes** plus `Pattern - Small-model ensemble`.
4. Measure both against single-agent baselines with the eval kit task set.
5. Then option A (pool + mailbox + task list + limits + feed) for real
   peer collaboration, with the cross-cutting rules above.
6. Run C as a time-boxed spike only to decide whether B is sufficient. Then B,
   reusing the mailbox. D is rejected for now.

Each of 1-3 can be its own small epic; 5 and 6 stay one epic.

## In scope

- Outcome work (may split into its own epics): usage accounting, `advise`
  control tool, fan-out and vote nodes, the three patterns with manuals,
  baseline comparisons on a task set.
- Mailbox service, `swarm_tools` pack, node capability `swarmMember`, limits,
  quiescence fact, feed grouping, tests (scripted fake LLM: two agents
  ping-pong, broadcast, limit hit, interrupt kills all, cycle timeout), a
  `Pattern - Agent swarm` workflow with manual, `agent-swarm.md` Status update.
- Phase 2: template spawn (option B) behind its own acceptance criteria.

## Out of scope

- Editing the canvas graph live for the user's benefit (TBD-011 as a product
  feature).
- Cross-run persistence of the swarm (sessions epic follow-up: node state hook
  for mailboxes).

## Open questions

- Outcome 1: is the vote node's answer grouping exact match only in v1, or does
  it get an LLM "same answer?" grouper for free text?
- Outcome 2: does `advise` take a model from the node or from a project-level
  "advisor" setting? Does the advisor see tool results in full, or a trimmed
  history?
- Pricing table: per-project settings, or shipped defaults the user edits?
- Which task set proves each outcome, and who owns it (this epic or eval kit)?
- Does the first cut ship as research and review swarms only (read-only
  peers, one lead), as practice suggests, and defer parallel writers?
- How is "task done" decided: the worker says so, or the lead verifies? (MAST:
  weak verification is a quarter of failures.)
- Fixed caps for v1: workers (3-5?), messages per chain, stall threshold.
  Per-project settings or constants?
- Is a task list its own pack, or part of `swarm_tools`?

- Does the spike (C) change the answer, or is B always preferable?
- Where does mailbox state live for session resume (node state hook per
  member, or a runtime-level hook)?
- Does a spawned instance appear on the canvas as a transient ghost node, or
  only in the feed?
- Tool surface: one pack for peer messaging and spawning, or two?

## Verify

Close-out: `npm run format`, `npm run typecheck`, `npm run test` (unit,
docs-boundaries, integration), then `node build/tools/agent-run.mjs docs-gen`.
