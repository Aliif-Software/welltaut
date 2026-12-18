# Roadmap

## WellTaut `0.3.0-alpha.2`

The `0.3.0-alpha.2` prerelease adds stable presentation snapshots, moves by key,
optional rank expressions, and V2 persistence. Numeric row helpers keep their
existing order. The [migration notes](./docs/MIGRATION-0.3.md) cover command
handling, subscriptions, and the reader rollout. Ordering is the baseline for
structured data.

The [structured data API](./API.md#structured-domain-data) projects committed
domain JSON and imports input documents in replace or patch mode. It reports
container presence changes alongside order changes.

This alpha also ships bounded matching, indexed validation scopes, and isolated
validation previews. The [JSON Schema compiler](./packages/json-schema/README.md)
checks closed records before import and after calculation.
[Committed adapter snapshots](./API.md#committed-adapter-snapshots) now drive
React and Angular. In `0.3.0-alpha.2`, Angular `<wt-collection>` is headless,
evaluation issues expose bounded `causePaths`, and both adapters provide the
owner-scoped validation-to-focus contract. The [migration guide](./docs/MIGRATION-0.3.md)
covers all seven breaking changes in `0.3.0-alpha.2`.

## WellTaut `0.2.0`

The [upgrade guide](./docs/changelog/0.2.0.md#upgrading-from-01) covers the changes
from 0.1. The [compatibility table](./README.md#api-stability-and-compatibility)
lists the application, extension and framework contracts.

- Decimal inputs and results use canonical strings. Exact calculations have explicit
  resource limits and rounding options. Legacy snapshots have a migration helper.
- Validation covers rejected drafts, pending checks, calculation failures and row diagnostics.
  Schema changes and validator replacements publish consistent results at commit.
- Bulk edits share aggregate evaluations until an intermediate read or commit.
  The benchmark suite tracks appends and state imports through 16,000 rows.
  Queued dispatch failures are observable through Core and both adapters.
- History uses compact deltas for value edits and restores runtime declarations on replay.
  A migration policy controls checkpoints during synchronous recompilation.
- Compilation and linting share checks for field paths, validation expressions and
  collection templates. Upgrade tests cover renaming legacy keys with literal brackets.
- Randomized command sequences compare the incremental engine with a fresh evaluation
  after each step, including after rollback, preview and history replay.
- React and Angular use the same typed `@welltaut/core/adapter` entry point available to
  third-party integrations. CI checks all four tarballs for type resolution and runs
  isolated consumers in ESM, CommonJS and mixed module formats.

## Next steps

- Collect production feedback on validation latency, large collections, exact calculations,
  schema upgrades, history memory use and adapter teardown. Turn reported failures into
  reproducible fixtures.
- Benchmark pre-resolved wildcard arrays against full recomputation. Check sparse row order,
  missing values, Decimal promotion and error propagation before adopting an optimization.
- Independently review the bounded `MATCH` implementation and its work limits.
  Check production patterns against [migration M4](./docs/MIGRATION-0.3.md#m4-audit-patterns).
- Independently review the shared adapter contract across silent edits, owner
  replacement, rollback and framework teardown. Check the migration matrix and
  cumulative bundle changes before making a beta decision.
- Try existing form renderers with nested invoice data. Check whether the application can
  keep row identities, edited values and validation messages aligned when it sorts rows
  or loads new data. Use the results to guide API changes.

## Graduation to `1.0.0`

Review production results, documented behavior and the compatibility tests. Aim to keep
working `0.2.0` applications compatible without a rewrite. Document migration paths for any
changes justified by production evidence.

See [CONTRIBUTING.md](./CONTRIBUTING.md) and [DESIGN.md](./DESIGN.md) for contribution guidance.
