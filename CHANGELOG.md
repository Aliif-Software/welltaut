# Changelog

Notable changes to WellTaut, with upgrade notes for breaking changes.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Breaking changes and upgrade notes

- Keep `batch()` callbacks synchronous in Core, React and Angular. Await work
  before calling `batch()`. Returned thenables cause rollback, and the supplied
  dispatcher expires when its callback ends. A caught command failure still
  rolls back the batch and rethrows its first error. For local recovery, catch
  the error around a nested batch.
- `ChangeSet` is deeply readonly and frozen at runtime. Plugins, subscribers and
  the caller share one result. Copy nested values or diagnostics before editing
  them. The input type `EngineValue` is unchanged.
- Reserve brackets for canonical row indices in flat declarations. Rename literal
  keys in schemas and snapshots with `renamePath()` before migration or import.
  Use nested collections in item schemas. Wildcard declarations, padded indices
  and terminal indexed keys such as `items[0]` are invalid. In expressions,
  `items[0]` indexes an array. Canonical path helpers reject malformed input.
- Compilation now rejects malformed validation expressions, missing visibility
  and validation dependencies, and cycles in empty collection templates. Use
  `allowUnresolvedDependencies` in compile and lint for fields declared later.
  Bare validator names can still be registered after compilation.
- Compile and lint reject invalid field metadata and defaults, including non-finite
  numbers, sparse arrays and circular arrays. Each imported collection must have
  a unique index for each row key.
- `COUNT` now skips null arguments and null array entries in both precision modes.
  Use `COUNT(items[*])` to count rows, including those with no prices. A terminal
  wildcard returns stable row keys in numeric index order.
- React activates plugins on the first visible layout commit. Server rendering
  and never-revealed Activity children still have synchronous schema access.
- Removed the 0.1 `NumericAdapter`, `ScaledBigIntDecimalAdapter`, `Ieee754Adapter` and
  `NumericMode` exports. Use `new Evaluator(registry, precisionContext?, runtime?, decimal?)`.
  Omit the fourth argument for Standard arithmetic or pass `DecimalOptions` for exact
  Decimal results as canonical strings. Use `ROUND` for an explicit scale.
- Removed `EngineLimit.ScaledDecimalPlaces` and `EngineLimit.MaxDecimalMagnitude`.
  Configure the exact arithmetic limits and division scale through `DecimalOptions`.
- Removed `MemberExpressionNode.optional`. Member access has no optional chaining flag.
  Parser and schema transform errors for negative or dynamic indices and invalid authoring
  keys no longer include the phrase `in v0.1`. Match error codes where possible.
- Import `FieldDraftChange`, `subscribeToDraftChanges`, `subscribeToEditReset` and
  `hasValidationRule` from `@welltaut/core/adapter`. Pass the validation instance first.
  Replace `history.rebindOwnedEngine` and `history.migrateToEngine` with `rebindOwnedHistory`
  and `migrateHistoryToEngine` from that entry point, passing history first.
  Validation status notification and Angular edit reset observation are private.
- Custom `IWtEngine` implementations must implement `isComputedField` and
  `updateRuntimeCallbacks`. Use `WtValidation.registerValidators(entries)` to install
  multiple callbacks atomically.
- Angular `WtFormService.getErrors()` now types errors with and without a `fieldTree`.
  Check `error.fieldTree` before accessing the Signal Forms field.
- Removed unused `AuthoringField.dependencies` from `@welltaut/core` and removed unused
  `ARRAY_INDEX_REGEX` from `@welltaut/angular`.
- Row indices and `$parent.*` references require an existing scope. Use `$index`, `$item.index`
  or `$parent.*` inside a row (`depth >= 1`), `$parent.index` at depth two or deeper and
  `$parent2.index` at depth three or deeper. Root-level `$parent.*` fails compilation,
  patching and lint with `COMPILE_UNDEFINED_IDENTIFIER` / `UNDEFINED_DEPENDENCY`.
- Review `MATCH` patterns with optional atoms, optional groups or grouped alternatives.
  Each branch allows up to 256 combinations and three variable repetitions with a
  maximum above one. Patterns outside these limits produce `EVAL_INVALID_ARGUMENT`.

