---
kind: work
owner: docs
covers: []
status: current
---

# Multi-agent patterns (skeleton workflows)

**Status:** unscheduled. No epic number until the open questions below are
answered and the file is placed on the queue.

## Problem statement

A new project learns Langflower from the seeded skeleton workflows. None of
them teaches a multi-agent pattern on its own: human-in-the-loop, handover,
fan-out / fan-in, red team, deterministic gate. The author reads prose in
[agent-swarm](../../../product/use-cases/agent-swarm.md) and then redraws the
graph by hand.

Each pattern should be a seeded workflow the author opens, reads and runs.
Name: `Pattern - <name>` in `metadata.name`, file `pattern-<name>.json`. Each
workflow is a manual, a documented capability and a live example, not a bare
graph:

- A `common-hint` node (markdown `note`) top-left acts as the README of the
  pattern: What it is, When to use it, How it works (walks the nodes on the
  canvas), How to run it, Knobs, Pitfalls and variations.
- Extra hints sit next to the key nodes (the gate, the merge, the switch).
- Hints have no ports and never affect execution.

## What already ships

- The skeleton seeds every `*.json` in `packages/server/skeleton/workflows/`
  (`seed-skeleton.ts`). No manifest. The id is the filename stem.
- Nodes: `common-sub-agent` (a tool call that returns to the caller),
  `common-hitl-review-gate`, `common-review`, `common-critique`,
  `common-merge`, `common-switch`, `common-if`, `common-loop` (fixed body,
  serial), `common-repeat`, `common-checkpoint`, `common-hint`.
- A custom `review-gate` / project-tests node in
  `packages/server/skeleton/nodes/my-nodes`.
- [agent-swarm](../../../product/use-cases/agent-swarm.md): handover, fan-out
  and fan-in run on a graph drawn before Start. A topology the run grows or
  rewires is not a promise.
- [router-edge-hub](../../../product/use-cases/router-edge-hub.md):
  `common-router` is a passthrough canvas hub, not a decision node. Routing on
  a value is `common-switch` / `common-if`.
- TBD-011: a running graph is locked.

## Tier A: implementable today

| File                                | `metadata.name`                         | Shape                                                                                                                            |
| ----------------------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `pattern-hitl-loop.json`            | Pattern - HITL loop                     | chat input → LLM → `common-hitl-review-gate`; `feedback` back to the LLM until Approve → finish                                  |
| `pattern-handover.json`             | Pattern - Handover (static specialists) | triage LLM with 2–3 `common-sub-agent` registrations on `tools`; the agent decides when and to whom to delegate from a fixed set |
| `pattern-fan-out-fan-in.json`       | Pattern - Fan-out / fan-in              | chat input → 3 parallel role LLMs → `common-merge` → synthesizer LLM                                                             |
| `pattern-red-team-code-review.json` | Pattern - Red team (code review)        | writer LLM → `common-review` critic, `feedback` back, bounded by `maxFeedbackTurns`                                              |
| `pattern-red-team-qa.json`          | Pattern - Red team (QA)                 | implementer → adversarial QA via `common-critique` hunting for failing inputs                                                    |
| `pattern-gate-tests.json`           | Pattern - Deterministic gate            | coder LLM → test-running gate (custom `review-gate` / project-tests); fail → `feedback`, pass → finish                           |
| `pattern-conditional-routing.json`  | Pattern - Conditional routing           | classifier LLM → `common-switch` / `common-if` → specialist LLMs → merge. Not `common-router`; the manual says why               |
| `pattern-planner-executor.json`     | Pattern - Planner / executor            | planner LLM → `common-loop` over a plan list → executor per item → `results` (fixed body, serial)                                |
| `pattern-debate-judge.json`         | Pattern - Debate and judge              | pro LLM + con LLM → judge LLM                                                                                                    |
| `pattern-reflection.json`           | Pattern - Self-reflection               | generator → critic → revise, bounded by `common-repeat`                                                                          |
| `pattern-pipeline.json`             | Pattern - Pipeline                      | outline → draft → polish with `common-checkpoint` between stages                                                                 |
| `pattern-supervisor-workers.json`   | Pattern - Supervisor / workers          | supervisor LLM + 2–3 pre-drawn `common-sub-agent` workers on `tools`                                                             |

