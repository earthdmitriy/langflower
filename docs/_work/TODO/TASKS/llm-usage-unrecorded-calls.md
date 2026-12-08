---
kind: work
owner: docs
covers: []
status: current
---

# LLM usage for compaction and cut-off streams

## Summary

Epic 56 — LLM usage port (`docs/_archive/DONE/EPICS/56-llm-usage-port.md`)
logs one `usage` record per provider completion, emitted on `provider.done` in
[run-llm-loop.ts](../../../../packages/common-nodes/src/ai/features/llm-loop/run-llm-loop.ts).
Two real provider calls log nothing, so the session total is lower than the
bill:

1. **Compaction summary.** `compactMessagesWithSummary` in
   [llm-context-compaction.ts](../../../../packages/common-nodes/src/ai/features/openai/llm-context-compaction.ts)
   calls the provider to summarise old messages. That call never reaches
   `provider.done` in the loop, so it has no record.
2. **A stream that ends without a `done` chunk.** Abort (Stop, Pause) and the
   idle watchdog end the stream early. The provider may still have billed
   input tokens and part of the output.

## Guardrails

- One record shape: reuse `LlmUsageRecord` and the existing `usage` emit. No
  second port, no separate compaction log.
- A cut-off stream with no usage from the provider records `null` tokens
  (`UNKNOWN_LLM_USAGE`), never an estimate presented as a bill.
- Keep the `Reset session on input` fold unchanged: new records fold into the
  same per provider + model total.

## Verification gate

Close this task only when:

1. A run that compacts history logs one more record than the same run
   without compaction (Fake LLM, unit test).
2. A stream aborted before `done` logs one record with the usage the provider
   sent, or `null` tokens when it sent none (unit test).
3. [LLM_NODES](../../../reference/LLM_NODES.md) no longer lists these calls
   as unrecorded.

Then `npm run format`, `npm run typecheck` and `npm run test` (or full
`verify`).
