---
kind: work
owner: docs
covers: []
status: current
---

# 56 — LLM usage port and session-logged consumption

**Status:** landed (epic 56), commit `e6e6b7d`. Current behaviour:
[LLM_NODES](../../../reference/LLM_NODES.md) and
[SESSIONS](../../../reference/SESSIONS.md). Prerequisite for
[Eval kit](../../../_work/TODO/EPICS/eval-kit.md). The two calls it does not
record yet are the task
[LLM usage for compaction and cut-off streams](../../../_work/TODO/TASKS/llm-usage-unrecorded-calls.md).

**As built, differing from the text below:**

- The record carries no `runId`: it is internal, and an eval run starts a new
  session, so the session file already identifies the run. This resolves open
  question 1.
- `Reset session on input` folds the stored log to one total per provider +
  model (`completions` counts the calls), so a loop-handle node that resets per
  call does not grow the log without bound. This resolves open question 2.
- Not recorded: the summarising call made by context compaction, and a stream
  that ends without a `done` chunk (abort, idle watchdog). Both are real calls;
  recording them is follow-up work.
- `usage` is reserved through `LLM_RESERVED_OUTPUT_PORT_IDS`; the required
  `LLM_INVENTORY_OUTPUT_PORT_IDS` stays `toolLog` + `recovery`.
- A usage-only state (`history: []`) restores as a fresh transcript with the
  log kept. The `stream_options` fallback logs nothing.
- Tests are unit only, as agreed: no integration test reads the session file.

## 1. Executive Summary & Intent

- **Problem Statement:** Provider `usage` is dropped at the boundary.
  `create-chat-completion-stream.ts` never asks for it and the `done` chunk
  has no field for it. The only token figure in the product is
  `estimateRequestTokens` (`length / 4`), which is not a bill. Eval-kit cannot
  put a cost next to a verdict until usage is captured per completion and
  stored where eval can read it.
- **User Prompt Source:** "teach LLM nodes to emit info about consumption:
  additional port emitting json with provider, current model, input tokens,
  output tokens." Refined in discovery: one record per provider completion,
  optional cached / reasoning tokens, visible port with feed role `none`,
  persisted in the workflow session file via node state, unit tests only.
