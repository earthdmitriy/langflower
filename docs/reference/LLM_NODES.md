---
kind: reference
owner: docs
covers:
    - 'packages/common-nodes/src/ai/**'
status: current
---

# LLM nodes — foundation (phases 1–6)

Phased implementation plan: DONE/LLM-NODES/llm-nodes-README.md (`docs/_archive/DONE/LLM-NODES/llm-nodes-README.md`).

## Disclaimer

Phases **1–6** deliver an **LLM node foundation**: secrets/config, skills catalog
UI, per-instance role fields, OpenAI-compatible **chat streaming**, live model
list.

**Epic 01 (`docs/_archive/DONE/EPICS/01-tool-loop-builtins.md`)** adds an **internal** tool-call
loop: LLM nodes invoke allowlisted builtins through `ExecutionContext.harness`
backed by `@langflower/tools` (path fence, read/glob/grep/edit/write/create/delete/
move/bash/`ask_user`, read-class `postProcess`). Observability is feed + `toolLog` — not per-call
canvas edges.

**Epic 02 (`docs/_archive/DONE/EPICS/02-runtime-permissions.md`)** adds the **runtime** permission
ladder: OpenCode-style `permission.*` in `langflower.jsonc`, gated inside
`harness.invoke`, with feed `permission.ask` + composer Allow/Deny (not canvas
tool-call edges). Node `toolPermissions` binds inventory (non-deny tools) —
not a security boundary. Runtime ask/deny is project `permission` plus the
node map, gated inside `harness.invoke`.

**Epic 03 (`docs/_archive/DONE/EPICS/03-review-node.md`)** adds a dedicated **`common-review`**
node: forced control tools `accept` / `feedback` **port-route** to output ports
(external layer — not feed `permission.ask`). Free-form text without a tool call
gets a harness reminder; non-compliance fails closed after 5 in a row or `maxIterations`
(`0` = unlimited).

**Epic 04 (`docs/_archive/DONE/EPICS/04-role-tool-profiles.md`)** makes Plan / Coder / Explorer
**role presets** real tool + permission profiles (not only systemPrompt /
skill). Use-cases stay **Blocked** / **Partial** until Partial pilots
(epic 05) land; do not treat the stack as fully “coding agent ready” yet.

## Secret hygiene

| Layer                             | Holds secrets?      | Notes                                                                           |
| --------------------------------- | ------------------- | ------------------------------------------------------------------------------- |
| `langflower.jsonc` on disk        | **References only** | Prefer `{env:VAR}` in `options.apiKey`; literals are supported but discouraged  |
| Host process env                  | **Yes**             | Real keys live in the environment that starts Langflower                        |
| WebSocket bridge / execution feed | **No**              | Snapshots redact `provider.*.options.apiKey` before emit                        |
| Browser UI                        | **No**              | Inspector sees provider `name`, model ids, non-secret options                   |
| Server resolve                    | **Transient**       | `resolveProviderCredentials` → `{ ok, credentials\|message }`; env at call time |

**Honest limit:** redaction protects bridge and feed hygiene. An agent with
filesystem access can still read `langflower.jsonc` and learn env var **names**
(not values). Host env remains the trust boundary for secret values.

Config format and `{env:}` contract: [CONFIG.md](CONFIG.md).

## Skills catalog (phase 2)

Skills live on disk under `<project>/.langflower/skills/<id>/SKILL.md` or
`<project>/.agents/skills/<id>/SKILL.md`; when an id exists in both, the
`.langflower` copy wins. They are
**not** written to `langflower.jsonc` — the server projects a read-only catalog
into bridge snapshots at connect / reconnect.

### Layout and frontmatter

```text
.langflower/skills/
  plan/SKILL.md
  coder/SKILL.md
```

Prefer Cursor-style YAML frontmatter on `SKILL.md`:

```markdown
---
name: Plan
description: Break work into steps before coding
---

# Plan role

…
```

When frontmatter is missing: `name` falls back to the folder id; `description`
is the first non-empty prose line of the body, truncated to **≤280 chars**.

### Picker UX

| Layer                | What the UI shows                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| Bridge snapshot      | `skills: [{ id, name, description }]` — short metadata only                                       |
| Inspector `<select>` | Option label = `name`; muted caption under the control for the **selected** skill’s `description` |
| Option hover         | Native `title` on `<option>` = description (best-effort)                                          |

