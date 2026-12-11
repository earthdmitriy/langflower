---
kind: work
owner: docs
covers: []
status: current
---

# Name the triggering field in the no-text-launch refusal

## Summary

An `edit_node` call whose `settings` include `rolePreset` or
`toolPermissions` is treated as a "no-text launch" and refused under
`bash: ask` with "This launch has no command text to check…". The message
names neither the triggering field nor the remedy, so builder models retry
blindly (splitting fields, re-sending variants) before giving up.

Operator decision 2026-12-11: delegated out of the workflow-builder epic
to this task ("edit mode issue delegated to another agent").

## Observed behavior (probe evidence)

From `_probe.md` Probe 4 (workflow-builder R1, sessions `wf-writer-eval`,
2026-12-11):

- Task 1 (coder + CLI Gate): qwen4-35b retried the refused call **5×**,
  deepseek-v4.1-flash-1017 **6×** (including splitting fields), then both
  fell back to defaults + prompt-carried role. 13 wasted calls total across
  the two runs; ~6k+ input tokens each.
- Models misdiagnosed the cause as "the graph wires a CLI command" — wrong:
  it is the permission-table edit itself (`edit-node.ts` →
  `createNoTextLaunchGate`).
- Task 10: ornith 9B bundled `inputs.systemPrompt` with
  `settings.rolePreset`; the whole call was refused, the prompt silently
  lost, and the model claimed success. Skill rules now mitigate this
  (never bundle prompts with permission settings; re-verify after any
  `{ ok: false }`), but the harness message is still uninformative.

## Target behavior

The refusal names what triggered it and what to do instead, e.g.:

- which setting(s) made this a launch (`rolePreset`, `toolPermissions`);
- that inputs and other settings are not gated by this rule;
- the fallback: keep defaults, carry the role in the system prompt, log
  "settings pending".

Whether the gate itself should change (e.g. allow non-launch settings edits
under `ask`) is for the implementing agent to decide against the shell-gate
rationale; the minimum slice is an honest, actionable refusal text.

## Guardrails

- Do not weaken the launch gate while improving the message.
- Keep "Nothing changed or run" honesty in refusals.
- If the gate semantics change, update `langflower-workflow-writer` and
  `langflower-helper` skill copies (project + skeleton) in the same slice —
  the current amendments assume the refusal is final under `ask`.

## Verification gate

1. Unit: refusal text for a `rolePreset` / `toolPermissions` edit under
   `bash: ask` names the triggering field(s).
2. Unit: existing shell-gate rows stay green (adjusted only where they
   asserted the old wording).
3. Probe: rerun workflow-builder task 1 on one hosted model through
   `wf-writer-eval` — at most one refused permission-table attempt, no
   blind retries. Record in `_probe.md`.
4. `npm run format`, `npm run typecheck`, `npm run test` (or full verify).

Then delete this file and clear the matching row in
[TASKS/README.md](README.md).
