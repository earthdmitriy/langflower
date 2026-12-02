---
kind: work
owner: docs
covers: []
status: current
---

# Foreman — implementation plan

Companion to the [Foreman epic](foreman.md), which holds the design,
contracts, prompts and acceptance. This file holds the spike results and
the file-level plan.

Four phases after a spike. P1 ships on its own (one PR). P2–P4 build on
each other and can be one PR or three; each phase leaves the tree green.
Paths are relative to the repo root.

## P0 — Spike (gate; throwaway branch, findings recorded here)

Answer each with a failing-then-passing scratch test or a short note:

1. **Unwired optional input.** Does an inventory input with no wire and no
   `defaultValue` block `combineInputs` in `llm-session-shell.ts`? The
   `steerControl` comment warns that `defaultValue: null` breaks
   `StatefulObservable`. Decide how `foreman` reads "absent" without
   gating the session.
2. **Activity ↔ control cycle.** The agent's `activity$` is a projection
   of its own `cycle$`, and the `control$` returned by `attach` feeds the
   loop inside that `cycle$`. Prove the cycle closes with `defer` and no
   `Subject` or `withLatestFrom` in the agent.
3. **Handle emission.** The Foreman's `foreman` output emits the handle
   once at run start (copy `subagent-registration` in
   `ai/nodes/sub-agent/node.ts:714`), and a downstream agent sees it before
   its first provider call.
4. **Session without `userPrompt`.** Can `createLlmSessionCycle$`
   (`llm-session-shell.ts:753`) start a session whose first turn is a
   turn-input value (the first observation), with `primeTurn0: false`?
5. **Run settle.** A Foreman whose tick stream is still subscribed does not
   keep a one-shot run `running`. Find the settle rule (runner status) and
   how the tick stream must complete.
6. **Pause in the tools phase.** Record what a human Pause does today while
   a tool is executing (the Foreman inherits it).
7. **Early tool names.** Confirm the first `delta.tool_calls` chunk carries
   `function.name` on the providers in TESTING's live list.
8. **Timer in tests.** How a node gets a scheduler today (or whether the
   Foreman takes one through its bind options for tests).

### P0 results (2026-12-02)

Scratch tests ran in `packages/common-nodes/src/` against the real
`RuntimeFacade`, `defineReactiveNode` and `runAgentLoop`, then were deleted.
One live check ran against local LM Studio.

1. **Unwired optional input — needs a default.** The runtime seeds only
   inputs that have a `defaultValue` (`RuntimeRunner.applyPortDefaults`).
   With no default, an unwired `foreman` stalls `combineInputs` and the
   agent never starts (scratch test: no output in 200 ms, zero loads).
   With `defaultValue: false` the agent runs normally; when the port is
   wired the default is skipped and the agent waits for the handle, so it
   never starts without its Foreman. **Decision:** port value type
   `ForemanHandle | false`, `defaultValue: false`; `isForemanHandle`
   narrows. Not `null` (breaks `StatefulObservable`, see the
   `steerControl` comment).
2. **Activity ↔ control cycle — closes with `defer`, no `Subject`.** An
   agent stub whose `activity$` is its own `cycle$.value$`, handed to
   `attach` through `defer`, with the returned control feeding back into
   the same `switchMap`: the loop ran exactly once, `attach` was called
   once, the Foreman saw `held` and its `accept` released `final`.
   `cycle$` is multicast, so the extra subscription does not re-run the
   loop. **Caveat:** `value$` replays the latest value to a new
   subscriber, so the Foreman may see one event twice (for example after a
   restart of the inner stream). **Decision:** every `AgentActivity` gets
   a per-agent `seq`; the observation fold ignores `seq` it has seen.
3. **Handle emission — works as Sub-Agent's.** A handle built with
   `combineInputs([ctx], () => handle)` reaches the wired agent with its
   identity and functions intact before the agent's first run. Port
   events serialize it with `JSON.stringify` to its data fields only
   (`{"title":"Boss"}`), so the WS feed is unaffected.
