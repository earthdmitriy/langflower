---
kind: bug
owner: docs
covers:
    - 'eslint.config.mjs'
    - 'build/lint.mjs'
    - 'build/verify.mjs'
    - 'tests/unit/lint-coverage/**'
status: current
date: 2026-12-05
flaw: unguarded-tooling-config
package: docs
fixed: yes
---

# BUG-2026-12-05 — ESLint skipped most packages

| Field               | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Date**            | 2026-12-05                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **Area**            | tooling                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **Symptom**         | `npm run lint` never checked `runtime`, `node-sdk`, `tools`, `common-nodes`, `websocket-bridge`, `eval`, `compiler` or `langflower-mcp`. Linting a file there printed "File ignored because no matching configuration". The run still reported about 2,300 findings, nearly all in build output (`.local-install/`, `ui-dist/`, `.tools/`, `.langflower/.cache/`), so the noise hid the gap.                                                                                             |
| **Repro**           | At commit `027a78d`: `npx eslint packages/runtime/src/runtime-editor.ts` reports the file as ignored; `npx eslint .` lists bundles under `ui-dist/` and `.local-install/`.                                                                                                                                                                                                                                                                                                               |
| **Root cause**      | `eslint.config.mjs` named the typed-lint packages in a hand-written list (`shared`, `server`, `cli`) from the initial commit. Packages added later were never added. Its `ignores` did not follow `.gitignore`, so generated output was linted. Test files were excluded from every package `tsconfig.json`, so typed linting could not parse them either. Nothing ran lint: it is not part of `verify`, `npm run test`, CI, or the agent hard gate, so no one saw the gap or the noise. |
| **Fix**             | `eslint.config.mjs` now matches `packages/*/**/*.ts` (UI keeps its own block), lints `*.test.ts`, `*.test-d.ts` and `test/samples/**` without type information, and ignores the generated folders from `.gitignore`. The findings that surfaced (about 560) were fixed; `npm run lint` passes with 0 findings.                                                                                                                                                                           |
| **Design flaw**     | Tooling coverage was an opt-in list with no check that it matched the workspace, and the tool itself sat outside every gate. A config that silently covers less than the repo looks the same as a clean repo.                                                                                                                                                                                                                                                                            |
| **Regression test** | `tests/unit/lint-coverage/eslint-coverage.test.ts`; lint also runs in full `verify`.                                                                                                                                                                                                                                                                                                                                                                                                     |

## Prevention

1. **Coverage test.**
   [`eslint-coverage.test.ts`](../../tests/unit/lint-coverage/eslint-coverage.test.ts)
   reads the workspaces from `packages/` on disk and asks ESLint
   (`calculateConfigForFile`) for a source file and a test file in each. It
   fails when one is ignored, when source lacks the typed rules, or when
   generated output stops being ignored. Put back the old three-package list
   and it fails for the eight skipped packages.
2. **Lint in the gate.** Full `verify` runs `build/lint.mjs` after the build,
   and the agent hard gate in `AGENTS.md` lists `npm run lint` with 0
   findings, since `npm run test` alone does not lint.
