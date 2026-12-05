---
kind: use-case
owner: docs
covers: []
status: current
---

# Assisted research

**Status:** Draft — every capability the scenarios need is shipped
(`ask_user`, crawl / read tools, Critique, Review Gate, file tools). No
sample workflow and no live run cover this scenario end to end yet.

## Value

Start from a fuzzy goal that **neither the user nor the model** can state as a
spec yet, and leave with a written spec both trust. The agent works as a
research assistant and a red team at once: it finds the facts it can find on
its own, asks the user only for what it cannot find, and attacks the draft for
gaps and false assumptions. The mood is "thinking out loud with a sharp
colleague", not "filling in a form". This is **not** a one-shot spec
generator from a short prompt, and **not** [prompt-refining](prompt-refining.md)
or [adversarial-red-team](adversarial-red-team.md), where the task is already
known and only the artifact is polished or attacked.

## UX scenarios

### S1 — Start from a fuzzy goal

**Who:** User with a problem they can describe in a few sentences but cannot
yet turn into requirements.

**Want:** Begin without writing a spec first — the run exists to produce one.

**Do:** Type the goal into the chat input of an assisted-research graph and
**Run**.

**Expect:**

- The agent MUST NOT emit a final spec on its first turn.
- The agent's first output MUST list what is known, what is unknown, and
  which unknowns it will look up itself versus ask the user.
- Activity MUST be visible in the [feed](../features/feed-panel.md).

### S2 — Agent looks up what it can find

**Who:** Same user, watching the research step.

**Want:** The agent closes knowledge gaps from the project and the web on its
own — the user is not asked what a file or a public page already says.

**Do:** Let the agent call its wired research tools (`read` / `glob` /
`grep`, and the crawl tool pack for URLs).

**Expect:**

- Each lookup MUST appear as a tool call in the work log, with its source
  (path or URL).
- A finding the spec relies on MUST keep its source in the spec draft.
- The agent MUST NOT claim web search: crawl tools fetch URLs the user or a
  page supplied; they do not search an engine.

### S3 — Agent asks the user what only the user knows

**Who:** Same user, when the agent hits a decision or a fact it cannot look up
(intent, priorities, constraints, taste).

**Want:** Short, concrete questions with options to pick — not a
questionnaire, not a guess.

**Do:** Answer the `ask_user` prompt in the composer: pick option chips, type
free text, or both, and **Send**.

**Expect:**

- The question MUST pause the same tool loop and show as a feed bubble with
  option chips when the agent passed `questions`.
- The reply MUST return to the **same** agent turn; the agent MUST NOT restart
  with lost context.
- A question whose answer was already found by a lookup (S2) MUST NOT be
  asked.

### S4 — Red team attacks the draft spec

**Who:** Same user, after the agent writes a first spec draft.

**Want:** Someone else looks for missing requirements, hidden assumptions,
contradictions, and untestable claims before the user signs off.

**Do:** Let the draft flow to a separate critique node; let critique either
send findings back or accept the draft.

**Expect:**

- Critique MUST be a distinct LLM node with its own prompt, not the drafting
  agent reviewing itself in one turn.
- Each finding MUST end as one of: fixed by a new lookup (S2), turned into a
  user question (S3), or listed as an open question in the spec.
- Revise rounds MUST stop at the drafting node's `maxFeedbackTurns`, with a
  visible error past the cap.

### S5 — Sign off a spec file

**Who:** Same user, at the final human gate.

**Want:** A durable spec file with sources and open questions, approved by a
human — not a feed bubble.

**Do:** At the Review Gate, read the spec file; **Approve**, or **Request
changes** with notes.

**Expect:**

- The spec MUST be a project file written with `write` / `create`.
- The spec MUST contain goal, requirements, constraints, sources, and an
  **Open questions** section (empty only when none remain).
- Request changes MUST route back to the drafting agent as `feedback`, in
  the same session.
- Approve MUST end the run at Finish.

## UI specs