4. **Session without `userPrompt` — yes.** `createLlmSessionCycle$` with
   `primeTurn0: false` starts the session on the first turn-input value,
   as Review and Critique already do. The Foreman's observation stream is
   that turn input. **Caveat:** the cycle queues turns with `concatMap`, so
   coalescing must happen before the turn input. The fold needs the
   Foreman's own busy state (turn started / ended from its `cycle$`), the
   same `defer` cycle as item 2, now inside the Foreman.
5. **Run settle — not a risk.** Output completion never ends a run; a run
   ends only when a `stopsRun` node (Finish) emits a value, or on Stop
   ([runtime spec §7.2](../../../../packages/runtime/spec.md),
   ADR-042). Teardown unsubscribes all node streams, which ends the
   Foreman's timer. A ticking Foreman cannot keep a one-shot run alive,
   and needs no completion logic of its own. The idle-skip rule still
   matters for cost, not for settle.
6. **Pause while a tool runs.** `invokeTool` does not watch
   `steerControl`, so the running tool always finishes. The pause is then
   taken at the next `prepare`: the loop calls the provider factory, the
   pause wins the race, the attempt is aborted, and the loop waits for
   Steer. Timeline from the scratch test:
   `model:1, tool:start, pause, tool:end, model:2 (aborted), steer, model:3`.
   The Foreman inherits this unchanged. **Known cost:** one provider
   request is started and aborted after a pause that arrives during a
   tool. Not fixed here; a later task can check for a pending pause
   before calling the factory.
7. **Early tool names — confirmed on LM Studio.** A streamed request to a
   local 3B model with a `write` tool: the first `delta.tool_calls` chunk
   carries `id`, `type` and `function.name` with empty `arguments`, then
   about 120 argument chunks follow. `toolCallStarted` can fire on that
   first chunk. Hosted OpenAI documents the same order; other providers
   are checked in P1 manual verification.
8. **Timers in tests — no injection needed.** No node takes a scheduler
   today. Timed code uses plain RxJS (`delay` in `common-delay`), and
   tests use `vi.useFakeTimers()` with `advanceTimersByTimeAsync`
   (`run-agent-loop.test.ts`). The Foreman's interval and the P1 progress
   throttle use plain `interval` / `Date.now()`; tests use fake timers.

## P1 — Tool in progress (independent; ships first)

1. **Stream chunk kinds** —
   `packages/common-nodes/src/ai/features/chat-completion-stream.ts`: add
   `{ kind: 'toolCallStarted'; callId; index; name }` and
   `{ kind: 'toolCallProgress'; callId; chars }` to
   `ChatCompletionStreamChunk`. `done` is unchanged.
2. **OpenAI stream** — `ai/features/openai/create-chat-completion-stream.ts`
   (delta loop, ~line 277): after `mergeToolCallDelta`, yield `started` the
   first time an index has a name; track argument length per index; yield
   `progress` at most every 2 s (`Date.now()`; tests use fake timers,
   P0.8).
3. **Scripted / Fake stream** — `ai/features/scripted-chat-completion-stream.ts`
   and `ai/nodes/fake-llm/`: script steps can emit both kinds.
4. **Node-sdk contract** —
   `packages/node-sdk/src/node-factory/define-llm-node/default-llm-ports.ts`:
   widen `ToolLogFeedValue` with
   `ToolLogEntry = { callId; status: 'generating' | 'running' | 'done'; text; files? }`
   and add `isToolLogEntry`. Plain strings stay for call-less lines.
5. **Loop** — `ai/features/llm-loop/run-llm-loop.ts`: map provider facts
   `toolCallStarted` / `toolCallProgress` to `toolLog` entry chunks with
   status `generating` (no reducer change). `invokeTool` (~line 1095) and
   `handoverPackets` emit their `→` / `←` lines as entries with the call's
   id and status `running` / `done`. Text stays `→ name(args)` /
   `← name: result` so log readers keep working.
6. **Other `toolLog` producers and readers** — use ts-scan
   `find_references` on `ToolLogFeedValue` and `toolLogPortValue`:
   `run-session-machine.ts`, `sub-agent/node.ts`, path-choice loop, the MCP
   `get_execution_feed_tail` text. Each either passes entries through or
   renders `text`.
