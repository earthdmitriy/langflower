---
kind: guide
owner: common-nodes
covers:
    - 'packages/common-nodes/src/**'
status: current
---

# Common nodes

Built-in workflow nodes for Langflower. **Runtime registry:**
[`catalog.ts`](./catalog.ts) — only types listed there appear in the palette.

| Folder                                     | Purpose                                                                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| [`ai/`](./ai/)                             | LLM / Fake LLM agents (openai-llm, review, critique, sub-agent…)                                                          |
| [`tools/`](./tools/)                       | Runtime tool inventory helpers (duplicate tool names get an index suffix)                                                 |
| [`mcp/`](./mcp/)                           | MCP resolve + MCP Server node                                                                                             |
| [`hitl/`](./hitl/)                         | Review Gate, Chat Loop, Chat Input                                                                                        |
| [`output/`](./output/)                     | Preview, Finish, Tool inspect                                                                                             |
| [`primitives/`](./primitives/)             | String, String (multiline), Number, Boolean                                                                               |
| [`flow/`](./flow/)                         | Router, Merge, Delay, Checkpoint, Loop, Repeat, Loop handle (call/return boundary, [NODE.md](./flow/loop-handle/NODE.md)) |
| [`text/`](./text/)                         | Concat, Split (paced), Read/Write/Append File                                                                             |
| [`cli/`](./cli/)                           | CLI, CLI Gate (shell command; shared runner in `command-events.ts`)                                                       |
| [`logic/`](./logic/)                       | Compare, Assert, If, Gate, Switch (Router/Merge live in `flow/`)                                                          |
| [`memory/`](./memory/)                     | Memory tools pack only                                                                                                    |
| [`embeddings/`](./embeddings/)             | Embed provider + embed text                                                                                               |
| [`langflower-tools/`](./langflower-tools/) | Langflower Tools bus node                                                                                                 |
| [`run-host/`](./run-host/)                 | Run-scoped host bag (not a catalog node)                                                                                  |
| [`crawl/`](./crawl/)                       | Fetch URL, Extract Links, Save Page, Crawl, Crawl tools                                                                   |

Product catalog / target specs:
[`docs/product/features/node-library.md`](../../../docs/product/features/node-library.md).
Implementation status: [`docs/product/STATUS.md`](../../../docs/product/STATUS.md).
Use-case readiness: [`docs/product/use-cases/`](../../../docs/product/use-cases/README.md) +
`docs/_archive/DONE/EPICS/README.md`.
