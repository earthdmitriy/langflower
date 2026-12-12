# Graph patterns: Sub-Agent, Foreman, HITL feedback, review chains, handover, loop handles, chat loop, fan-out/fan-in

Companion to `SKILL.md`. Eight structural patterns — a specialist handover, an
oversight handle, a human review/revise loop, AI review chains, a foreman-validated
context handover for long single-agent sessions, call/return loop handles, an
endless chat loop, and fan-out/fan-in with zip join — plus
a **Combinations** section of concrete pairings. All are **explicit canvas nodes** —
for control and observability, not hidden work inside a single LLM turn.

Sample paths use the project-side runtime root `.langflower/workflows/` (the
convention in SKILL.md); shipped copies live in
`packages/server/skeleton/workflows/` and are verified on disk.

## 1. Sub-Agent (specialist handover)

A `common-sub-agent` node is a specialist (own system prompt, own tools, own tool
log and response card) that a **parent agent calls as a tool**. The handover is one
registration wire.

### Role

**Role: worker with its own context.** The specialist exists so the heavy work
(searches, tool calls, dead ends) happens in a separate context that never pollutes
the parent's transcript — the parent gets one tool result back, not a milestone of
raw work. **Why:** long specialist transcripts blow out the parent's context and
drown the plan in noise. **When:** the job has phases or specialties worth isolating
(research vs. writing, search vs. synthesis), or the parent must stay lean to
orchestrate. **Where:** a `common-sub-agent` node on the canvas, one
`subagent-registration` wire into the parent's `tools` port; the specialist's own
`tools` input optionally receives tool packs.

### Wiring

```
[common-sub-agent]  ──subagent-registration──▶  [parent agent]  tools (slot 0, 1, …)
[chat-input]        ──message──────────────▶   parent           userPrompt
tool packs          ──tools────────────────▶   parent           tools
tool packs          ──tools────────────────▶   sub-agent        tools   (optional)
```

