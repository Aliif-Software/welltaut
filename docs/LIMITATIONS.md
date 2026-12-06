# Known Limitations

This document outlines the technical scope and runtime constraints of the `0.1.0-rc.8` packages.

## Expression Language

- **Array Indexing:** Rules cannot compute dynamic array indices at runtime (e.g. `items[i].price`). Use wildcard expressions (`items[*].lineTotal`) with aggregate functions (`SUM`, `AVG`, `COUNT`, `MIN`, `MAX`) or static indices (`items[0].price`).
- **Strict String Concatenation:** `CONCAT` requires string arguments. Convert numbers or booleans explicitly with `TEXT(...)` (which rejects `null`, arrays, and non-finite numbers with `EVAL_TYPE_MISMATCH`).
- **Negative Indices:** Negative array indices are not supported.
- **Comparison Chaining:** Comparisons are non-associative; chained expressions such as `a > b > c` are rejected at compile time. Combine comparisons with logical operators (`a > b && b > c`).
- **Function Registration Order:** Custom functions must be registered on the engine before `compile()` is called. The function registry freezes at compile time so rule validation is deterministic.
- **Expression Depth:** Nesting deeper than `MAX_EXPRESSION_DEPTH` (100 by default) fails with `PARSE_MAX_DEPTH_EXCEEDED`. Raise `ParserOptions.maxDepth` only for trusted schemas.
- **Null Operands:** Numeric operators and ordered comparisons fail with `EVAL_NULL_OPERAND` on `null`. Use `COALESCE` for fallbacks. Equality (`==`, `!=`) works with `null` against any value, and logical `&&` and `||` short-circuit lazily.
- **Mixed Precision Scope:** Compatibility is checked for numeric binary operations whose operands resolve to fields with explicit `precision`. Direct identifiers and collection local identifiers are resolved. Chained expressions such as `(a + b) + c` check each binary node against its own operands; a computed intermediate has no precision of its own, so the outer check is skipped.
- **Clock-Dependent `TODAY()`:** `TODAY()` defaults to `TimeZone.Utc` (`UTC`) and reads the configured `EngineOptions.clock` whenever an expression containing it is evaluated (calculation rules, visibility rules, or validation expressions). It does not subscribe to wall-clock ticks or midnight rollovers. Callers that need reactive date updates should bind an explicit date input field such as `effectiveDate`. Use `lintSchema()` to detect `TODAY()` or custom `pure: false` function calls during schema review.
- **Async Validation Timeout:** `AsyncValidationService` defaults `timeoutMs` to `EngineLimit.AsyncValidationTimeoutMs` (`5000`) once debounce elapses (`0` disables timeout). Timed-out validators abort `AbortSignal`, resolve `getValidationSummary()` with `valid: false` / `ready: false` (`'Async validation timed out'`), and discard late completions.

## State Export, Import, and History

- **Editable vs. Computed Paths:** `importState()` restores values for editable (non-rule) fields and deletes unpopulated scalar fields so that all rule-driven fields recompute deterministically from the imported inputs.
- **Collection Rehydration and Resource Bounds:** Importing state expands collection items up to the highest index present in the snapshot and prunes indices absent from the snapshot, preserving sparse collection indices when needed. `compile()`, `AppendItem`, and `importState()` enforce `EngineLimit.MaxCollectionRows` (`100_000`), `EngineLimit.MaxTotalCollectionRows` (`100_000`), and `EngineLimit.MaxCollectionIndex` (`1_000_000`), throwing `ErrorCode.CollectionLimitExceeded` and rolling back cleanly. Those defaults are generous compatibility ceilings; untrusted or public-facing endpoints must configure tighter bounds via `EngineOptions`.
- **Snapshot Undo/Redo:** `EngineHistory` records snapshots produced by `exportState()` and restores them via `importState()`. It is designed for interactive form undo/redo rather than persistent event-sourcing audit logs. After a schema version change, call `history.migrate()` with an explicit policy. Undo and redo reject snapshots whose version differs from the compiled schema.
- **Long-Term Persistence:** Persist the schema version alongside `exportState()`. `importState()` rejects differing defined `schemaVersion` values with `ErrorCode.SchemaVersionMismatch` unless `{ allowSchemaVersionMismatch: true }` is passed. When loading state into a newer schema version, transform the state with `applyMigrations()` before passing it to `importState()`.
- **Submission Readiness vs. Validation Validity:** `ValidationSummary.valid` reflects field validation rules, while `ValidationSummary.evaluationErrors` tracks visible blackboard `EvalError` nodes and `ValidationSummary.ready` checks both. `<WtForm>` and the Edge rules API gate submission readiness on `summary.ready` so overflow or division errors cannot silently finalize or return `200 OK`.