7. **UI fold** —
   `packages/ui/src/app/features/feed-folding/operators/fold-port-stream.ts`
   (`presentation === 'tool'`, ~line 113): when a frame value is a
   `ToolLogEntry`, merge by `callId` into one item; `generating` items
   render "generating arguments (14 KB, 55 s)" and are replaced by the
   running and done states. Existing `parseToolRequestLine` handling stays
   for plain strings.
8. **Tests** — unit: stream emits `started` once per call and throttled
   `progress`; loop emits generating → running → done in order; UI fold
   merges by `callId`. Integration: extend
   `tests/integration/ws/execute-fake-llm.ws.test.ts` with a scripted long
   argument stream and assert one merged tool item in the feed snapshot.
9. **Docs** — LLM_NODES § Port events (`toolLog` entry form), feed-panel
   feature spec (generating line), GLOSSARY if it lists tool-log states.

### P1 as built (2026-12-02)

Implemented in the working tree; differences from the steps above:

- Progress chunks carry `name` and `elapsedMs` as well as `chars`, so the
  loop needs no per-call state for the label. The label text is built in
  the loop (`⋯ write — generating arguments (14.2 KB, 55 s)`); the UI
  shows the part after the dash.
- Calls that never run are closed, not left open: when an attempt ends on
  pause, idle, repetition loop, provider error or truncation, each
  announced call gets `done` with `⋯ write — not run (paused)` (or the
  other reason). When the completion decision does not run an announced
  call (dropped by the policy), it gets `⋯ write — not run`.
- Review / Critique `accept` / `feedback` now log as one call: `running`
  `→ accept(args)` then `done` `← accept: <notes>` under the call id.
  Before, only the `→` line was logged.
- Handover success logs `Context handed over…` as the call's `done` line.
- The UI matches a `running` line to the open `generating` row by call id,
  then by tool name (provider sent the id late), and never reopens a
  finished row with a reused id.
- Side effect: a long argument stream now produces chunks every 2 s, so
  the provider idle watchdog no longer sees silence while a model writes a
  large `write` call.

## P2 — Contracts and agent side

1. **Contracts** — new
   `packages/node-sdk/src/node-factory/define-llm-node/foreman.ts`:
   `FOREMAN_PORT_ID`, `FOREMAN_HANDLE_WIRE_TYPE = 'foreman-handle'`,
   `AgentActivity`, `ForemanControl`, `ForemanHandle`, guards
   `isForemanHandle`, `isForemanControl`. Expose it exactly as
   `steer-control.ts` is exposed through the `./llm` entry today (no new
   barrel). Add `'foreman-handle'` to the `unknown`-typed wire types in
   `define-reactive-node/ui-schema-inference.ts` (~line 53).
2. **Inventory input** — `default-llm-ports.ts`: add `foreman` to
   `defaultLlmInventoryInputs` (single, visible, wire type
   `foreman-handle`, value type `ForemanHandle | false`,
   `defaultValue: false` per P0.1) and to
   `LLM_INVENTORY_INPUT_PORT_IDS`. Update `define-llm-node.test.ts` mode
   assertions.
3. **Notice** — `define-llm-node/recovery-notice.ts`: optional
   `pausedBy?: { nodeId; title }` on `LlmRecoveryNotice`, carried by
   `toLlmRecoveryPortValue`. `code` stays `'suspended'`.
4. **Loop state** — `ai/features/llm-loop/llm-loop-types.ts`: suspend
   reasons `{ kind: 'foreman-pause'; foremanNodeId; title }` and
   `{ kind: 'foreman-accept'; foremanNodeId; title }`; phase
   `'awaiting-accept'`; `heldAnswer?: string` on state.
5. **Reducer** — `llm-loop-reducer.ts`: actions `answer.held`,
   `answer.accepted` (→ `complete`), `answer.rejected` (append assistant
   message with the held text, then the steer user message; → `streaming`).
   `steer.received` takes optional `by` and prefixes the text with
   `[Foreman ‹title›]`.
