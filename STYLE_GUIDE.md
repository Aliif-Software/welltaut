# Style Guide

This guide outlines the TypeScript conventions used across the WellTaut monorepo.
Formatting rules are configured in `.oxfmtrc.json` and documented in
`FORMATTING.md`.

## Core Principles

- Keep behavior changes separate from readability refactors when possible.
- Prefer small, named helpers over long methods with nested control flow.
- Aim for fewer than 600 lines per file and keep each file at or below 800.
  Follow the 120-character wrapping target in `FORMATTING.md`.
- Use early returns for invalid states, completed parsing/evaluation paths, and
  simple guard clauses.
- Keep public APIs stable during internal refactors unless the change is
  intentional and covered by tests.
- Make errors specific enough for callers and tests to understand the failing
  input.

## Branching And Lookup Tables

- Prefer lookup tables, maps, sets, or dispatch objects when behavior is selected
  by a known token, enum, node type, or command name.
- Keep `switch` or long `if/else` chains only when each branch has materially
  different control flow that would be less clear behind indirection.
- Order token tables from most specific to least specific when tokens overlap,
  for example `>=` before `>`.
- Type lookup tables with the narrowest practical key/value types so missing
  entries are visible during review.

## Parser And Evaluator Code

- Keep grammar precedence encoded in one place per precedence level.
- Use shared helpers for repeated AST construction.
- Extend parser keyword literals, string escapes, and operator precedence tables
  through `ParserOptions` before changing parser internals.
- Preserve parse error messages unless a test or feature intentionally changes
  them.
- Avoid mutating AST nodes after creation; build the next node from the previous
  node instead.
- Keep unsupported language features explicit with clear error messages.

## TypeScript

- Prefer `type` imports for compile-time-only symbols.
- Avoid `any`; use existing domain types, discriminated unions, or narrow helper
  types.
- Prefer `const` data tables for fixed behavior.
- Keep comments short and reserved for grammar, invariants, or non-obvious
  tradeoffs.

## Tests And Checks

- Run focused tests for the package you changed before broader checks.
- Add or update tests when behavior changes, error messages change, or a refactor
  touches shared contracts.
- Use `pnpm --filter @welltaut/core run typecheck`, `lint`, and `format:check` for
  core package changes.
