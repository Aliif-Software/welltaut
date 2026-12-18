# Changelog

Notable changes to WellTaut, with upgrade notes for breaking changes.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Committed adapter snapshots

- `@welltaut/core/adapter` and `welltaut/adapter` add `getAdapterSnapshot`,
  `subscribeAdapter`, `AdapterSnapshot` and `AdapterEvent`. One frozen
  snapshot represents committed state, schema, validation and draft changes.
  Previews and aborted transactions leave it intact.
- React's `getEngineSnapshot` and `subscribeEngine` now cover silent schema
  edits on bare engines and catch up after a gap in observation. See
  [M6](./docs/MIGRATION-0.3.md#m6-observe-committed-changes) for value-only consumers.
- React's `useWtCollection` and Angular's `collectionRowKeys` accept
  `'presentation'` for display order. Numeric index order remains the default.
  Angular's `WtEngineService` also exposes `moveItemByKey`. The service
  updates signals before RxJS callbacks and keeps schema-only edits off `changes$`.

### JSON Schema preview

- [`@welltaut/json-schema`](./packages/json-schema/README.md) compiles
  closed Draft 2020-12 records, local definitions, typed leaves and
  collections. Its only runtime dependency is the matching Core version.
- Use `compileJsonSchema(schema)` to obtain frozen Core declarations,
  source annotations and a complete-instance checker. Check before
  import and after evaluation. Required keys test presence. Defaults,
  `readOnly` and email format remain annotations.
- The [keyword matrix](./packages/json-schema/README.md#keyword-matrix)
  defines exact numeric comparisons, Unicode lengths, bounded patterns
  and the `x-welltaut` extension. Unsupported keywords and over-budget
  inputs stop with one diagnostic and a JSON Pointer.

### Staged validation and preview isolation

- Use [`WtValidation.withPreview`](./API.md#staged-validation) to check
  hypothetical edits, rows, metadata and visible drafts. Visible async
  registrations appear in `unverifiedPaths` and block readiness.
- The owner's typed query requires committed state. Use the validation
  view for staged results.
- Breaking change under [M5](./docs/MIGRATION-0.3.md#m5-keep-previews-read-only).
  Persistent writes during a preview now fail with `previewMutation`.
  Move plugin validator registration to setup or a real transaction.

### Scoped validation preview

- Check fields, object prefixes, collections and stable row keys together
  with [`ValidationQuery`](./API.md#scoped-validation-in-the-03-preview).
  Overlapping scopes report each declaration once in presentation order.
- Scoped readiness requires current async evidence. A bulk value edit can
  leave affected validators for their first read. Existing exact-path
  arrays and unscoped summaries retain their behavior.

### Bounded pattern preview

- `MATCH` now shares a bounded pattern language with `checkPattern` and
  `testPattern` in both Core package names. Overlapping repetitions such
  as `a*a+` can match. Lookaround, named groups and lazy quantifiers fail.
- Invalid literals fail compilation or `PatchMetadata` even in dead branches
  and dormant templates. Handle `EvalError.patternProblem` on dynamic
  failures. Lint reports `PATTERN_INVALID` or `PATTERN_LIMIT`.
- Check [the syntax and limits](./API.md#bounded-patterns) and
  [migration M4](./docs/MIGRATION-0.3.md#m4-audit-patterns). Inputs may
  contain up to 16,384 UTF-16 units. Each invocation has a 1,048,576 unit
  work budget and 128 KiB of transient typed array workspace. Bound total
  rule evaluations, rows and requests separately.

### Structured data preview

- Project committed values as frozen domain JSON with `toStructuredData`.
  Use `includeComputed: false` to omit calculated fields. Included errors
  fail the read. Collections follow display order. Shared arrays export as
  independent frozen copies.
- Use `importStructuredData` to replace or patch inputs atomically. Both modes
  replace supplied lists with fresh identities. Decimal inputs require text or
  null. Use V2 snapshots to preserve keys and sparse slots.
- Observe `ChangeSet.presenceChangedPaths` for empty objects and collections.
  Presence-only commits reach history and both adapters. See the
  [migration guide](./docs/MIGRATION-0.3.md#domain-documents).

### Collection ordering preview

- Move stable row keys with `CommandType.MoveItem` or `moveItemByKey`.
  Read immutable `getPresentationRows` snapshots and watch `orderChangedPaths`.
  Existing numeric slots, wildcard order and adapter row helpers keep their meaning.
- Opt in to `$position` and ancestor ranks in calculations, visibility and
  validation. Undo and redo preserve display order and row identity.
- Bulk `PatchMetadata` edits check changed position expressions and affected
  readers without repeating full schema analysis for each field.
- `exportState()` writes V2 with order and container presence. Readers still
  accept V1. V2 leaves missing inputs absent by default. Update exhaustive
  command maps, preview mocks, snapshot types and readers before rolling out
  writers. See the [0.3 migration guide](./docs/MIGRATION-0.3.md).

## Releases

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