| Spec                                                    | Scenarios covered                                                                                                                                                                   |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Feed panel](../features/feed-panel.md)                 | [S1](#s1--start-from-a-fuzzy-goal), [S2](#s2--agent-looks-up-what-it-can-find), [S3](#s3--agent-asks-the-user-what-only-the-user-knows), [S4](#s4--red-team-attacks-the-draft-spec) |
| [HITL chat](../features/hitl-chat.md)                   | [S3](#s3--agent-asks-the-user-what-only-the-user-knows), [S5](#s5--sign-off-a-spec-file)                                                                                            |
| [Workflow execution](../features/workflow-execution.md) | [S1](#s1--start-from-a-fuzzy-goal), [S4](#s4--red-team-attacks-the-draft-spec), [S5](#s5--sign-off-a-spec-file)                                                                     |

## Runtime requirements

| Need                                                       | Why (scenario)                                                                         | Today  | Caution                                     |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------ | ------------------------------------------- |
| `ask_user` builtin with `questions` chips, same-turn reply | Ask only what the user knows ([S3](#s3--agent-asks-the-user-what-only-the-user-knows)) | Landed | Not Pause / Steer; not `permission.ask`     |
| Read-class builtins + `common-crawl-tools` pack            | Self-serve lookups with sources ([S2](#s2--agent-looks-up-what-it-can-find))           | Landed | No search-engine tool; do not claim one     |
| `common-critique` `feedback` / `accept` on the draft       | Independent red team ([S4](#s4--red-team-attacks-the-draft-spec))                      | Landed | Do not fold critique into the drafting node |
| `maxFeedbackTurns` on the drafting agent                   | Cap revise storms ([S4](#s4--red-team-attacks-the-draft-spec))                         | Landed |                                             |
| `common-hitl-review-gate` `feedback` → same session        | Human sign-off and revise ([S5](#s5--sign-off-a-spec-file))                            | Landed | ADR-016 feedback, not a cold restart        |
| Harness `write` / `create`                                 | Spec as a project file ([S5](#s5--sign-off-a-spec-file))                               | Landed | `permission.ask` may gate the write         |

No new runtime surface. The "known / unknown / ask" split, the spec sections,
and the critique checklist are prompts — user configuration.

## Workflow shape

_Target_ — no workflow file exists yet. Built from shipped nodes, the same
pattern as variant 1 of [adversarial-red-team](adversarial-red-team.md) with
a human gate at the end:

```mermaid
flowchart LR
  goal[Chat input: goal]
  research[Research agent]
  tools[Crawl tools]
  critique[Critique]
  merge[Feedback merge]
  gate[Review Gate]
  done[Done]

  goal --> research
  goal -->|assignment| critique
  tools -->|tools| research
  research -->|packet| critique
  critique -->|feedback| merge
  gate -->|feedback| merge
  merge -->|feedback| research
  critique -->|accept_response| gate
  gate -->|response| done
```

The research agent holds `read` / `glob` / `grep` / `write` / `create` /
`ask_user` and writes the spec file in its tool loop.

## Status

**Draft.** The capabilities are shipped and each is covered elsewhere
([hitl-chat](../features/hitl-chat.md) `ask_user`,
[adversarial-red-team](adversarial-red-team.md) Critique loop,
[prompt-refining](prompt-refining.md) file + Review Gate). Nobody has run
this combination on a live provider yet, so the bar for Available is not met.

### Missing parts

| Layer   | Gap                                                                                     | Sn    | Done when                                                                                   |
| ------- | --------------------------------------------------------------------------------------- | ----- | ------------------------------------------------------------------------------------------- |
| Runtime | No live OpenAI-compatible run of the full loop (lookups + `ask_user` + Critique + gate) | S1–S5 | One live run reaches Finish with a spec file that has sources and an Open questions section |

A sample workflow is user configuration, not a gap. Add one only if it helps
the live run above.

### Workarounds

- Wire the target shape above by hand from the node palette, starting from
  `adversarial-agree-then-review` and replacing the final Review with a
  Review Gate.
- Without Critique: one agent with `ask_user` + read / crawl tools + a
  Review Gate covers S1–S3 and S5; S4 then relies on the human gate only.

### Demo / CI

- Demo: none yet.
- CI: none specific. `ask_user` and the Critique / Review Gate loops have their
  own integration coverage under `tests/integration/ws/`.
- Related: [adversarial-red-team](adversarial-red-team.md),
  [prompt-refining](prompt-refining.md),
  [research-fanout-merge](research-fanout-merge.md),
  [coding-agent](coding-agent.md) (S2 Clarify step).
