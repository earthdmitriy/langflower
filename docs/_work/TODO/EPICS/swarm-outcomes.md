---
kind: work
owner: docs
covers: []
status: current
---

# Swarm outcomes: small-model quality and big-model cost

**Status:** unscheduled. Split out of
[Dynamic agent swarm](dynamic-agent-swarm.md), which keeps the mechanism
options (pool, spawn, mailbox). This doc holds the two outcomes the swarm work
has to deliver, their evidence and what each needs in Langflower. Each piece
below can become its own small epic. Failure modes (MAST), topologies and the
cross-cutting design it refers to are in the swarm doc.

## Targets and shared prerequisites

The swarm is a means. These two outcomes are what it has to deliver, and
they are separate: each has its own mechanisms, metric and acceptance test.
Neither one needs peer messaging to start, which changes the order of work (see
[Recommendation](dynamic-agent-swarm.md#recommendation)).

| Outcome                      | Metric                                   | Baseline to beat                                                                  |
| ---------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------- |
| 1. Better results, small LLM | Pass rate on a fixed task set            | Agent + Sub-Agents on the same small model, at comparable cost                    |
| 2. Cheaper results, big LLM  | Cost per **solved** task (not per token) | Agent + Sub-Agents on the same big model, same pass rate (within a stated margin) |

The baseline is the composition that already ships, not a lone agent: beating
a single agent is easy to show and proves nothing new. Each pattern is run
against the best agent + Sub-Agent workflow an author would draw for the same
task set. A lone agent is reported as a second reference line.

Both need two things Langflower lacks today:

- **Usage accounting.** No package reads token usage from provider responses
  (no `usage` or `*_tokens` fields anywhere in the LLM loop). Without input,
  cached-input and output tokens per node and per model, outcome 2 cannot be
  measured and the shared budget of the cross-cutting design cannot exist.
  Add it to the LLM loop as a fact per provider round, fold it per node and
  per run, and price it from a per-model table in project settings.
- **A task set and a runner.** Both claims are comparisons. The unscheduled
  [Eval kit](eval-kit.md) is where the task set and the A/B run belong; this
  epic supplies the patterns and the numbers they produce.

## Outcome 1 — better results from small models

Small models (local 7-30B through LM Studio, or a cheap hosted tier) fail
mostly by being wrong on a single try, not by being unable to try many times.
What works is spending more **independent attempts** and choosing well among
them. What does not work is making small models coordinate with each other.

**Mechanisms, strongest evidence first**

1. **Sample and vote.** Run the same task N times (temperature above 0) and
   take the majority answer. Accuracy scales with N; at 15-20 samples Llama2-70B
   and GPT-3.5 matched stronger models, and the gain is largest for weaker
   models and harder tasks ("More Agents Is All You Need", TMLR 2024). This is
   self-consistency applied to whole agent runs.
2. **Sample and verify.** When a check exists (tests, typecheck, a schema, a
   compiler, a golden file), sample until one passes. Coverage grows with
   samples: on SWE-bench Lite one open model went from 15.9% at one sample to
   56% at 250, and Llama-3-8B beat GPT-4o's single try on coding and proof tasks
   ("Large Language Monkeys", 2024). The limit is the verifier: without an
   automatic check, majority vote and reward models stop improving after a few
   hundred samples.
3. **Propose and aggregate.** N proposals, one aggregator that reads them all
   and writes the answer (Mixture-of-Agents: open models beat GPT-4o on
   AlpacaEval 2.0, 65.1% vs 57.5%, 2024). Sampling **one strong model** several
   times beat mixing different models by 6.6% on the same benchmark (Self-MoA,
   2025): weaker proposers drag the mix down. Use the best small model you have
   N times, not N different small models.
4. **Decompose, then keep each step small.** Short, single-purpose workers with
   clean context fail less than one long transcript. This is where Langflower's
   drawn graph helps most: the graph, not the model, holds the plan.
5. **Escalate the hard part** (see the advisor under outcome 2). A small
   executor that consults a big model on hard decisions closes much of the gap:
   Haiku with an Opus advisor scored 41.2% vs 19.7% alone on BrowseComp
   (Anthropic, 2026). This mixes models, so it is outcome 1 only if one big call
   per task is acceptable.

**What does not help small models**

- **Debate.** Most of the gain credited to multi-agent debate is the vote at
  the end; debate rounds often score below a plain majority vote at higher cost
  ("Debate or Vote", NeurIPS 2025); debate alone does not raise expected
  correctness unless updates are biased toward fixing errors. Small models (about 8B) do better with
  voting than with consensus, and debates drift from the problem over rounds
  (2026 preprints, one domain each; treat as suggestive).
- **LLM-driven coordination.** Small models are worst at what a swarm protocol
  asks for: following a messaging protocol, knowing when to stop, verifying
  peers (the top MAST failure modes). Coordination also hurts sequential tasks
  for every model (Google/MIT, 39-70% worse). For small models, let the
  **graph** coordinate (code-driven), and give each model one narrow job.
- **Long contexts.** Small models degrade faster as context grows; cap worker
  history and use `handover` or a fresh worker instead of a long run.

**What it needs in Langflower**

| Piece                   | Today                                                                                | Missing                                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| N parallel attempts     | Draw N LLM nodes off one input; join with `common-concat` `multi: 'zip'`. N is fixed | A **fan-out** node with `n` (dynamic N, one template); or Dynamic pipelines option H                                                     |
| Vote                    | Nothing                                                                              | A **vote** node: normalize answers (exact, numeric, JSON field, or an LLM "same answer?" grouping), majority, tie rule, report agreement |
| Verify and retry        | Review / Critique nodes, loop handle, test-gate nodes in custom packs                | A pattern: sample → check → first pass wins, with a cap on attempts                                                                      |
| Aggregate               | An LLM node fed by a zip join                                                        | Nothing new; a pattern workflow and an aggregator prompt                                                                                 |
| Agreement as confidence | Nothing                                                                              | The vote node's agreement ratio as an output, so low agreement can trigger escalation                                                    |

**Pattern to ship:** `Pattern - Small-model ensemble`: fan-out N=5 → vote (or
verify) → answer, plus a variant with an aggregator. Manual states when to use
which: closed-form answers vote; checkable work verifies; open-ended text
aggregates.

**Acceptance:** on a task set where the small-model agent + Sub-Agent baseline
is below about 60%, the ensemble raises the pass rate over that baseline by a
stated margin, with cost reported for both.
Below the 45% threshold mentioned in secondary summaries the gain should be
largest; above it, expect little.

## Outcome 2 — cheaper results from big models

A swarm costs **more** tokens by default (Anthropic: multi-agent about 15x
chat). It gets cheaper only when it moves tokens to a cheaper price: a cheaper
model, a cached prefix, a batch discount, or a shorter context per call. Every
mechanism below is one of those four.

**Where the money goes in an agent loop.** Each provider round resends the
whole history, so the input cost of one agent grows roughly with the square of
its number of rounds. Output is a small share; long transcripts of tool output
are most of the bill. That is why splitting work into short-lived workers can
save money even on the same model, and why it can also lose money (each worker
pays for its own system prompt, tools and context briefing).

**Mechanisms**

1. **Advisor: cheap executor, big model on call.** The cheap model runs the
   loop and calls the big model only at hard decisions; the advisor reads the
   shared context and returns a short plan (typically 400-700 tokens) and never
   calls tools. Anthropic reports Sonnet + Opus advisor at +2.7 points on
   SWE-bench Multilingual and 11.9% lower cost per task, and Haiku + Opus
   advisor at 85% lower cost than Sonnet alone on BrowseComp (with a lower
   score). Calls are capped per request (`max_uses`). It pays only when the
   executor rarely escalates; third-party runs show cases where it costs more.
2. **Big planner, cheap workers** (orchestrator-worker with tiers). The big
   model plans and verifies; workers on a cheaper model do the many tool rounds.
   Anthropic's research system uses an Opus lead with Sonnet workers. The trap:
   weak executors fail plans more often and trigger replanning at nearly every
   step, which erases the saving. Plan steps must be small enough for the
   worker tier.
3. **Cascade and routing.** Try cheap first; escalate only when a check fails
   or confidence is low (FrugalGPT, 2023: up to 98% cheaper than the best single
   model at equal quality, an upper bound). Or route each task up front
   (RouteLLM, 2024: over 85% cheaper than GPT-4 alone on MT Bench at about 95%
   of its quality, 45% on MMLU, 35% on GSM8K; the router needed in-domain
   labelled data to beat random on MMLU). The scorer decides everything: a weak
   check erodes most of the saving. A deterministic check (tests) is the best
   scorer, and it needs no training data.
4. **Context isolation.** Workers explore in their own windows and return a
   short result or a file reference, so the big lead's transcript stays short
   (Anthropic's artifact pattern). Combined with `handover`, this cuts the
   quadratic resend cost of the expensive model. It saves only if the big
   model is the lead and the explorers are cheaper or briefer.
5. **Prompt caching.** Parallel workers from one template share a prefix
   (system prompt, tool list, project instructions). On Anthropic, cache reads
   cost 0.1x base input (0.05x on Opus 5.5 and Sonnet 5.5), writes 1.25x, and
   the default entry lives 5 minutes; OpenAI-compatible providers discount
   cached prefixes too. The prefix is tools, then system, then messages, and a
   change to tool definitions invalidates all of it. Stable parts first, the
   per-task brief last; never put a timestamp or run id in the system prompt.
6. **Batch for work nobody waits on.** Batch APIs bill at about half price and
   stack with caching. Fits overnight review, bulk classification, eval runs;
   not interactive runs.
7. **Effort rules.** The lead prompt says how many workers a task deserves
   (one for a lookup, a few for a comparison). Without them leads over-spawn
   (Anthropic). Hard caps back the prompt.

**What does not save money**

- More agents on the same big model for a sequential task (cost up, quality
  down).
- Debate rounds (cost up, gain mostly from the vote).
- Escalating on a weak confidence signal (most tasks escalate anyway).
- Briefing workers with the full lead transcript (pays for the context N
  times).

**What it needs in Langflower**

| Piece                  | Today                                                                                                          | Missing                                                                                                                                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model per node         | Each LLM / Sub-Agent node sets provider and model                                                              | Nothing                                                                                                                                                                                                       |
| Advisor as a tool      | A Sub-Agent on a big model wired into a cheap agent's `tools` works, but sees only `task`                      | An **`advise` control tool** (loop-level, like `handover`): sends the caller's history to a configured advisor model, returns its plan as the tool result, `maxAdvice` per turn, off by default               |
| Cascade                | `common-switch` / `common-if`, Review gate, loop handle                                                        | A pattern: cheap attempt → check → escalate on fail; agreement ratio from the vote node as a trigger                                                                                                          |
| Cost visibility        | None                                                                                                           | Usage accounting (above), cost per node in the feed and per run in the run summary                                                                                                                            |
| Budget                 | None                                                                                                           | A per-run budget that stops new escalations and spawns when spent, with a tool error, not a silent drop                                                                                                       |
| Cache-friendly prompts | System prompt assembled per node; the tool inventory is appended to it, and live tools are re-read every round | Check that the assembly order is stable and nothing volatile sits early. A tool hot-swap, a changed tool list or a `handover` (which rebuilds the system prompt) resets the cache; count it in the usage fold |
| Batch                  | None                                                                                                           | Out of scope for this epic; a provider-level feature                                                                                                                                                          |

The `advise` tool follows ADR-046: the loop owns the history, so only the loop
can share it. It is the cheapest single change that delivers outcome 2.

**Pattern to ship:** `Pattern - Advisor`: a cheap executor with `advise` set to
a big model; and `Pattern - Cascade`: cheap attempt, test gate, big model only
on failure.

**Acceptance:** on a task set where the big-model agent + Sub-Agent baseline
passes, the pattern keeps the pass rate within a stated margin of it and lowers
cost per solved task below it,
measured by usage accounting, with the share of escalated tasks reported.

## Source notes: what each source says, and the decision it drives

Checked 2026-10-31 against the primary page (abstract, post or docs) unless the
row says otherwise. Paraphrased; "where" names the part of the source to
re-read.

| Source (where)                                                                                                                           | What it says                                                                                                                                                                                                                                                                                        | Decision it drives                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| [More Agents Is All You Need](https://arxiv.org/abs/2402.05120) (abstract; ensemble sizes from the paper body via search excerpt)        | Plain sampling and voting makes performance grow with the number of agents; the gain grows with task difficulty; it stacks with other methods. In the body, ensembles of 15-20 let Llama2-70B and GPT-3.5 reach their stronger counterparts.                                                        | Vote is the first mechanism for outcome 1; fan-out N is a parameter worth exposing; expect most gain on hard tasks.                          |
| [Large Language Monkeys](https://arxiv.org/abs/2407.21787) (abstract; 8B-beats-GPT-4o from the project page via search)                  | Coverage (at least one sample right) grows roughly log-linearly with samples over four orders of magnitude; SWE-bench Lite 15.9% → 56% at 250 samples with tests as verifier. **Without** an automatic verifier, majority vote and reward models stop improving after a few hundred samples.        | Prefer verify over vote whenever a check exists (tests, typecheck, schema). Cap N for vote-only patterns; large N only pays with a verifier. |
| [Mixture-of-Agents](https://together.ai/blog/together-moa) (blog tables)                                                                 | Six open proposers, three layers: 65.1% vs GPT-4o 57.5% on AlpacaEval 2.0; a two-layer Lite variant 59.3%. Higher quality costs a slower time to first token. Self-reported, 2024.                                                                                                                  | Aggregation suits open-ended text; it is a batch-style pattern, not an interactive one.                                                      |
| [Rethinking MoA (Self-MoA)](https://arxiv.org/abs/2502.00674) (abstract)                                                                 | Aggregating samples of the single best model beats mixing models (+6.6% AlpacaEval 2.0, +3.8% average on MMLU, CRUX, MATH); mixing lowers average proposer quality. A sequential variant aggregates many outputs over rounds as well as all at once.                                                | Fan-out runs one template N times, not N different models. Sequential aggregation lets N grow without one huge aggregator prompt.            |
| [Debate or Vote](https://neurips.cc/virtual/2025/poster/116557) (abstract)                                                               | On seven benchmarks, "Majority Voting alone accounts for most of the performance gains" of debate. Modelled as a process, debate alone does not raise expected correctness; only updates biased toward correcting errors help.                                                                      | No debate pattern for outcome 1. If peers ever critique each other (option A), the critique must be anchored to a check, not to agreement.   |
| [Anthropic, the advisor strategy](https://claude.com/blog/the-advisor-strategy) (results section)                                        | Sonnet + Opus advisor: +2.7 points on SWE-bench Multilingual, 11.9% lower cost per task. Haiku + Opus advisor on BrowseComp: 41.2% vs 19.7% alone, 85% cheaper than Sonnet alone but below it. Advisor returns a 400-700 token plan, never calls tools, capped by `max_uses`.                       | Build `advise` as a loop control tool that shares the history; cap calls per turn; report advisor tokens separately.                         |
| [RouteLLM](https://lmsys.org/blog/2024-07-01-routellm/) (results)                                                                        | At about 95% of GPT-4 quality: over 85% cheaper on MT Bench (14% of calls to GPT-4), 45% on MMLU, 35% on GSM8K. A router trained only on chat-arena data was near random on MMLU until given about 1,500 in-domain labelled samples. Cost counted as share of strong-model calls.                   | Up-front routing needs in-domain data; Langflower has none per project. Prefer cascade on a check over a learned router.                     |
| [FrugalGPT](https://arxiv.org/abs/2305.05176) (abstract)                                                                                 | A cascade can match the best single model with up to 98% lower cost, or gain 4% accuracy at equal cost. Upper bound; datasets not named in the abstract.                                                                                                                                            | Cascade is the pattern; treat 98% as a ceiling, not a target.                                                                                |
| [Anthropic, prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) (pricing, invalidation)                | Prefix order is tools → system → messages. Reads cost 0.1x base input (0.05x on Opus 5.5 and Sonnet 5.5, 0.025x on Fable 5.1); writes 1.25x (5 min) or 2x (1 h). Changing tool definitions invalidates every level. Minimum 512 tokens on current models; default TTL 5 minutes; stacks with Batch. | Parallel workers from one template should start within minutes of each other and keep tools identical. See the cache row below.              |
| [NVIDIA, small models for agentic AI](https://developer.nvidia.com/blog/how-small-language-models-are-key-to-scalable-agentic-ai) (blog) | Small models suit repetitive, narrow calls (parsing, JSON for tool calls, summaries); keep large models for open-ended, cross-domain, hard-to-decompose steps. Serving a small model is 10-30x cheaper than a 405B one. Path: log calls, cluster tasks, fine-tune specialists.                      | Usage accounting should log calls per node so authors can see which nodes can move to a smaller model.                                       |

The planner/executor replanning trap is from framework write-ups (LangChain
tutorial notes), not a benchmark.

## How the outcomes change the options

- Neither outcome needs a mailbox. Outcome 1 is fan-out plus selection,
  outcome 2 is tiering plus escalation. Both are **code-driven**, and the
  research says that is where multi-agent gains are reliable.
- Option A (pool + mailbox) is for peers that must talk while running. Its
  case is collaboration, not price or small-model quality. Keep it, after the
  outcome work.
- Option B (spawn from a template) matters for outcome 1 when N is decided at
  run time. A fan-out node with `n` covers the static case first.