- **One edge only:** `subagent-registration` → parent `tools`.
- The parent then calls the specialist tool — announced as `{Name}(subagent)`,
  `toolId` slug `{Name}_subagent` — passing a `task` string (optionally a `skillId`
  from the inspector's Skills enum). Calling that tool **closes the parent's current
  work-log visit**; the specialist streams as its own card, and the parent continues
  in a new visit below. This is the **handover** pattern.
- Tool packs (memory tools, MCP, etc.) can be wired into the sub-agent's own `tools`
  input instead of the parent's.
- Several specialists into one parent: wire each `subagent-registration` into a
  **separate slot** of the parent `tools` port, or merge them first with
  `common-tool-collection` (`tools` in → `tools` out). Direct multi-wire is also
  valid. Fan-out/fan-in of drawn nodes is supported (split and merge back, including
  Loop map-collect). Default invocations are **serial**.

Two other valid reasons to draw a sub-agent:

- **Image inspection (conditional — verify your provider).** `task` is a plain
  string, not an attachment channel, so you cannot hand an image _via_ `task`. What
  works: name an image **file path** in the `task` string, and the vision-capable
  specialist's `read` hoists the bytes onto its own context and returns a textual
  description. **Caveat:** the model catalog has no vision flag and live vision is
  not verified (`turn-attachments.md` marks the scenario **Partial**) — ask the user
  about their model's capabilities rather than assuming support. If you have a
  vision-capable tool pack (none ships in the skeleton), wire it into the
  sub-agent's `tools` input; otherwise do not assume image support beyond `read`.
- **Heavy or specialized tool access.** A sub-agent can exclusively hold tools with
  **heavy declarations** — MCP servers with large schemas, extensive packs — so the
  verbose declarations never inflate the parent's every-turn prompt.

Reference sample: `.langflower/workflows/kb-navigate.json` — `searcher`
(`common-sub-agent`) → `subagent-registration` → `navigator` `tools`.

### Do not draw

`registration` / `spawn` / `subagent` / `subagentResult` / `task` / `result` ports
for this purpose are **gone**. There is no `spawn_subagent` tool. If you find
yourself wiring one, the graph predates the current model.

### Limits

- **No dynamic swarm topology.** The run does not add, remove, or rewire specialists
  that are not already nodes — draw them before Start.
- **No nested _workflow files_.** Sub-Agent-on-Sub-Agent nesting via the `tools` port
  **is** supported per ADR-022 L2 (child `subagent-registration` → parent `tools`);
  depth cap TBD.

## 2. Foreman (oversight)

A `common-foreman` node is a **second controller** of one or more agent nodes: it
observes their activity, can pause and steer them, and **holds each final answer**
until it accepts it. It is not part of the data flow — it is a handle wire into the
agents it watches.

### Role

**Role: overseer / verifier, on top of any agent.** The foreman watches the agent
work and grades its output with fresh eyes instead of the agent grading itself.
**Why:** an agent's self-assessment is systematically generous; a held answer with
an external verdict is the difference between "finished" and "reviewed". **When:**
output quality matters, the run is unattended, or the agent works in a domain where
a wrong answer looks convincing. **Where:** a `common-foreman` node wired by its
`foreman` output into the target agents' `foreman` input — one foreman per agent;
no data-flow edges required.

**Why a separate role (vs. the Red Team):** smaller models in long sessions tend to
**overclaim work done** — they report "everything fixed, tests passed" while making
no tool calls at all. Self-report is not evidence. The Foreman checks the agent's
claims against the tool calls it observes (**names and arguments, never results**) —
did a write/edit/bash call actually happen on the claimed path/command — and when
work was not done, **interrupts** the observed agent with `steer`/`send`. Critique
and Review nodes cannot play this role: they have no access to the tool-call stream
and their verdict arrives after the agent's turn ends. Only the Foreman watches live.

**Cost:** observations carry call names/arguments, not results, so token cost is
modest — no measured figure is documented. Consider a foreman on every non-trivial
agent.

### Wiring

```
[common-foreman]  ──foreman──▶  [agent]  foreman        (handle wire; one or more agents)
```

- Exactly one wire direction matters: the foreman's **`foreman` output** into the
  target agents' **`foreman` input**. One foreman per agent.
- The foreman takes `systemPrompt` (its oversight policy; a new node shows the default, which you can edit),
  `tools`, and `steerControl`.
- Watchable targets: LLM and Sub-Agent nodes **hold** their answers for the
  foreman's verdict. `common-review` / `common-critique` can be watched, but their
  verdicts are **not held**.
- The foreman's own outputs (`reasoning`, `draftResponse`, `response`) can be wired
  onward like any agent's; core oversight needs no data-flow edges at all.

### What the foreman does

- Gets observation turns on an interval (`intervalSec`) and immediately when a
  watched agent holds an answer — status, prompts, new inputs, tool calls
  (truncated arguments), and the held answer.
- Tools: `steer` (pause now), `send` (instructions, prefixed `[Foreman …]`, or
  reject the held answer), `resume`, `accept`, `wait`, plus observation tools (a new
  foreman starts with `read`, `glob`, `grep`, `ask_user`; adjust in the inspector).
- When an agent holds an answer, it is **held until a verdict**: the operator's
  Continue accepts, Send rejects.

### Limits

- A foreman does **not** see tool results, cannot stop the run, cannot answer an
  agent's `ask_user` or permission asks, and cannot change its interval during a
  run.
- It controls **only** the agents wired to it — not a cascade.

Reference sample: `.langflower/workflows/pattern-foreman.json` — `foreman` `foreman`
→ `coder` `foreman`; the coder's answer additionally flows through a
`common-chat-loop` back into `feedback` (the two mechanisms compose).

## 3. HITL feedback (human review / revise loop)

A `common-hitl-review-gate` **pauses the run for a human**. It is the human twin of
`common-review` / `common-critique`: same accept/revise output split, but the
decision comes from the operator instead of an LLM.

### Role

**Role: human checkpoint in the graph.** The gate is where a real person, not a
model, makes the accept/revise call — the only place taste, business context, or an
irreversible-action decision can legitimately enter the run. **Why:** AI reviewers
and self-checks cannot supply authority or judgment the operator hasn't given them;
wiring a human in at the right phase boundary is how you get approval without
babysitting the whole run. **When:** the work has a phase boundary a human should
own (plan approval, deliverable sign-off), the decision is subjective or
consequential, or you want a human only at checkpoints. **Where:** a
`common-hitl-review-gate` node between stages — artifact under review on `result`,
approve path out of `response`, revise path back into the agent's `feedback`.

### Wiring

```
[agent]  ──response──▶  [common-hitl-review-gate]  result     (the text under review)
[gate]   ──feedback──▶  [agent]                    feedback   (request-changes loop)
[gate]   ──response──▶  next stage / finish         value     (approve path)
```

- **Inputs:** `result` — the required text under review. Two HITL controls the
  composer drives, typically left unwired in normal graphs: `approve` (boolean,
  Approve button, payload `true`) and `requestChanges` (string | user-turn,
  textarea, may attach files).
- **Outputs:** `response` — the reviewed `result` passed through on Approve;
  `feedback` — the operator's revision text on Request changes (a user turn only
  when files are attached). Both outputs wait with `withLoading` and take one HITL
  value.