- **External Context:** None (no Jira / Confluence / Figma MCP used). Source
  docs: [eval-kit](../../../_work/TODO/EPICS/eval-kit.md) (open question "where the token count comes
  from"), [SESSIONS](../../../reference/SESSIONS.md),
  [LLM_NODES](../../../reference/LLM_NODES.md).

## 2. Codebase Guardrails & Local Alignment

- **Designated Base Folder:** `docs/_work/TODO/EPICS/` for this spec. Code
  centres on `packages/node-sdk/src/node-factory/define-llm-node/` and
  `packages/common-nodes/src/ai/`.
- **Target Directories:**
    - `packages/node-sdk/src/node-factory/define-llm-node/`
    - `packages/node-sdk/src/node-factory/define-reactive-node/` (chunk type)
    - `packages/common-nodes/src/ai/features/openai/`
    - `packages/common-nodes/src/ai/features/llm-session/`
    - `packages/common-nodes/src/ai/nodes/{openai-llm,fake-llm,review,critique,sub-agent}/`
- **Architectural Patterns & Boilerplates Enforced:**
    - Facts → tagged chunk → `demuxByKind` → named output stream, exactly as
      `recovery` is built. No `withLatestFrom`, no state reduction in
      `subscribe` / `tap`.
    - Expected failures are Results, not throws. Unknown usage is `null`
      tokens, not an exception.
    - `type`, arrow functions, immutable updates, no `index.ts` barrels, no
      `any`.
    - Persisted node state goes through `NodeStateHook`; the runtime keeps its
      structural twin ([ADR-027](../../../adr/027-author-sdk-owns-port-types-no-production-runtime-dep.md)).
- **Pattern & Boilerplate Reference Baseline:**
    - `packages/node-sdk/src/node-factory/define-llm-node/default-llm-ports.ts`
      (whole file): `LLM_INVENTORY_OUTPUT_PORT_IDS`, `LlmInventoryOutputStreams`
      and `defaultLlmInventoryOutputs`. Add `usage` beside `recovery`.
    - `packages/node-sdk/src/node-factory/define-llm-node/recovery-notice.ts`:
      shape of a small port payload type owned by node-sdk.
    - `packages/common-nodes/src/ai/features/llm-session/llm-session-shell.ts`
      (line 166 chunk union, lines 430-440 `recovery$` demux): add a
      `usage` chunk kind and a `usage$` demux the same way.
    - `packages/common-nodes/src/ai/features/openai/create-chat-completion-stream.ts`
      (lines 186-267): request options and `iterate()` generator; read
      `chunk.usage` and fold it into the `done` chunk.
    - `packages/node-sdk/src/node-factory/define-reactive-node/capabilities.ts`
      (`CapabilityChatChunk`, lines 176-185): the `done` variant gains
      `usage`.
    - `packages/common-nodes/src/ai/features/scripted-chat-completion-stream.ts`
      (lines 60-90): Fake LLM scripted turns gain scripted usage.
    - `packages/node-sdk/src/node-state.ts`: `NodeStateHook` / `NodeStateJson`.
- **Third-Party Dependencies & Packages:** None new. Uses the already-installed
  `openai` client's `stream_options` and `chunk.usage` types. Verify the
  installed `openai` version types `stream_options.include_usage`; do not bump
  it for this slice.
- **Frontend Presentation Strategy (If UI Affected):** Minimal. The `usage`
  output is visible in the node's port list like any output. No new component.
    - **Component Library Standards:** None; reuse the existing port renderer.
    - **Styling & CSS Architecture Guardrails:** None.
- **Shared Utilities & Hooks:** `demuxByKind` / `asKind` (llm-session-shell),
  `defaultLlmInventoryOutputs`, `NodeStateHook`, and the existing `{ history }`
  snapshot builders on the four hooked nodes.
- **Internationalization (i18n) Mechanics:** No user-facing copy beyond the port
  `description` string (English, as other ports). No i18n framework involved.
- **Environment Configuration (ENV):** None. Provider id and model already come
  from existing LLM node params and provider config.

## 3. Deep System Mechanics & System Analysis

### A. Blast Radius & Impact Assessment

- **Affected Modules / Components:** `defineLlmNode` port inventory, the shared
  LLM session shell, the OpenAI chunk stream, node-state snapshots of OpenAI /
  Fake / Review / Critique, Sub-Agent (gains a state hook), canvas port list
  (one more output on every LLM node).
- **Affected Files Inventory:**
    - **New Files:**
        - `packages/node-sdk/src/node-factory/define-llm-node/usage-record.ts`:
          `LlmUsageRecord` type, `USAGE_PORT_ID`, and a hand-written guard
          `isLlmUsageRecord` (house style, no Zod) used when restoring.
        - `packages/node-sdk/src/node-factory/define-llm-node/usage-record.test.ts`:
          guard and shape tests.
        - `packages/common-nodes/src/ai/features/llm-session/append-usage.ts`
          (only if two real consumers appear; otherwise keep local in the
          shell): pure append of a record to `usage[]`.
    - **Changed Files:**
        - `packages/node-sdk/.../define-llm-node/default-llm-ports.ts`: add
          `usage` to `LLM_INVENTORY_OUTPUT_PORT_IDS`, `usage$` to
          optional `usage$?` on `LlmInventoryOutputStreams`, and a
          `configure('usage', ...)` entry added only when `usage$` is passed,
          with `wireType: 'any'`, `feed: { role: 'none' }`, visible. `usage`
          stays in the reserved ids so `assertNoInventoryOutputs`
          (`define-llm-node.ts:68`) still refuses an author-declared `usage`.
        - `packages/node-sdk/.../define-reactive-node/capabilities.ts`: `done`
          chunk gains optional `usage` (`LlmUsageRecord` minus provider id,
          which the shell stamps).
        - `packages/node-sdk/.../define-llm-node/define-llm-node.ts`: wire the
          new inventory output.
        - `packages/common-nodes/.../openai/create-chat-completion-stream.ts`:
          send `stream_options: { include_usage: true }`; read the final
          empty-choices chunk; on a server rejection of the option, retry once
          without it and emit null tokens.
        - `packages/common-nodes/.../llm-session/llm-session-shell.ts`: new
          `usage` chunk kind, `usage$` demux, stamp `provider` and `model`
          (the model actually sent for that completion), append to the
          persisted snapshot.
        - `packages/common-nodes/.../scripted-chat-completion-stream.ts`:
          scripted usage on Fake LLM turns, with a deterministic default.
        - `openai-llm`, `fake-llm`, `review`, `critique` `node.ts`: snapshot
          becomes `{ history, usage }`; restore tolerates a missing `usage`.
        - `sub-agent/node.ts`: add a `NodeStateHook` persisting `{ usage }`
          only. Its history stays a tool call on the parent transcript.
        - Per-node `NODE.md` files, `LLM_NODES.md`, `SESSIONS.md`,
          `REACTIVE_NODES.md` (node-state section), epic 49 note, `eval-kit.md`
          open question, and the helper KB
          (`packages/server/skeleton/skills/langflower-helper/` plus the
          `.langflower` and `demo-project` copies).
        - `docs/_work/TODO/EPICS/README.md`: list this file under Unscheduled.
    - **Deleted Files:** None.
- **Backward Compatibility Plan:**
    - Existing workflows: the new output is unwired, so no graph edits are
      needed.
    - Existing session files: `usage` is absent in old snapshots. Restore treats
      missing as `[]`. No migration.
    - `usage$` is **optional** on `LlmInventoryOutputStreams`. Custom node packs
      that call `defaultLlmInventoryOutputs` by hand keep compiling; a node that
      omits it simply has no `usage` port and logs nothing (eval treats that as
      unknown, not zero). Everything built on `llm-session-shell` supplies it.
      Document the optional stream in node-sdk README and
      `node-sdk/AGENTS.md`.
    - No feature flag.

### B. API, Data Contracts & DAL Strategy

- **Authoritative Source of Truth:** Code-first TypeScript in `@langflower/node-sdk`
  (`usage-record.ts`), with the hand-written guard as the runtime check. Node
  state is plain `NodeStateJson`, so no `@langflower/shared` type is added
  unless a WS or REST surface starts carrying it (see open question 3).
- **Data Access Layer (DAL) Pattern:** None. Persistence is the existing
  workflow session file written by the server session service from the runner's
  `nodeState$`. This change adds no new read or write path.
- **Endpoints & Routes Impacted:** None. No new `runner.*` intent or fact.
  The port is not on the feed (`role: 'none'`), so WS feed frames are
  unchanged. `runner.port` telemetry still reports the port like any output.
- **Data Contracts (Schemas & Type Specs):**

    ```ts
    type LlmUsageRecord = {
    	readonly provider: string; // provider id from config, not the vendor name
    	readonly model: string; // model sent on this completion
    	readonly inputTokens: number | null; // null = provider did not report
    	readonly outputTokens: number | null;
    	readonly cachedInputTokens?: number; // omitted when not reported
    	readonly reasoningTokens?: number; // omitted when not reported
    };
    ```

    - Port `usage`: emits one `LlmUsageRecord` per provider completion (each
      tool-loop round, retry and compaction call is its own completion).
    - Node state: `{ history, usage: readonly LlmUsageRecord[] }`, append-only.
      Sub-Agent: `{ usage }`.
    - Mapping from OpenAI: `prompt_tokens` to `inputTokens`,
      `completion_tokens` to `outputTokens`,
      `prompt_tokens_details.cached_tokens` to `cachedInputTokens`,
      `completion_tokens_details.reasoning_tokens` to `reasoningTokens`.
    - Never derive tokens from `estimateRequestTokens`.

- **Wrapper Strategy:** Reuse the OpenAI client and `iterate()` generator; amend
  request options and chunk parsing. New wrapper: none.
- **Reverse Compatibility Risk Matrix:**
    - Old session files: safe (missing `usage` means empty).
    - New session files read by an older build: extra `usage` key in node state;
      the older restore reads `history` only. Low risk; verify the old guard
      does not reject unknown keys.
    - Local OpenAI-compatible servers that reject `stream_options`: handled by
      one retry without it, usage becomes `null`.
    - Custom LLM node packs: no break (`usage$` optional); they report no usage
      until they pass it.
    - Eval pack shape and `runCase` string return: untouched.

### C. Security, Identity & Compliance

- **Authentication & Authorization:** No new surface. The provider API key path
  is unchanged.
- **Data Privacy & Multi-Tenancy:** Records hold counts and ids only, never
  prompt or completion text. Do not log them with transcripts. Local-only,
  single-user product, so no tenant isolation.

### D. Dataflow Architecture & Evolution

- **State Lifecycle & Pipeline:** Provider final stream chunk (`usage`) →
  `iterate()` folds it into the `done` chunk → shell emits a `usage` chunk →
  `demuxByKind('usage')` → `usage$` output (port) **and** append to the node
  snapshot → `persist$` → runner `nodeState$` → session file JSON → eval reads
  the session file.
- **State Authority:** The persisted node state in the session file is the
  record for eval. The port is a live view for wiring.
- **Schema Evolution & Migration:** Additive key, no migration, no backfill.
  Prior sessions have no consumption data and eval must treat that as unknown,
  not zero.

### E. Validations & Boundary Conditions

- **Input Validation Schemas:** Hand-written `isLlmUsageRecord` guard. On
  restore, an invalid `usage` array is dropped and the node starts with
  `usage: []` while `history` still restores (`restore` returns ok; it must
  not abort the run).
- **Zero / Empty States:** No completions yet means `usage: []`. Provider
  reports nothing means a record with `inputTokens` and `outputTokens` `null`
  and the optional fields omitted. A provider reporting a partial figure keeps
  the numbers it gave and uses `null` for the rest.
- **Extreme Constraints:** Append-only growth is bounded by completion count;
  no cap in this slice (consistent with "no new history cap" in sessions).
  Counts are integers; reject negative or non-finite values to `null`. A
  stream that ends without a usage chunk (abort, idle watchdog) yields `null`
  tokens for that completion, not a fabricated figure.

### F. Concurrency & State Collisions

- **Race Condition Mitigation:** Per-turn serialisation already comes from the
  LLM cycle's `concatMap`. The append is a pure fold per completion inside that
  cycle. Parallel Sub-Agent invocations each persist their own node state, so no
  shared array is mutated. Autokick replays produce one record per replayed
  completion (they are real billed calls).

### G. Error Handling & Resiliency

- **Expected Failure Modes:** Server rejects `stream_options`; usage chunk
  missing; usage field malformed; stream aborted mid-completion; session write
  failure (existing `WRITE_FAILED` behaviour applies).
- **Graceful Degradation:** Retry once without `stream_options`, then `null`
  tokens. Never fail the completion because usage is unavailable. A usage
  failure must not error the `usage` StatefulObservable.
- **Telemetry, Logging & Observability:** No new log lines at info level. A
  `debug` line when falling back from `stream_options`, with provider id only.
  Never log message content.

## 4. Verification & Definition of Done (DoD)

### A. Testing Strategy Matrix

- [x] **Unit Testing:** `isLlmUsageRecord`; OpenAI mapping from a final
      empty-choices usage chunk (full, partial, absent); `stream_options`
      rejection fallback; shell emits one record per completion across a
      two-round tool loop; Fake LLM scripted and default usage; snapshot
      `{ history, usage }` round trip and restore of an old `{ history }`;
      Sub-Agent hook persists `{ usage }`; `defaultLlmInventoryOutputs`
      exposes `usage` with `feed.role: 'none'` and it is excluded from feed
      rows. -> _Isolation: fully mock the OpenAI client and the session._
- [ ] **Integration Testing:** Not selected for this slice. Note the risk:
      AGENTS.md requires integration coverage for execution / WS changes, and
      this changes persisted session content. Recommend one Fake-LLM
      integration test asserting `usage` in the session file after a run; the
      decision stays with the user.
- [ ] **E2E / Smoke Testing:** Not selected.
- [ ] **Manual Verification:** Not selected.

### B. Manual Verification Script

Not applicable (Manual is unchecked).

### C. Functional Requirements Checklist

- [ ] Every `defineLlmNode` node (OpenAI-LLM, Fake-LLM, Review, Critique,
      Sub-Agent) exposes a visible `usage` output with feed role `none`.
- [ ] `usage$` is optional in `defaultLlmInventoryOutputs`; a unit test fails if
      any shipped LLM node (OpenAI, Fake, Review, Critique, Sub-Agent) lacks a
      `usage` port.
- [ ] One `LlmUsageRecord` is emitted per provider completion, including each
      tool-loop round and retry.
- [ ] Record carries `provider`, the model sent on that completion,
      `inputTokens`, `outputTokens`, and optional `cachedInputTokens` /
      `reasoningTokens`.
- [ ] OpenAI streaming requests set `stream_options.include_usage`; a server
      that rejects it is retried once without it and yields `null` tokens.
- [ ] A real provider that reports nothing yields `null` tokens; the product
      never substitutes `estimateRequestTokens`.
- [ ] Fake LLM emits deterministic scripted usage.
- [ ] Usage records appear in the session file through node state
      (`{ history, usage }`; Sub-Agent `{ usage }`) and restore tolerates old
      snapshots.
- [ ] The work-log feed and WS feed frames are unchanged (no usage rows).
- [ ] Eval pack shape, `runCase` string return, mean score and threshold gate
      are unchanged.
- [ ] Docs updated: LLM_NODES, SESSIONS, REACTIVE_NODES, per-node NODE.md,
      eval-kit open question, helper KB (skeleton, `.langflower`,
      `demo-project`), epics README; `docs-gen` run; `kb_ingest` rerun.
- [ ] Close-out gate: `npm run format`, then `npm run typecheck` **and**
      `npm run test` (or full `verify`); `dead-code` then `check-exports`.

## Open questions (as of scheduling; answered in As built)

1. **Run attribution.** The session accumulates across runs, and the record has
   no run id or timestamp. Eval needs a per-run cost. Options: add
   `completedAt` (ISO) to the record, clear `usage` at run start, or have eval
   diff the array length around a run. Recommend `completedAt`, which is a
   small widening of the agreed payload.
2. **Reset session on input.** That Inspector flag drops `history`. Recommend
   it does **not** drop `usage` (consumption already happened).
3. **Type home.** `LlmUsageRecord` in node-sdk is the proposal. Eval is a
   separate package, so it either imports it from node-sdk or reads untyped
   session JSON with its own guard. Decide when eval-kit is scoped; a
   `@langflower/shared` type is needed only if a WS / REST surface carries it.
4. **Sub-Agent roll-up.** Not rolled into the parent here. Each node logs its
   own usage under its own node id; a graph total is eval's job.
5. **Integration test.** See the matrix; one Fake-LLM run reading the session
   file is the cheapest honest proof of the eval path.
6. **Epic 49 wording.** The archived epic says Sub-Agent has no hook and no
   flag. Update SESSIONS.md to say it persists usage only.
