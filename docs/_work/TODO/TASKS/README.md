---
kind: index
owner: docs
covers: []
status: current
---

# Tasks

One behavior on a mechanism that already ships. The rule is
[Epic or task](../README.md#epic-or-task). One file per task. No number.
Each file is a filled specification: summary, guardrails, mechanics, and
the verification gate. When a task lands, delete it here and clear the
matching use-case or STATUS row. Do not move it to DONE/EPICS.

| Task                                                                          | Scope                                                                                                             |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| [Harness shell and file tools](harness-shell-and-file-tools.md)               | `bash` / `grep` / `glob` defects observed while authoring                                                         |
| [LLM usage for compaction and cut-off streams](llm-usage-unrecorded-calls.md) | `usage` records for compaction summaries and aborted streams                                                      |
| [Name the no-text-launch refusal field](name-no-text-launch-refusal-field.md) | `edit_node` refusal names `rolePreset` / `toolPermissions` as the trigger; delegated from workflow-builder probes |
