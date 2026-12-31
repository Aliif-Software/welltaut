# @welltaut/core

WellTaut is a deterministic calculation and rules engine for forms, quotes, pricing tools, and APIs. Define formulas, validation, and visibility once, and the engine tracks dependencies, recalculates only affected fields, preserves exact decimal arithmetic, and supports previews, undo/redo, and atomic rollback without `eval`.

`@welltaut/core` is the zero-dependency runtime used by the React, Angular, and JSON Schema packages. It runs in browsers, Node.js, and edge runtimes such as Cloudflare Workers without `nodejs_compat`.

[API Reference](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/API.md) | [Design Contract](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/DESIGN.md) | [Benchmarks](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/docs/BENCHMARKS.md) | [Known Limitations](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/docs/LIMITATIONS.md)

## Installation

```bash
pnpm add @welltaut/core
```

Upgrading from 0.2? See the [0.3 migration guide](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/docs/MIGRATION-0.3.md). Upgrading from 0.1? See the [0.2.0 migration guide](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/docs/changelog/0.2.0.md#upgrading-from-01).

Zero runtime dependencies. Runs in browsers, Node.js, and edge runtimes such as Cloudflare Workers without `nodejs_compat`.

## Features

- Deterministic schema compilation with Tarjan cycle detection and injectable runtime sources (`clock`, `timeZone`, `idGenerator`)
- AST expression parser and evaluator (arithmetic, comparisons, logical, ternary, and custom functions without `eval`)
- Incremental reverse-edge DAG recomputation, indexed `Omit` and `Reset` visibility policies, scoped dependency evaluation, and two-tier transaction savepoints for O(|affected|) updates
- Transactional `dispatch`, nested `batch` with savepoints, `execute`, and non-emitting `preview` commands with atomic rollback on error, incremental `visibilityChanges`, and no-op suppression
- Core-owned transactional collection row identity (`getCollectionRows`, `getCollectionRowKey`, `resolveCollectionPath`, `removeItemByKey`) preserved across rollback, undo, redo, and `importState`
- Wildcard collection aggregates (`SUM(items[*].lineTotal)`), including nested collections and `$parent` row scopes
- Structured evaluation diagnostics (`EvalError.path`, `dependencyPath`, `phase`, `rowKey`, `dependencyChain`) and zero-overhead opt-in `EngineOptions.onTrace` profiling hook
- Versioned `AuthoringSchema` transformation via `SchemaTransform`
- Synchronous and asynchronous validation via composed `WtValidation(engine)`, `registerValidator`, and `AsyncValidationService(validation)` with automatic epoch-based cancellation, `getFieldSlice()`, and `getValidationSummary()`
- `explain(path)` introspection, `exportState()` / `importState()`, atomic `EngineHistory` undo/redo with explicit migration policy, and `applyMigrations` state migration helpers
- `WtPlugin` lifecycle hooks (`init`, `onCompile`, `deriveCommands`, `afterTransaction`, `onDestroy`) with a read-only engine view
- Bounded exact decimal arithmetic with canonical string inputs and results, plus `roundFixed()` and `roundSignificant()`
- Lazy `IF`, `COALESCE`, `SUM_IF`, `COUNT_IF`, `ANY`, and `ALL`, plus string and date built-ins
- `lintSchema(schema, options?)` static schema linter with cycle checks, impure function warnings (`SchemaLintCode.ImpureFunctionCall`), and non-decimal `ROUND` warnings (`SchemaLintCode.NonDecimalRound`)

## Quick Start

```typescript
import {
  ArityKind,
  CommandOrigin,
  CommandType,
  WtEngine,
  EngineHistory,
  TimeZone,
} from '@welltaut/core';

const engine = new WtEngine({
  clock: () => Date.UTC(2026, 2, 15, 12, 0, 0),
  timeZone: TimeZone.Utc,
});
engine.registerFunction('DOUBLE', { kind: ArityKind.Exact, count: 1 }, ([v]) => Number(v) * 2);
engine.compile({
  n: { value: 21 },
  out: { rule: 'DOUBLE(n)' },
});

const history = new EngineHistory(engine);
history.attach();

engine.dispatch({
  type: CommandType.SetValue,
  path: 'n',
  payload: 10,
  origin: CommandOrigin.User,
});
history.undo(); // restores n to 21 and out to 42
```

## Transactions

Use `engine.batch(dispatch => { ... })` for synchronous commands. Await external
work first. Returning a thenable rolls back the batch. The dispatcher only works
inside its own active callback. A failed command forces rollback even if caught.
To recover locally, catch the error around a nested `engine.batch()` call.

In `execute()` and `batch()`, a computed field runs when a read needs it or
when the outermost transaction commits. Use `engine.explain(path)` or the plugin
view to inspect staged results. The public blackboard, state exports and history
captures use the last committed state. Export after the outer batch returns to
save its changes.

Use `engine.preview(commands)` for a sparse change set or
`engine.withPreview(commands, (view, changeSet) => ...)` to read staged totals,
unchanged fields and new rows with `view.getCollectionRows(path)`. Return data
synchronously. Core expires the view and rolls back even if the callback throws.

A `dispatch()` from a commit subscriber queues a copy of the command, including
nested values, and returns an empty `ChangeSet`. Each command is validated when
its turn arrives. Set `onQueuedDispatchError(command, error)` in the engine
options to handle a rejected command. The engine logs unhandled failures and
continues with the next queued command.

Every returned `ChangeSet` is deeply readonly and frozen, including previews.
Plugins and subscribers see the same committed result. Copy nested values before
editing them.

`WtPlugin.deriveCommands(command, view)` runs after the command applies, even
when `SET_VALUE` writes the existing value. The view already contains the
staged result. Comparing it to the payload will miss real edits. For a
last-commit baseline, initialize a cache in `init`, refresh it in `onCompile`
and update it in `afterTransaction`. Multiple commands in a batch share
that baseline. Use `afterTransaction` alone to observe committed changes.

## Schema checks

`lintSchema(schema)` collects static issues for a flat `WtSchema`. `compile()` throws
on the first error. Both check calculation, visibility and validation expressions in
collection templates before the first row exists. Calculation and visibility references
participate in cycle detection. Validation references trigger revalidation.

- Declare `price` in `items.collection.itemSchema`. Use `items[3].price` for a concrete
  field and `items[*].price` inside an aggregate. Row indices start at zero and use
  no leading zeros. Flat schemas and metadata patches reject literal bracketed keys.
- To declare a missing field later, pass `{ allowUnresolvedDependencies: true }` to
  both functions. This preserves syntax, row scope and cycle checks. A bare validator
  name such as `even` can be registered after compilation without this option.

## Determinism and Static Purity Linting

- Pass `clock`, `timeZone` (default `TimeZone.Utc`), and `idGenerator` in `EngineOptions` for reproducible replay across browsers, servers, and workers.
- Given identical schemas, initial states, command sequences, fixed `clock`, `timeZone`, and `idGenerator`, and pure custom functions, two engines produce deeply identical `ChangeSet` values and `exportState()` snapshots.
- Injecting `clock` and `idGenerator` does not control external state read by custom `pure: false` functions.
- `TODAY()` reads the configured clock whenever an expression containing it is evaluated (calculation rules, visibility rules, or validation expressions), formats `YYYY-MM-DD` in the configured `timeZone`, and does not subscribe to wall-clock changes. Bind an explicit date field when you want reactive date updates.
- Functions declare optional `pure?: boolean` metadata (default `true`; built-in `TODAY` is `pure: false`). `pure` is an author-declared static-analysis contract; the engine does not alter scheduling, dependency tracking, or caching based on `pure`.
- Run `lintSchema(schema, { registry })` during CI or authoring to flag calls to `TODAY()` or custom `pure: false` functions (`SchemaLintCode.ImpureFunctionCall`).

## Observability and Diagnostics

- `EvalError` reports the owning field `path`, optional failing reference `dependencyPath`, `phase` (`EvalPhase`), collection `rowKey`, and propagated `dependencyChain`.
- Pass `onTrace` in `EngineOptions` to receive `EvaluationTraceEvent` records (`transactionId`, `triggeredPaths`, `executionPlan`, `evaluatedPaths`, `skippedNoOpCount`, `durationMs`, and `visibilityErrors`). When omitted, tracing performs zero allocations and zero timing calls.

## Numeric Precision Boundary

- Standalone callers can use `new Evaluator(registry, precisionContext?, runtime?, decimal?)`.
  Omit `decimal` for IEEE-754 arithmetic or pass `DecimalOptions` for exact Decimal strings.
  A strict `PrecisionPolicy(false)` follows arithmetic, unary minus and ternary branches.
- Writable Decimal fields accept decimal strings or `null`. Core normalizes input text with the same grammar as `canonicalDecimal(text, options?)`. Standard fields retain JavaScript number semantics.
- `compareDecimal(left, right, options?)` compares two strings
  exactly and returns `-1`, `0` or `1`. For example, `compareDecimal('2', '10')`
  returns `-1`. Use the same `DecimalOptions` as `canonicalDecimal()`.
- Comparison rules inherit Decimal precision from Decimal inputs. An explicit
  `PrecisionMode.Standard` opts out, so `left < right` rejects two Decimal strings.
- Decimal calculations use bounded arbitrary-precision coefficients. Configure `EngineOptions.decimal` to choose input digits, scale, intermediate digits, exponent limits, division scale, and rounding mode.
- Use `DECIMAL(text)` to interpret text as an exact number in Decimal rules. Use `TO_NUMBER(value)` when deliberately converting to a JavaScript number. Use `ROUND(value, scale[, mode])` for an explicit rounding boundary.
- `SchemaLintCode.UnroundedDecimalDivision` flags calculations that can depend on the configured division scale.
- `COUNT(items[*])` counts rows, including empty ones. `items[*]` returns stable row keys
  in numeric index order. `COUNT(items[*].price)` counts non-null prices.
- Call `migrateLegacyDecimalState(snapshot, targetSchema, options?)` before importing a snapshot from 0.1 with legacy numeric inputs.

## Validation

Read current calculation readiness with `validation.getValidationStatus(paths?)`. It includes pending work, invalid edits, evaluation errors, and missing scoped fields. Use `subscribeToValidationStatus(listener)` for updates and `getValidationSummary()` for submit-time validation.

Rules run independently. To avoid two issues for an empty required field,
pair `ValidationRuleName.Required` with a guarded rule such as
`value == null || value == '' || LEN(TRIM(value)) >= 12`. Check for the empty
string before trimming so spaces alone still fail the length check.

With `HiddenValueBehavior.Reset`, hiding a field clears a stored value to
`null`, including when a field starts hidden on compile or import. Showing it
again leaves it cleared, even if the schema specified `value: false`.

Compose `WtValidation` around any `WtEngine` when your schema includes `validations`.

```typescript
import { WtEngine, WtValidation } from '@welltaut/core';

const engine = new WtEngine();
const validation = new WtValidation(engine);
validation.registerValidator('even', (val) => typeof val === 'number' && val % 2 === 0);

engine.compile({
  qty: {
    value: 3,
    validations: [
      { rule: 'value > 0', message: 'Must be greater than zero' },
      { rule: 'even', message: 'Must be an even number' },
    ],
  },
});

const result = validation.validateField('qty');
```

- Validation rules can reference the field path, the `value` alias, built-in validators (`required`, `requiredTrue`, `email`), or custom validators registered via `registerValidator()`.
- Call `registerValidators(entries)` to install several named validators atomically.
  The last entry wins for a repeated trimmed name. A blank name rejects the entire group.
- Hidden fields are skipped during validation.
- Every visibility rule requires an explicit `onHide` policy of `omit`, `preserve`, or `reset`.

## Framework adapters

Import `FieldDraftChange`, `subscribeToDraftChanges`, `subscribeToEditReset`,
`lookupAdapterField`, `AdapterFieldLookup`, `AdapterRowAncestor`,
`hasValidationRule`, `rebindOwnedHistory` and `migrateHistoryToEngine` from
`@welltaut/core/adapter`. These helpers let a UI observe local edits and silent schema
changes, inspect one field without cloning the schema, and move history when it replaces an
engine. Both ESM and CommonJS are supported.

`lookupAdapterField(engine, path)` is committed-only. It returns `undefined` when the
engine is uncompiled, destroyed, missing the field, or inside any active transaction or
preview. This includes nested batches and preview projection callbacks.

Use `compileWithExtensions(validation, schema, options)` from the same entry point to
compile with functions, validator entries and plugins. Core checks declarations and
Decimal defaults before plugin setup. Core installs validators before
compile listeners run. Failed attempts dispose the plugins they initialized. Custom
function registries can implement `captureRegistrationRollback()` to undo registrations
if initial evaluation fails.

After compiling the exact saved runtime declarations, use `restoreOwnedState(engine, state)`
to restore inputs and row keys without running plugin derivations again. Use
`attachRestoredPlugins(engine, plugins)` to initialize the new plugins and deliver
the compiled schema to them.

## Bounded patterns

`checkPattern(source)` checks syntax and size. `testPattern(text, source)`
returns an `EvalResult<boolean>` using the same bounded search as `MATCH`.
For example, `testPattern('HW-01', '^[A-Z]+-[0-9]+$')` returns
`{ ok: true, value: true }`. The matcher counts UTF-16 units. It accepts
up to 200 units of source and 16,384 units of input. Lookaround and lazy
repetition are unsupported. Invalid literals fail compilation or patching
even in unused branches. Inspect `error.patternProblem` on a dynamic
failure. Bound total rule evaluations, rows and requests separately.

## Collection ordering

`getPresentationRows('items')` returns an immutable
display list. Use each entry's `key` with `moveItemByKey('items', key, 0)` to
move it to the front. Its `index` still identifies the field path. Numeric
`getCollectionRows` and wildcards keep their order. Watch `orderChangedPaths`
even when the change has no value entries.

Use `{ positionBindings: true }` with both `compile` and `lintSchema` for
`$position`, `$parent.position` and higher ancestors. Leave it off when
`$parent.position` should continue to read an ordinary parent field.

## Structured data

Use a compiled `WtEngine` to read or write domain JSON.

```ts
import { WtEngine, importStructuredData, toStructuredData } from '@welltaut/core';

const engine = new WtEngine();
engine.compile({
  'customer.name': {},
  items: { collection: { itemSchema: { qty: {}, total: { rule: 'qty * 5' } } } },
});
importStructuredData(engine, { items: [{ qty: 2 }] }, { mode: 'replace' });
const change = importStructuredData(engine, { customer: {} }, { mode: 'patch' });
// change.presenceChangedPaths contains 'customer'
const inputs = toStructuredData(engine, { includeComputed: false });
// { customer: {}, items: [{ qty: 2 }] }
```

`toStructuredData` reads committed state. Its frozen output includes computed
values by default. An included error fails the read. Hidden `omit` cuts a
branch. Empty groups and lists remain distinct from absent ones. A full
display document may contain computed fields that import will reject.

`replace` clears omitted inputs and containers. `patch` keeps them. Either
mode replaces each supplied list with fresh keys in dense slots, even for
equal data. Use keyed edits to preserve drafts and pending checks.
`applyDefaults: true` fills omitted inputs inside a replacement, including
new rows. It never creates missing parents. Explicit null wins.

Use parsed JSON with declared inputs and canonical Decimal strings. Core
rejects unknown names, computed writes, unsafe integers, shared containers
and ordinary accessors. Proxy traps can run during reflection. Check
`presenceChangedPaths` and `orderChangedPaths` even when `changes` is empty.
Import participates in a batch as a savepoint. Only the outer commit emits.
Use V2 snapshots to preserve row identity, hidden inputs and sparse order.

## State Persistence and Migrations

`exportState()` returns the last committed state, even in a batch or preview.
Core writes V2 snapshots with numeric `rowKeys`, display `order` and
`presentContainers`. Upgrade V1 readers first. Preserve a separate V1 backup.
When remapping a saved key, update both the row map and its order permutation.

When upgrading legacy field names, rename literal bracketed keys in the schema and
snapshot before Decimal conversion or import. For example, `renamePath(state, 'rates[USD].items', 'usdRates.items')`
moves a collection and its rows to an unused path. V1 skips malformed paths. V2 rejects them.

1. Persist your schema version alongside `engine.exportState()`.
2. On load, compile the target schema, run `applyMigrations(savedState, targetSchema, targetVersion, steps)` (or the 5-argument overload `applyMigrations(savedState, targetSchema, fromVersion, targetVersion, steps)`) if the saved state came from an older schema version, and call `engine.importState(migrated.state)`.
3. To retain undo and redo across a schema change, call
   `history.migrate({ kind: MigrationPolicyKind.Transform, transform }, () => engine.compile(nextSchema, options))`.
   Stamp every transformed checkpoint with the target `schemaVersion`. After recompilation,
   `migrate()` rejects any mismatch with `HISTORY_SCHEMA_VERSION_MISMATCH`.
   A normal compile clears attached history.
   If migration fails after compilation, retry from the original checkpoints with
   `history.migrate(correctedPolicy)`.
   The first new edit starts fresh history and can be undone to the recompiled state.

V1 applies defaults to missing inputs. V2 keeps them absent. Pass `applyDefaults`
to `importState()` to override the default for either format.

`EngineHistory` restores runtime `PATCH_METADATA` changes, including added fields and the rules
and validators on a deleted row. These declarations live in memory. Both file formats contain
only state, so compile the same field definitions when loading a snapshot in a fresh engine.
Transforms within one compilation preserve the declarations on surviving fields,
including when row membership changes. Recompiling uses the new schema's definitions.

## License

MIT
