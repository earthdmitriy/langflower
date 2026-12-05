---
kind: bug
owner: runtime
covers:
    - 'packages/runtime/src/runtime-runner.ts'
status: current
date: 2026-12-05
flaw: lifecycle
package: runtime
fixed: yes
---

### BUG-2026-12-05 — A branch added during a run drops its first value

| Field               | Value                                                                                                                                                      |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Date**            | 2026-12-05                                                                                                                                                 |
| **Area**            | runtime · `RuntimeRunner.applyLiveEdit` · live wiring                                                                                                      |
| **Symptom**         | An agent added a value node → gate → preview branch during a run. The value node gave its value, but the gate's `trigger` stayed pending and never fired.  |
| **Repro**           | During a run, `applyLiveEdit` with a new constant node, a new gate, and wires constant → gate → an existing preview, in one edit.                          |
| **Root cause**      | New nodes' outputs are watched before the added wires are connected, so the constant gave its value first. Every added wire was fresh-only and dropped it. |
| **Fix**             | Fresh-only applies only to wires from outputs that were in the run before the edit. Wires from nodes added in the same edit carry everything.              |
| **Design flaw**     | One rule ("no old values again") applied to every new wire, though only outputs already in the run have old values.                                        |
| **Regression test** | `runtime-live-edit.test.ts` (a branch of new nodes); `tests/integration/ws/live-tool-edit.ws.test.ts` (value → gate → preview)                             |