Full `SKILL.md` bodies are **never** sent over WebSocket. The server loads the
resolved skill into a private **run-host services** bag when building run
context seeds (`runner.start` / `runner.startNode`). LLM session wiring in
common-nodes reads that bag — **not** a public `ExecutionContext.skillMarkdown`
field.

### Root `AGENTS.md` (optional panel toggle)

LLM-family nodes that share `llmPanelUiSchema` (OpenAI LLM, Fake LLM, Sub-Agent,
Review, Critique) expose **Include root AGENTS.md**
(`params.includeAgentsMd`, default `false`).
When true, the server reads `<projectDir>/AGENTS.md` at the same seed moment as
skills and attaches `agentsMarkdown` on the private run-host bag. Missing or
unreadable files yield an empty body (no crash). The file body is **never**
sent on the bridge catalog.

`muteStreaming` (off) keeps a node's live output [out of the work log](../product/features/feed-panel.md).

### Session-start context toggles

The same nodes expose a **Session context** Inspector group. Each boolean adds
one block to the effective system prompt when a new session starts:

| Param                | Default | Block                                                               |
| -------------------- | ------- | ------------------------------------------------------------------- |
| `includeAgentsMd`    | `false` | project-root `AGENTS.md` body                                       |
| `includeReadme`      | `false` | project-root `README.md` body                                       |
| `includeEnvironment` | `true`  | OS, working directory, date (fixed once per run)                    |
| `includeHarness`     | `true`  | static note: graph harness, multi-agent, HITL and review gates      |
| `includeSkillList`   | `false` | every skill as id, name, description and project-relative file path |

Nodes saved before these toggles existed have no param, so `includeEnvironment`
and `includeHarness` apply unless set to `false`. Missing files yield empty
blocks.

Merge order for the effective system prompt:

```text
base (wired systemPrompt OR role preset default)
  → AGENTS.md body (when includeAgentsMd and non-empty)
  → README.md body (when includeReadme and non-empty)
  → environment (when includeEnvironment)
  → harness note (when includeHarness)
  → skill list (when includeSkillList and any skills exist)
  → skill markdown (when resolved skill non-empty)
```

Parts join with `\n\n---\n\n`.

### Re-read policy

| What                                    | When                                                                                                    |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Catalog (`listSkills`)                  | Every config/session snapshot build (WS connect / reconnect / re-emit of `langflower.config.snapshot`)  |
| Body (`skillMarkdown` on run-host bag)  | When context seeds are built for a run / startNode (fresh `readSkillMarkdown` on server at that moment) |
| Body (`agentsMarkdown` on run-host bag) | Same seed moment when `includeAgentsMd` is true (fresh `readAgentsMarkdown`)                            |
| UI dropdown                             | Follows the last config snapshot only                                                                   |

Editing `SKILL.md` on disk applies on the **next run**, not mid-cycle inside a
node.

**Known limitation:** new skill folders appear in the select after reconnect (or
another snapshot re-emit), not via `fs.watch` in phases 1–6.

### Bridge note

Skills catalog (id, name, short description) rides on `langflower.config.snapshot`
and `session.state.snapshot.langflowerConfig` after provider redaction. There are
**no** `skills.*` bus events and **no** full skill body on the bridge.

## Agent session semantics

See [ADR-016](../adr/016-llm-session-init-vs-feedback-turns.md).

**OpenAI, Fake, Review, and Critique use the shared session machine.**
`createLlmSessionCycle$` is the thin bind composer;
`runLlmSessionMachine` owns the queued turns, history, and feedback count in one
immutable `mergeScan` fold. Per-node mutable or cold-start history is forbidden
on those nodes — otherwise Soft↔Hard / Critique / Review rediscover the same
“agent forgot prior messages” bug. Sub-Agent uses the shared inventory context
and the provider loop. It is not on `createLlmSessionCycle$` and has no state
hook.

| Node                | Role                                                                                                                                                       |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `common-openai-llm` | Real session: init ports → context; turn driver = `feedback` (`primeTurn0`); history via assistant `response` chunks                                       |
| `common-fake-llm`   | **Imitate** LLM for demos / feed UX; same init/turn split and the same `{ history }` hook so Soft↔Hard loops run; not the OpenAI provider                  |
| `common-sub-agent`  | OpenAI provider loop; no state hook and no reset switch; turn driver is an **internal** invoke `Subject`; OUT `subagent-registration` announces one handle |
| `common-critique`   | Same cycle: init = `assignment` / system / inventory; turn driver = `packet` (no empty prime); history via `historySync`                                   |
| `common-review`     | Same cycle: init = `task` / system / inventory; turn driver = `result`; history via `historySync`                                                          |

