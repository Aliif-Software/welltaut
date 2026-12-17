# Changelog

Notable changes to WellTaut, with upgrade notes for breaking changes.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `WtEngine.withPreview(commands, project)` reads staged totals, unchanged values
  and collection rows before rollback. The read-only view expires when the
  synchronous callback ends. Projections cannot add or remove engine listeners.
  Angular exposes the method on `WtEngineService`.
  React callers use `wt.engine.withPreview()`.
- Node 22 support starts at 22.12.0 for Core, `welltaut` and React, and at
  22.22.3 for Angular. CI tests packed ESM and CommonJS consumers on Node 22.
  The development toolchain still uses Node 24 or 26.

### Documentation

- Added examples for offline row IDs and lazy calculations with hidden inputs.
  Documented the cost of dense updates across many rows.

### Fixed

- Appending or removing a nested row now updates relative references that switch
  between local and root fields. Batches that change many such references avoid
  repeated scans of the full dependency graph and shared aggregate inputs.
- Queued dispatches now copy each command and its nested payload when submitted.
  Reusing or editing a command can no longer change an earlier queued write.
  The engine still validates each command against the schema in effect when it runs.

## Releases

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