- **The loop:** Approve emits on `response` and the run continues. Request changes
  emits on `feedback`; wire that back to the agent's `feedback` port so it revises
  and re-emits `response` to the same gate — a revise loop until the human approves.
- **`rewireFrom: 'result'`:** the gate's `response` sets this, so deleting the gate
  lets the reviewed value continue downstream unchanged. Feed role on both outputs
  is `none` (the gate never adds its own text).
- Multiple gates can await at once — the editor groups them behind a tab strip in
  the composer.

### Rules

- **One consumer per output.** `response` (accept) feeds the _next_ stage;
  `feedback` (revise) feeds the agent's `feedback` port and is **never** wired
  onward on accept. Do not wire one gate's `response` to the next agent _and_ to a
  later gate (see SKILL.md § One response is not a branch — this rule applies to
  every accepted `response` throughout these patterns).
- **Chained gates need a phase split.** Several gates in sequence
  (plan-approve → result-approve → finish) each need their own `feedback` target
  phase; do not feed one Merge into every gate and the agent without clear phases.
- The gate cannot choose a path itself — Approve vs. Request changes is the branch.
  If you need the _graph_ to decide (or a machine verdict), use `common-review` /
  `common-critique` instead.

Reference sample: `.langflower/workflows/simple-coder.json` — `plan` `response` →
gate `result`; gate `feedback` → `plan` `feedback`; gate `response` → `coder`
`userPrompt`; then a result gate before `common-finish` whose `feedback` returns to
`plan`.

## 4. Critique / Red Team / Reviewer

Three verdict nodes for "is this artifact good enough?". Each is an LLM agent with
node-private `accept` / `feedback` control tools; the verdict chooses the output
port, and an unwired or unchosen port simply never fires. They share the same
path-choice kernel (`ai/features/path-choice/`) but differ in framing and inputs:

### Role

