# Langflower — Agent Instructions

**Critical: use English.** All agent replies, code, comments, commit messages,
docs, and UI copy for this project must be in English.

Local coding agent on a visual workflow graph: CLI + server + Angular UI
(ngDiagram), node registry, workflow CRUD, and reactive WebSocket execution.
Start at [docs/README.md](docs/README.md).

## Canonical docs

Start at [docs/README.md](docs/README.md). It routes to layer indexes and
the generated [DOC_MAP](docs/architecture/DOC_MAP.md). Read these first:

| Doc                                                                   | Use for                                              |
| --------------------------------------------------------------------- | ---------------------------------------------------- |
| [PRINCIPLES](docs/architecture/PRINCIPLES.md)                         | Functional-reactive flow, adapted slices, boundaries |
| [NAVIGATION](docs/architecture/NAVIGATION.md)                         | Where code belongs                                   |
| [EXECUTION_ARCHITECTURE](docs/architecture/EXECUTION_ARCHITECTURE.md) | Runtime/bridge execution flow                        |
| [SESSIONS](docs/reference/SESSIONS.md)                                | Workflow sessions: head, points, node-state hook     |
| [Writing docs](docs/guides/writing-docs.md)                           | Placement, frontmatter, and freshness                |

### Search the docs with `langflower-kb` first

The `langflower-kb` MCP (`kb_search`, `kb_ingest`) is a hybrid
vector + keyword index over the project's markdown. It is the same index the
in-product `kb-*` workflows use. **Reach for `kb_search` before Grep or
opening doc files** whenever you are looking for a decision, a contract, how
something behaves, or where a concept is specified — especially when you do not
know the doc's exact wording (for example "detach" vs "checkpoint" vs "pause").

**Load the tools first.** In Claude Code `kb_search` and `kb_ingest` are
usually deferred tools with no schema until loaded. Call `ToolSearch` with
`select:mcp__langflower-kb__kb_search,mcp__langflower-kb__kb_ingest` before the
first doc lookup.

**Triggers.** Call `kb_search` before any of these, not after:

- spawning an Explore, Plan or general-purpose agent for repo or docs research;
- running Grep or Glob over `docs/`;
- opening more than one doc to find where something is specified;
- planning a feature or an epic.

**Delegating research.** Subagents do not inherit this file, so a subagent
only knows about the KB if its prompt says so. When a subagent will look up
decisions, contracts or behaviour, either use the project agent
[`kb-researcher`](.claude/agents/kb-researcher.md), or paste this into its
prompt:

> Use the `langflower-kb` MCP first. Load it with `ToolSearch`
> (`select:mcp__langflower-kb__kb_search`), then call `kb_search` with
> natural-language queries before any Grep or Read on `docs/`. Prefer hits
> outside `docs/_archive/` and `docs/_work/`. Report the `path — heading` of
> each hit you rely on.

Example query: "what happens to a Sub-Agent when its parent agent is paused".

- Use natural-language queries; hits return `path — heading` plus the full
  section. Open the canonical doc before acting on a hit, and prefer it over
  anything under `docs/_archive/` or `docs/_work/`.
- Use Grep only for exact strings: symbols (use ts-scan), error messages,
  config keys.
- The index is a snapshot. After you add or change docs, or if hits look stale,
  run `kb_ingest` (wipes and rebuilds; takes minutes).