OpenAI, Fake, Review, and Critique return a `NodeStateHook` from
`createLlmSessionCycle$` and persist `{ history }` when a turn’s stream
completes (not on error or Stop mid-turn). A workflow session stores that
JSON and passes it back as `restore` on the next Run, so the transcript
survives a process restart. OpenAI and Fake append the new `userPrompt` to
the stored history. A `user-turn` on `userPrompt` stores that turn (text and file
ids) instead of a bare string. The bytes stay on disk under the session
uploads directory; history does not store base64. Chat Input `message`
and Chat Loop `feedback` are wire type `user-turn`. `userPrompt` and
`feedback` accept `string | user-turn`. Review and Critique keep the
stored history and wait for the next turn input. They do not take
a `user-turn`. `feedbackTurns` is a per-run budget and is not stored.
**Reset session on input** (`resetSessionOnInput`, default off) is a panel
param on those four nodes only: the next run replaces history with a fresh
prelude when a non-blank turn input arrives. It does not clear the work log.
Sub-Agent does not use the cycle, has no hook, and has no reset switch.
In-memory closures on any other node still survive `done` until rematerialize.

A new opening request (`userPrompt`, or a new run) recreates the session.
For openai/fake, `startWith('')` primes that opening turn on the feedback
stream only — never on `tools` / other init peers. A later emission of the
same opening request in the same run (a tool handle refreshing, a system
prompt edit, live settings) keeps the history and starts no turn; the agent
waits for `feedback`. Critique/Review do **not** empty-prime: the first
non-empty `packet` / `result` is turn 0, and a same-run rebuild of the same
task still waits for the next `packet` / `result`.

Each turn uses one `runLlmLoop` `expand` machine shared by OpenAI, scripted
Fake, Sub-Agent, Review, and Critique. Policy changes only semantic completion:
ordinary agents emit `response`; path-choice agents resolve
`accept` / `feedback` or append a forced-tool reminder.

**Shared inventory ports:** Fake LLM, OpenAI LLM, Review, Critique, and Sub-Agent
are authored via `defineLlmNode` in
`packages/node-sdk/src/node-factory/define-llm-node/`.
That factory always installs `tools` / `steerControl` / `foreman` inputs and
`toolLog` / `recovery` outputs (`recovery` is **hidden** — feed only).
`foreman` is a visible, single input of wire type `foreman-handle` that
defaults to `false` (see [FOREMAN](FOREMAN.md)). Sub-Agent is an
ordinary agent on those ports; the extra product surface is OUT
`subagent-registration` — one specialist `ToolHandle` for the parent
(ADR-021 / epic 41). Optional `common-tool-collection` can
merge several `tools` wires into one; LLM `tools` stays **multi combine**.

**Why the inventory is unified:** Review is not a yes/no stub. Besides
port-routed `accept` / `feedback` (graph path choice), it must be able to
investigate and delegate like a base agent — harness/domain tools, MCP, and
Sub-Agent handles — when the author wires `tools`. Do not invent a second,
narrower port set for Review.

**Soft↔Hard storm guardrail (epic 08):** param `maxFeedbackTurns` caps feedback
turns after turn 0 (`0` = unlimited). Further feedback after the cap emits a
`toolLog` and `runner.permission.ask` (`agent.maxFeedbackTurns`). **Allow**
resets the counter for another full budget; **Deny** (or no ask hook) **errors**
the cycle (`response` / sibling outs) — not a silent drop. Agent
`maxIterations` uses the same continue-ask pattern (`agent.maxIterations`);
budget is **per feedback turn**. Pair with HITL / `common-review` accept or
**Stop** for interactive loops (ADR-015). Critique stays on `feedback` edges —
not per-call tool ports. See [adversarial-red-team](../product/use-cases/adversarial-red-team.md).

## Control scope: Stop, Pause, Steer, asks

Run control has two scopes, and there is **no cascade between LLM nodes**.

| Control                                 | Scope                                                                                                                                                                             |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stop (hard cancel)                      | Whole run. Tears down every node, including Sub-Agents and any chain they call.                                                                                                   |
| Pause / Steer / Resume (`steerControl`) | **One LLM node.** Every `defineLlmNode` has its own hidden `steerControl` input and its own composer tab ([ADR-032](../adr/032-soft-pause-via-hidden-steercontrol-hitl-port.md)). |
| `ask_user`, permission asks, HITL gates | One node. Each opens its own composer tab.                                                                                                                                        |
| Foreman pause / steer / accept          | The agents wired to that Foreman's handle, each on its own. A second controller of one node beside the operator, not a cascade.                                                   |