**Role: reviewer — an AI that attacks or checks the producer's artifact.** Its job
is to find what is wrong (critique / red team framing) or verify against acceptance
criteria (review framing), sending findings back as revision notes instead of
silently passing bad work. **Why:** a producer grades its own output generously; an
independent verifier with a wired reject path turns quality control into a real
loop instead of a hope. **When:** a deliverable must be checked before it moves on —
plans, code, documents — and you want the check automatic rather than human (use
Pattern 3's gate for that). **Where:** a verdict node between the producer and the
next stage: producer `response` → `packet`/`result`, verdict `feedback` → producer
`feedback`, verdict `response` → exactly one downstream consumer (one-consumer-per-
`response` rule, see Pattern 3 § Rules).

| Node                           | First input                          | Second input                     | What the verdict means                                                                                            |
| ------------------------------ | ------------------------------------ | -------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `common-critique` ("Red Team") | `assignment` — original topic / goal | `packet` — artifact to attack    | `response` = attack found nothing fatal (packet passes through); `feedback` = revision findings                   |
| `common-review` ("Reviewer")   | `task` — acceptance criteria         | `result` — artifact under review | `response` = criteria met (passes `result` through); `feedback` = revision notes                                  |
| `common-red-team`              | —                                    | —                                | Not a registered node in this build. Use `common-critique` for red-teaming (its framing _is_ adversarial attack). |

Both shipped nodes: fail closed after 5 free-form (no control tool) replies in a row
or `maxIterations`; require native tool-calling models; Sub-Agent specialists wire
into `tools` like any other handle; a Foreman may observe but its verdicts are not
held on these nodes.

### Wiring

```
Producer.response ──► critique.packet  (or review.result)
Start.message    ──► critique.assignment  (or review.task)   [static value also works]

critique.feedback ──► Producer.feedback        (soft revision loop)
review.feedback   ──► Producer.feedback        (soft revision loop)

critique.response ──► next stage / gate       (accepted — one consumer only)
review.response   ──► next stage / gate       (accepted — one consumer only)
```

- The `feedback` port is the revision loop: wire it back to the producer's
  `feedback` input so the agent receives the findings as a user turn. A reject path
  that is not wired dead-ends the artifact.
- `assignment` / `task` can be a static `inputs` value _or_ an incoming edge — pick
  one source of truth, not both.
- `critique.assignment` is the _topic_, `critique.packet` is the _thing under
  attack_; `review.task` is _criteria_, `review.result` is the _thing under review_.
  Mixing them up changes what the model judges.
- If both a revision loop _and_ a downstream gate must see the packet, route through
  a copy, not a direct fork. Use a `common-hitl-review-gate` (Pattern 3) when a
  human, not the graph, should make the accept/revise call.

### Reference samples

Shipped samples (project-side under `.langflower/workflows/`):

- `agents-dialog.json` — canonical critique soft loop: Proposer `response` →
  Critique (`common-critique`) `packet`; Critique `feedback` → Proposer `feedback`;
  Critique `response` → HITL gate `result` — one consumer only. Topic flows
  chat → Critique `assignment`. Also demonstrates the Red Team + HITL combination
  from Combinations: the human gate sees only AI-accepted work.
- `advanced-coder.json` — `common-review` in a pipeline: QA agent `response` →
  Review `result`; Review `task` from the plan gate; Review `feedback` →
  `common-merge` → Coder `feedback` — a merged revision loop next to an LLM-based
  "Planner Red Team" node.
- `kb-create.json` — `common-review` gating exit until the quality bar is met.
- `simple-coder.json` — the gate twin (Pattern 3): chained `common-hitl-review-gate`s
  with a `feedback` loop back to the agent.

## 5. Context handover (long single-agent session, foreman-validated)

A single agent works a long session and restarts its own context mid-run with the
**handover** control tool. With a Foreman watching, the restart brief is checked by
the overseer instead of trusted from the agent's self-report.

### Role

**Role: the agent itself, surviving its own context limit.** Handover is not a
separate node — the single agent restarts its own transcript mid-run from a brief it
writes. **Why:** a long session's early noise (dead ends, huge tool results, details
that no longer matter) eventually degrades every later turn; a clean restart from a
precise brief keeps the tail of the session sharp. The brief is the entire new
context, so quality control over it is critical — the next phase runs on that brief
alone, so a thin or false brief silently loses work, and the agent should not grade
its own handover. **When:** one agent, no pipeline, a session long enough that the
first phase leaves noise, and phases that can be named up front. **Where:** no port
and no edge — `handover` is enabled in the agent's `toolPermissions` and the phase
plan + brief contract are written into the agent's system prompt.

### Wiring

- **Tool enablement, not an edge.** `handover` (and optionally `skill`) are entries
  in the agent's `toolPermissions`, **off by default** (a missing entry is off). Set
  `handover: "allow"` (or `ask` to confirm each use) in the agent's inspector. There
  is no graph wire for this tool.
- **System prompt carries the phase plan and handover instructions.** Name the
  phases, what each may do, and exactly when/how to hand over: call `handover` once,
  alone, with a self-contained brief (goal, findings with file paths, decisions and
  why, what is done, the exact next step, how to verify). After the handover the
  agent knows only the system prompt, the first user message and the brief — the
  brief is all the next context gets.
- **Foreman combination (recommended).** One `common-foreman` wire as in Pattern 2
  (Foreman `foreman` → agent `foreman`). The Foreman sees the brief as part of the
  observation stream, can `steer`/`send` if the phase plan breaks, and holds the
  agent's final answers for an accept/reject verdict.

### Runtime facts (verified against node defs)

- On handover the node drops the transcript and rebuilds history from the system
  prompt, the first user message, and the agent's own brief. Only the first chat
  message survives; later turns are dropped with the history.
- At most **3 handovers per turn** (`DEFAULT_MAX_HANDOVERS`); the iteration limit
  still applies. A paused or steered agent cannot hand over; late tokens are
  ignored. A handover call is terminal for the round.
- Review and Critique nodes have **no** handover tool.
- A handover can pass a skill (`skill` parameter) to load phase instructions on
  demand; that requires the `skill` permission too.

