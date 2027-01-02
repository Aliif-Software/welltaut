# Changelog

Notable changes to WellTaut, with upgrade notes for breaking changes.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- State transitions in the Blood SDK for TypeScript, Python, .NET and C. Preview simultaneous input updates, commit one validated step or repeat until a guard stops the run.
- A local CI runner for workspace, SDK, browser, consumer and benchmark checks.

### Breaking changes

- Dynamic `MATCH` failures on warning-level validation rules now report
  `EVAL_INVALID_ARGUMENT` in `warnings` and allow submission. Use error severity
  if an invalid pattern must block submission.

- Rename field segments containing whitespace or named `constructor`, `prototype` or
  `__proto__` and update references and saved paths. Expressions now support Unicode
  names. Declare a separate input instead of patching a value or rule onto an implicit parent.
- Standard aggregates visit nested leaves and skip nulls. Array equality compares
  elements in order. Use explicit counts if you need the number of outer entries.
- Strict precision follows the selected conditional result. Standard numeric literals
  must fit the finite range even in skipped branches. Escape literal backslashes
  and set parser depth limits to at least four.
- Hidden computed fields keep their calculated values. Apply reset policies to inputs.
  Use a single zero option in a control because signed zeros share a stored value.

### Fixed

- Preserved strict precision tracking across `SUM_IF`, `IF`, `COALESCE`, ternary,
  and fused `ROUND`/`FLOOR`/`CEIL(SQRT(...))` expressions in both TypeScript Core
  and Blood Core. Fixed order-dependent iterator mode checks and stale iterator
  precision caches, plus `restoreSyntax` oversized-literal propagation.
- Restricted identifiers in both parsers and Blood `checkFunction` to Unicode
  `ID_Start` and `ID_Continue`. Updated `isValidEmailAddress` and Blood
  `valid_email` to reject C0/C1 control characters and invalid DNS labels.
- Rejected `PATCH_METADATA` patches targeting undeclared object or implicit
  collection parents in both engines, stopped `StructuredShape.remove()` from
  clearing intrinsic shape mismatches, rejected `constructor` and `prototype` in
  standalone `SchemaTransform`, and aligned V1/V2 `renamePath`, leading-zero row
  key sequences, and Blood `migrate` container validation.
- Fixed Blood `displaced_cell` cycle rewinding (preserving skipped edits,
  tolerating unrelated temporary compile errors, skipping deleted fields, and
  avoiding phantom `PriorRule` records on failed deferred patches). Restored
  pre-patch normalization of decimal defaults when adding a rule in
  `core/metadata.blood` and captured `prior_input` before clearing `draft.inputs`.
- Fixed Blood `lint_declarations` so unrelated syntax errors and concrete cycles
  no longer suppress template-cycle checks. Updated both precision linters to
  skip warnings for terminating negative `POWER` exponents (`POWER(2, -1)`,
  `POWER(0.5, -1)`) and warn on overflowing `POWER(DECIMAL(...), n)`, while
  preserving wildcard vs partially indexed aggregate override semantics.
- Hardened Blood `equal_values` (custom decimal policies), `standard_binary`
  (preserving `EVAL_NUMERIC_OVERFLOW`), decimal `SUM`/`SUM_IF` cancelling-sum
  headroom, `validationView` with `query: null` in preview mode, custom
  validators on `Cell.Failed` fields, and `checkpoint_layout` row key checks.
- Fixed TypeScript Core `aggregateNumbers` sparse-hole handling and overflow
  ordering, unsafe-integer `causePaths`, `overrideDecimalShape` cycle detection,
  opaque async result merging, `validateFieldValue` visibility checks, and
  post-destroy listener registration.
- Fixed TypeScript SDK `scalar_engine` decimal reply bounds, `getFieldSlice`
  custom blackboard reads, `validateFieldValue` non-finite and post-destroy
  guards, raw `Engine` batch draft reset delivery, async batch error-node
  discard, reentrant `dispatch` ordering, `destroy()` during derivation or clock
  callbacks, single-read `captureAction`, built-in slot preservation in
  `cloneData`, registry rollback validation, abort-listener error isolation, and
  pooled WASM trap retirement notices.