### Fixed

- A metadata patch that creates a nested row checks both scoped and global
  membership dependencies. Each affected count runs once.
- Angular clears rejected drafts when a form restores committed values. Editing
  another field keeps its siblings' drafts intact.
- Angular validates a candidate schema before initializing plugins. A corrected
  schema can reuse a raw plugin that never started. Existing custom registry
  definitions take precedence, and registries with rollback support discard
  new functions if compilation fails.
- `lintSchema()` reports malformed visibility once and keeps template errors on
  declared paths, including explicit row overrides.
- Compile and lint detect cycles through sparse siblings and relative aggregates
  while keeping references to different rows separate. Path helpers preserve
  chained indices in `items[0].matrix[0][1]`. Indexed reads such as
  `items[*].price[0]` track the column across edits and row removals.
- React makes initial functions available when a child compiles in its first layout
  effect and initializes each plugin once per engine. If activation fails, a
  caller-supplied registry with rollback support remains reusable. Angular reads localized draft
  errors without creating a new computed signal on each read.
- Importing with `applyDefaults: false` leaves missing inputs absent when creating
  rows. Only previously stored values produce deletions for omitted inputs.
- Decimal `POWER` keeps fractional bases exact past the configured scale when the
  reduced fraction fits the arithmetic limits. `ROUND(POWER(0.5, 37), 2)` returns `'0'`.
- Replacing an async validation source still publishes results and status when the
  previous source throws during teardown.
- Angular shows invalid numeric drafts before required errors on dirty controls and
  resolves group and collection titles through `WT_TEXT_RESOLVER`. Number inputs
  report `text` and computed Decimal strings retain their numeric classification.
- Schema validation and Decimal normalization run before plugin setup. Lint checks
  group and prototype paths and respects custom overrides of built-in functions.
  Disposed validation instances ignore new draft and reset listeners. Invalid
  history rebind modes fail before the history owner changes.
- Undo, redo and React Activity preserve saved overrides without repeating plugin
  writes. Nested collection imports preserve explicit flat parents and the last safe
  row key. Decimal migration resolves dotted template names and sparse rows.
- Async checks started by compile listeners survive recompilation. A validator that
  throws the cancellation message still fails its current request.
- React preserves sparse rows on reveal, disposes initial plugin resources on failure,
  rejects stale configuration writes and keeps the latest queued change visible.
- Decimal text fields in Angular and React clear to null and block incomplete edits.
  Angular synchronizes committed values before publishing status, emits one value
  event per compile, refreshes replaced controls and enforces readonly and disabled
  settings on collection actions.
- Compilation, metadata patches and lint reject out-of-scope row indices and root-level
  `$parent.*` references in calculations, visibility and validation. Inside a row
  (`depth >= 1`), `$parent.field` still resolves root fields.
- Validator registration inside a batch publishes at commit. Equivalent replacements alone
  leave subscribers and the status revision unchanged. Rollback retains the new callback.
  Registrations made during preview apply after Core restores the committed state.
- `MATCH` checks overlapping optional atoms and bounds chains of optional groups and
  alternatives, including inside lookarounds. A bounded cache reuses compiled expressions
  and rejections. Parenthesized optional atoms now follow the same overlap checks
  as ungrouped atoms. Multi-character optional groups such as `(px)?` work next
  to a repeated digit.
- Compilation rejects blank visibility rules on root fields and collection templates.
- Defaults, writes, imports and computed arrays normalize negative zero.
- Nested container patches materialize missing parent rows and siblings while preserving edits.
- Metadata patches, lint and compilation resolve concrete collection roots such as
  `orders[0].items` even when the parent is inferred. Import and migration ignore
  malformed snapshot paths before inferring parent rows.
- React and Angular stylesheet imports have side-effect declarations for strict
  TypeScript consumers. Package checks cover all four tarballs with `publint`,
  `attw` and declaration emit under bundler and NodeNext resolution.
- Import fills missing template fields on partially registered rows and preserves concrete
  metadata patches. Calculations, visibility and validation bind to the restored
  siblings. Dependency cycles roll back the import.