### Foreman validation — what it does and does not cover

- Because the Foreman observes briefs and claims (names and arguments — see
  Pattern 2 § Limits) but never tool results, it can challenge a specific weak claim
  in the brief, steer, or reject a held final answer with a correction. This is the
  "validation instead of self-check" effect.
- **Limits, stated honestly:** the held-answer verdict mechanism applies to **final
  answers**. A mid-run `handover` is not itself a held answer awaiting a verdict —
  the Foreman can only react to it via observations, `steer` + `send`
  before/around it, or rejecting the final answer afterwards. Do not document the
  Foreman as formally vetoing each handover; it does not.
- A Foreman watching a Foreman works (its own turns are not held), but several
  Foremen on one agent do not.

### Reference samples

- `.langflower/workflows/pattern-context-handover.json` — one agent, two phases,
  `handover` + `skill` allowed, phase plan and brief contract in the system prompt.
  No Foreman in this sample.
- `.langflower/workflows/pattern-foreman.json` — the Foreman wire.
- No shipped sample combines both; drafting a `pattern-handover-foreman.json` is the
  natural next step if this combination gets used.

## 6. Loop handle (call/return boundary)

**Node:** `common-loop-handle` (Flow,
`packages/common-nodes/src/flow/loop-handle/NODE.md`).

A call/return boundary on the canvas: a parent agent calls a drawn pipeline as a
tool. The handle emits the call on `task`, runs whatever chain the author drew
between `task` and `taskResult`, and the first value reaching `taskResult` returns
to the parent as the tool result. `common-sub-agent` (Pattern 1) is the special case
"handle + one LLM node"; here the body can be any ordinary chain — several agents,
review gates, test gates, branches (Pattern 4 and the Red Team + HITL combination fit
inside it).

### Not just a single gate — any loop, even nested handles

The chain between `task` and `taskResult` is not limited to one gate or verdict
node. Anything the canvas grammar allows may be drawn inside:

- **Unconditional loops** — a worker's `feedback` fed from a verdict node's
  `feedback` (critique ↔ planner, reviewer ↔ coder) so the chain re-works until the
  verdict accepts.
- **Gated HITL loops** — a HITL gate inside the chain whose `feedback` wires back to
  a worker and whose accepted `response` continues to `taskResult` (or the next
  worker); the human step lives inside the pipeline, not around it.
- **Review chains** — critique/reviewer nodes in sequence or in series with gates
  (Pattern 4 topology).
- **Branches joined at the end** — parallel workers zipped by `common-concat` or
  fastest-won by `common-merge`, feeding `taskResult`.
- **Inner loop handles** — a worker inside the chain may itself hold another
  handle's `tool` on its `tools` port (see the self-reference rule below).

So the composition rules of the whole canvas apply inside a handle: agents, verdict
nodes, HITL gates, and other handles compose the same way they do on the outer
graph. A single-gate handle is simply the simplest case.

### Role

**Role: entry point to a drawn sub-chain — a pipeline the agent can call as a
tool.** The handle packages a multi-step job (workers, gates, branches) that the
calling agent decides when to invoke; the call goes in via `task`, exactly one value
comes back via `taskResult`. **Why:** without it a pipeline is a fixed path the user
must walk step by step; with it, the agent orchestrates, retries, and chooses
between pipelines the way it chooses between tools. **When:** the job is
self-contained, repeatable, and worth drawing as its own chain — implement-then-test,
research-then-write — the agent should decide _when_ and _how often_ to run it, and
the author decides _what the job is_. Two design shapes benefit: (a) a pipeline you
may want to extend later — inserting a Critique or Review gate between the chain's
last worker and `taskResult` touches the chain only, never the caller; (b) a
**decision router** — wire several handles into the same `tools` port and the
agent's tool choice becomes the route. **Where:** a `common-loop-handle` node whose
`tool` output wires into the caller's `tools` port, chain drawn between `task` and
`taskResult`; the caller's system prompt names the handle and the trigger condition.

### Wiring (from the node def's graph-shape block and the shipped sample)

```text
Parent.tools  ◄── handle.tool          (tool handle, inputSchema { task })
handle.task   ──► Worker.userPrompt    (fresh session per call; use feedback
                                        to keep a conversation across calls)
Worker.response ──► [optional gates/branches]
chain end     ──► handle.taskResult    (first value completes the call)
```

