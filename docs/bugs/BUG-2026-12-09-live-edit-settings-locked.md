---
kind: bug
owner: common-nodes
covers:
    - 'packages/server/src/workflow/apply-editor-mutation.ts'
    - 'packages/common-nodes/src/ai/features/llm-session/llm-session-shell.ts'
status: current
date: 2026-12-09
flaw: lifecycle
package: common-nodes
fixed: yes
---

# BUG-2026-12-09 — Unlock live edit left node settings locked

| Field               | Value                                                                                                                                                                                                                                                                                                                   |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Date**            | 2026-12-09                                                                                                                                                                                                                                                                                                              |
| **Area**            | ui · server · execution                                                                                                                                                                                                                                                                                                 |
| **Symptom**         | With **Unlock live edit** on during a run, input values could be changed but an agent's settings (role preset, provider, model, skill…) stayed disabled in the inspector. Settings changed by `edit_node` were saved and only used at the next start.                                                                   |
| **Repro**           | Run Goal → agent ⇄ Chat Loop, unlock live edit, select the agent: every setting is disabled.                                                                                                                                                                                                                            |
| **Root cause**      | A node reads its settings from its run context, which the runner seeds once at start. Nothing sent a running node a new context, so the inspector locked settings. Agents could not have taken one anyway: any new context made `createLlmSessionCycle$` open a fresh session and run the opening turn again.           |
| **Fix**             | The inspector unlocks settings with live edit. `applySessionGraphEdit` connects a new run context to a running node whose settings changed (`connectChangedSettings`). The LLM session cycle treats a new context in the same run as new settings: it keeps the history, refreshes the system prelude and runs no turn. |
| **Design flaw**     | The session cycle used "the context changed" to mean "a new conversation", which conflated a new run with changed settings.                                                                                                                                                                                             |
| **Regression test** | `tests/integration/ws/live-settings.ws.test.ts`; `llm-session-shell.test.ts` — "takes settings changed live in the same run on the next turn and keeps the history"; `lf-inspector-panel.run-lock.test.ts`.                                                                                                             |

A node without a conversation (built with `defineNode`, or combining its context
with its inputs) runs again on its current inputs with the new settings, as it
does for an input edit.