Consequences for graph design:

- A Sub-Agent, or any LLM node reached through a Sub-Agent or a loop-handle
  chain, is controlled on its own. The user can steer or pause it at any time.
- Pausing or steering a parent does **not** pause its Sub-Agents or chain
  nodes. The reverse is also true. Do not design a cancel or pause that
  propagates parent → child; only Stop is run-wide.
- Do not fan out Pause to all working agents
  ([run-interruption](../product/use-cases/run-interruption.md)).

### Foreman relation (agent side)

An agent with a Foreman wired to its `foreman` input reports its activity,
can be paused and steered by the Foreman, and holds each final answer for
its verdict. Contract and behaviour: [FOREMAN](FOREMAN.md).

## Context compaction

OpenAI-compatible chat nodes (`common-openai-llm`, `common-critique`,
`common-review`, `common-sub-agent`) share one pre-stream runner
(`prepareChatCompletion`):

| Param            | Default  | Role                                                                                                        |
| ---------------- | -------- | ----------------------------------------------------------------------------------------------------------- |
| `contextSize`    | `200000` | Approx input budget (`JSON.stringify` length / 4 over messages + tools). `0` disables proactive compaction. |
| `compactOnError` | `true`   | On typed context-length error at stream create: force-compact once and retry. A stored `false` stays off.   |

Compaction preserves leading `system` messages, the latest `user` message, and
atomic assistant/tool blocks. Summaries replace contiguous unprotected ranges
in place and emit `historySync` so ADR-016 session history stays truncated.
Retries never replay already-streamed `reasoning` / `draftResponse` chunks.
`common-fake-llm` keeps its panel without compaction fields.

**Reasoning effort:** `common-openai-llm`, `common-critique`, `common-review`,
and `common-sub-agent` share an inspector select `reasoningEffort`
(`none` | `minimal` | `low` | `medium` | `high` | `xhigh` | `max`). The empty
default does not send `reasoning_effort`, so the provider keeps its own
default. A chosen value is sent on that node's chat completions, including
tool-loop rounds. Compaction summary calls do not send it. Some newer models
accept only `none` for Chat Completions while tools are enabled; any other
value is a provider error. `common-fake-llm` has no such field.

## Failure recovery

**Stuck streams and dead loops** (idle watchdog, default autokick with
exponential backoff, dead-loop detection, feed retry timers, Steer
precedence): [LLM_RECOVERY.md](LLM_RECOVERY.md).

Provider streams are RxJS resources with hard-cancel, Pause, and idle
boundaries. `streamIdleTimeoutMs` defaults to 90 seconds; `0` disables the idle
watchdog. Recoverable failures include network, rate-limit, HTTP 5xx, stream
idle, **output truncation** (`finish_reason=length` or incomplete tool-call
JSON), opaque/unclassified errors, and a stream that ends without a `done`
chunk. Those paths emit a sanitized **`recovery` inventory notice**
(`feed.role: 'recovery'`) — distinct from ordinary `toolLog` — then retry from
the last committed round checkpoint up to `maxTransientRetries`. HTTP 429 /
5xx / network then **join the autokick wait** (full-store replay, no kick,
no penalty). Autokick off / a finite cap exhausted / unknown-after-budget
enter the same Steer/Resume await as Pause. A **`suspended`** recovery notice opens the
Steer composer (same HITL fold as Pause). Retry notices do not. Truncation never
runs tools or commits a partial assistant/tool round; when compaction is enabled
(`contextSize > 0`) a retry may force-compact history first. **Structural
compaction / history protocol failures** (`Cannot compact history:…`) are
recoverable but skip transient retries — one diagnostic, then the same
Steer/Resume await. Output truncation whose compaction then fails with that
message is the same dead end: one `suspended` notice and no further
generation. Authentication and configuration failures stay on the real
error lane. Path-choice forced-tool protocol failure after max iterations
remains fail-closed. Partial reasoning/draft remains feed telemetry but is not
committed to history.

