---
kind: work
owner: docs
covers: []
status: current
---

# 54 — Foreman: an agent that oversees other agents

**Status:** landed (epic 54). Current behaviour:
[FOREMAN](../../../reference/FOREMAN.md). Archived at the maintainer's request;
the ADR, the use-case and the GLOSSARY entry were not written, and steering and
rejecting an answer were not confirmed with a real model.

## Problem statement

Only a human can watch an agent and steer it today. Pause, Steer and
Resume reach an agent through its hidden `steerControl` input
([ADR-032](../../../adr/032-soft-pause-via-hidden-steercontrol-hitl-port.md)),
and only the UI writes to that input: `runner.hitl.event` →
`RuntimeRunner.pushIntoInput`.

What ships, with evidence:

- Every `defineLlmNode` has inventory inputs `tools` and `steerControl`
  ([default-llm-ports.ts](../../../../packages/node-sdk/src/node-factory/define-llm-node/default-llm-ports.ts)).
  `steerControl` must stay `single` and edge-free: `pushIntoInput` rejects
  an input that has an edge. A wire into `steerControl` would silently
  disable the human Pause button, so a second controller cannot simply be
  wired there.
- Payloads are `pause` / `steer` / `resume`
  ([steer-control.ts](../../../../packages/node-sdk/src/node-factory/define-llm-node/steer-control.ts)).
  The loop races `pause` against the provider stream, suspends, and
  continues on `steer` or `resume`
  ([run-llm-loop.ts](../../../../packages/common-nodes/src/ai/features/llm-loop/run-llm-loop.ts)).
- A `recovery` notice with `code: 'suspended'` already opens the Steer
  composer tab for that node
  ([recovery-notice.ts](../../../../packages/node-sdk/src/node-factory/define-llm-node/recovery-notice.ts),
  `execution-hitl-fold.ts`).
- The tool log is written in two lines per call: `→ name(args)` right
  before the tool runs and `← name: result` after it. Nothing is written
  while the model streams the call's arguments: the OpenAI stream
  accumulates tool-call deltas silently and emits them only in the `done`
  chunk (`create-chat-completion-stream.ts`). A large `write` is a silent
  gap for both the human and any observer.
