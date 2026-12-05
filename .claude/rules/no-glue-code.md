# No overengineering, no glue code

Glue code bloats the codebase: every adapter, wrapper or parallel path is one
more thing to keep in sync, and the copies drift apart. Write the smallest
code that does the job, and keep one path per behaviour.

## No overengineering

- Build what the task needs now. No speculative options, hooks, generic
  layers or "for later" parameters.
- No new abstraction for a single consumer. Extract only when two real
  consumers share the same semantics (see [AGENTS.md](../../AGENTS.md)).
- Prefer changing existing code over adding a new module beside it.

## Check for duplicate code paths

Before adding or changing behaviour, look for code that already does the same
or nearly the same thing: the same lookup, the same wiring, the same
validation, the same state change. Use ts-scan (`find_references`,
`find_callers`) and read the neighbours of the code you touch. Also check
your own diff: a new function that mirrors an existing one is a duplicate
path too.

## When you find two paths

- **Do not write an adapter** that converts one path's input or output into
  the other's, and do not add a wrapper that forwards to both.
- **Merge them into one superset path.** Generalize the logic so each old
  path is a special case of the new one (a parameter, a one-item batch, an
  optional step), move every caller onto it, and delete the old paths in the
  same change.
- If the two paths really differ in meaning, keep both, but say why in the
  change, and do not share code between them through glue.
- If merging needs a boundary or product decision, stop and ask the user
  with concrete options. An unavoidable adapter needs an ADR with exit
  criteria (see [PRINCIPLES](../../docs/architecture/PRINCIPLES.md)).

## Example

`RuntimeEditor` had `addNode`, `addEdge`, `removeNode` and a separate live
edit path. The fix was not an adapter between them: every mutation became a
one-step case of one graph transaction (`RuntimeEditor.apply`), and the
duplicate code was deleted.