- Fixed C (`json.c` strict UTF-8, surrogate, and non-finite validation;
  `validation.c` unknown `wt_verdict`; `async_validation.c` allocation and
  rollback guards), .NET (reentrant `Session.Execute`/`Dispose` guard, lock
  atomicity in `AsyncValidation` and `EngineView.GetValue`, explicit candidate
  flag in `Validate`, return-type check placement), and Python (falsy `options`,
  instance-assigned plugin hooks, return-type check placement, string `unset`
  rejection, validator check ordering).
- Fixed React and Angular canonical draft persistence across batches, remounts,
  and path switches (adding optional `onDraftCanonicalChange` on `WtInputField`
  so `onDraftChange` keeps its one-argument call shape), option encoding
  collisions for `''`, `'array:'`, and `'graph:'`, injective Angular field DOM
  IDs, and React `getCachedEngineSnapshot()` inside active transactions.
- Fixed site, playground, invoice demo, and edge API bugs across `QuoteGraph`,
  `DocsSearchDialog`, `usePlaygroundWorkspace`, `load-payload`, `share.ts`,
  `CodeEditor` (`useLayoutEffect` sync), `enhance-article`, `SelectMenu`,
  invoice formatting and finalized inspector state, and duplicate `invoiceDate`
  and empty `timeZone` validation in `apps/edge/rules-api`.
- Updated `apps/react/ai-by-hand` with Textbook view, inline calculation
  pseudocode and field navigation history, a 12-word and 7-token Tiny LLM,
  scientific-notation input drafts, contrast checks in `apps/docs`, and
  theme-token cleanup.
- Improved `apps/react/ai-by-hand` connector routing with shared downstream
  trunks, diagonal barriers, multi-plan conflict retries, compact row
  clearance, outer cell focus rings, and a rendered-geometry check in
  `apps/docs/tests/workbook-routing.mjs`.
- Fixed resting, hover, and focused border highlighting for inline-styled
  inputs in `apps/shared/theme.css` and `SelectMenu` in the React invoice demo,
  and moved `Finalize Invoice` into a top-bordered right-aligned footer.
- Renamed the `QuoteGraph` landing input from `annual` to `billingCycle` with
  a `Monthly` and `Annual` segmented toggle.
- Raised tight gzip consumer bundle limits in `scripts/consumer-bundles.mjs` by
  0.25 to 0.75 KiB to cover the correctness fixes.

- The Blood package now resolves the `module` condition under `require` to the
  CommonJS browser build. The import branch still selects ESM.

### Performance

- Blood checks plain input declarations directly and avoids a second graph
  compilation when independent rules cannot form a cycle.
- The JavaScript SDK reuses scalar edit buffers and frozen built-in function
  definitions. Each registry keeps its own custom functions. Browser bundlers
  can drop unused pattern and migration helpers.

- Node and browser builds can calculate exact decimal invoices and edit
  integer quantities without loading the full engine. The full engine
  handles wider values, repeating quotients and custom decimal policies.
- Blood reduces Node startup memory by escaping Unicode literals in
  the JavaScript bundle. Simple formulas can use `welltaut-scalar.wasm`
  before the engine needs `welltaut.wasm`. Keep both files beside the
  Node entry. The browser entry compresses the full engine and starts
  simple documents on the scalar module. Use `@welltaut/core/external`
  to serve the full module separately. Standalone pattern checks now
  use a small build of the same Blood matcher.
- Blood binds plain field names directly in eligible formulas and reuses
  graph dependencies for decimal inference. The first invoice can skip
  unrelated session handlers.
- Blood skips dependency graph construction when linting a schema with no
  rules. It still checks declarations, template limits and decimal defaults.
- Blood builds field dictionaries directly and scans expression operators
  with at most one byte of lookahead. The compiler can index input cells
  and their terminal rules for scalar writes. Compact commits skip
  structural checks while preserving history and listener delivery.
- Blood evaluates short arithmetic expressions and eligible visibility
  changes without allocating a full evaluator frame. Single dispatches
  reuse captured actions. Undo and redo avoid copying the schema twice
  when the checkpoint has no rows.
- Blood checks the expected cell in regular wildcard columns to avoid
  repeated path lookups during `SUM`. Sparse and reordered columns keep
  their numeric evaluation order.
- Blood reuses validated row paths when appending items and evaluates eligible
  staged subtotals directly from the row inputs. Callback batches can open
  and finish through an optional compact session call.
- The Blood preview sends eligible edits and numeric batches through optional
  compact session calls. Existing JSON clients remain compatible.