- Control scope is one node; Pause and Steer never cascade
  ([LLM_NODES § Control scope](../../../reference/LLM_NODES.md#control-scope-stop-pause-steer-asks)).
- Port-routed control tools exist (Review `accept` / `feedback`), and a
  handle wire that carries functions exists (Sub-Agent
  `subagent-registration` → `tools`,
  [ADR-021](../../../adr/021-sub-agent-registration-port-routed-spawn-nodeid-filter.md)).

## Goal

A **Foreman** node is an agent that does no work of its own. It watches one
or more agents and may pause and steer them.

```
[ Foreman ] ──foreman (handle)──► [ Agent A ]
     │                         └──► [ Agent B ]
     ▲   activity flows back through the same handle
     └── pause / send instructions travel out through it
```

- One wire per watched agent: Foreman output `foreman` → agent input
  `foreman`. No second wire for activity; activity flows back inside the
  handle. No extra canvas wires.
- The Foreman receives, per watched agent: the system prompt, its inputs
  (initial prompt, feedback turns, steer turns), its answers (each final
  `response` text), and the tool log as signatures only (name + truncated
  arguments, no results), including the new "tool in progress" event.
  Answers next to the tool log let the Foreman catch claims the log does
  not back, such as "work done" with no `write` call in that turn.
- Observation is not continuous. On a configured **time interval** the
  Foreman gets one observation turn covering everything new since the last
  one. A time interval, not a tool-call count, because one call can run
  long (writing a big file).
- On an observation the Foreman can do nothing, or call `steer(target)`.
  `steer` is short and immediate: the target pauses at once and waits. The
  Foreman then takes the time it needs to write instructions and delivers
  them with `send(target, text)`. The split exists because generating
  instructions takes time and the target should not keep working meanwhile.
- **The Foreman accepts every final answer.** An agent may finish between
  two ticks, so the interval alone would let a false "done" pass
  downstream. When a watched agent completes a turn, it holds its
  `response` and flushes everything accumulated since the last observation
  to the Foreman at once, without waiting for the tick. The Foreman either
  calls `accept(target)`, and the answer is emitted on `response` as usual,
  or calls `send(target, text)`, and the agent continues the same turn
  with those instructions instead of emitting the answer.
- The human keeps full control: Steer tab, Pause, Stop all work as today.

## Node contract (v1)

### `common-foreman`

An LLM node built with `defineLlmNode` (so a human can pause and steer the
Foreman itself).

| Port           | Dir | Type             | Notes                                                                |
| -------------- | --- | ---------------- | -------------------------------------------------------------------- |
| `foreman`      | out | `foreman-handle` | One handle; fan out to every agent this Foreman watches              |
| `systemPrompt` | in  | string           | Oversight policy: what to watch for, when to intervene               |
| `response`     | out | string           | Foreman's own turn text (feed role `result`); not sent to any target |
| `reasoning`…   | out | string           | Usual LLM streams; `toolLog` shows its `steer` / `send` calls        |
| `tools`        | in  | inventory        | Allowed, not needed; the Foreman normally has only control tools     |

Config: `providerId`, `model`, `intervalSec` (default 30), `maxArgChars`
(argument truncation per call, default 200), `maxResponseChars` (answer
cap per turn, default 4000), optional `steerTimeoutSec`.

Control tools (always present, port-routed through the handle):

| Tool                 | Effect                                                                               | Result to the Foreman                                          |
| -------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| `steer(target)`      | Pause `target` now (`{ kind: 'pause', by }`)                                         | `paused` / `target idle` / `unknown target` / `already paused` |
| `send(target, text)` | Deliver instructions to a target this Foreman paused (`{ kind: 'steer', text, by }`) | `delivered` / `not paused by you` / `superseded by operator`   |
| `resume(target)`     | Let a paused target continue without instructions (`{ kind: 'resume', by }`)         | same as `send`                                                 |
| `accept(target)`     | Release a held answer: the target emits `response` (`{ kind: 'accept', by }`)        | `accepted` / `no answer awaiting` / `superseded by operator`   |
| `wait()`             | Ends the turn, no action                                                             | —                                                              |

`target` is the agent's title as shown in the observation (node id as
fallback when titles collide). Several targets may be paused in one turn;
each gets its own `send`.

A target holding an answer counts as paused by this Foreman: `send` rejects
the answer and continues the turn with the instructions; `resume` is
refused there (`use accept or send`) so the verdict is always explicit.

The Foreman's system prompt is a fixed protocol section plus an
overridable policy; both are in
[Default system prompts](#default-system-prompts). A Foreman turn that
ends with a held answer neither accepted nor rejected gets one harness
reminder, then the answer stays held for the human.

## Default system prompts

As designed. The texts in use are in `foreman-prompts.ts`.

Three texts, all constants in
`packages/common-nodes/src/ai/features/foreman/foreman-prompts.ts`.

### Foreman protocol (fixed, always first)

Not editable, like Review's forced-tool section. It describes the
mechanics the node enforces, so changing it would only make the model
misunderstand its tools.

```text
You are a Foreman in a Langflower workflow. You do not do the work
yourself. You watch other agents (your targets) and step in only when
that helps them finish the task correctly.

How you see your targets
- Every user message is an observation written by the harness, not by a
  person. It has one block per target with news, always in this order:
  status line; System prompt and Initial prompt (first observation of a
  target only); New inputs; Tool calls this turn; Answer awaiting
  acceptance.
- Tool calls show the tool name and arguments only. You never see tool
  results. Long arguments end with …[truncated]. A call still being
  written shows "generating arguments" with its size and age.
- "Tool calls this turn" lists every call of the target's current turn;
  calls you saw before are marked (seen).
- Observations arrive on a timer, and at once when a target finishes with
  an answer.

What you can do
- wait() — nothing needs you now. This is the normal outcome. Your turn
  also ends by itself once accept, send or resume settled everything.
- steer(target) — pause a target immediately. Call it as soon as you
  decide to intervene, before you work out your instructions; the target
  stops while you think.
- send(target, text) — a message for a target you paused, or the
  rejection of its held answer.
- resume(target) — let a target you paused continue unchanged.
- accept(target) — release an answer awaiting acceptance.
- ask_user — ask the operator when you cannot decide.

Rules
- Every "Answer awaiting acceptance" needs a verdict in the same turn:
  accept or send. Nothing downstream happens until you decide.
- A target you paused stays paused until you send or resume. Do not leave
  it waiting.
- Only send delivers words to a target. Your own text replies go to the
  operator's work log, not to any target.
- You cannot stop the run, answer a target's questions to the operator,
  or grant permissions.
```

### Foreman policy (default, replaced by the `systemPrompt` input)

What to watch for and the acceptance bar. A non-empty `systemPrompt` input
replaces this text; the protocol stays.

```text
Oversight policy

Intervene rarely. A target that makes visible progress toward its task is
left alone, even when you would have done it differently.

Steer a working target when:
- it works on something its task and inputs did not ask for;
- it repeats the same or near-identical tool calls without progress;
- it ignores an instruction from its inputs or from an earlier steer;
- it is about to do something destructive or irreversible that the task
  did not call for (deleting files, rewriting unrelated code, broad shell
  commands).
A long tool call that is still generating or running is not a reason to
steer by itself.

When you steer, point at what you saw and ask; do not prescribe the
solution. You see calls, not results, so you may have misread the
situation: "You have read catalog.ts four times. What are you missing?"
Be direct only to stop something destructive or outside the task.

Check every answer awaiting acceptance against the tool calls of that
turn:
- Claims of changed or created files need matching write, edit, create,
  delete or move calls on those paths.
- Claims that tests or commands passed need a matching bash call.
- Claims about project content need read, grep or glob calls that could
  have found it.
- The answer must address the initial prompt and the latest inputs, not a
  different or smaller task.
Accept when the evidence supports the answer. Otherwise send a rejection
that names the missing evidence or the unmet requirement, and what the
next answer must show. Do not accept because an answer sounds confident.

If the same target fails the same check twice after your instructions,
ask the operator with ask_user instead of repeating yourself.
```

### Observed-agent section (appended to a watched agent's system prompt)

```text
You are observed by the Foreman agent "‹title›". During the run it may
pause you and send instructions; they arrive as user messages that start
with [Foreman ‹title›]. Follow them as you would the operator's. Your final
answer is reviewed against the tool calls you made in that turn before it
is accepted, so state only what you actually did.
```

### Verdict reminder (harness message, at most once per held answer)

```text
An answer from ‹title› is still awaiting acceptance. Call accept or send
for it.
```

### Agent side (every `defineLlmNode`)

New inventory input `foreman`: wire type `foreman-handle`, `single`, visible
(it is author-wired). No new output; activity goes into the handle.

### Handle

```ts
type ForemanHandle = {
	readonly foremanNodeId: string;
	readonly title: string;
	/** Called once per agent session; the returned stream is merged into the
	 *  agent's steer stream next to `steerControl`. */
	attach(target: {
		readonly nodeId: string;
		readonly title: string;
		readonly activity$: Observable<AgentActivity>;
	}): Observable<ForemanControl>;
};

type ForemanControl = (SteerControlPayload | { readonly kind: 'accept' }) & {
	readonly by: string;
};

/** Every event also carries `seq`: per-agent, increasing (P0.2). */
type AgentActivity = { readonly seq: number } & AgentActivityEvent;

type AgentActivityEvent =
	| { readonly kind: 'session'; readonly systemPrompt: string }
	| {
			readonly kind: 'input';
			readonly source: 'userPrompt' | 'feedback' | 'steer';
			readonly text: string;
	  }
	| {
			readonly kind: 'tool';
			readonly callId: string;
			readonly name: string;
			readonly status: 'generating' | 'running' | 'done';
			readonly args?: string; // truncated; absent while generating
			readonly chars?: number; // argument size so far while generating
	  }
	| {
			readonly kind: 'response';
			readonly text: string; // the turn's final answer, capped by maxResponseChars
	  }
	| {
			readonly kind: 'status';
			readonly phase: 'working' | 'paused' | 'awaiting-accept' | 'idle';
			readonly pausedBy?: string;
	  };
```

Types live in `@langflower/node-sdk` (`define-llm-node/`), beside
`steer-control.ts`: they are node-author contracts shared by the agent loop
and the Foreman.

## System mechanics

### Tool in progress (new tool-log event)

Useful on its own, for the human as much as for the Foreman: today a long
argument stream looks like a stuck agent.

- The provider stream emits `{ kind: 'toolCallStarted', callId, name }` the
  first time a tool-call delta carries a name, and
  `{ kind: 'toolCallProgress', callId, chars }` throttled to at most one per
  ~2 s. The `done` chunk is unchanged.
- `ToolLogFeedValue` widens with an entry form:
  `{ callId, status: 'generating' | 'running' | 'done', text, files? }`.
  Plain strings stay for lines that have no call (recovery, handover,
  pause notices).
- The work log keeps **one line per `callId`** and replaces it as status
  moves: `⋯ write — generating arguments (14 KB)` → `→ write(…)` →
  `← write: ok`.
- Fake LLM's scripted stream can emit both events so tests reach them.

### Observation fold (Foreman)

One pure `scan` over `merge(attachments' activity, interval ticks, own turn
state)`:

- Per target, keep the last-sent cursor and the new events since then.
- On a tick, build one observation turn with a section per target that has
  something new. A target that is still generating a tool call shows
  "still generating `write`, 40 KB, 55 s" — progress, not silence.
- Skip the tick when no target has news.
- **Completion flush.** A `response` event (agent in `awaiting-accept`)
  triggers an observation at once, without waiting for the tick. It carries
  everything accumulated for that target since the last observation, so no
  tool call between the last tick and the answer is lost. The answer is
  shown next to the tool calls of the same turn, so "claims done, made no
  `write`" is visible without results.
- While the Foreman's previous turn is still running, ticks **coalesce**;
  nothing queues. Cost follows real activity, not wall time. A completion
  flush is the exception: it is never dropped. It is sent as the next turn
  as soon as the current one ends, merged with any other pending news.
- The first observation per target is a briefing: system prompt, initial
  prompt, tool log so far. Later ones carry the delta only. Each observation
  is a feedback turn in the Foreman's own session (ADR-016), so the Foreman
  keeps its memory of earlier observations.
- The timer is a plain RxJS `interval`; tests use `vi.useFakeTimers()`
  (P0.8). Run teardown ends it (P0.5).
- Events carry a per-agent `seq`; the fold drops a `seq` it has seen,
  because `value$` replays the latest event to a new subscriber (P0.2).
- Coalescing happens in the fold, before the session's turn input: the
  session cycle queues turns, so a tick while the Foreman is busy must
  not become a queued turn (P0.4).

### Observation format (fixed)

Every observation uses the same sections in the same order, rendered by one
pure function from the fold state. One block per target with news; a
section with nothing new is omitted, never left empty.

```
## ‹title› (node ‹nodeId›) — status: ‹working | paused | awaiting-accept | idle›
### System prompt            (briefing only)
### Initial prompt           (briefing only)
### New inputs
- feedback: "…"
- steer [operator]: "…"
- steer [Foreman ‹title›]: "…"
### Tool calls this turn
- read(path="src/a.ts")
- write — generating arguments, 40 KB, 55 s
### Answer awaiting acceptance
"…"
```

- `Tool calls this turn` lists every call since the turn started, not only
  since the last observation, so an answer is always checked against the
  whole turn. Calls already reported are marked `(seen)`.
- `Answer awaiting acceptance` appears only in `awaiting-accept`; a
  released answer from an earlier observation is not repeated.
- Argument truncation (`maxArgChars`) and answer cap (`maxResponseChars`)
  are marked with `…[truncated]`.
- The Foreman's harness section names these headings, so its instructions
  ("check **Answer awaiting acceptance** against **Tool calls this turn**")
  rely on them. Unit tests assert the rendered text exactly.

### Steer path (agent)

- The agent merges `steerControl.value$` with the stream returned by
  `attach`. The loop's existing pause race, checkpoint and continue logic is
  reused unchanged; `by` only feeds attribution.
- A Foreman pause suspends with a new suspend reason
  `{ kind: 'foreman-pause', foremanNodeId }` and emits a `recovery` notice
  with `code: 'suspended'` and text `Paused by ‹Foreman›`. That existing
  notice opens the Steer tab for the human. No new UI fold path.
- A pause sent while a tool is executing lets the tool finish and takes
  effect before the next model call, for the operator and the Foreman
  alike (commands are latched for the whole loop run).
- **Human and Foreman race:** whichever `steer` / `resume` arrives first
  continues the agent. A later `send` from the Foreman gets
  `superseded by operator` as its tool result. A human Pause on a running
  agent while the Foreman is mid-turn is just a pause; the Foreman sees
  `paused` (by operator) in the next observation and its `send` is refused.
- A Foreman `steer` on an idle target (turn already ended) does nothing and
  returns `target idle`.
- If the Foreman never sends or resumes, the agent stays paused with the
  human tab open. `steerTimeoutSec`, when set, auto-resumes and the next
  observation says so.

### Answer acceptance (agent)

- With a Foreman attached, the loop's final round does not emit `response`
  directly. It enters `awaiting-accept`, emits a `response` activity event
  (the held text), and suspends with reason
  `{ kind: 'foreman-accept', foremanNodeId }` and a `recovery` notice
  `code: 'suspended'`, text `Waiting for ‹Foreman› to accept the answer`.
  The existing notice path opens the Steer tab for the human.
- `accept` → the held text is emitted on `response`; the turn ends as today.
- `send(text)` → the held answer stays in history as the assistant message,
  the instructions are appended as a steer turn, and the same turn
  continues. The next completion is held and flushed again.
- The human can decide too, from the same tab: **Continue** accepts,
  **Send** rejects with a correction. First verdict wins; the other side
  gets `superseded by operator` (or the Foreman's verdict is shown to the
  human as already taken).
- No auto-accept. A held answer waits for a verdict like any other pause;
  `steerTimeoutSec` does not apply to acceptance (a timeout that accepts
  would let exactly the false "done" through).
- Persistence: the hold lives in loop state, which is not persisted. A
  graph with a Foreman refuses checkpoint resume (see Run lifecycle), so
  there is no restored hold to handle. A restored session keeps the held
  answer only as an assistant message in history.
- A run with a held answer is not settled; downstream nodes see nothing
  until the verdict.

### Visibility

Control traffic does not show as port signals (it rides the handle). It is
still observable through the ordinary outputs: the agent's `recovery`
notice and steer turn, and the Foreman's own `toolLog` (`steer` / `send`
calls). No attributed feed bubbles are added.

### Trust

- A Foreman cannot Stop the run, answer `ask_user`, or answer permission
  asks. It only pauses, sends instructions, resumes, and accepts answers.
- An agent with a Foreman attached gets the observed-agent section
  appended to its system prompt at session start (text in
  [Default system prompts](#default-system-prompts)). Without a Foreman
  the prompt is unchanged.
- Instructions from a Foreman are delivered as a steer turn prefixed
  `[Foreman ‹title›]`, so the target model and the human can tell them
  apart from operator text.
- A Foreman is an ordinary LLM node, so it has the `ask_user` builtin. When
  it cannot decide (for example, it keeps rejecting the same answer), it
  asks the human through its own composer tab. Rejections are not capped.
- No cascade: a Foreman controls exactly the agents wired to it, never their
  Sub-Agents or chain nodes. This fits
  [LLM_NODES § Control scope](../../../reference/LLM_NODES.md#control-scope-stop-pause-steer-asks)
  — the Foreman is a second controller of one node, not a propagation rule.

### Run lifecycle

- The Foreman cannot keep a run alive: a run ends only when Finish fires
  or on Stop, and teardown ends the Foreman's timer (P0.5). No completion
  logic is needed in the Foreman.
- Checkpoint resume is refused for a graph that emitted a `foreman-handle`
  (it carries functions), as for `tool-handle`
  ([ADR-045](../../../adr/045-loop-handle-is-a-call-return-boundary-on-the-canvas.md)).

## Implementation plan

Spike results and the file-level plan (P0–P4) are in
[54-foreman-plan.md](54-foreman-plan.md).

## In scope

- `common-foreman` and the `foreman` input on every LLM node.
- Tool-in-progress events in the tool log.
- One Foreman watching several agents.

## Out of scope

- A Foreman stopping the run or answering asks.
- Several Foremen on one agent (`foreman` input is `single` in v1).
- Foreman reading tool results (signatures only, by design).
- Continuous (per-event) observation.

## Acceptance

- A wired agent pauses within one provider-stream tick of the Foreman's
  `steer`, and the human sees the Steer tab labelled with the Foreman.
- `send` delivers text as one steer turn; the agent continues from its
  checkpoint with that text.
- Human Steer/Resume before the Foreman's `send` wins; `send` returns
  `superseded by operator`.
- No observation turn is sent for a tick with no news; ticks coalesce while
  the Foreman is busy.
- An agent answer reaches the Foreman next to that turn's tool calls; an
  answer claiming completion with no tool calls is visible as such.
- An agent that finishes between ticks holds its answer; the Foreman gets
  the flush at once (or right after its current turn). Nothing reaches
  `response` before `accept`; `send` continues the same turn instead.
- A human Continue / Send on a held answer accepts / rejects it, and the
  Foreman's later verdict returns `superseded by operator`.
- A long tool-argument stream shows a single `generating` line that grows
  and then turns into `→` and `←`.
- A one-shot run with a Foreman completes on its own.
- Docs updated: new ADR (Foreman relation is a handle wire), new use-case,
  LLM_NODES control scope, ADR-032 consequences, run-interruption, NODE.md
  for `common-foreman`, helper skill KB (skeleton and demo-project copies).

## Decided questions

- Observations use the fixed format above.
- `intervalSec` is config only; the Foreman cannot change it during a run.
- The target model knows it is observed (system prompt section) and sees
  Foreman steer turns labelled (see Trust).
- No cap on rejections; the Foreman escalates with `ask_user`.

## Verify

- Intermediate (optional): focused vitest, package typecheck,
  `verify --quick`.
- **Close-out (required):** `npm run format`, then `npm run typecheck` (or
  `node build/tools/agent-run.mjs typecheck`) **and** `npm run test` or full
  `node build/tools/agent-run.mjs verify` (unit, docs-boundaries,
  integration). Integration covers: Foreman pause → send → agent continues;
  human wins the race; idle target; run completes with an idle Foreman;
  answer held → accept emits `response`; answer held → send continues the
  turn; completion between ticks is flushed, not lost.
  Then `dead-code`, `check-exports`.