- For a decision router: one chain per handle, and give each a distinct `name`.
- `taskResult` is a turn input (`merge`, never gates start) — wire the end of the
  chain here.
- `name` / `description` inputs are what the parent sees; write what the pipeline
  does and what belongs in `task`. A repeated name gets an index suffix (`name_2`).
- **Fill `name` and `description` as an authoring step — never leave them
  generic.** Write them like a route label, e.g.
  `launch-implementer-test-gate-pipeline` with a description saying what the chain
  does, when to call it, and what belongs in `task`.
- **Reference the handle by name in the connected agent's system prompt.** The agent
  will not guess when to call it; state the trigger explicitly, in the form
  `use [name] when [condition]`, e.g. _"Use
  `launch-implementer-test-gate-pipeline` whenever the approved plan is ready to be
  implemented and tested."_ Part of drafting the handle, not optional polish.
- The caller does not have to be an agent: `common-tool-invoke` can call the handle
  with `args = {"task": "…"}` — a loop without an agent.

### Rules and limits (all from NODE.md)

- **Exactly one value per call** into `taskResult`. To wait for several branches,
  join them first (`common-concat` `multi: 'zip'`); `common-merge` is not a join —
  the fastest branch wins.
- **One call at a time**; parallel tool calls queue. Concurrency comes from topology
  (several handles or fan-out inside the chain), not the handle.
- **No timeout, no cancel.** A stuck chain holds the parent until the user steers it
  or presses Stop.
- **No run-ending node inside the chain** (no `common-finish`).
- **Do not remove the hidden `result` output** — it keeps `taskResult` subscribed so
  `task` has a subscriber.
