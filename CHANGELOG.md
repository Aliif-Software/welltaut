# Changelog

Notable changes to WellTaut, with upgrade notes for breaking changes.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- `migrate(policy, recompile?)` preserves history through a schema upgrade in Core, Angular
  and React. Reconnecting manual history and transforming rows keep redo available. Diverged
  live state clears redo, failed transforms refresh history snapshots and signals, and Angular
  rejects uncompiled engines with `ErrorCode.EngineNotCompiled` before rebinding.
- After a failed transform, no-op writes keep the previous stacks available for retry. Undo
  restores the recompiled state after the first new edit.
- Sparse scalar patches inherit precision, validation rules and defaults. They materialize
  missing siblings and ancestors so calculations include the patched row immediately.
- Rollback discards staged validation results. Validators follow precision changes through
  unchanged calculations, indexed arrays, missing rows and removed patched rows. Changed results
  reach adapters before status listeners run.
- `MATCH` rejects overlapping and excessive variable repetitions across bounded ranges, nullable
  groups, alternatives, optional separators and lookarounds. Standard arithmetic normalizes
  negative zero.
- Nested container patches preserve their templates. Wildcard order handles padded indices.
  Legacy Decimal migration drops paths with invalid row tokens from values, errors and nested
  row keys before import. Undefined metadata no longer creates checkpoints.
- Angular checkbox indicators follow `requiredTrue`. React clears blur state immediately when a
  draft resets or a field changes path. The linter recognizes padded built-in validator names.
- Undo and redo restore added fields and patched calculations, validations, visibility, precision
  and defaults. Imported and restored diagnostics keep the saved innermost row key.
- Replacing a row within a batch clears the old row's inputs, visibility errors and async checks.
  Wildcard results and the first failing row follow numeric indices across replacement and undo.
  Standalone indexed fields round-trip without acquiring a row key.
- Empty collection aggregates inherit Decimal precision through calculated columns and react
  to precision changes in parents, root fields and other collections before the first row is added.
  Removing a failing rule clears its error and restores the declared default when present.
- Decimal parsing accepts zero-padded inputs within the normalized digit limits and distinguishes
  invalid syntax from overflow. Legacy migration skips fields omitted from nested target schemas.
- Replacing a validator updates Angular forms immediately. Equivalent validator results leave
  validation status unchanged. React preserves status identity for equal inline path arrays.
- Angular keeps cleared inputs empty after import and updates editable controls and validation
  after metadata changes. Both adapters refresh required fields and clear stale async errors
  when a check is cancelled or retried.
- Scoped validation status updates when history restores a field without a value. Rolling back
  a nested edit preserves pending validation notifications from the outer batch.
- Destroying an engine during notification stops further delivery and queued dispatches. Angular
  rejects extension registration after its service is destroyed.

### Upgrade notes

- Use bare sibling names for the current row and `$parent` for the nearest ancestor.
  `$parent2` and higher identify more distant ancestors. `$parent0` and `$parent1` are rejected.
- For 0.1 snapshots, declare Decimal inputs with string defaults and run
  `migrateLegacyDecimalState()` against the target schema before import. Decimal values use
  canonical strings. Use `null` for an empty input. See the [migration example](API.md#enginehistory--migrations).
- State exports remain at version 1. Compile dynamic declarations before importing into a fresh
  engine. History migration uses the new compiled schema.
- Review `MATCH` patterns with adjacent variable repeats, including bounded ranges such as
  `{1,100}` and repeats separated only by grouping parentheses or found in alternative branches.
  Rejected patterns and branches with more than three variable repetitions produce
  `EVAL_INVALID_ARGUMENT`.

## Releases

- [0.2.0-beta.1](docs/changelog/0.2.0-beta.1.md) (2026-12-11). Snapshot migration, undo and redo, indexed rules, and React form restoration.
- [0.2.0-alpha.3](docs/changelog/0.2.0-alpha.3.md) (2026-12-09). Submit correctness, compact history, and resumable releases.
- [0.2.0-alpha.2](docs/changelog/0.2.0-alpha.2.md) (2026-12-07). Numeric draft API and text-backed editors.
- [0.2.0-alpha.1](docs/changelog/0.2.0-alpha.1.md) (2026-12-07). Exact decimal strings and snapshot migration.
- [0.1.0](docs/changelog/0.1.0.md) (2026-12-06). First stable release.
- [0.1.0-rc.8](docs/changelog/0.1.0-rc.8.md) (2026-12-05)
- [0.1.0-rc.7](docs/changelog/0.1.0-rc.7.md) (2026-12-05). Package rename from `@aliifsoftware/eav-*` to WellTaut.
- [0.1.0-rc.6](docs/changelog/0.1.0-rc.6.md) (2026-12-05)
- [0.1.0-rc.5](docs/changelog/0.1.0-rc.5.md) (2026-12-04)
- [0.1.0-rc.4](docs/changelog/0.1.0-rc.4.md) (2026-12-03)
- [0.1.0-rc.3](docs/changelog/0.1.0-rc.3.md) (2026-12-03)
- [0.1.0-rc.2](docs/changelog/0.1.0-rc.2.md) (2026-12-03)
- [0.1.0-rc.1](docs/changelog/0.1.0-rc.1.md) (2026-12-02)
- [0.1.0-beta.5](docs/changelog/0.1.0-beta.5.md) (2026-12-01)
- [0.1.0-beta.4](docs/changelog/0.1.0-beta.4.md) (2026-12-01)
- [0.1.0-beta.3](docs/changelog/0.1.0-beta.3.md) (2026-11-29)
- [0.1.0-beta.2](docs/changelog/0.1.0-beta.2.md) (2026-11-29)
- [0.1.0-alpha.0](docs/changelog/0.1.0-alpha.0.md) (2026-07-30)
- [0.0.1](docs/changelog/0.0.1.md) (2026-04-12)
