---
kind: bug
owner: server
covers:
    - 'packages/server/skeleton/skills/langflower-node-writer/**'
    - 'packages/server/skeleton/nodes/my-nodes/review-gate.ts'
status: current
date: 2026-12-09
flaw: lifecycle
package: server
fixed: yes
---

# BUG-2026-12-09c — a gate's Skip, once pressed, skipped every later gate turn

| Field               | Value                                                                                                                                                                                                                                                                                                                       |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Date**            | 2026-12-09                                                                                                                                                                                                                                                                                                                  |
| **Area**            | execution · custom nodes · skills                                                                                                                                                                                                                                                                                           |
| **Symptom**         | In a gate written from the node-writer skill (`lf-review-gate`, Skip button), one Skip made every later trigger pass at once on `ok` without running its checks.                                                                                                                                                            |
| **Repro**           | Trigger the gate, press Skip, trigger it again: no step runs and `ok` emits.                                                                                                                                                                                                                                                |
| **Root cause**      | The skill taught `merge(queue$.pipe(takeUntil(skip$)), skip$)` with no `take(1)` on the click. The trailing `skip$` never completes, so each pass stayed subscribed to the input; while a subscriber is attached, an input `statefulConnection` gives a new subscriber its last value, so the next pass took the old click. |
| **Fix**             | The skill now teaches the seed `review-gate.ts` shape: `merge(run$, control$.pipe(take(1), …))` ended by `takeWhile` on the first verdict, and says why a control subscription must not outlive its pass. The project's `lf-review-gate` was fixed the same way.                                                            |
| **Design flaw**     | Guidance for a kill path ignored that inputs replay to late subscribers; the harness (`send` = `of(value)`) could not show it, because it repeats every value anyway.                                                                                                                                                       |
| **Regression test** | `tests/integration/ws/execute-review-gate-steer.ws.test.ts` — "in an agent loop, Steer skips only the current gate turn" (seed gate); the project pack test drives Subjects, as the skill now describes.                                                                                                                    |