## Numeric Precision

- Fields with `precision: PrecisionMode.Decimal` (or engines configured with `EngineOptions.defaultPrecision: PrecisionMode.Decimal`) use `ScaledBigIntDecimalAdapter`, which performs fixed-point arithmetic with six decimal places in `BigInt` intermediates (`EngineLimit.ScaledDecimalPlaces = 6`) and half-away-from-zero rounding. Unannotated rule fields also promote to `ScaledBigIntDecimalAdapter` when any direct, transitive, or wildcard dependency resolves to `PrecisionMode.Decimal` (unless explicitly marked `PrecisionMode.Standard`), using order-independent row scanning and nearest concrete collection `itemSchema` fallback when empty. Other fields use `Ieee754Adapter`. `PrecisionPolicy` still validates that mixed precision modes are compatible. `ROUND` requires two arguments and rejects digit counts outside the range from `-15` to `15`. Run `lintSchema(schema, { defaultPrecision })` to flag `ROUND` calls on non-decimal fields (`SchemaLintCode.NonDecimalRound`).
- The decimal adapter enforces `EngineLimit.MaxDecimalMagnitude` (`1e9`, `MAX_SCALED_BIGINT = 1_000_000_000n * 1_000_000n`) on inputs, arithmetic results (`add`, `sub`, `mul`, `div`), `SUM` totals, and `AVG` totals, surfacing `ErrorCode.EvalNumericOverflow` when exceeded. Running `SUM` accumulation uses a bounded intermediate `BigInt` accumulator (`10n ** 30n`) so `SUM` and `AVG` are independent of element order (for example `SUM(6e8, 6e8, -5e8)` equals `SUM(6e8, -5e8, 6e8)` at `7e8`, while `AVG(6e8, 6e8)` still overflows because the final total exceeds `1e9`). Non-zero divisors with magnitude below `5e-7` round to `0` at 6-decimal scale and fail with `ErrorCode.EvalNumericOverflow`. `MOD` and `POWER` use IEEE-754 floating-point math directly rather than the fixed-point adapter. Because scaled outputs remain safely below `Number.MAX_SAFE_INTEGER`, returned JavaScript `number` values (up to 15 significant digits total) are exact to six decimal places throughout the entire supported `[-1e9, 1e9]` range. Keep values needing wider magnitude or arbitrary decimal scale as strings or scaled integers in application storage.

## Plugins

- `afterTransaction` receives a read-only view and is skipped on no-op commits. Re-entrant `dispatch()` during `emit()` queues in bounded FIFO order (up to `maxReentrantQueueDepth`, default 64) and drains after the current emit finishes. Exceeding the queue bound or calling `batch()`, `execute()`, `compile()`, `importState()`, `removeItemByKey()`, `undo()`, or `redo()` during `emit()` throws `WtProtocolError` with `REENTRANT_TRANSACTION`.
- `deriveCommands` runs inside the transaction and stops after `maxDerivationPasses` passes (default 10) with `MAX_DERIVATION_PASSES_EXCEEDED`, or after `maxDerivedCommands` cumulative derived commands in a transaction or `preview()` (default 256) with `WT_MAX_DERIVED_COMMANDS_EXCEEDED`.

## Angular Adapter (`@welltaut/angular`)

- **Angular 22 Signal Forms:** `@welltaut/angular` is built on `@angular/forms/signals` (`^22.0.0`).
- **Host Dependency Injection:** Projected `<wt-node>`, `<wt-field>`, and `<wt-collection>` elements resolve `WtEngineService` and `WtFormService` from their declaring parent component's injector. Always add `providers: provideWtForm()` to the host component that declares `<wt-form>`.
- **Provider Scoping:** `WtEngineService` is intentionally scoped per form rather than `providedIn: 'root'` so multiple `<wt-form>` instances can coexist on the same page. Providing `provideWtForm()` at multiple nested levels inside the same form will create separate engine instances.

## React Adapter (`@welltaut/react`)

- **Minimal Primitives:** `<WtForm>`, `<WtField>`, and `<WtCollection>` provide headless or minimal markup. Import `@welltaut/react/styles.css` for the exported `--wt-*` tokens, or supply custom components via `renderers`. Component code falls back to standard CSS system colors (`ButtonBorder`, `Field`, `FieldText`, `GrayText`, `ButtonFace`, `currentColor`) so controls stay visible without `styles.css` while shipping zero inline color literals.

## Reporting Issues

Report bugs or edge cases at [github.com/aliif-software/welltaut/issues](https://github.com/aliif-software/welltaut/issues).
