---
kind: reference
owner: docs
covers:
    - 'packages/node-sdk/src/node-factory/define-llm-node/foreman.ts'
    - 'packages/common-nodes/src/ai/features/foreman-link/**'
    - 'packages/common-nodes/src/ai/features/foreman/**'
status: current
---

# Foreman relation

What an agent does when a Foreman is wired to it, and what the Foreman
node (`common-foreman`) does with it. Node contract, ports, config and
control tools:
[Foreman NODE.md](../../packages/common-nodes/src/ai/nodes/foreman/NODE.md).
Sample: skeleton workflow `pattern-foreman`.
Control scope beside Stop / Pause / Steer:
[LLM_NODES § Control scope](LLM_NODES.md#control-scope-stop-pause-steer-asks).

## Wiring

Every `defineLlmNode` has a visible, single input `foreman` of wire type
`foreman-handle` that defaults to `false`. A Foreman's output carries one
`ForemanHandle` (`@langflower/node-sdk/llm`); one handle may be wired to
several agents.

## Behaviour

When a `foreman-handle` is wired into an agent's `foreman` input:

- The agent attaches once per Foreman handle (a Foreman builds a new
  handle every run, so a second Start attaches again), when its loop
  first listens for control, and hands the Foreman a numbered activity
  stream
  (`AgentActivity`): its system prompt and opening prompt, each turn input,
  tool calls (name and arguments, no results), steer turns, status
  (`working`, `paused`, `awaiting-accept`, `idle`) and each final answer.
- The Foreman's commands (`ForemanControl`, `by` = Foreman node id) merge
  into the same stream as the operator's `steerControl`. The first
  continue wins. A Foreman pause emits a `suspended` recovery notice with
  `pausedBy`, which opens the operator's Steer tab.
- Steer text from a Foreman reaches the model prefixed `[Foreman ‹title›]`,
  and the system prompt gains a section saying the agent is observed.
- **Answer acceptance.** OpenAI, Fake and Sub-Agent hold each final answer
  (a `suspended` notice, then status `awaiting-accept`) until a verdict:
  Foreman `accept` or operator Continue releases it on `response` and the
  turn ends: the agent waits for `feedback`. A steer from either rejects
  it: the answer stays in the turn as the assistant message, the
  instructions follow, and the same turn continues. A Foreman `resume` is
  not a verdict. The `maxIterations` stop is not held. Review
  and Critique are observed and can be paused and steered, but their
  verdicts are not held.
- Commands (operator and Foreman) are latched for the whole loop run and
  numbered; each wait takes only commands newer than the last one the loop
  acted on. A pause sent while a tool runs therefore takes effect before
  the next model call, and a handled command is never applied twice
  ([BUG-2026-12-02](../bugs/BUG-2026-12-02-pause-during-tool-call-is-lost.md)).
  A command sent between turns, while no loop runs, is dropped.
- In the composer, a Foreman pause or held answer opens the agent's Steer
  tab (the operator may act first: Send, or Continue to accept). The tab
  closes on its own at the agent's next output — after the Foreman's
  instructions or accept — and an operator Send or Pause makes it an
  ordinary operator tab again.
- Node titles come from the canvas label (`ExecutionContext.nodeTitle`),
  falling back to the node id.

## Foreman side

- One observation turn per tick (`intervalSec`) when there is news and the
  Foreman is idle; ticks coalesce while it works. A held answer is sent at
  once, or right after the current turn, and is never dropped; a held
  answer left without a verdict gets one reminder turn.
- Observations use a fixed format: per target a status line (who paused
  it), System prompt and Initial prompt (first time only), New inputs,
  Tool calls this turn (arguments truncated at `maxArgChars`, reported
  calls marked `(seen)`, unsuccessful ones `failed` with `error`, `exit 1` or
  `not run`), Answer awaiting acceptance (`maxResponseChars`).
- Tools: `steer`, `send`, `resume`, `accept` and `wait`, on top of every tool
  an ordinary agent has. A new Foreman starts with `read`, `glob`, `grep` and
  `ask_user` allowed, so it can check a claim. A refused command is a
  tool result starting with `Error:` (unknown or ambiguous target, idle,
  already paused, not paused by you, superseded by operator, use accept or
  send, no answer awaiting).
- System prompt: a fixed protocol, then the `systemPrompt` input
  (`features/foreman/foreman-prompts.ts`). A new Foreman shows the default
  oversight policy in that field, so the author can read it and add
  instructions. The default policy watches every `bash` call and steps in
  unless the command is read-only and every path stays inside the project.
  The same rule is the prompt that allows or denies a shell command this
  Foreman reviews.
- Default `intervalSec` is 180.