6. **Loop policy** — `run-llm-loop.ts`: `RunLlmLoopOptions` gains
   `foreman?: { title; nodeId; control$: Observable<ForemanControl> }`.
   The pause race and `awaitSteer` (~line 1296) listen to
   `merge(steerControl$, control$ steer/pause/resume)`. New
   `executePhase` case `'awaiting-accept'`: emit the `foreman-accept`
   notice, then take the first of: Foreman `accept`, human `resume`
   (accept), Foreman `steer`, human `steer` (reject). In
   `run-agent-loop.ts`, `AGENT_LOOP_POLICY.decideCompletion` returns a new
   decision `{ kind: 'hold', text }` when `foreman` is set; the loop then
   enters `awaiting-accept` instead of emitting `response`.
   `maxIterationsFailure` is not held (it is a harness stop, not a claim).
7. **Activity stream** — new feature slice
   `packages/common-nodes/src/ai/features/foreman-link/`:
    - `agent-activity.ts`: pure map from session inputs and loop chunks
      to `AgentActivity` (`session`, `input`, `tool` from `toolLog`
      entries, `response` from held answers, `status` from phase changes);
    - `attach-foreman.ts`: `(handle | undefined, target) => control$`,
      `EMPTY` when no handle; `switchMap` over the handle value;
    - `observed-agent-section.ts`: the observed-agent text.
8. **Session shell** — `ai/features/llm-session/llm-session-shell.ts`
   (inventory combine ~line 1094): read `foreman`, build the target with a
   `defer`-ed `activity$` from `cycle$`, pass `foreman` options into the
   loop context. `ai/features/prompt/build-effective-system-prompt.ts`:
   optional `observedBy?: string` input appends the observed-agent section
   after the base prompt.
9. **Scope per node** — OpenAI, Fake, Sub-Agent get observation, pause,
   steer and the acceptance hold. Review and Critique (path-choice loop)
   get observation, pause and steer but no hold: their verdict is already
   a control decision. Say so in their NODE.md.
10. **Tests** — reducer: each new action. `run-agent-loop.test.ts`:
    Foreman pause → steer continues with prefixed text; hold → accept
    emits `response`; hold → send continues and holds again; human resume
    on hold accepts; first verdict wins; `maxIterations` answer not held.
    Shell: activity events in order for a scripted turn; no Foreman → no
    prompt change and no hold. Prompt builder: observed section.

## P3 — Foreman node