The core set is the first six rows (the originally requested HITL, handover,
fan-out / fan-in, red team ×2, gate). The rest are proposed extras and can be
trimmed.

## Tier B: not fully implementable today

These need a new mechanism. They must not be faked with a workflow that
pretends to do it.

| Pattern                             | Why blocked                                                                                                                                                                                                                                                      | Smallest unblocking mechanism (to spike)                                         |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Agent swarm                         | Topology is fixed before Start. No runtime agent registry. Nested swarm / Sub-Agent L1+ is deferred.                                                                                                                                                             | Runtime agent registry plus an intent to register / retire an agent instance     |
| Dynamic handover                    | **Covered.** An agent starting a fresh context for itself is epic 53 (`handover` tool). Transfer of control to a pre-drawn agent is also covered by 52: a loop handle whose chain is not wired back to `taskResult` is a one-shot transfer (end it with Finish). | None                                                                             |
| Dynamic loops / pipelines           | An agent cannot spawn an agent pipe or wire an edge. `common-loop` has one fixed body and a given list. The graph is locked during a run (TBD-011, node → editor reentrancy spike).                                                                              | Agent-callable spawn of a runtime-only pipeline instance, not an editor mutation |
| Decision router (LLM picks a route) | **Covered.** Several loop handles (52) wired into one agent's `tools`: each handle is one pre-drawn path, and the agent's tool call is the routing decision. `common-router` stays a passthrough hub.                                                            | None                                                                             |

The decision router and handover rows are covered by
the loop handle (epic 52, landed: call/return boundary; the agent chooses when,
how often and which drawn chain to call) and context handover (epic 53, landed).
Both are archived under `docs/_archive/DONE/EPICS/`. The remaining rows have their own
epics with mechanics and options:
[Dynamic agent swarm](dynamic-agent-swarm.md) (foundation) and
[Dynamic pipelines](dynamic-pipelines.md). Dynamic loops and pipelines are
partly unblocked by the loop handle. Suggested order: swarm (mailbox),
pipelines (option A, now optional), then runtime-only spawn.

A static approximation of a Tier B pattern may ship in Tier A only when its
manual says so: "static approximation; dynamic version is the epic".

## Goal

Ship the Tier A set as seeded, documented, runnable workflows, with tests and
docs. Scope Tier B as a spike-first follow-up so the manuals can state the
limits honestly.

## In scope

- Tier A workflows with the manual-first hint rule above.
- Tests: ids added to `SKELETON_WORKFLOW_IDS`
  (`packages/server/src/bootstrap/project-bootstrap.service.test.ts`) and
  `SKELETON_WORKFLOW_FILES`
  (`tests/integration/bootstrap-sample-workflows.test.ts`). A new test that
  every `pattern-*.json` has the `Pattern - ` name prefix and a non-empty
  `common-hint` note. The existing scanners must pass
  (`skeleton-user-turn-edges.test.ts`, `arrange-corpus.test.ts`).
- Dogfood copy to `demo-project/.langflower/workflows/`.
- Docs: a feature doc under `docs/product/features/`, catalog lines in
  `docs/product/use-cases/skeleton.md`, `bootstrap-new-project.md` and
  `agent-swarm.md`, `packages/server/src/bootstrap/spec.md`, the helper KB
  (`packages/server/skeleton/skills/langflower-helper/SKILL.md` §3 and §6) and
  its synced copies (`agent-run.mjs docs-sync`).
- Format templates: `starter.json`, `simple-coder.json`,
  `packages/server/skeleton/schemas/workflow.schema.json`; port names from each
  node's `NODE.md`.

## Out of scope

- Live editing of a running graph (TBD-011).
- New LLM providers.
- Building the Tier B mechanisms. They get their own spike and epic.

## Open questions

- Which Tier A extras stay, and is the core six enough for a first cut.
- Does Tier B land in this epic or as a spike first.
- Does spawn mutate the editor graph or stay a runtime-only instance.
- Intent / fact shape for spawn and handover (ADR-012).
- Permissions and feed rendering for spawned agents.

## Verify

Close-out: `npm run format`, `npm run typecheck`, `npm run test`, then
`node build/tools/agent-run.mjs docs-gen`.