- Needs LM Studio running with `text-embedding-bge-m3`; if the tool errors,
  say so and fall back to [docs/README.md](docs/README.md) routing. Setup:
  [LANGFLOWER_MCP § Knowledge-base MCP](docs/reference/LANGFLOWER_MCP.md#knowledge-base-mcp-langflower-kb).

Feature docs describe **what** ships; technical docs and ADRs describe **how**.
Do not plan against historical Stage labels.

Add every user-visible change to **Upcoming** in the
[changelog](docs/assets/public/changelog.md), without a version number.

When you change **product facts** (use-case Status / Missing parts,
bootstrap or skeleton seed contract, Stop / Pause / checkpoint / detach,
Sub-Agent mechanics, custom-node language or sandbox claims, and similar),
update not only `docs/**` but also the onboarding helper KB:

- [`packages/server/skeleton/skills/langflower-helper/`](packages/server/skeleton/skills/langflower-helper/)
  — `SKILL.md` plus companion `layout.md` / `architecture.md` (skeleton SoT)
- Sync dogfood when needed:
  `demo-project/.langflower/skills/langflower-helper/` (same files)

That skill folder is a **compact factual KB for the in-product helper agent**,
not a copy of ADRs — keep Can / Cannot aligned with use-cases.

## Package guidance

Read the nested instructions before changing a package:

| Package                        | Instructions                                                               |
| ------------------------------ | -------------------------------------------------------------------------- |
| `@langflower/shared`           | [packages/shared/AGENTS.md](packages/shared/AGENTS.md)                     |
| `@langflower/node-sdk`         | [packages/node-sdk/AGENTS.md](packages/node-sdk/AGENTS.md)                 |
| `@langflower/runtime`          | [packages/runtime/AGENTS.md](packages/runtime/AGENTS.md)                   |
| `@langflower/tools`            | [packages/tools/AGENTS.md](packages/tools/AGENTS.md)                       |
| `@langflower/common-nodes`     | [packages/common-nodes/AGENTS.md](packages/common-nodes/AGENTS.md)         |
| `@langflower/websocket-bridge` | [packages/websocket-bridge/AGENTS.md](packages/websocket-bridge/AGENTS.md) |
| `@langflower/server`           | [packages/server/AGENTS.md](packages/server/AGENTS.md)                     |
| `@langflower/ui`               | [packages/ui/AGENTS.md](packages/ui/AGENTS.md)                             |
| `@langflower/eval`             | [packages/eval/AGENTS.md](packages/eval/AGENTS.md)                         |
| `@langflower/compiler`         | [packages/compiler/AGENTS.md](packages/compiler/AGENTS.md)                 |
| `@langflower/mcp`              | [packages/langflower-mcp/AGENTS.md](packages/langflower-mcp/AGENTS.md)     |
| CLI                            | [packages/cli/AGENTS.md](packages/cli/AGENTS.md)                           |
| Desktop launcher (Rust crate)  | [launcher/AGENTS.md](launcher/AGENTS.md)                                   |

The package DAG and pragmatic Package / Slice / Unit / Kernel model are
canonical in
[PRINCIPLES § Feature-sliced structure](docs/architecture/PRINCIPLES.md#feature-sliced-structure).

## Core rules

- Build state as facts/intents → tagged actions → merge/combine → one pure
  `scan` fold per concern → selector/projection → named edge effect.
- Make reset and hydration policy explicit. Never hide state reduction in
  `subscribe`, `tap`, or Angular `effect`.
- `withLatestFrom` requires explicit human approval; prefer `combineLatest` or
  redesign. See [REACTIVITY](docs/architecture/REACTIVITY.md).
- Keep feature slices self-contained. UI services may own cross-feature folds;
  feature components own local UX. Keep ngDiagram mutation at the diagram
  boundary.
- `@langflower/server` stays thin: transport, composition, secrets. Project
  runtime I/O belongs in `@langflower/tools`; provider/node implementations
  belong in common-nodes.
- No glue or mirrored domain types. Fix boundary mismatches at the source; an
  unavoidable adapter needs an ADR with exit criteria.
- Persisted product and WS protocol types live in `@langflower/shared`;
  runtime contracts stay in `@langflower/runtime`, and node-author contracts
  stay in `@langflower/node-sdk`. Reuse the owner type.
- TypeScript is strict: no `any`; prefer guards/generics over casts.
- Expected failures are Results (`{ ok: true|false }`), not throws — see
  [PRINCIPLES § Functional error handling](docs/architecture/PRINCIPLES.md#functional-error-handling).
- Use `type`, arrow functions, immutable updates, and concrete module imports.
  `index.ts` barrels are forbidden.
- Keep single-use helpers local above their consumer. Extract only for two real
  consumers with shared semantics; no speculative abstractions.
- Prepare data with array transforms, then perform imperative mutation. Multi-step
  flows use one composer that lists sibling steps in order.
- Delete replaced/dead code in the same change. Before completing a feature:
  `dead-code` → delete findings → `check-exports` → `verify`.
- UX evaluation: the product is complex. Weigh every decision against UX.
  The solution should be as simple as possible and transparent to the user.

Full rationale and edge allow-list:
[PRINCIPLES](docs/architecture/PRINCIPLES.md).

## Reactive execution summary

- Nodes use `defineReactiveNode`; `bind` builds typed
  `StatefulObservable` input/output ports.
- `RuntimeFacade.editor` owns the executable graph.
- `RuntimeFacade.runner` owns start, partial start, resume, interrupt, demand
  wiring, status, and telemetry.
- The internal bridge is intent/fact based: clients emit
  `runner.*.requested`; server/runtime emit authoritative `runner.*` facts and
  snapshots for UI folds.
- There is no separate batch engine and no `ReactivePortBus`. Do not reintroduce
  execution-mode adapters.

See [ADR-004](./docs/adr/004-functional-reactive-style-with-rxjs.md),
[ADR-012](./docs/adr/012-internal-websocket-bus-rest-for-bulk-escape-hatches.md),
and [EXECUTION_ARCHITECTURE](docs/architecture/EXECUTION_ARCHITECTURE.md).

## Found bugs

After reproducing and fixing (or deferring) a non-trivial bug, add a new
file under [docs/bugs/](docs/bugs/) using the bug template in
[writing-docs](docs/guides/writing-docs.md). Do not append to
`FOUND_BUGS.md`. Canvas-only incidents may also belong in
[DIAGRAM_CANVAS](packages/ui/docs/DIAGRAM_CANVAS.md).

## Build and verify

Use `.cursor/skills/langflower-build/SKILL.md`.

```bash
npm run format
npm run typecheck
npm run test
node build/tools/agent-run.mjs typecheck
node build/tools/agent-run.mjs verify
node build/tools/agent-run.mjs verify --quick
node build/tools/agent-run.mjs dead-code
node build/tools/agent-run.mjs check-exports
```

**Hard gate — do not skip.** Work is **not finished** until **all** pass:

- `npm run format` (changed files; `npm run format --all` formats the whole tree)
- `npm run typecheck` or `node build/tools/agent-run.mjs typecheck` (all
  packages)
- `npm run lint` with 0 findings (full `verify` runs it; `npm run test` does
  not)
- `npm run test` or full `verify`: **all three** Vitest projects, run one
  after another — `unit`, then `docs-boundaries`, then `integration`. Run test
  commands one at a time: never concurrently, never in the background beside
  a build or another test run.

`npm run test` and full `verify` run `tests/unit/docs-boundaries` as its own
sequential project (`node build/test.mjs --docs-boundaries`; it has a longer
timeout because it scans the repo and spawns git). It is part of the gate:
`--unit` alone does not run it. A `DOC REMINDER` must be resolved: update the named doc or follow the
reminder. Do not silence it by weakening a rule, narrowing `covers`,
skipping the test, or deleting a doc.

`verify` / `npm run test` do **not** run `tsc`. Agents must not:

- Treat `verify --quick` / unit-only as enough to close a feature, or skip
  the `docs-boundaries` project (`npm run test` runs it; so does full `verify`)
- Treat green `verify` / `npm run test` as a typecheck
- Put `verify --quick`, focused vitest, or tests without typecheck as the sole
  **Verify / DoD** step in a plan — intermediate only; close-out must be full
  typecheck **and** `npm run test` or full `verify`, after `npm run format`
  (see `.cursor/rules/plan-verify-dod.mdc`)
- Skip, disable, `.skip`, or narrow the suite to hide failures
- Declare done while typecheck or any test file or case still fails
- Blame flakes and stop without reproducing and fixing (or asking the user)

Execution, WebSocket, bootstrap, agent, or HITL changes require integration
coverage; see [TESTING](docs/guides/TESTING.md). Prefer `npm run format`,
`npm run typecheck`, and `npm run test` or full `verify` before finishing.

`langflower start` and `npm run dev` are long-running on port 4010. Prefer
one-shot verification. If a manual server was needed, stop it before finishing
unless the user explicitly asked to leave it running.

## Live instance and TypeScript inspection

- With a running server, the Langflower MCP can drive `workflow.*` / `runner.*`;
  call `ensure_connected` first. See
  [LANGFLOWER_MCP](docs/reference/LANGFLOWER_MCP.md).
- Prefer the **ts-scan** MCP for local TypeScript definitions, references,
  callers, signatures, and file diagnostics — especially `resolve_symbol`
  instead of grepping symbol names. Full rules:
  [`.cursor/rules/ts-scan-code-intelligence.mdc`](.cursor/rules/ts-scan-code-intelligence.mdc).
  If ts-scan is disabled or unavailable, ask the user to re-enable it; do not
  silently fall back to Grep for symbol lookup. Use full build gates
  (`npm run format`, `npm run typecheck`, and `npm run test` / `verify`) for
  project-wide proof. `npm run format` covers changed files only.

## When stuck — ask

Do not guess through ambiguous product behaviour, breaking boundary choices,
or uncertain ngDiagram behaviour. Ask the user with concrete options when docs
and code disagree, several valid fixes exist, or a reported bug cannot be
reproduced.