- Compilation indexes dependencies by declaration order. Callback batches
  reuse row template checks and can prepare independent numeric results
  before publication. Flat numeric history restores can reuse compiled rules.
- The WebAssembly build groups similar function bodies before compression.
  The standalone module keeps its 384 KiB gzip budget.

- The Blood SDK preview sums eligible numeric and exact decimal columns directly
  and reuses dependency order for independent outputs and linear chains.
- Value-only commits with session history disabled avoid copying cells for
  replay. JavaScript history reads changed values from the commit reply.
- Large JavaScript schemas can grow WebAssembly memory before compilation.
  The [benchmark report](docs/BLOOD-BENCHMARKS.md) compares startup, memory,
  Core and JSON Schema with the TypeScript reference.

### Fixed

- Blood SDK callbacks preserve row bindings, wildcard values and decimal
  precision. Only evaluated `TODAY()` calls request a date.
- Command transactions roll back when an injected blackboard rejects a write.
  Tracing a snapshot import preserves computed values and callback counts.
- Validation reuses pure results and runs impure rules once per field in
  `validateAll()`. The schema linter reports multiple missing dependencies
  and independent cycles in one pass.

- Blood keeps host function reads consistent with staged edits and resolves
  functions introduced by metadata patches. Async validation now cancels
  pending work without sending commands to a closed session.

- `apps/edge/rules-api` `resolveAuthoringField()` traverses nested object group
  `fields` as well as canonical collection row segments while rejecting empty
  segments, trailing `[0]`, non-canonical indices, wildcards, and `__proto__`.
- `packages/react` `bareValuesEqual()` uses a `WeakMap` for cycle tracking and
  compares `Object.hasOwn()` at each array index to distinguish sparse holes
  from explicit `undefined` elements.
- `packages/core/tests/schema-transform.spec.ts` builds its sparse validation
  fixture without `new Array(1)` to clear the `unicorn(no-new-array)` lint
  warning.

### Documentation

- `API.md` documents `RoundingMode`, `CommandOrigin`, all 23 `SchemaLintCode`
  entries with severities, `SchemaLintIssue`, `SchemaLintSeverity`, missing
  `@welltaut/core` exports, and the 21 previously unlisted `@welltaut/react`
  exports.
- `DESIGN.md` records `RoundingMode` and `CommandOrigin` values, the remaining
  built-in `FunctionName` entries, a pointer to the `SchemaLintCode` table in
  `API.md`, and the explicit `useEffect` exception in `useWtEngineLifecycle()`.

## Releases

- [0.3.1](docs/changelog/0.3.1.md) (2026-12-29). Skip hidden async checks, reject V1 migration shape collisions, and fix dynamic prefix clearing.
- [0.3.0](docs/changelog/0.3.0.md) (2026-12-24). Ordered collections, V2 snapshots, structured JSON, scoped validation, bounded patterns and the JSON Schema compiler.
- [0.3.0-rc.4](docs/changelog/0.3.0-rc.4.md) (2026-12-24). Localized decimal replacements, class-based numeric resolvers and playground uploads during pending schema edits.
- [0.3.0-rc.3](docs/changelog/0.3.0-rc.3.md) (2026-12-22). Deep-review fixes across Core, validation, JSON Schema, React, Angular, focus management, the playground, and the edge API.
- [0.3.0-rc.2](docs/changelog/0.3.0-rc.2.md) (2026-12-22). Bounded shared-array traversal in decimal shape resolution, `CONTAINS`, React field slices, and React inline schema signatures.
- [0.3.0-rc.1](docs/changelog/0.3.0-rc.1.md) (2026-12-22). Pre-stable hardening for async validation teardown, full-backup rollback invalidation, `MATCH` aliases, structured import bounds, history validation, React owner replacement and JSON Schema `$ref` chains.
- [0.3.0-beta.2](docs/changelog/0.3.0-beta.2.md) (2026-12-22). Smaller ESM bundles for Core helpers, React fields and Angular editors, with 23 consumer bundle checks.
- [0.3.0-beta.1](docs/changelog/0.3.0-beta.1.md) (2026-12-20). Exact decimal comparison, React field spacing, batch validation and focus fixes, and smaller ESM imports.
- [0.3.0-alpha.3](docs/changelog/0.3.0-alpha.3.md) (2026-12-20). Committed exports during batches, validation rollback, reliable history migration and replay, shared focus handling and compatible Core dependency ranges.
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