- **Nested handles work** (a chain agent may hold another handle's `tool`), but a
  handle reachable from its own chain waits forever — never draw self-reference.

### One-shot transfer of control

Leave `taskResult` **unwired** and the call never returns: the chain owns the rest
of the run (end it with a `common-finish`) and the calling agent stays blocked on
that tool call forever. Use for hand-off to a specialist that finishes the job; a
transfer handle is a one-time exit.

**Do not do this by accident.** If you mean a normal call/return, wire `taskResult`.
A transfer handle is a one-time exit: the caller never resumes, and the run will not
end cleanly without a downstream `common-finish` (or Stop) inside the chain. Check
every handle's `taskResult` wiring before saving — an accidentally unwired handle
looks identical on canvas to a deliberate transfer.

### Reference sample

- `.langflower/workflows/pattern-loop-handle.json` — Lead (`common-openai-llm`)
  holds the handle's `tool` on `tools`; `task` → Researcher → Editor → `taskResult`;
  Lead `response` → `common-finish`.
- `packages/server/skeleton/skills/langflower-helper/SKILL.md` documents the same
  pattern for the helper side (decision router, transfer variations).

## 7. Chat loop (endless conversation — not a review gate)

A `common-chat-loop` keeps an agent in **multi-turn conversation** with the
operator after each answer. It is **not** a checkpoint that decides whether the
graph advances.

### Role

**Role: endless revise/steer loop.** The operator Sends text; the agent gets it
on `feedback` and answers again. There is **no Approve** and **no “next step”
verdict**. The run ends on Stop. **When:** Chat Input graphs meant to stay
conversational (helper, builder, research chat). **Where:** agent `response` →
loop `result`; loop `feedback` → agent `feedback`. Optional `text` out for
string consumers.

### Wiring

```
[agent]       ──response──▶  [common-chat-loop]  result
[chat-loop]   ──feedback──▶  [agent]             feedback
[chat-loop]   ──text──────▶  optional string consumer
```

Hidden HITL control `message` (composer Send). No Approve button.

### vs. human review gate (Pattern 3)

|             | Human review gate                | Chat loop                       |
| ----------- | -------------------------------- | ------------------------------- |
| Decision    | Should flow go to the next step? | Keep talking / revise endlessly |
| Advance     | Approve → `response` continues   | None — only Stop ends the run   |
| Revise      | Request changes → `feedback`     | Send → `feedback`               |
| Typical use | Phase sign-off                   | Conversational agent session    |

Removing HITL review gates does **not** remove the need for a chat loop on a
conversational Chat Input graph.

## 8. Fan-out / fan-in (split one task across specialists, zip join)

One task is split among **several agents with different system prompts**, then
combined with a **zip** node (`common-concat`, `multi: 'zip'`) and passed to the
next consumer. Each branch works its own angle in parallel; the join waits for
all branches before continuing.

### Role

**Role: parallel specialists on a limited scope.** Detailed research or review
where distinct lenses (e.g. correctness / security / UX, or docs / risks /
alternatives) should run at once and be synthesized together. **Why:** one agent
mixing lenses dilutes depth; separate prompts keep each specialist focused, and
zip gives the consumer every result in lockstep. **When:** the user explicitly
confirms this pattern is required — do not invent it by default. **Where:** a
drawn fan-out from one source into several agents, each `response` into a zip
slot, zip `output` → next consumer (or `taskResult`).

### Wiring

```text
[source]  ──value/response──▶  Agent A.userPrompt   (system prompt: lens A)
          ──value/response──▶  Agent B.userPrompt   (system prompt: lens B)
          ──value/response──▶  Agent C.userPrompt   (system prompt: lens C)

Agent A.response ──▶ [common-concat multi:'zip'] part (slot 0)
Agent B.response ──▶ same zip                      part@1
Agent C.response ──▶ same zip                      part@2

zip.output ──▶ next consumer / handle.taskResult
```

- Use **`common-concat` with `multi: 'zip'`** — lockstep join. **Not**
  `common-merge` (fastest branch wins; drops the others).
- Give each agent a **distinct system prompt** for its lens; share the same task
  text on `userPrompt` unless a lens needs a rewritten brief.
- Wire every branch into a **separate slot** of the zip port so all results are
  collected. Leave the trailing empty slot unwired.

### Inside a loop handle

The whole block can sit between `task` and `taskResult`:

```text
handle.tool ──▶ caller.tools
handle.task ──▶ fan-out across many agents
each agent.response ──▶ zip (common-concat)
zip.output ──▶ handle.taskResult
```

The caller gets one combined tool result after all specialists finish.

### Limits

- **No loops inside the fan-out / fan-in block.** Do not wire critique/HITL/chat
  feedback loops onto the parallel agents inside this pattern — syncing agent
  states across branches is hard. Put revise loops **outside** the block (on the
  consumer or around the handle), not on the specialists mid-fan.
- **Do not use until the user confirms it is required.** Ask first; prefer a
  single agent or serial sub-agents when confirmation is absent.
- Typical use case: **detailed research / review on a limited scope**.

### Reference samples

- `.langflower/workflows/research-fanout.json` — static Docs / Risks /
  Alternatives agents start together and merge back (synthesizer). Prefer zip
  when the consumer must see every branch, not fastest-won merge.

## Combinations

Patterns compose in one workflow — they control different things (what work runs,
who oversees it, who decides accept/revise, how context resets), so pairings are
legitimate as long as the one-consumer-per-output rule (Pattern 3 § Rules) holds in
each chain. Concrete pairings:

- **Red Team / Critique + HITL gate** (AI first, human second): producer `response`
  → verdict node `packet` / `result`; the verdict's accepted `response` → gate
  `result` (the human sees only AI-passed work). Both feedback loops —
  `critique.feedback` and `hitlGate.feedback` — land on the producer's `feedback`;
  only one fires per pass (path-choice kernel), and a human-rejected revision must
  re-pass the AI gate. `critique.response` has exactly one consumer: the gate's
  `result`.
- **Foreman on any agent** (Pattern 2 + Patterns 1/3/4/5/6): the foreman handle wire
  is orthogonal to the data flow — wire `foreman` → target agent `foreman`, one
  foreman per agent. Note critique/review verdicts are not held.
- **Sub-Agent + Foreman**: nested specialists (Pattern 1 nesting via the `tools`
  port) each under foreman oversight.
- **Context handover + Foreman** (Pattern 5): the foreman observes the handover
  brief and steers or rejects held final answers.
- **Loop handle containing gates** (Pattern 6 + Pattern 3/4): a drawn chain between
  `task` and `taskResult` may include critique or HITL gates, so the agent's
  pipeline is self-screening.
- **Loop handle containing fan-out/fan-in** (Pattern 6 + Pattern 8): `task` →
  parallel specialists → zip → `taskResult`. No loops on the specialists inside
  the block; only after user confirmation.