Tool waits are sequential. `toolTimeoutMs` (`0` disables) is a hung-watchdog
for **bash** and non-harness inventory (MCP / crawl / custom). It does **not**
apply to `permission.ask`, `ask_user`, `sleep`, filesystem builtins, or
`*_subagent` tools. A `ToolHandle` may carry its own `timeoutMs` (ms) to
override the agent default for that one tool — measure the operation first,
then set ~2× worst-case; `0` disables. `longRunning: true` skips the watchdog
entirely (Sub-Agent, Loop handle). Sub-Agent `invoke` is unlimited by default
(`subagentTimeoutMs` `0`); stuck specialists use
**that node's** LLM recovery (stream idle / autokick), not a required tool
timeout. Tool results are capped before entering model history
(`maxToolResultChars`, default 40 000). A longer result keeps its first
`maxToolResultChars` characters and ends with
`(output has been trimmed to N characters, find the full response in .langflower/temp/<tool>_<time>.txt)`;
that file holds the whole output, so the agent can `read` the rest instead of
running the tool again. `.langflower/temp/` is in the seeded `.gitignore`.
Feed diagnostics are sanitized: raw HTML provider bodies, request secrets, and
full stacks are never emitted.

This preserves the node's StatefulObservable for recoverable provider failures;
generic node-local runtime reload remains
TBD-008 (`docs/_work/TBD.md#tbd-008--node-local-reactive-recovery`).

## Roles as instance config (phase 3)

There is **one** LLM node type pair (`common-fake-llm` / `common-openai-llm`).
**Plan / Coder / Explorer are not separate palette types** — they are
`rolePreset` values on an instance that seed default `systemPrompt`, default
`skillId`, and (later) default tool allowlists.

| Preset     | Meaning                                                                   |
| ---------- | ------------------------------------------------------------------------- |
| `custom`   | Empty defaults; author fills system prompt and skill manually             |
| `plan`     | Read-only exploration + Markdown planning; default skill `spec-architect` |
| `coder`    | Implementation-focused system prompt                                      |
| `explorer` | Research / web notes system prompt                                        |

Multiple LLM nodes on the canvas = multiple roles side by side, each with its
own `params` (`rolePreset`, `providerId`, `model`, `skillId`, …).

Shared panel floor lives in `packages/common-nodes/src/ai/features/ui-schema/llm-panel-ui-schema.ts`
(`llmPanelUiSchema`). Nodes may expand after the
floor (Fake `tokenDelayMs`, Sub-Agent identity, compaction/recovery) but must
not omit floor fields. Number params declare `min` / `max` / `step` so
Inspector reuses canvas inline number constraints. `maxIterations` (counted
**per feedback turn**) and `maxFeedbackTurns` default to `0` = unlimited.

At run time each cycle builds:

```text
effectiveSystem = buildEffectiveSystemPrompt(
  wired systemPrompt input OR preset default,
  agentsMarkdown from private run-host bag (includeAgentsMd),
  skillMarkdown from private run-host bag,
)
```

Missing / empty `skillId` → `skillMarkdown: ''` — no crash.
Missing `AGENTS.md` with toggle on → `agentsMarkdown: ''` — no crash.

### Skill attach vs skill refining (future)

| Mechanism                        | When             | Purpose                                                                                             |
| -------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------- |
| Panel `skillId`                  | Phases 2–3       | Convenience: append skill markdown into system for demos / static roles                             |
| **`read` tool** (tool-loop epic) | After tools ship | Agent loads / refines skill files during the loop — skill file as tool input, not only panel attach |

Panel catalog remains for static attach; use-case skill refining (e.g.
prompt-refining) depends on the harness **`read`** tool, not the Inspector alone.

### Shell / bash recommendation

When tool execution lands, **recommend turning shell off** for agent instances
(default-deny or strong UX nudge). Runtime permission escalation is a separate
epic from author-time tool allowlists (phase 4).

## Author-time tool permissions (node table) + project floor

Each LLM instance stores `toolPermissions` in `params` — a coarse
`deny | ask | allow` map per tool id (Inspector table with header
**tool / deny / ask / allow**). Project `langflower.jsonc` `permission` is the
**floor**: effective decision = stricter(floor, node). Node cannot loosen past
the project. Floor-deny tools are hidden from the Inspector.

| Layer                  | Role                                         |
| ---------------------- | -------------------------------------------- |
| Project `permission`   | Floor (+ optional path/command patterns)     |
| Node `toolPermissions` | Per-agent deny/ask/allow (clamped to floor)  |
| Inventory              | Tools whose effective decision is not `deny` |

### Role preset merge rules