- Reconciliation excludes padded indices. Validation and evaluation
  diagnostics no longer attach row keys to padded paths or standalone indexed names.
- Angular `hasError()` and `getErrors()` report visibility failures on editable and computed
  fields. The error clears when the rule recovers, even if the field stays hidden.
- Angular history follows a replacement engine even when the recompile callback then throws.
- React history retains both stacks and runtime declarations across Activity teardown.
  Ordinary options replacements start a fresh baseline. Both React engine hooks observe
  schema-only edits and history replay. Each compile advances the engine version once
  across all subscribers.
- React form submissions read the current snapshot and visibility after silent declarations,
  undo and redo even when all fields have unmounted. Render props and custom renderers
  also see current values, visibility and validation results when they remount.
- Decimal built-ins retain exact arithmetic when the engine and function registry
  come from different ESM and CommonJS entry points.
- Strict precision checks now reject mixed numeric operands through chained arithmetic,
  unary negation, conditional branches and value-preserving built-ins. Iterator
  predicates and projections use the source precision for `$item`. `WtEngine` skips
  redundant precision lookups and cache allocation under default promotion.
- History migrations preserve undo and redo when a framework replaces its engine and
  resubscribes during recompilation. If the callback throws after the swap, adapters
  can retry the migration before the next recorded edit. Swapping to an uncompiled
  engine during a failing migration clears the stale compile revision.
- `MATCH` rejects overlapping repeats separated by matching literal atoms or groups
  and enforces the choice path limit across top-level alternations.
- `Evaluator` rejects non-finite numbers inside arrays returned by custom functions,
  evaluates operands and reports type mismatches for non-path wildcards, and accepts
  only public `DecimalOptions` in its declaration signature.
- Decimal `POWER` computes negative integer exponents without premature scale overflow
  on terminating bases.
- `WtProtocolError` and `DecimalError` support cross-format `instanceof` checks across
  ESM and CommonJS bundles, and `DecimalError` sets `name` to `'DecimalError'`.
- Published packages ship ESM `.d.mts` entry declarations with conditional `import` and
  `require` types, omit broken `.d.ts.map` files, and declare Angular `typesVersions`
  for subpath imports.
- Transaction rollback restores `schemaRevision`, `hasValidationRule` trims rule names,
  and validation rules bind `value` for indexed array expressions without double-prefixing
  concrete paths.
- Angular `<wt-collection>` delegates row defaults to Core, `<wt-form>` emits pending,
  settled and disabled status changes, `WtFormService` stays disabled after engine
  destruction, `WtFormValidation` surfaces blocking exceptions from warning rules, and
  same-engine `WtEngineService.compile()` exposes updated UI schema metadata to compile
  listeners and restores it on failure.
- React `<WtField>` hides incomplete numeric drafts only on numeric inputs so text
  field draft errors remain visible.
- Transaction rollback skips redundant validator re-evaluation in `WtValidation.onSchemaRestored()`,
  and caught inner structural rollbacks keep `valueOnly` compact history deltas intact.
- `AsyncValidationService.validateAsync()` guards against abort listeners that synchronously
  destroy the service or start a newer request, and `WtValidation.setAsyncValidationSource()`
  destroys replaced sources and sources attached after disposal.
- React `useWtEngine()` keeps existing validators, discards new ones and disposes newly
  initialized plugins when compilation fails. Retrying with the same functions works with
  the built-in registry. Custom registries can implement `captureRegistrationRollback()`.
  The adapter helper `compileWithExtensions()` exposes the same behavior to other frameworks.
- React skips pre-registered custom functions when replacing `engineOptions`.
- Angular `WtFormService.getField()` and `hasField()` track engine and schema versions
  reactively, and `WtFormService` continues syncing state changes for flat `WtSchema`
  compilations without a UI schema.
- Unscoped `welltaut` now re-exports `welltaut/adapter` (CJS, ESM and `.d.ts`/`.d.mts`),
  `@welltaut/core` bundles with `platform: 'neutral'`, and the Angular invoice demo includes
  a `typecheck` script.

## Releases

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
