---
kind: bug
owner: common-nodes
covers:
    - 'packages/common-nodes/src/ai/features/llm-session/**'
status: current
date: 2026-12-04
flaw: lifecycle
package: common-nodes
fixed: yes
---

### BUG-2026-12-04 — A tool disconnected during a run stays callable

| Field               | Value                                                                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| **Date**            | 2026-12-04                                                                                                                                 |
| **Area**            | common-nodes · llm-session · tool inventory                                                                                                |
| **Symptom**         | An agent could still call a tool whose wire was removed during the run. Found while testing live edit; the canvas did not allow it before. |
| **Repro**           | Start an agent with a wired tool pack, remove the edge, let the agent call the tool on its next step.                                      |
| **Root cause**      | Before each step the tools wired at start were merged with the live ones, so nothing could leave the list.                                 |
| **Fix**             | `createAgentGetTools` keeps a start-time tool only while the live wires have never offered it.                                             |
| **Design flaw**     | Two sources for one fact, merged without saying which one decides about removal.                                                           |
| **Regression test** | `llm-session-shell.test.ts`; `tests/integration/ws/live-tool-edit.ws.test.ts`                                                              |
