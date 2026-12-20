# Changelog

Notable changes to WellTaut, with upgrade notes for breaking changes.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Advanced engine wrappers can forward the optional `IWtEngine.getCompileRevision()`
  counter so detached history can detect same-version recompiles.

### Changed

- `@welltaut/json-schema` now uses the same caret range for `@welltaut/core`
  as the React and Angular adapters so they can share compatible Core updates.
- After recompilation, `EngineHistory.migrate()` now raises `HISTORY_SCHEMA_VERSION_MISMATCH`
  if any transformed undo or redo checkpoint has the wrong version. Set `schemaVersion`
  to the compiled version on every checkpoint and retry before the next recorded edit.

### Fixed

- Reconnecting during undo or redo preserves the remaining history after a transform.
  Edits queued during replay through a public engine wrapper keep their own undo steps.
- Rollback now updates all validation counters and discards staged drafts, async
  registrations and requests before notifying listeners. Nested rollback also
  cleans up validation instances created inside the failed batch.
- State exports during a batch or preview now keep committed values, rows, order
  and container presence together. History captures inside a batch no longer
  restore aborted rows or make undo fail after an aborted removal.
- Reconnecting history after a same-schema transform preserves redo when the form
  has stayed unchanged. Destroying an engine clears the available undo and redo
  actions in subscribed history snapshots.
- A subscriber that catches a command snapshot error can still use the remaining
  reentrant dispatch capacity.
- History now detects recompilation in the migration callback through public engine
  wrappers even when the schema version stays the same. A failed migration keeps the
  original undo and redo checkpoints available for retry across resubscription.
- Mutating arrays returned by a history transform no longer changes saved checkpoints.
  Adding or removing rows in a transform now preserves undo for metadata-only edits.

## Releases

- [0.3.0-alpha.2](docs/changelog/0.3.0-alpha.2.md) (2026-12-19). Headless Angular `<wt-collection>`, bounded evaluation `causePaths`, linear nested savepoints, committed-only `lookupAdapterField`, owner-scoped validation-to-focus contract in React and Angular, and demo/playground migrations.
- [0.3.0-alpha.1](docs/changelog/0.3.0-alpha.1.md) (2026-12-18). Transactional row ordering, V2 snapshots, structured data, bounded `MATCH`, scoped and staged validation, `@welltaut/json-schema`, unified adapter snapshots and field-specific metadata notifications.
- [0.2.0](docs/changelog/0.2.0.md) (2026-12-17). Exact Decimal strings, scenario previews, faster collection updates and a guide to upgrading from 0.1.
- [0.2.0-rc.2](docs/changelog/0.2.0-rc.2.md) (2026-12-17). Faster Decimal collection updates, nested imports, and high-index removal.
- [0.2.0-rc.1](docs/changelog/0.2.0-rc.1.md) (2026-12-17). Node 22 support, read-only scenario projections, queued command snapshots and faster nested collection edits.
- [0.2.0-beta.4](docs/changelog/0.2.0-beta.4.md) (2026-12-16). Faster bulk edits, appends and imports, queued dispatch error reporting, and adapter initialization fixes.
- [0.2.0-beta.3](docs/changelog/0.2.0-beta.3.md) (2026-12-16). Synchronous batches, immutable change sets, stricter schema checks and adapter fixes.
- [0.2.0-beta.2](docs/changelog/0.2.0-beta.2.md) (2026-12-15). History recovery, sparse row validation, Decimal migration, and MATCH hardening.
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
