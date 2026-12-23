# ADR-0059: Checks of the whole repository live in `scripts/`

## Status

**Accepted** (2026-12-06, the maintainer's decision, as recommended in the documentation review of PR #112).

## Context

Two tests checked the documentation of the whole repository but lived in `packages/commands/test/`: `docs-links.test.ts` (every relative link and
`#anchor` resolves; documentation paths named in source comments exist) and `guides-sync.test.ts` (every tagged code block in the guides, the DCB guide
and the README equals its source region). Neither imports `@crablet/commands`. So the commands package had a second reason to change, the documentation,
which breaks single responsibility (CLAUDE.md, SOLID).

`scripts/` already held the checks that belong to the repository and to no package: the Mermaid diagrams, the public API boundary, the type escapes, the
type-check coverage, the Effect casts, and, from the same review, `docs-index.test.ts` (every page is on the documentation map). It is under the root
`tsconfig.json` and in `test:unit`.

## Decision

A test that checks the repository as a whole (its documentation, its configuration, a rule every workspace follows) lives in `scripts/`. A package's
`test/` folder tests that package. `docs-links.test.ts` and `guides-sync.test.ts` moved to `scripts/` unchanged, except their path to the repository root.

The tutorial's sync test, `examples/course-enrolment-app/test/tutorial-sync.test.ts`, stays where it is: it checks one example's tutorial against that
example's code.

## Consequences

- The commands package changes only for commands.
- A new repository-wide check has one obvious home, next to the others.
- Running one package's tests no longer runs the documentation checks; `bun run test:unit` still runs them all.