| Concern                 | Rule                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------- |
| **Apply preset**        | Materializes `toolPermissions` (visible). Does not rewrite `skillId` / system text.   |
| **Override stickiness** | Edits to `toolPermissions` stick until the next preset apply.                         |
| **Runtime**             | `mergeProjectAndNodePermissions(project, node)` — **no** hidden role posture overlay. |

Recommended profiles (materialized `toolPermissions`):

| Preset       | toolPermissions                                                          |
| ------------ | ------------------------------------------------------------------------ |
| **Custom**   | all builtins `allow`                                                     |
| **Coder**    | all `allow`; `bash`/`delete`/`move` → `ask`                              |
| **Plan**     | read/glob/grep `allow`; write/create `ask`; edit/delete/move/bash `deny` |
| **Explorer** | read `allow`; write/create `ask`; other builtins `deny`                  |

```text
Project floor (jsonc)          Node toolPermissions (Inspector)
─────────────────────          ────────────────────────────────
Security minimum               Per-agent tighten (deny/ask/allow)
Patterns optional              Coarse `*` per tool
```

Defaults: first-run seeds all builtins **allow**. On `ask`, the server emits
`runner.permission.ask`; the composer answers Allow/Deny.

### Control tools: `handover` and `skill`

Two tools are run by the LLM loop itself, not by the harness
([ADR-046](../adr/046-context-handover-is-a-loop-level-control-tool.md), epic 53).
They are in the same Inspector table, but **off by default**: a node offers one
to the model only when its `toolPermissions` entry is `allow` or `ask`. A
missing entry means off, so older saved nodes stay unchanged. The project
floor does not apply (they touch no files). Review, Critique and path-choice
nodes do not offer them; OpenAI LLM, Fake LLM and Sub-Agent do.

- **`handover({ task, skill? })`** starts a fresh context for the same node. The
  history becomes: the system prompt (rebuilt with the passed skill, or with no
  selected skill), the **first user message of the run**, and the brief in
  `task`. Everything else is forgotten, including later `feedback` turns. The
  call is terminal: other calls in the same message are dropped, not run. A
  failure (empty task, unknown skill, over the limit, denied ask) is an
  ordinary error tool result and the history stays.
- **`skill({ id })`** returns a skill's text as the tool result and keeps the
  history. It shares the skill reader with `handover`.

Rules:

| Rule          | Behaviour                                                                                                  |
| ------------- | ---------------------------------------------------------------------------------------------------------- |
| Limit         | 3 handovers per turn. The iteration counter is not reset, so `maxIterations` still bounds a turn.          |
| Skill         | A passed skill **replaces** the selected one; omitted means none. The skill list block stays.              |
| Feed          | A `toolLog` line shows the call with its brief, then `Context handed over`. Old messages stay in the UI.   |
| State         | The loop emits `historySync`, so the saved `{ history, runId }` holds the new history.                     |
| Pause / Steer | While paused or steered the node does nothing. A handover that finishes streaming after Pause never lands. |
| `ask`         | Asks the operator (`runner.permission.ask`) before the history is replaced or the skill is read.           |

The tool descriptions carry the teaching: when to hand over, when not to, what
a brief must hold, and a good and a bad example.
Pattern: `Pattern - Context handover` (skeleton).

### MCP (optional)

Agent nodes receive **ready** `ToolHandle[]` values only. They never unwrap
server config, spawn clients, or apply enable filters.

| Who            | Gets                                       | Does not                                                          |
| -------------- | ------------------------------------------ | ----------------------------------------------------------------- |
| MCP stdio/http | ports → connect → emit `tools`             | know about agents                                                 |
| Server seed    | jsonc + `enabledMcpIds` → `EC.toolHandles` | pass raw `mcp.servers` into the agent                             |
| Agent          | `EC.toolHandles` ∪ port `tools`            | read jsonc; spawn; resolve id→client; use `enabledMcpIds` in bind |

Two ingresses (context + wire) are normal; the agent merges both `ToolHandle`
arrays. Inspector **Enabled MCP** (`enabledMcpIds`) stays on agent params —
server applies it when building EC. Harness has **no** MCP API. Inventory ids:
`<mcp_name>__<toolName>` (`mcp_name` = MCP `serverInfo.name`).

See [use-cases/node-local-mcp.md](../product/use-cases/node-local-mcp.md) and
[CONFIG.md](CONFIG.md) § MCP.

MCP is an optional extension — **never** a substitute for built-in
`read`…`move`/`bash`.

## Usage port

