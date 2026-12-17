# Roadmap

## The `0.2.0` milestone

The current release candidate is `0.2.0-rc.2`. The goal for `0.2.0` is a public API that can
stay in use through the move to `1.0.0`. The [compatibility table](./README.md#api-stability-and-compatibility)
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

Before the final release, run the release candidate against existing schemas, saved states
and both invoice demos. Verify the upgrade notes against applications built on earlier versions.

## Production use after `0.2.0`

- Collect production feedback on validation latency, large collections, exact calculations,
  schema upgrades, history memory use and adapter teardown. Turn reported failures into
  reproducible fixtures.
- Benchmark pre-resolved wildcard arrays against full recomputation. Check sparse row order,
  missing values, Decimal promotion and error propagation before adopting an optimization.
- Evaluate a bounded, linear-time matcher for `MATCH`. Document the effects on existing
  patterns, especially named groups and lookarounds, before changing the syntax.
- Define how adapters should observe schema, state, validation and draft revisions
  across silent edits, engine replacement and rollback before exposing shared counters.
- Exercise the adapter contract with additional frameworks such as Vue, Svelte and Solid.
  Add fixtures for tax tiers, mortgage schedules and multi-step conditional forms.

## Graduation to `1.0.0`

Review production results, documented behavior and the compatibility tests. Aim to keep
working `0.2.0` applications compatible without a rewrite. Document migration paths for any
changes justified by production evidence.

See [CONTRIBUTING.md](./CONTRIBUTING.md) and [DESIGN.md](./DESIGN.md) for contribution guidance.