1. **Prompts** — `ai/features/foreman/foreman-prompts.ts`: the four texts
   from [Default system prompts](foreman.md#default-system-prompts) as constants;
   `buildForemanSystemPrompt(policyInput)` = protocol + (policy input or
   default policy).
2. **Control tools** — `ai/features/foreman/foreman-control-tools.ts`:
   chat tool definitions for `steer`, `send`, `resume`, `accept`, `wait`
   with JSON schemas (`target` enum filled from attached titles each
   round). Private to the Foreman, like path-choice tools; add a leakage
   test mirroring `control-tools.leakage.test.ts`.
3. **Observation fold** — `ai/features/foreman/observation-fold.ts`: one
   pure reducer over actions `target.attached`, `activity`, `tick`,
   `turn.started`, `turn.ended`, `control.sent`, `timeout.elapsed`.
   State per target: title, status, current-turn calls with `seen` flags,
   new inputs, held answer, pausedBy, last observed cursor. Selector
   `nextObservation(state)` returns the blocks to send or `undefined`
   (no news, or Foreman busy and no completion flush pending).
4. **Renderer** — `ai/features/foreman/render-observation.ts`: pure
   function to the fixed format, applying `maxArgChars`,
   `maxResponseChars`, `…[truncated]`, `(seen)`.
5. **Handle** — `ai/features/foreman/create-foreman-handle.ts`: builds
   `ForemanHandle`. `attach` turns each call into a `target.attached`
   fact and returns that target's slice of the control stream. The handle
   is the node's edge: like a `ToolHandle`'s `invoke`, it bridges callers
   into the node's streams; the fold itself stays pure.
6. **Tool execution** — `ai/features/foreman/run-foreman-tool.ts`: resolve
   `target` (title, then node id), check state, return a Result whose
   text is the tool result (`paused`, `target idle`, `unknown target`,
   `not paused by you`, `superseded by operator`, `use accept or send`,
   …); on success emit the `ForemanControl` with `by`.
7. **Turn loop** — a `LlmLoopPolicy` for the Foreman: control tools run
   inside the loop and the loop continues; `wait()` completes the turn;
   a turn that ends with a held answer and no verdict gets the verdict
   reminder once, then completes. Inventory tools wired to `tools` stay
   available; `ask_user` is the usual builtin.
8. **Node** — `ai/nodes/foreman/node.ts` with `defineLlmNode`: type
   `common-foreman`, display name `Foreman`, category `AI`; outputs
   `foreman` (handle), `reasoning`, `draftResponse`, `response`; inputs
   `systemPrompt` (policy override); config `intervalSec`, `maxArgChars`,
   `maxResponseChars`, `steerTimeoutSec` with UI schema next to the usual
   provider/model panel. Session per P0.4: the observation stream is the
   turn input (`primeTurn0: false`, P0.4). Tick stream is a plain
   `interval` (P0.5, P0.8). Register in
   `packages/common-nodes/src/catalog.ts`.
9. **NODE.md** — `ai/nodes/foreman/NODE.md`: summary, ports, config,
   control tools table, observation format, prompts (link to constants),
   limits.
10. **Tests** — fold: skip with no news; coalesce while busy; completion
    flush never dropped and sent right after the busy turn; `(seen)`
    marks; cursor per target; timeout resumes. Renderer: exact text for
    briefing, delta, generating call, held answer, truncation. Tool
    results: every refusal. `node.test.ts`: Fake-LLM Foreman with a
    Fake-LLM target — steer, send, accept, wait.

## P4 — UI, skeleton, docs

1. **Composer** — `packages/ui/src/app/features/composer/execution-hitl-fold.ts`
   and the tab title source: when the opening `recovery` notice has
   `pausedBy`, the Steer tab reads "‹agent› — paused by ‹Foreman›" or
   "‹agent› — awaiting ‹Foreman›'s acceptance". No new fold path. Continue
   on an awaiting-accept tab sends `{ kind: 'resume' }` (accepted by the
   loop as the verdict).
2. **Wire type** — give `foreman-handle` its canvas wire/port style next
   to `tool-handle` (locate the style map in P0; it is not in `ui/src`
   TypeScript today).
3. **Skeleton and demo** — a worker + Foreman sample workflow in the
   skeleton and in `demo-project/.langflower/workflows/`; it runs with
   Fake LLMs in integration.
4. **Docs** — new ADR from the template ("Foreman relation is a handle
   wire"), new use-case `foreman-oversight.md`, LLM_NODES (control scope
   row, `foreman` input, `toolLog` entries), ADR-032 consequences (second
   controller, not a cascade), run-interruption (Foreman pause and
   acceptance hold), hitl-chat (tab sources), node-library, GLOSSARY
   (Foreman), helper skill `SKILL.md` and `architecture.md` in both
   `packages/server/skeleton/skills/langflower-helper/` and
   `demo-project/.langflower/skills/langflower-helper/`. Then
   `node build/tools/agent-run.mjs docs-gen` and `kb_ingest`.
5. **Integration** — new `tests/integration/ws/execute-foreman.ws.test.ts`
   (scenarios under Verify). Execution and HITL changes require it.

## Order and risk

- P1 first: smallest, user-visible on its own, and P3's "generating" view
  depends on it.
- Highest risk: P0.2 (the activity/control cycle) and P0.5 (run settle).
  P0 retired both: the cycle closes with `defer` and the timer cannot keep
  a run alive. Remaining risk: the Foreman's own busy-state cycle (P0.4
  caveat) and the observation fold's correctness, both covered by P3 unit
  tests.
- After P4: `dead-code` → delete findings → `check-exports` → full gate.