Every shipped LLM node (OpenAI-compatible, Fake, Review, Critique, Sub-Agent)
has a visible `usage` output with `feed.role: 'none'`, so it never appears in
the work log. It emits one record per provider completion — each tool-loop
round and each retry after a truncated answer:

```ts
type LlmUsageRecord = {
	provider: string; // provider id from config
	model: string; // model sent on this completion
	inputTokens: number | null; // null = the provider reported nothing
	outputTokens: number | null;
	cachedInputTokens?: number;
	reasoningTokens?: number;
	completions?: number; // set only on a folded total; absent means 1
};
```

- OpenAI-compatible streams send `stream_options.include_usage`. A server
  that rejects it gets one retry without it, and that completion reports
  `null` counts. Counts are never derived from text length.
- Fake LLM reports fixed scripted usage (`10` in, `5` out) unless a scripted
  turn names its own `usage`.
- Not recorded yet: the summarising call made by context compaction, and a
  stream that ends without a `done` chunk (abort, idle watchdog).
- **Reset session on input** keeps the spend. It folds the stored log to one
  total per provider + model before the transcript restarts: counts are
  summed, a `null` count adds nothing (a total is `null` only when every
  record behind it was), and `completions` counts the calls folded in. The
  port still emits one record per completion; only the stored log is folded.
  A loop-handle node that resets per call therefore stores one entry per
  model, not one per call.
- The log is persisted in node state — see
  [SESSIONS § Node state](SESSIONS.md#node-state-is-the-authors-job).
- `usage$` is optional on `defineLlmNode`'s `inventoryOutputs`. A node that
  omits it has no `usage` port and logs nothing; eval treats that as unknown.
  `usage` is a reserved output id.

## Port events: real facts only, fail visibly

`StatefulObservable` carries **inactive / loading / value / error** as part of
the dataflow — not only successful values. Runtime maps stream errors to
`runner.port` frames carrying an `error` `ResponseDto`. Authors
must use that channel; do **not** invent placeholder values or swallow failures
with `EMPTY`.

**No fake events** on observability / inventory outs (`reasoning`,
`draftResponse`, `toolLog`, `recovery`, …) — emit **only real facts**:

- API stream tokens (`delta.content` → `draftResponse`; `delta.reasoning` /
  `delta.reasoning_content` → `reasoning`)
- Actual tool invoke / result lines on `toolLog`
- Tool calls the model is still writing (`toolCallStarted` /
  `toolCallProgress` stream chunks)

**`toolLog` value shapes** (`ToolLogFeedValue`, `@langflower/node-sdk/llm`):

| Value                              | When                                                                |
| ---------------------------------- | ------------------------------------------------------------------- |
| `{ callId, status, text, files? }` | A line about one tool call (`ToolLogEntry`, guard `isToolLogEntry`) |
| string                             | A line with no call: Pause, compaction, `⚠ …` notices               |
| `{ text, files }`                  | A call-less line that staged files                                  |

One call moves through `status` values under one `callId`:

1. `generating` — the model named the tool and is still streaming its
   arguments. Text `⋯ write — generating arguments`, then throttled progress
   (at most every 2 s) `⋯ write — generating arguments (14.2 KB, 55 s)`.
   OpenAI-compatible providers send the name on the first tool-call delta.
2. `running` — arguments complete, the tool runs: `→ name(args)`.
3. `done` — `← name: result`, or `⋯ write — not run (paused)` when the
   attempt ended (pause, idle, repetition loop, provider error, output
   truncated) before the call ran.

Readers keep one row per `callId`. A provider that sends no call id gets the
fallback `call_<name>` for every line of that call.

Do **not** emit placeholders (`''`, synthetic config dumps, idle `of(null)` /
`of('')`) just to clear loading. Pending / inactive chrome is the correct idle
UI. Emit `toolLog` only for real tool facts.

**No silent refusals:** when a real policy stops work (e.g. `maxFeedbackTurns`
Deny after the continue ask, hard validation fail, unrecoverable provider/tool
failure), surface it on the cycle — typically a `toolLog` warning **and** a
stream error so `response` (and sibling outs on the same cycle) show
`state: 'error'`. Never drop further feedback with bare `EMPTY` and leave the
canvas looking “dead”. `maxFeedbackTurns` Deny errors with the **message
string** (no `Error` stack). Before Deny, agents ask `runner.permission.ask`
to continue. Runner telemetry unwraps `combineStatefulObservables` error tuples
(`false` = no source error; may nest) to that message for feed/WS.

## OpenAI-compatible LLM (phase 5)

Node type: `common-openai-llm` (`packages/common-nodes/src/ai/nodes/openai-llm/`).

| Concern     | Behaviour                                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------------ |
| HTTP client | Official `openai` npm package — owned by `@langflower/server`                                                            |
| Credentials | `ExecutionContext.createChatCompletionStream` — server injects factory; node never resolves secrets                      |
| Streaming   | `delta.content` → `draftResponse`; `delta.reasoning` / `reasoning_content` → `reasoning`; assembled content → `response` |
| Tools       | Internal tool loop via `ToolHandle.invoke` (epic 01 / ADR-019); inventory + invoke                                       |
| Cancel      | `AbortSignal` on stream when run interrupts                                                                              |

## Review node (epic 03 / phase 7)

Node type: `common-review` (`packages/common-nodes/src/ai/nodes/review/`).
Adversarial sibling: `common-critique` (`packages/common-nodes/src/ai/nodes/critique/`)
— same path-choice tools, ports `assignment` / `packet` (attack framing).
`defineLlmNode` and `ToolHandle` live in `@langflower/node-sdk`. MCP tools
are `ToolHandle[]` from `@langflower/tools/build-mcp-handle`.

Both share the `llmPanelUiSchema` floor (role / tools / MCP / AGENTS.md /
feedback caps) and expand with compaction/recovery. Forced-tool preamble stays Review/Critique-private;
control tools **choose the next graph path**.

| Concern       | Behaviour                                                                                       |
| ------------- | ----------------------------------------------------------------------------------------------- |
| Path choice   | `accept` → `response` (passthrough of `result`); `feedback` → `feedback` (revision notes)       |
| Control tools | Node-private `accept` / `feedback` (strong descriptions); **must not leak** to other LLM nodes  |
| Free-form     | No control tool → reminder user message, retry; fail-closed after 5 in a row or `maxIterations` |
| Model         | Requires native tool / function calling; prose or markdown `tool_code` does not route           |
| Inventory     | Same `defineLlmNode` ports as OpenAI/Fake when wired; control tools are never inventory entries |
| Layer         | **External** (MECHANICS C1/C2/C3/C9) — not feed `permission.ask`                                |

**When to use Review vs `common-openai-llm`:**

- Need accept vs revise to **select which edge runs next** → `common-review`
  (or HITL Review Gate for a human). A single-output LLM cannot encode that.
- Need peer critique **text** in a Soft↔Hard storm only → openai/fake LLM +
  `feedback` edge is fine; that is not an «agreed» / finish gate.
- `maxFeedbackTurns` caps revise storms; it is **not** the agreement signal.

Inputs: `task`, `result`, optional `systemPrompt`, plus shared inventory ports.
Params: `providerId`, `model`, `skillId`, `maxIterations` (default
`0` = unlimited). Inspector number fields share canvas inline `min` / `max` /
`step` constraints via uiSchema.

## Live model catalog (phase 6)

Inspector model selects combine **static** ids from `langflower.jsonc` with a
**live** OpenAI-compatible `models.list()` fetch on the server.

| Concern     | Behaviour                                                                                                                                                   |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trigger     | Server pushes `langflower.models.catalog.snapshot` after config on connect (async) and after Settings Save — UI does not request refresh                    |
| Response    | Map of every configured `providerId` → `{ models: { id, name? }[], error? }`                                                                                |
| Merge       | Union of static + fetched ids (dedupe by id); fetched `name` wins for titles                                                                                |
| Fallback    | Fetch failure with static ids → muted warning, select stays enabled; fetch failure with **no** models → Model select disabled + red error under the control |
| Persistence | Fetched ids stay in memory for the UI session only — never written to jsonc                                                                                 |
| Secrets     | `resolveProviderCredentials` on server only; no apiKey on WS payloads                                                                                       |

See [CONFIG.md](CONFIG.md) for jsonc shape and bridge contract table.

## Related docs

- Stuck / idle / dead-loop strategy: [LLM_RECOVERY.md](LLM_RECOVERY.md)
- Provider / model jsonc: [CONFIG.md](CONFIG.md)
- Built-in LLM node catalog (when shipped): [features/node-library.md](../product/features/node-library.md)
- Phased checklist: DONE/LLM-NODES/llm-nodes-README.md (`docs/_archive/DONE/LLM-NODES/llm-nodes-README.md`)
