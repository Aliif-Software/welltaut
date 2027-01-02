# API Reference

This reference covers `0.3.1`.
See the [migration guide](./docs/MIGRATION-0.3.md) before writing V2 snapshots.

## `@welltaut/core`

### `WtEngine`

Computation engine for rule compilation, dependency tracking, and transactional state updates.

```typescript
type BatchCallback<Result = unknown> = (
  dispatch: (command: ActionCommand) => void,
) => Result & (Extract<Result, PromiseLike<unknown>> extends never ? unknown : never);

interface PreviewView extends ReadonlyEngineView {
  getCollectionRows(collectionPath: string): readonly CollectionRowEntry[];
  getPresentationRows(collectionPath: string): readonly CollectionRowEntry[];
}

type PreviewCallback<Result> = (
  view: PreviewView,
  changeSet: ChangeSet,
) => Result & (Extract<Result, PromiseLike<unknown>> extends never ? unknown : never);

class WtEngine implements IWtEngine {
  constructor(options?: EngineOptions);

  registerFunction(
    name: string,
    arity: FunctionArity,
    evaluate: FunctionCallback,
    options?: FunctionRegistrationOptions,
  ): void;
  compile(schema: WtSchema | AuthoringSchema, options?: CompileOptions & SchemaTransformOptions): void;
  dispatch(command: ActionCommand): ChangeSet;
  batch<Result>(fn: BatchCallback<Result>): ChangeSet;
  execute(commands: ActionCommand[]): ChangeSet;
  preview(commands: ActionCommand[]): ChangeSet;
  withPreview<Result>(commands: ActionCommand[], project: PreviewCallback<Result>): Result;
  subscribe(listener: (cs: ChangeSet) => void): () => void;
  subscribeToCompiles(listener: () => void): () => void;
  registerPlugin(plugin: WtPlugin): void;
  destroy(): void;

  getBlackboard(): ReadonlyBlackboard;
  getCollectionLimits(): {
    readonly maxCollectionRows: number;
    readonly maxTotalCollectionRows: number;
    readonly maxCollectionIndex: number;
  };
  getSchema(): WtSchema;
  getCompileRevision(): number; // Advanced wrapper support for detached history
  getSchemaRevision(): number;
  getSchemaVersion(): string | undefined;
  updateRuntimeCallbacks(
    options?: Pick<EngineOptions, 'clock' | 'idGenerator' | 'onTrace' | 'onQueuedDispatchError' | 'logger'>,
  ): void;
  getFunctionRegistry(): IFunctionRegistryView;
  isCompiled(): boolean;
  isInTransaction(): boolean;
  isEmitting(): boolean;
  isComputedField(path: string): boolean;
  isDecimalInput(path: string): boolean;
  isDecimalResult(path: string): boolean;
  getDecimalOptions(): DecimalOptions;
  evaluateVisibility(): Record<string, boolean>;
  isFieldVisible(path: string): boolean;
  getVisibilityError(path: string): Readonly<EvalError> | undefined;
  appendItem(collectionPath: string, overrides?: Record<string, EngineValue>): ChangeSet;
  removeItem(collectionPath: string, index: number): ChangeSet;
  removeItemByKey(collectionPath: string, rowKey: string): ChangeSet;
  moveItemByKey(collectionPath: string, rowKey: string, toPosition: number): ChangeSet;
  getPresentationRows(collectionPath: string): readonly CollectionRowEntry[];
  getCollectionRows(collectionPath: string): readonly CollectionRowEntry[];
  getCollectionRowKey(collectionPath: string, index: number): string | undefined;
  resolveCollectionPath(collectionPath: string, rowKey: string, fieldName: string): string;
  explain(path: string): FieldExplanation;
  exportCollectionRows(): Record<string, readonly CollectionRowEntry[]>;
  exportState(): EngineStateV2;
  importState(state: ExportedEngineState, options?: ImportStateOptions): ChangeSet;
}

interface EngineLogger {
  warn?(message: string): void;
  error?(message: string, error?: unknown): void;
}

interface EngineOptions {
  readonly blackboard?: IBlackboard;
  readonly registry?: IFunctionRegistry;
  readonly maxReentrantQueueDepth?: number;
  readonly maxDerivationPasses?: number;
  readonly maxHiddenResetPasses?: number;
  readonly maxCollectionRows?: number;
  readonly maxTotalCollectionRows?: number;
  readonly maxCollectionIndex?: number;
  readonly maxDerivedCommands?: number;
  readonly defaultPrecision?: PrecisionMode;
  readonly decimal?: DecimalOptions;
  readonly clock?: () => number;
  readonly timeZone?: string;
  readonly idGenerator?: () => string;
  readonly onTrace?: (event: EvaluationTraceEvent) => void;
  readonly onQueuedDispatchError?: (command: ActionCommand, error: unknown) => void;
  readonly logger?: EngineLogger;
}

interface CompileOptions {
  positionBindings?: boolean;
  schemaVersion?: string;
  allowUnresolvedDependencies?: boolean;
}

interface FunctionRegistrationOptions {
  readonly pure?: boolean;
}
```

- Register custom functions before calling `compile()`.
- `FunctionArity` is a discriminated union with `exact`, `range`, and `variadic` variants.
- Use the exported `ArityKind`, `FunctionMode`, `FunctionName`, `TimeZone`, `DateConstant`, `EvalPhase`, and `SchemaLintCode` constants instead of raw strings.
- `EngineOptions.defaultPrecision` sets the engine-wide default `PrecisionMode` (`PrecisionMode.Standard` or `PrecisionMode.Decimal`) for fields without an explicit `field.precision`. Individual fields can override with explicit `field.precision`.
- Unannotated rule fields (`field.precision === undefined`) automatically promote to `PrecisionMode.Decimal` when any direct, transitive, or wildcard dependency resolves to `PrecisionMode.Decimal`, while honoring explicit `PrecisionMode.Standard` opt-outs.
- Wildcard arrays follow numeric row indices, from the outermost collection inward. For example,
  `items[2]` precedes `items[10]` even when row 10 was created first. If several rows fail, the
  first error in that order propagates to the calculation.
- Wildcard precision promotion scans matching rows independently of declaration order. If no rows match, Core follows rule dependencies in the nearest applicable `itemSchema`, including siblings, nested collections, `$parent` references and root fields.
- `WtEngine.getSchemaRevision()` advances on schema entry changes, including repeated identical metadata patches. Use the [adapter schema counter](#committed-adapter-snapshots) for committed declaration and binding changes. `WtEngine.exportCollectionRows()` returns committed row key mappings without cloning blackboard values.
- `IWtEngine` includes `isComputedField(path)` and `updateRuntimeCallbacks(options?)`.
  Use the former to check whether the live declaration has a calculation rule.
- `EngineOptions.clock` defaults to `() => Date.now()`, and `EngineOptions.idGenerator` overrides transaction ID generation.
- `updateRuntimeCallbacks()` replaces the clock, transaction ID generator, trace callback, `onQueuedDispatchError`, and `logger` on the current engine. Omitted `clock`, `idGenerator`, `onTrace`, and `onQueuedDispatchError` callbacks return to their defaults; an omitted `logger` keeps the existing logger. Clock-dependent rules use the new clock when they next evaluate.
- `EngineOptions.timeZone` defaults to `TimeZone.Utc` (`UTC`) and is validated as an IANA time zone at construction (invalid zones throw `WtProtocolError` with `ErrorCode.InvalidTimeZone`).
- Given identical schemas, initial states, command sequences, fixed `clock`, `timeZone`, `idGenerator`, and deterministic custom functions, two engines produce deeply identical `ChangeSet` values and `exportState()` snapshots. Injecting `clock` and `idGenerator` does not control external state read by custom `pure: false` functions.
- `FunctionRegistrationOptions.pure` (and `FunctionDefinition.pure` / `WtFunctionRegistration.pure`) defaults to `true`. Built-in `TODAY` is marked `pure: false`. The engine trusts this static-analysis declaration and does not alter runtime scheduling or caching based on it.
- `EngineOptions.onTrace` is an opt-in per-transaction profiling callback. `durationMs` uses wall-clock `performance.now()`, never mutates state, and performs zero allocations when omitted.
- `EngineOptions.logger` defaults to `console` for warnings and non-fatal listener or trace errors (pass `{}` for silent logging). `EngineOptions.blackboard` and `EngineOptions.registry` override the default `InMemoryBlackboard` and `FunctionRegistry.createWithBuiltins()`.
- `preview(commands)` runs commands inside an isolated transaction frame (including plugin `deriveCommands`, recomputation, `HiddenValueBehavior.Reset` cascades, and `visibilityChanges`), returns the `ChangeSet`, and rolls back completely.
- Neither `preview()` nor `withPreview()` writes to the blackboard, mutates `visibilityCache` or `rowKeySeq`, consumes `idGenerator`, notifies subscribers or `EngineHistory`, calls `afterTransaction` or `onTrace`, or cancels async validations. Both throw `ErrorCode.ReentrantTransaction` during `emit()` and `ErrorCode.TransactionAlreadyActive` inside an active transaction.
- `compile(schema, options?)` validates authoring transforms and schema metadata before mutating engine state and restores the prior compiled state, values, visibility snapshot, and `schemaVersion` if recompilation throws.
- Compilation checks calculation, visibility and validation expressions, including templates
  with no rows. The default rejects unknown field references with `COMPILE_UNDEFINED_IDENTIFIER`.
  A bare validation name can still be registered after compilation.
- For fields declared later by metadata patches, pass `{ allowUnresolvedDependencies: true }`
  to both `compile()` and `lintSchema()`. This defers unresolved field references to runtime.
  Syntax, metadata, row scope and cycles are still checked.
- `importState(state, options?)` rejects differing defined `schemaVersion` values with `ErrorCode.SchemaVersionMismatch` unless `{ allowSchemaVersionMismatch: true }` is passed.
- `importState()` restores collection rows and editable values, then recomputes dependents.
  V1 applies schema defaults to missing inputs. V2 preserves missing inputs. Set
  `applyDefaults` explicitly to override either policy. History uses `false`.
  Newly created rows keep defaults available for a later reset. Omitted inputs with no
  previous value produce no `DELETE` command or `deletedPaths` entry. Omitting a stored
  input still deletes its value.
- An existing row key can identify a partially declared row. Import fills missing template fields and keeps existing metadata patches. A V2 row already declared without its nested collection registry remains partial when the file also lacks that registry. Calculations, visibility and validation use the restored siblings before falling back to root fields. A new dependency cycle rolls back the import.

### Ordering a collection

Each row has a stable key, a numeric slot and a display position. Use the key
as a UI identity. Use the slot in field paths. Use the position for display
and rules that depend on rank. A move leaves numeric order, `$index`,
`$item.index`, ancestor indices, wildcard projections and first-error selection intact.

```typescript
const engine = new WtEngine();
engine.compile(
  {
    items: {
      collection: {
        itemSchema: {
          price: {},
          weighted: { rule: 'price * ($position + 1)' },
        },
      },
    },
    total: { rule: 'SUM(items[*].weighted)' },
  },
  { positionBindings: true },
);
engine.appendItem('items', { price: 10 });
engine.appendItem('items', { price: 20 });
const second = engine.getCollectionRowKey('items', 1);
if (second !== undefined) engine.moveItemByKey('items', second, 0);
// Numeric slots stay [0, 1]. Display slots become [1, 0]. The total falls from 50 to 40.
const display = engine.getPresentationRows('items');
```

- A fresh compile or V1 load starts in ascending slot order. Appends use the
  highest live slot plus one, or zero for an empty collection. A newly declared
  sparse slot also goes to the display end. Removing a row closes the display
  gap and retires its child lists. Reusing a slot gives it a fresh key.
- `toPosition` is the final zero-based rank. It must be a safe integer
  within the current list. `InvalidCommand` distinguishes a bad collection
  (`collection`), a blank, foreign or stale key (`rowKey`) and an invalid
  destination (`position`). The command checks the current transaction frame.
  A same-rank request can trigger a plugin derivation. The move itself is silent.
- `getPresentationRows()` returns a frozen list of frozen entries. Repeated reads
  share the reference until that collection changes. Reading one list leaves
  other lists alone. A pure move preserves the numeric list reference.
  Staged reads see the current permutation. Rollback, preview exit and a net
  inverse restore the original committed reference.
- A committed reorder emits once even with empty `changes`. Read
  `change.orderChangedPaths ?? []` for membership and order changes, including
  removed nonempty descendant lists. Paths occur once in first-touch order.
  A net inverse omits the property. Watch the engine subscription for order
  changes because a move leaves `getSchemaRevision()` unchanged.
- `positionBindings` defaults to `false`. Enable it consistently in compilation,
  schema linting and owned adapter options. `$position` reads this row's rank,
  `$parent.position` the enclosing row's rank and `$parent2.position` the next
  ancestor. All use Standard integers. The opt-in rejects `$item.position`,
  padded levels, `$parent0`, `$parent1`, missing scopes and collisions with
  existing lookup targets. Compilation reports `CompileInvalidMetadata` with
  `positionScope` or `positionCollision`. Lint reports `InvalidFieldMetadata`.
  With the option off, `$parent.position` keeps its ordinary field meaning.
- Every shifted rank can affect calculations, visibility and validation, including
  child rules that read an ancestor. A validation can change with no input writes.
  Rank alone keeps drafts and pending async requests on the same key. Use a
  declared position expression for rank checks. Core cannot infer an opaque
  callback's dependencies on external list order.
- The concrete engine supplies both methods. Check for them before offering
  moves through an older `IWtEngine` implementation. `PreviewView` requires
  `getPresentationRows()` for the lifetime of the projection.

### Structured domain data

Use these functions from `@welltaut/core` or `welltaut` with a compiled
`WtEngine`. They add no methods to `IWtEngine`.

```ts
type StructuredValue = Primitive | readonly StructuredValue[] | StructuredData;

interface StructuredData {
  readonly [key: string]: StructuredValue;
}

interface StructuredExportOptions {
  readonly includeComputed?: boolean;
}

interface StructuredImportOptions {
  readonly mode: 'replace' | 'patch';
  readonly applyDefaults?: boolean;
}

declare function toStructuredData(engine: WtEngine, options?: StructuredExportOptions): StructuredData;

declare function importStructuredData(engine: WtEngine, data: unknown, options: StructuredImportOptions): ChangeSet;
```

#### Export a document

```ts
import { WtEngine, PrecisionMode, importStructuredData, toStructuredData } from '@welltaut/core';

const engine = new WtEngine();
engine.compile({
  'quote.note': {},
  'quote.lines': {
    collection: {
      itemSchema: {
        amount: { precision: PrecisionMode.Decimal },
        double: { rule: 'amount * 2' },
      },
    },
  },
});

importStructuredData(engine, { quote: { lines: [{ amount: '10.50' }] } }, { mode: 'replace' });
importStructuredData(engine, { quote: { note: null } }, { mode: 'patch' });

const display = toStructuredData(engine);
// { quote: { lines: [{ amount: '10.5', double: '21' }], note: null } }
const inputs = toStructuredData(engine, { includeComputed: false });
// { quote: { lines: [{ amount: '10.5' }], note: null } }
```

`toStructuredData` returns a detached, deeply frozen tree of ordinary objects,
arrays and primitives. It reads committed results without evaluating rules,
calling validators or plugins, starting requests or publishing changes. It
throws `TransactionAlreadyActive` inside an active frame. Use `withPreview`
for staged reads.

When an input and a calculated field share an array, each occurrence gets
its own frozen copy. The same applies to shared nested arrays. Each copy
counts toward the output limits. A cycle fails the projection.

Dotted prefixes form objects. Only live collection rows appear, in presentation
order. A row at `quote.lines[8]` can be the first object in `quote.lines`.
An empty row stays `{}`. No placeholders, sparse slots, keys, errors or
metadata travel in the document.

- Computed fields are included by default. With `includeComputed: false`,
  skip those fields and their diagnostics. Skip absent containers and all
  descendants of a pruned ancestor. A calculation alone cannot create a group.
- For each visited field, check visibility errors before applying `onHide`.
  Hidden `omit` cuts off the whole projected branch. Hidden `preserve` and
  `reset` expose stored values, including null after an input reset. Computed fields keep their rule result. A group policy
  leaves the flat visibility of its descendants unchanged.
- Omit missing values. Keep stored `null`, `false`, zero and empty strings.
  Present containers with no included children stay `{}` or `[]`. An included
  calculation error or visited visibility error fails the entire projection.

#### Import a document

Supply an explicit mode. Core rejects unknown keys and any computed input,
including null or the current result. Passing `display` from the example
fails at `/quote/lines/0/double`. Pass `inputs` to write only inputs.

| Payload                     | `replace`                                             | `patch`                                                           |
| --------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------- |
| Missing input               | Delete the stored node.                               | Keep it.                                                          |
| Explicit null               | Store null at a leaf. Reject null for a container.    | Same.                                                             |
| Missing group or collection | Remove its inputs and rows. Clear presence.           | Keep the entire subtree.                                          |
| Empty object                | Mark present and clear omitted inputs and containers. | Mark present and keep omitted children. A root `{}` does nothing. |
| Empty collection            | Mark present and remove all rows.                     | Same.                                                             |
| Nonempty collection         | Replace all rows and descendants in payload order.    | Same, including omissions within each new row.                    |

`applyDefaults` defaults to `false`. With `true`, fill omitted inputs with
declared defaults in a replacement region at its root, in present objects and
in new rows. A patch applies defaults only inside supplied collection rows.
Explicit null wins. Defaults never create a missing parent or row.

Every supplied collection receives new keys and slots starting at zero,
even for equal contents. The item template governs new rows, including
Decimal precision. Existing slot overrides retire with their row. Use keyed
edits and moves to retain identity. Replacement discards affected drafts and
pending checks at commit. Patching elsewhere preserves them unless a normal
rule or command affects them. Hidden input writes follow the usual visibility
and reset pass. A successful import can leave calculation errors. Check
validation readiness before submission.

#### Transactions and plugins

Core validates and copies the payload and options before sending commands.
It counts final rows including untouched collections. It visits object keys
in ascending UTF-16 order and arrays in ascending index order. All planned
removals run first, from the end of each display list. Appends and scalar
writes follow in traversal order. Plugins receive the usual commands with
`CommandOrigin.System`. Presence changes alone produce no command.

Derivations can write other inputs and affect unrelated regions. They cannot
overwrite or delete an explicit input, write or reset a field under an
omitted replacement parent, reset a targeted subtree, redefine a target,
change a replacement list, or restore another document or snapshot mid-import. This applies to earlier and later targets. Normal calculations
and visibility resets still run. A conflict aborts the operation with
`targetChanged`. Plugins must manage their own external side effects.

A standalone call returns the frozen commit result. Inside `batch` it runs
as a savepoint and returns the usual empty nested change set. Only the outer
commit publishes. A failed import rolls back its own work even if the caller
catches the error and continues the batch. Import is unavailable during
emission, preview and preview projection.

#### Values, limits and diagnostics

For import, use a decoded object with ordinary or null prototype and only enumerable
own string data properties. Arrays must be dense standard arrays with only
indices and length. Core rejects accessors without reading ordinary getters.
It rejects cycles, shared objects or arrays, symbols, custom prototypes and
`undefined`. Options follow the same rules. Unknown options and non-boolean
flags fail. Core accepts no raw JSON text. Use a trusted decoder and reject
duplicate names upstream when needed. A decoder can already have collapsed
duplicates. JavaScript reflection can run Proxy traps.

- Keys must be nonempty and contain no whitespace, dots or brackets. `__proto__`,
  `prototype` and `constructor` are reserved. Ambiguous flat declarations
  such as both `a` and `a.b`, or numeric paths with no real collection
  owner, fail on structured use.
- A Standard leaf accepts primitives and nested arrays of primitives.
  Objects in arrays require a declared collection. Numbers must be finite
  and integral values must be safe integers. Fractions use JavaScript
  precision. Both directions normalize negative zero to zero.
- A Decimal input accepts null or text accepted by the engine's Decimal
  parser with its configured digit, scale and exponent limits. Number
  inputs fail. Decimal results and stored amounts keep canonical text.
- Both directions limit depth to 64 (root zero), nodes to 1,000,000
  including the root, and keys plus string values to 16,777,216 UTF-16
  code units. Each name allows 256 units and each concrete path 4,096.
  Projection checks the emitted tree. Even a legal flat value can fail.
  Configured collection and slot limits still apply.

For document errors, inspect `WtProtocolError.details` for `operation`,
`reason`, a JSON Pointer (`pointer`) and the resolved concrete `path` when
available. A pointer uses dense offsets and escapes `~` as `~0` and `/` as
`~1`. For example, `/quote/lines/0/amount` may refer to
`quote.lines[8].amount` on export. The root pointer is the empty string.

| `ErrorCode`               | `details.reason`                                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `InvalidCommand`          | `mode`, `options`, `json`, `key`, `shape`, `unknownKey`, `number`, `decimal`, `resource` or `targetChanged` |
| `ReadOnlyComputedField`   | `computed`                                                                                                  |
| `CollectionLimitExceeded` | `resource` for a planned row, slot or row key limit                                                         |
| Original evaluation code  | `evaluation` with a detached `details.error`                                                                |

Resource diagnostics include `actual`, `limit` and `units`. Normal command
and transaction guards keep their own error contracts.

Use `exportState()` and `importState()` with equivalent declarations to
preserve sparse keys, slots, display order, container presence and hidden
inputs. An input-only document can reproduce its canonical projection with
equivalent templates, stable visibility, deterministic rules and defaults
off. Hidden omissions, concrete overrides, slot-sensitive rules, new keys
and resets can all change a round trip.

### Projecting a scenario

Use `preview(commands)` for a sparse `ChangeSet`. Use `withPreview(commands, project)`
to read the whole scenario before rollback. Core runs derivations, computes pending
rules, applies hidden resets and prepares visibility changes before calling
`project(view, changeSet)`. The method returns the callback result.

```typescript
import { CommandType, WtEngine } from '@welltaut/core';

const engine = new WtEngine();
engine.compile({
  currency: { value: 'USD' },
  risks: { collection: { itemSchema: { cost: { value: 0 } } } },
  total: { rule: 'SUM(risks[*].cost)' },
});
engine.appendItem('risks', { cost: 100 });

const scenario = engine.withPreview(
  [{ type: CommandType.AppendItem, path: 'risks', payload: { cost: 25 } }],
  (view, changeSet) => ({
    currency: view.getValue('currency'),
    total: view.explain('total').value,
    costs: view.getCollectionRows('risks').map(({ index }) => view.getValue(`risks[${index}].cost`)),
    errors: changeSet.errors,
  }),
);
```

`scenario.total` is `125`. The committed total stays `100`. Use each row's
`index` to read its fields, since a removal can leave gaps. Keys allocated
only in a preview are provisional. Keep them out of persistent ID maps.

- `PreviewView` provides `isCompiled`, `getValue()`, `explain()`, `isFieldVisible()`,
  `getCollectionRows()` and `getPresentationRows()`. Value nodes and explanations are detached. Row
  entries and the change set are frozen. Reading a field does not copy the
  full blackboard.
- Return data synchronously. The view expires when the callback returns or
  throws. Every later read throws `ErrorCode.NoActiveTransaction`, even during
  another preview. A thrown callback error propagates after rollback.
- A returned promise or thenable causes a synchronous `ErrorCode.InvalidCommand`.
  Core observes its rejection. It cannot cancel external work started by the
  callback. Keep the projection free of side effects. Writes through the same
  engine are blocked during projection. Adding or removing a listener with
  `subscribe()`, `subscribeToCompiles()` or their unsubscribe callbacks throws
  `ErrorCode.InvalidCommand` and leaves existing subscriptions intact.
- In React, use `wt.engine.withPreview(commands, project)`. In Angular, call
  `WtEngineService.withPreview(commands, project)`. Neither publishes UI state.
  The method is always present on `WtEngine` and optional on `IExecutionEngine`
  and `IWtEngine` for compatibility with custom implementations.

### Synchronous batches

`engine.batch(callback)` runs synchronously. Await external work before opening the
batch. The callback can return an ordinary value, which Core ignores. TypeScript
rejects inferred promise returns. At runtime a returned promise or thenable causes
rollback and a synchronous `ErrorCode.InvalidCommand` error. Core handles the
rejection of the returned promise. It cannot cancel unrelated work started by the
callback.

Use the supplied dispatcher only while its own callback and transaction frame
are active. It expires on return, throw or engine destruction. Calling it after
`await`, during a different batch or after recompilation throws
`ErrorCode.NoActiveTransaction` before inspecting the command.

If a supplied dispatch fails, the batch must roll back. Further calls through
that dispatcher and the batch itself rethrow the first error, even if the
callback catches it. To recover from an optional group of commands, put them in
a nested `batch()` and catch the error around that call. After the inner rollback,
the outer dispatcher is usable again. Only the outermost commit publishes changes.

`execute()` and `batch()` defer affected calculations until a read needs them
or the outermost transaction commits. For example, changing 100 prices and then
reading `engine.explain('total').value` evaluates `SUM(items[*].price)` once.
Reading the total after each edit evaluates it after each edit. The plugin view
also sees staged results during `deriveCommands`. The public `getBlackboard()`
continues to expose committed values.

`exportState()` and `exportCollectionRows()` return the last committed state,
including during nested batches and preview callbacks. Use the preview view or
`getCollectionRows()` to inspect staged rows. A history checkpoint taken inside
a batch also captures the last committed values, declarations, row order and
container presence. To save a batch's result, export after the outer batch returns.

If a custom function throws while resolving a staged read and the callback
catches the error, the failed calculation and its dependents remain pending.
The engine retries them at the next relevant read or at commit. An exception
at commit rolls back the transaction.

With `onTrace` enabled, `triggeredPaths` reports the paths touched by commands.
`evaluatedPaths` records each actual calculation. A path can appear once for many
writes or appear again after an intervening read and another write.

React's `wt.batch()` follows the same contract and returns a `ChangeSet`.
Angular's `WtEngineService.batch()` follows the same contract and returns `void`.

### `Evaluator` and `PrecisionPolicy`

Use `new Evaluator(registry, precisionContext?, runtime?, decimal?)` with an
`IFunctionRegistryView`. The third argument supplies an optional `EvalRuntimeContext`.
The fourth accepts `DecimalOptions` or the arithmetic instance that Core uses internally.
The 0.1 `NumericAdapter`, `NumericMode`, `Ieee754Adapter` and `ScaledBigIntDecimalAdapter`
exports have been removed.

```typescript
import { Evaluator, FunctionRegistry, Parser } from '@welltaut/core';

const registry = FunctionRegistry.createWithBuiltins();
const standard = new Evaluator(registry);
const exact = new Evaluator(registry, undefined, undefined, { divisionScale: 12 });
const expression = new Parser().parse('0.1 + 0.2');
if (expression.ok) {
  standard.evaluate(expression.node, {}); // { ok: true, value: 0.30000000000000004 }
  exact.evaluate(expression.node, {}); // { ok: true, value: '0.3', decimal: true }
}
```

Pass `{}` in the fourth position for the default exact limits. Decimal input nodes carry
`{ kind: 'value', value: '1.25', decimal: true }`. A string without the Decimal marker
remains text. Standard arithmetic uses JavaScript numbers.

An optional `NumericPrecisionContext` supplies a `policy` and `getPrecision(path)`.
With `new PrecisionPolicy(false)`, a Standard expression such as `(a + b)`, `-a` or
`(flag ? a : b)` combined with a Decimal field produces `EVAL_TYPE_MISMATCH`.
Arithmetic combines the precisions of its operands. A literal leaves the other operand's
precision intact. Only the selected branch of `?:` or `IF` contributes precision.
`COALESCE` uses the first non-null result. Strict checks follow the value arguments
of `ABS`, `ROUND`, `FLOOR`, `CEIL`, `MIN`, `MAX`, `SUM`, `AVG`, `MOD`,
`POWER` and `SQRT`. Predicates and rounding options do not set result precision.
Inside iterator predicates and projections, `$item` takes the precision of the innermost
source. `SUM_IF` uses the source precision or the projection's precision when provided.
`TO_NUMBER` produces Standard precision and `DECIMAL` produces Decimal precision.
Enabling promotion permits mixed operands. For a standalone evaluator,
the fourth argument selects the arithmetic. `WtEngine` enables promotion and selects
the evaluator from the schema and its dependencies. A call to the built-in
`DECIMAL(text)` selects exact arithmetic for that calculation, visibility rule or
validation expression even on a default engine. An explicit
`precision: PrecisionMode.Standard` disables promotion by the call itself.
Visibility and validation still use exact arithmetic when they depend on a
Decimal field. For example, a Standard text field can use
`price >= DECIMAL("100")` when `price` is Decimal. Evaluating `DECIMAL` in Standard arithmetic fails with `EVAL_TYPE_MISMATCH`.

Additional precision, parser, and draft exports from `@welltaut/core`:

- `IPrecisionPolicy`: interface implemented by `PrecisionPolicy`.
- `IEvaluator`: interface implemented by `Evaluator`.
- `ParserOptions`, `ParserBinaryOperator`, `BinaryOperatorConfig`, `Associativity`: parser configuration types exported alongside `Parser`.
- `RoundingMode`: `RoundingMode.HalfUp` (`'half-up'`), `RoundingMode.HalfEven` (`'half-even'`), `RoundingMode.Floor` (`'floor'`), and `RoundingMode.Ceil` (`'ceil'`).
- `roundFixed` and `roundSignificant`: deterministic decimal rounding helpers accepting a `RoundingMode`.
- `normalizeNumericText`, `parseNumericDraft`, `NumericDraftOptions`, and `NumericDraftResult`: shared numeric draft parsing helpers used by framework controls.

### `compareDecimal`

```ts
import { compareDecimal } from '@welltaut/core';

compareDecimal('0.17996', '0.18'); // -1
compareDecimal('1.20', '12e-1'); // 0
compareDecimal('9007199254740993', '9007199254740992'); // 1
```

`compareDecimal(left: string, right: string, options?: DecimalOptions): -1 | 0 | 1`
compares the exact values without rounding or converting them to JavaScript
numbers. Both `@welltaut/core` and `welltaut` export it. The strings follow
the same syntax and limits as `canonicalDecimal()`. Pass `engine.getDecimalOptions()`
to match a particular engine. Invalid strings raise `DecimalError` with
`EVAL_TYPE_MISMATCH`. Exceeding numeric limits raises `EVAL_NUMERIC_OVERFLOW`.

In a schema, a comparison such as `left < right` inherits Decimal precision
from Decimal inputs even though the result is boolean. Leave the rule's
precision unset or use `PrecisionMode.Decimal`. Explicit `PrecisionMode.Standard`
disables promotion and rejects the string operands with `EVAL_TYPE_MISMATCH`.

### `WtValidation`

Composed validation runtime attached to any `WtEngine` via `new WtValidation(engine)` without subclassing.

- Provides synchronous field validation, pluggable named validators, the `value` alias, async validation merging, and cached per-field slices.

```typescript
class WtValidation {
  readonly engine: WtEngine;
  constructor(engine: WtEngine);
  registerValidator(name: string, validate: CustomValidatorFn): void;
  registerValidators(entries: readonly (readonly [string, CustomValidatorFn])[]): void;
  hasValidator(name: string): boolean;
  validateField(path: string): ValidationResult;
  validateFieldValue(path: string, value: EngineValue): ValidationResult;
  validateAll(): readonly ValidationResult[];
  validatePaths(paths: readonly string[]): readonly ValidationResult[];
  validateSubtree(prefix: string): readonly ValidationResult[];
  setAsyncValidationSource(source: AsyncValidationSource | null): void;
  clearAsyncValidationSource(source: AsyncValidationSource): void;
  getValidationResults(): readonly ValidationResult[];
  getValidationStatus(query: ValidationQuery): ValidationStatus;
  getValidationStatus(paths?: readonly string[]): ValidationStatus;
  withPreview<Result>(commands: ActionCommand[], project: ValidationPreviewCallback<Result>): Result;
  subscribeToValidationStatus(listener: () => void): () => void;
  getValidationStatusRevision(): number;
  setDraft(path: string, draft: FieldDraft | undefined): void;
  getDrafts(): ReadonlyMap<string, FieldDraft>;
  getValidationSummary(): Promise<ValidationSummary>;
  withValidationSummary<T>(consume: (summary: ValidationSummary) => T): Promise<T>;
  getValidationState(path: string): ValidationResult | undefined;
  getFieldSlice(path: string): FieldSlice;
  subscribeToValidations(listener: (results: readonly ValidationResult[]) => void): () => void;
  notifyValidationListeners(notifyStatus?: boolean): void;
  destroy(): void;
}
```

Use `validation.registerValidators([['positive', positive], ['iban', iban]])` to install a
group atomically. Names are trimmed. A blank name rejects the whole group with
`ErrorCode.InvalidValidatorName`. The last callback wins for duplicate names. Omitted
names stay registered. A group produces at most one update for changed results.

Use `validation.getValidationStatus(paths?)` to read live readiness without waiting for async
validation. Pass the input and output paths for the calculation or omit them for the whole form.
Missing requested paths are reported as unavailable. The returned issues carry field paths and
collection row keys where available. Use `validation.setDraft(path, draft)` to report rejected edit
text with its issue. `FieldDraft` contains readonly `text`, fallback `message`, and optional `code`. Set `canonical: true` for numeric drafts that already use the engine's decimal separator.
Read it from `validation.getFieldSlice(path).draft`. The blocking validation issue derives from the
same record and includes the optional code. Pass `undefined` to clear a draft. Use `getDrafts()`
to snapshot rejected edits by path. See
`createWtNumericEditor()` in `@welltaut/angular/runtime` for headless numeric editing. Subscribe
to calculation readiness with `validation.subscribeToValidationStatus(listener)`. Angular provides
`engineService.selectValidationStatus()` and React provides `useWtValidationStatus(validation)`.
A field slice can expose an `evaluationError` alongside its validation result. Recompiling a schema
resets validation state and notifies status, draft, and adapter listeners; it does not notify
`subscribeToValidations()` listeners.
`ValidationMessage` types the user-facing message entries carried by validation results and summaries.

#### Scoped validation

Pass a query to check one step or several regions together.
`validation.getValidationStatus(query)` requires committed state. During
a batch or preview, even `{}` throws `ErrorCode.TransactionAlreadyActive`
with `operation: 'getValidationStatus'`. The no-argument and string-array
overloads retain their existing behavior in batches and engine previews.
For [staged validation](#staged-validation), call the method on the view.

Both `@welltaut/core` and `welltaut` export these types.

```typescript
type ValidationScope =
  | { readonly kind: 'field'; readonly path: string }
  | { readonly kind: 'object'; readonly path: string }
  | { readonly kind: 'collection'; readonly path: string }
  | { readonly kind: 'row'; readonly path: string; readonly rowKey: string };

interface ValidationQuery {
  readonly scopes?: readonly ValidationScope[];
}

const section = validation.getValidationStatus({
  scopes: [
    { kind: 'object', path: 'customer' },
    { kind: 'row', path: 'items', rowKey: selectedKey },
    { kind: 'field', path: 'grandTotal' },
  ],
});
```

| Argument                      | Selection                                                                                                  |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------- |
| No argument or a string array | Existing summary or exact paths in first occurrence order. `['items']` selects only the root.              |
| `{}`                          | All current declarations, including groups and collection roots.                                           |
| `{ scopes: [] }`              | Empty selection. Ready on a live, compiled owner.                                                          |
| `field`                       | One declaration, including a declared group or collection.                                                 |
| `object`                      | A group or dotted prefix, including its own declaration and nested collections. `bill` excludes `billing`. |
| `collection`                  | The root and its live descendants in presentation order, including nested collections.                     |
| `row`                         | One live key in the named collection. Excludes the root. An empty row selects no fields.                   |

The first matching scope determines a field's position. Each declaration
appears once. Parents precede children. Property names follow UTF-16 order.
Use concrete paths such as `items[10].taxes`. A move preserves the slot
and key. A missing target or a retired key produces an `unavailable` issue.
A missing row names the requested key and collection. Multiple missing keys
share the same `errorsByPath` entry.

Use plain objects with only the listed own data properties and dense
arrays. A wrong target kind, wildcard, terminal index, blank key, mixed
array or extra option throws `ErrorCode.InvalidCommand` with
`reason: 'scope'` and a zero-based `offset`. An invalid query envelope
uses offset zero. Ordinary getters are never called.

A query returns a frozen result for each visible selected declaration.
A rule can read a budget outside the selection. Only failures on selected
paths appear. Hidden fields skip ordinary validation, drafts, calculations
and async checks. A failing visibility rule still blocks readiness. Group
visibility applies to the group itself. Issues follow field order, then
incomplete, invalid, unavailable, evaluation and pending. Messages retain
their rule order.

Use `valid` for validation failures, including visible rejected drafts
and current remote rejections. Use `ready` to also require a live compiled
owner, no evaluation errors and current evidence for each selected visible
async registration. A current request appears in `pendingPaths`. A missing
or stale answer blocks readiness without starting work. An opaque async
source cannot certify selected inputs or calculations. Committed reads
omit the optional `unverifiedPaths` property. Existing calls with no
argument or a string array retain their original async behavior.

#### Staged validation

Use `validation.withPreview(commands, project)` to check a proposal before
committing it. The validation instance supplies the validators and drafts.
Both Core package names export these types.

```typescript
type ScopedValidationStatus = ValidationStatus;

interface ValidationPreviewView extends PreviewView {
  getValidationStatus(query?: ValidationQuery | readonly string[]): ScopedValidationStatus;
}

type ValidationPreviewCallback<R> = (
  view: ValidationPreviewView,
  changeSet: ChangeSet,
) => R & (Extract<R, PromiseLike<unknown>> extends never ? unknown : never);
```

For example, check the edited row and the resulting quote total together.
The key stays stable if the user moves the row.

```typescript
const qty = validation.engine.resolveCollectionPath('items', selectedKey, 'qty');
const proposal = validation.withPreview([{ type: CommandType.SetValue, path: qty, payload: 3 }], (view, changes) => ({
  total: view.explain('grandTotal').value,
  changed: changes.changes,
  status: view.getValidationStatus({
    scopes: [
      { kind: 'row', path: 'items', rowKey: selectedKey },
      { kind: 'field', path: 'grandTotal' },
    ],
  }),
}));
```

Pass dense command arrays and plain objects with own data properties.
An active batch or preview throws `TransactionAlreadyActive` before Core
inspects the commands. The entire command list shares a maximum depth of
64 and a budget of 1,000,000 nodes. The list itself is one node at depth
zero. Object keys and string values share 16,777,216 UTF-16 units.
Core copies and counts each occurrence of a shared array or object.
Cycles are invalid. Exceeding a limit throws `InvalidCommand` with
`reason: 'resource'`, `units`, `actual` and `limit` before any command runs.

Core runs the snapshot once. The view reads the final
staged values, visibility, metadata and row order. Pass no argument or
`{}` for every declaration, a string array for exact paths or a query for
merged scopes. An empty array selects nothing. Repeated reads can reuse
synchronous results within the callback. Status and change sets are frozen.

A visible rejected draft still contributes its error. An accepted write,
including an equal value, a reset, a deletion, a recompile or removal of
the row hides that draft for the proposal. A move preserves it. Failed
visibility expressions block readiness even on a hidden field.

| Staged evidence                                | `valid` | `ready` |
| ---------------------------------------------- | ------- | ------- |
| Passing checks or warnings alone               | true    | true    |
| Visible draft or synchronous error             | false   | false   |
| Evaluation error with passing checks           | true    | false   |
| Visible async registration with passing checks | true    | false   |

Preview never starts, cancels or awaits remote work. It ignores committed
answers, including a recent pass for the same value. `pendingPaths` is empty.
`unverifiedPaths` lists visible selected paths with a registration, including
new rows and pending checks. An opaque async source leaves every selected
visible input or calculation unverified. The property is absent when empty.
After accepting an edit, run any required remote checks on the committed
values and check `validation.getValidationStatus(query).ready` before submission.

Keep custom validators synchronous and deterministic. They receive a
detached value and `context.path`. A return of `false` uses the configured
severity. A throw, a thenable or access to `context.engine` produces a
`WT_PREVIEW_VALIDATOR` error even for a warning. Use an expression for
sibling, parent or position dependencies. Committed validators keep their
engine getter.

Use the view for all validation reads in its callback. The owner's typed
query still throws `TransactionAlreadyActive`. Direct result, summary,
slice and legacy status reads there throw `InvalidCommand` with
`reason: 'stagedRead'`. Every validation view reader, including an extracted
method, expires synchronously on return or throw. Later calls throw
`InvalidCommand`. A returned thenable fails with `reason: 'asyncProjection'`.
A disposed validation instance rejects a new preview with `reason: 'disposed'`.
Callback exceptions propagate after rollback.

In any preview, persistent mutations such as registration, drafts,
subscription changes, history edits, async starts or cancellation and
disposal throw `InvalidCommand` with `reason: 'previewMutation'`. Plugins
can still return derived commands. See [migration M5](./docs/MIGRATION-0.3.md#m5-keep-previews-read-only).

#### Validation rule forms

| Rule                   | Behavior                                                                                              |
| ---------------------- | ----------------------------------------------------------------------------------------------------- |
| `required`             | Built-in validator that accepts `0` and `false` and rejects `null`, `undefined`, and `''`             |
| `requiredTrue`         | Built-in validator that accepts only `true`, for consent checkboxes                                   |
| `email`                | Built-in validator checking email format when non-empty                                               |
| Custom named validator | Registered via `registerValidator('iban', (value, ctx) => boolean)` where `ctx` is `{ path, engine }` |
| Expression             | Any valid WellTaut expression where `value` aliases the field under validation (e.g. `value > 0`)     |

- Rules run independently. An empty string can produce both an `incomplete`
  issue from `required` and an `invalid` issue from a minimum length rule.
  To show one issue, let `required` handle missing and empty input.

  ```ts
  const validations = [
    { rule: ValidationRuleName.Required, message: 'Enter a justification' },
    { rule: "value == null || value == '' || LEN(TRIM(value)) >= 12", message: 'Enter at least 12 characters' },
  ];
  ```

  Apply `TRIM` only when checking the length. A guard of `TRIM(value) == ''`
  would also skip the length check for spaces, which `required` accepts.

- `validateField()` and `validateAll()` skip hidden paths.
- Replacing a named validator publishes changed results before status notifications.
  Equivalent results produce no notification. Inside `engine.batch()`, `registerValidator`
  and `registerValidators` take effect immediately and survive rollback. An inner rollback
  defers notifications until the outer batch ends. A successful commit combines the updates.
- On outer rollback, Core restores the schema and values before comparing the original
  and final validators on the restored fields. If a result differs, the affected owner's
  `validation` counter advances once. Its adapter listeners run first, then result listeners,
  then status listeners. Equal results leave all three silent. The rolled-back writes
  produce no `ChangeSet`. Preview derivations reject registration with `reason: 'previewMutation'`.
- Before the first rollback notification, Core updates all affected validation counters
  and discards the failed batch's drafts, async validator registrations and pending requests
  across all validation instances. This includes instances created inside a nested batch.
  Edits queued by listeners run after the rollback notifications.
- Validation follows precision changes even through calculations whose value stays `null`.
- Expression validation rules and custom named validators require strict boolean `=== true` outcomes. Truthy non-boolean values (`"false"`, `[false]`, `1`) fail validation.
- Empty or malformed rules in `rule`, `visibility.rule` or `validations[].rule` fail compilation
  with `COMPILE_INVALID_SYNTAX`, including in collection templates.
- Visibility rules require a strict boolean result (`typeof value === 'boolean'`). Non-boolean values fail closed (`false`) and report `EVAL_TYPE_MISMATCH` to trace and error hooks.
- Synchronous validation outcomes are cached per field and deeply frozen (`ValidationResult`, `ValidationSummary`, `FieldSlice`, and `AsyncValidationService.getResolvedResults()`).
- Cached entries invalidate incrementally on dependency, visibility, and wildcard edits.
- Rules calling `pure: false` functions (such as `TODAY()`) or custom validators reading `ctx.engine` bypass the synchronous cache; self-only custom validators stay cached.
- A failed calculation blocks readiness. Synchronous checks that require its value wait until it recovers. Independent rules still run, and explicit candidate values can still be validated.
- Expression validation resolves `value` to the validated field unless a distinct sibling or root field named `value` takes precedence.
- `getValidationResults()` merges synchronous results with resolved async results (the same list returned by React `validations`).
- `getValidationSummary()` awaits pending async validators and returns `{ valid, ready, results, errorsByPath, evaluationErrors }`, where `ready` is `engine.isCompiled() && valid && Object.keys(evaluationErrors).length === 0`.
- Use `withValidationSummary(consume)` for submit handlers. It waits for pending validators, then calls
  `consume` in the same turn it reads the summary so a queued edit cannot invalidate the submit decision.
- `AsyncValidationSource` implements `waitForPending()`, `getResolvedResults()`, and an optional
  `destroy?(): void` hook. Replacing or clearing the source and disposing `WtValidation`
  call this hook. A teardown exception goes to the engine logger. Subscribers still
  receive the replacement results and status.
- Compilation cancels earlier checks before calling compile listeners. Checks started by
  those listeners belong to the new schema. An exception from a current validator fails
  validation regardless of its message.

### `SchemaTransform` & `AuthoringSchema`

Transforms a versioned authoring schema (`{ version, fields }`, including optional `ui` metadata and collection `schemaRef` definitions) into a flat `WtSchema`, `UiSchema`, and bidirectional `PathMap`.

```typescript
const { coreSchema, uiSchema, pathMaps } = new SchemaTransform({
  schemaRegistry: { LineItem: lineItemSchema },
}).transform(authoringSchema);
```

- `WtEngine.compile()` also accepts an `AuthoringSchema` directly and records its `version` for `getSchemaVersion()` and `exportState()`.
- `ParserOptions.maxDepth` must be an integer of at least 4. Parsing a single literal uses four parser frames.
- Unknown string escapes are syntax errors. Supply custom escapes through `ParserOptions.stringEscapes`.
- Parser number literals support decimal and scientific notation (`1e6`, `1E-3`, `2.5e+4`) and reject malformed exponents (`1e`, `1e+`, `1e2.5`).
- Removing a parent collection row recursively deletes all materialized descendant fields and nested row keys with atomic rollback.
- `items[*]` returns the stable row keys in numeric index order. `COUNT(items[*])` counts
  every row, including rows with an empty item template. `COUNT(items[*].price)` counts
  non-null prices. Nested wildcards such as `orders[*].items[*]` flatten in parent index
  order, then child index order.
- Field names may contain Unicode letters, as in `ürün.fiyat` or `数量`. Whitespace
  anywhere in a segment is invalid. Names are never trimmed. The names `__proto__`,
  `prototype` and `constructor` are reserved at every level, including before an index.
- Flat `WtSchema` keys and `PATCH_METADATA` targets may contain dotted fields and concrete
  rows such as `orders[2].items[0].price`. Each index must be a nonnegative safe integer
  written without leading zeros. Empty segments, literal brackets, standalone `items[0]`
  and wildcard declarations are invalid. Compilation throws `COMPILE_INVALID_METADATA`
  and invalid patch targets throw `WT_INVALID_COMMAND`.
- In `collection.itemSchema`, use dotted field names such as `tax.amount`. Declare a
  nested collection with its own `itemSchema` to introduce another row scope.
- In expressions, `val[0]` indexes the array `val`. You can chain numeric indices at
  the end of a path. For example, `items[0].matrix[0][1]` reads a cell in the first
  row's matrix. Write `items[*].amount` for a column. The parser rejects padded
  indices such as `items[01].amount`.
- `items[*].amount[0]` reads the first element of the ordered wildcard result.
  Removing that row moves the next available amount into position zero. An empty
  result raises `EVAL_OUT_OF_BOUNDS`. Use `items[0].amount` to address row index zero.
- `parseCanonicalPath('orders[2].items[*]')` returns `['orders', 2, 'items', '*']`.
  `createCanonicalPath()` converts those parts back to a string. Both helpers throw
  `COMPILE_INVALID_METADATA` on malformed paths. `SchemaTransform.validatePath()`
  returns a boolean and additionally requires word characters in field names.
- Errored collection items propagate `EvalError` (with `dependencyPath` and `dependencyChain`) through wildcard aggregates such as `SUM(items[*].lineTotal)`.
- Nested object fields inside collection item schemas flatten into dotted paths, and collections can nest inside collection item schemas with normalized wildcards.
- Use `$index` or `$item.index` for the current row and a bare field name for a sibling.
  `$parent.price` and `$parent.index` read the enclosing row. Use `$parent2`, `$parent3` and
  higher levels for more distant ancestors. `$parent0`, `$parent1` and padded levels are invalid.
  An ancestor index is always a Standard number, even if the row has a Decimal field named `index`.
- Current row indices require at least one collection level. `$parent.index` requires two,
  and `$parentN.index` requires at least N + 1. A top-level row can still read a root field
  through `$parent.price`. Out-of-scope indices in calculations, visibility and validations
  produce `CompileUndefinedIdentifier` on compile or patch and `UndefinedDependency` in lint.
- Patching a nested collection or group materializes missing parent rows and their sibling
  fields from the template. A container cannot accept a value or calculation.
- Regression coverage lives in `packages/core/tests/schema-transform.spec.ts`, `packages/core/tests/nested-collections.spec.ts`, and `packages/core/tests/visibility-runtime.spec.ts`.
- Additional schema helpers and types exported from `@welltaut/core`: `isAuthoringSchema`, `freezeSchemaSnapshot`, `resolveAuthoringUiField`, `UiMetadata`, `CollectionMetadata`, `VisibilityRule`, and `SchemaTransformResult`.

### Offline and external row IDs

Keep a separate `Map<DomainId, RowKey>` for each collection. After an append
commits, associate the new entry from `getCollectionRows()` with the local
UUID. When the server assigns an ID, update the map only.

```typescript
import type { CollectionRowEntry } from '@welltaut/core';

type DomainId = string;
type RowKey = CollectionRowEntry['key'];
const riskKeys = new Map<DomainId, RowKey>();

function trackRisk(localId: DomainId, row: CollectionRowEntry) {
  riskKeys.set(localId, row.key);
}

function confirmRisk(localId: DomainId, serverId: DomainId) {
  const key = riskKeys.get(localId);
  if (key === undefined || localId === serverId) return;
  riskKeys.set(serverId, key);
  riskKeys.delete(localId);
}

function riskCostPath(id: DomainId) {
  const key = riskKeys.get(id);
  return key === undefined ? '' : engine.resolveCollectionPath('risks', key, 'cost');
}
```

Resolve the path again before each edit. An empty string means the row is
unavailable. Retain the mapping while undo or redo can restore that row.
The engine restores the same key, so confirming an ID requires no changes
to history checkpoints. Persist the map alongside the state for offline use.

### `AsyncValidationService`

- Construct with `new AsyncValidationService(validation, options?)` (`{ debounceMs?: number; timeoutMs?: number }`).
- Inside `engine.batch()`, `validateAsync(path, value)` waits for the outer commit. The field must still be visible and belong to the same rows. Its committed value must match either the value stored when you requested the check or the candidate you supplied. This lets you validate a candidate before writing it. A rollback or stale request resolves with a neutral valid result without running the validator or blocking submission.
- Cancels debounced and in-flight requests via `AbortController` on superseding edits, hidden transitions, compile, and destroy.
- Enforces execution timeout `timeoutMs` after debounce (default `EngineLimit.AsyncValidationTimeoutMs` = `5000`; `0` disables timeout).
- Timed-out requests abort `AbortController`, record `'Async validation timed out'` once so `validateAsync()` and `getValidationSummary()` settle cleanly, and discard late completions.
- Retains the latest resolved result per path until that path is edited again so submit gating sees async failures.
- `createRemoteValidator(apiUrl, options?)` accepts `{ timeoutMs?: number; maxBodyBytes?: number }`. `timeoutMs` must be a non-negative finite number (default `EngineLimit.AsyncValidationTimeoutMs`; `0` disables the timer). `maxBodyBytes` must be a positive safe integer (default `EngineLimit.MaxRemoteValidationBodyBytes`, 1 MiB) and bounds the UTF-8 JSON body before `fetch()` is called, including shared or cyclic arrays and long strings. Non-object JSON responses fail closed.
- `createUniqueValidator(existingValues, options?)` accepts `{ caseSensitive?: boolean }`. It compares values structurally with `valuesEqual()` when `caseSensitive` is `true`, and with bounded iterative case-insensitive array comparison by default (Unicode folding `ß` to `ss`, `İ` to `i`, and `ς` to `σ`, falling back to `valuesEqual()` for non-array objects).
- Async validator contract types exported from `@welltaut/core`: `AsyncValidator`, `AsyncValidationRequest`, and `AsyncValidationResponse`.

### `lintSchema(schema, options?)`

```typescript
interface SchemaLintOptions {
  readonly positionBindings?: boolean;
  readonly allowUnresolvedDependencies?: boolean;
  readonly registry?: IFunctionRegistryView;
  readonly defaultPrecision?: PrecisionMode;
  readonly decimal?: DecimalOptions;
}

function lintSchema(schema: WtSchema, options?: SchemaLintOptions): SchemaLintResult;
```

- Performs static analysis on a `WtSchema` without engine compilation across rules, visibility, validations, and nested `collection.itemSchema` definitions (including lazy branches such as `IF` and `COALESCE`).
- Collects the same static schema errors that `compile()` checks, including
  `SchemaLintCode.InvalidPath` for ambiguous declarations. Calculation and visibility
  cycles are errors even before the first collection row exists. Validation references
  invalidate results without introducing calculation cycles.
- `SchemaLintCode.InvalidDefaultValue` covers non-finite numbers and sparse or circular
  arrays. Invalid precision modes and missing or unsupported `visibility.onHide`
  values produce `InvalidPrecision` and `InvalidVisibilityBehavior`.
  `InvalidFieldMetadata` covers malformed field declarations and validation entries.
- Emits `SchemaLintCode.ImpureFunctionCall` warnings for `TODAY()` or custom `pure: false` functions (deduplicated per function name in each expression AST).
- Emits `SchemaLintCode.UnroundedDecimalDivision` when an exact rule can depend on the configured division scale.
  This includes rules promoted by direct, transitive, or wildcard dependencies. Collection templates
  let the linter flag promotion before a matching row exists.
- Emits `SchemaLintCode.NonDecimalRound` when `ROUND(...)` runs in Standard precision, including on
  fields that explicitly opt out of Decimal promotion.
- Emits `SchemaLintCode.RedundantFieldValue` warnings when a field defines both `value` and `rule`, and `SchemaLintCode.InvalidCollectionField` errors when a `collection` field defines `value` or `rule`.
- Reports `SchemaLintCode.InvalidGroupField` for a group with a value or rule and
  `SchemaLintCode.ForbiddenProtoSegment` for a path containing a forbidden `__proto__` segment.
- Decimal rounding diagnostics follow the callbacks in `options.registry`. Built-in
  `CONTAINS` and `IS_NULL` can inspect exact fractions. A custom callback receives
  materialized arguments even when it shares a built-in name.
- When `options.registry` is omitted, resolves functions against `FunctionRegistry.createWithBuiltins()` and does not see custom engine functions.
- `SchemaLintResult.issues` holds `SchemaLintIssue` entries whose `severity` is `SchemaLintSeverity` (`'error' | 'warning' | 'info'`). All 23 canonical codes live in `SchemaLintCode`:

| `SchemaLintCode`                           | Value                         | Severity  | Condition                                                                                                     |
| ------------------------------------------ | ----------------------------- | --------- | ------------------------------------------------------------------------------------------------------------- |
| `SchemaLintCode.CycleDetected`             | `CYCLE_DETECTED`              | `error`   | Circular dependency across rules or visibility expressions.                                                   |
| `SchemaLintCode.UnusedComputed`            | `UNUSED_COMPUTED`             | `info`    | Top-level computed field is not referenced by other rules.                                                    |
| `SchemaLintCode.EmptyRule`                 | `EMPTY_RULE`                  | `error`   | Field `rule` expression is blank.                                                                             |
| `SchemaLintCode.PatternInvalid`            | `PATTERN_INVALID`             | `error`   | `MATCH` pattern has invalid or unsupported syntax.                                                            |
| `SchemaLintCode.PatternLimit`              | `PATTERN_LIMIT`               | `error`   | `MATCH` pattern exceeds bounded pattern limits.                                                               |
| `SchemaLintCode.InvalidRuleSyntax`         | `INVALID_RULE_SYNTAX`         | `error`   | Field `rule` expression fails to parse.                                                                       |
| `SchemaLintCode.UndefinedDependency`       | `UNDEFINED_DEPENDENCY`        | `error`   | Expression references an undefined field or out-of-scope row binding.                                         |
| `SchemaLintCode.EmptyVisibility`           | `EMPTY_VISIBILITY`            | `error`   | Field `visibility.rule` expression is blank.                                                                  |
| `SchemaLintCode.InvalidVisibilitySyntax`   | `INVALID_VISIBILITY_SYNTAX`   | `error`   | Field `visibility.rule` expression fails to parse.                                                            |
| `SchemaLintCode.EmptyValidation`           | `EMPTY_VALIDATION`            | `error`   | Expression validation rule is blank.                                                                          |
| `SchemaLintCode.InvalidValidationSyntax`   | `INVALID_VALIDATION_SYNTAX`   | `error`   | Expression validation rule fails to parse.                                                                    |
| `SchemaLintCode.ImpureFunctionCall`        | `IMPURE_FUNCTION_CALL`        | `warning` | Expression calls a function marked `pure: false` (deduplicated per AST).                                      |
| `SchemaLintCode.NonDecimalRound`           | `NON_DECIMAL_ROUND`           | `warning` | Built-in `ROUND` runs without `PrecisionMode.Decimal`.                                                        |
| `SchemaLintCode.UnroundedDecimalDivision`  | `UNROUNDED_DECIMAL_DIVISION`  | `warning` | Exact expression depends on configured division scale without explicit rounding.                              |
| `SchemaLintCode.InvalidCollectionField`    | `INVALID_COLLECTION_FIELD`    | `error`   | Collection declaration has invalid or circular `itemSchema`, exceeds limits, or defines `value` or `rule`.    |
| `SchemaLintCode.InvalidGroupField`         | `INVALID_GROUP_FIELD`         | `error`   | Group declaration has an invalid `group` flag or defines `value` or `rule`.                                   |
| `SchemaLintCode.InvalidFieldMetadata`      | `INVALID_FIELD_METADATA`      | `error`   | Malformed field declaration, validation entry, or invalid position binding.                                   |
| `SchemaLintCode.InvalidDefaultValue`       | `INVALID_DEFAULT_VALUE`       | `error`   | Invalid default `value`, including non-finite numbers, sparse or circular arrays, or invalid decimal strings. |
| `SchemaLintCode.InvalidPrecision`          | `INVALID_PRECISION`           | `error`   | Unsupported `precision` mode on a field declaration.                                                          |
| `SchemaLintCode.InvalidVisibilityBehavior` | `INVALID_VISIBILITY_BEHAVIOR` | `error`   | Missing or unsupported `visibility.onHide` value.                                                             |
| `SchemaLintCode.InvalidPath`               | `INVALID_PATH`                | `error`   | Malformed or ambiguous field declaration path.                                                                |
| `SchemaLintCode.ForbiddenProtoSegment`     | `FORBIDDEN_PROTO_SEGMENT`     | `error`   | Field path contains a forbidden `__proto__` segment.                                                          |
| `SchemaLintCode.RedundantFieldValue`       | `REDUNDANT_FIELD_VALUE`       | `warning` | Non-container field defines both `value` and `rule`.                                                          |

```typescript
import { ArityKind, WtEngine, lintSchema } from '@welltaut/core';

const engine = new WtEngine();
engine.registerFunction('NEXT_SEQ', { kind: ArityKind.Exact, count: 0 }, () => 1, { pure: false });

const result = lintSchema({ seq: { rule: 'NEXT_SEQ()' } }, { registry: engine.getFunctionRegistry() });
```

### `IDependencyGraph`

```typescript
interface IDependencyGraph {
  register(target: string, dependencies: string[]): void;
  unregister(target: string): void;
  getExecutionPlan(changedPaths: string[]): string[];
  resetDynamic(): void;
  hasPath(path: string): boolean;
  getDependencies(path: string): string[];
  getDependents(path: string): string[];
}
```

`DependencyGraph` maintains incremental static and ref-counted dynamic reverse edges and executes index-pointer Kahn topological sorting over only affected nodes and edges. `WtEngine.explain(path)` reads `getDependents(path)` directly.

Additional graph and core exports from `@welltaut/core`:

- `extractDependencies(ast)` and `extractCalledFunctions(ast)`: AST inspection helpers used by schema analysis and linting.
- `ITransactionCoordinator`: interface implemented by `TransactionCoordinator`.
- `allBuiltins`: readonly list of built-in `FunctionDefinition` entries registered by `FunctionRegistry.createWithBuiltins()`.
- `EngineErrorCode`: alias for the canonical `ErrorCode` union.

### `EngineTransitions` (TypeScript)

The Blood SDK also supports [transitions in Python, .NET and C](apps/docs/content/api.md#state-transitions).
Those bindings accept a plan directly. The TypeScript API names each plan when constructing the runner.

Use named transitions to feed computed values into inputs between evaluations. All methods are synchronous.
Each `StateTransition` maps destination input paths to source field paths in `updates`.

```ts
import { EngineTransitions, TransitionRepeatError, WtEngine } from '@welltaut/core';

const engine = new WtEngine();
engine.compile({
  count: { value: 0 },
  next: { rule: 'count + 1' },
  running: { rule: 'count < 5' },
});
const steps = new EngineTransitions(engine, {
  advance: { updates: { count: 'next' }, condition: 'running' },
});
try {
  steps.previewTransition('advance'); // Staged ChangeSet, count is still 0.
  steps.transition('advance'); // Commits one ChangeSet.
  steps.repeat('advance', 10); // Returns 4. The guard stops the loop at 5.
} catch (error) {
  if (error instanceof TransitionRepeatError) {
    console.error(error.executedCount, error.cause);
  }
  throw error;
} finally {
  steps.destroy();
}
```

**Construction and ownership.** Pass a compiled, idle `WtEngine` or a `WtValidation` for that engine.
Passing the engine creates an internal validation runtime. Pass your existing validation instance to
use its registered validators, drafts and async status. `steps.destroy()` disposes the transition runner
and releases only an internally created runtime. It leaves a supplied validator and the engine intact.

The constructor snapshots all definitions and throws for an empty update map, unknown source, destination,
condition or validation paths, and computed or container destinations. A successful recompile or schema edit
causes all definitions to be checked again before the next step or preview, even if its guard is false.
An incompatible schema blocks the runner until a compatible schema is restored or you create a new runner.

**Conditions.** Omit `condition` to run unconditionally. Otherwise it names a field read before every step.
Only Booleans and numeric 0 or 1 are valid, including canonical Decimal inputs and results. Ordinary strings,
absent values, null, non-finite values, other numbers and evaluation errors throw. Only false or numeric zero
stops the loop normally.

**Returns and failures.**

- `previewTransition(name)` returns the staged `ChangeSet`. `transition(name)` returns the committed `ChangeSet`.
  Both return `undefined` for a false guard. Invalid guards, evaluation errors and validation failures throw
  synchronously before committing that step.
- `repeat(name, limit)` returns the number of completed iterations when the guard stops the loop or the limit
  is reached. Zero performs no work. An invalid limit throws `WtProtocolError` before the loop starts.
  The limit must be a nonnegative safe integer.
- A failure during an iteration throws `TransitionRepeatError`, a `WtProtocolError` with `executedCount`
  and the original `cause`. If validation fails on step four, `executedCount` is 3 and those three commits
  remain in the engine. The count covers only the current call.

Use deterministic rules and pure callbacks. All source values are read before any write. Each commit runs a
validation preview and then executes the same commands. The preview checks all destinations and the additional
paths in `validate` for readiness and validity. Include dependent paths there when their validations must gate
the transition.

**History and subscribers.** Each iteration is its own transaction. Automatic history records changing steps
separately. To undo a whole run at once, attach `new EngineHistory(engine, { autoCheckpoint: false })` before
the run and call `history.checkpoint()` once after it, including after a partial failure with a positive count.
Manual checkpoints apply to all edits on that history instance. They do not combine engine notifications.
For example, 50 changing iterations still notify engine subscribers 50 times.

### `EngineHistory` & Migrations

Automatic history records value edits and moves as compact deltas. It stores the
accepted move sequence and any input changes from plugins or visibility resets.
Replay reverses moves in reverse command order on undo. When a migration changes
the current checkpoint without changing the form, the next edit captures a complete
checkpoint. Membership, metadata, import and presence changes also use full checkpoints.

Full checkpoints include a private copy
of the live schema. A `PATCH_METADATA` change can create a checkpoint even when values stay equal.
For example, undoing a row deletion restores its patched calculation, validations, visibility,
precision, defaults and added fields. Redo removes those fields along with the row. Manual
`checkpoint()` calls capture the same information.

Undo and redo restore the declarations, row keys and inputs in one transaction. They skip
`deriveCommands` because saved inputs already contain the results of plugin writes and
later edits. Public `importState()` still runs derivations. Undo and redo recompute
outputs and visibility. A full restore clears drafts and pending validation on success.
Incremental move replay keeps unchanged fields' drafts and requests. A failed restore leaves
the engine and both stacks intact. A migration to a new schema uses its compiled declarations.
On the same compilation, transforms keep the saved declarations for surviving fields.
Replay removes deleted rows and builds new rows from the saved collection templates.

Use `history.migrate(policy, recompile?)` to keep undo and redo across a schema upgrade.
`new EngineHistory(engine, options?)` validates `maxDepth` as a non-negative safe integer and throws
`WT_INVALID_COMMAND` otherwise. `EngineHistory.getSnapshot()` returns the current undo/redo
availability and depth without mutating history.
Related exported types are `EngineHistoryOptions`, `HistorySnapshot`, `SchemaMigration`, and `MigrationResult`.
The optional callback must compile the new schema synchronously. Application code
can use this callback without tracking compilation counters.
A failed compile leaves the prior checkpoints and subscriptions intact. A plain compile
clears subscribed history.
Without the callback, `migrate(policy)` transforms existing checkpoints. On the same compilation
it leaves live values alone, even when a transform removes rows. With `autoCheckpoint: false`,
subscribing never records uncheckpointed edits.

Reconnecting a history subscriber after a transform preserves redo if the form
has stayed unchanged, including when a listener reconnects during undo or redo.
With automatic recording, an edit made while disconnected creates a checkpoint
on reconnect. Edits queued by listeners during undo or redo each get their own
checkpoint, even through a public engine wrapper or when the restore itself
emits no change. Destroying a subscribed `WtEngine` invalidates
undo and redo and publishes the cleared history snapshot if either was available.

History copies each transform result, including nested arrays. It checks both stacks using
the import rules for row identity, order and container presence before replacing either stack.
After recompilation, every transformed undo and redo checkpoint must match the compiled
`schemaVersion`. A mismatch raises `HISTORY_SCHEMA_VERSION_MISMATCH` during migration,
including on retry. Within one compilation, undo and redo still check versions on replay.

If migration fails after compilation, the new schema stays active. Undo and redo
are unavailable until you retry with `history.migrate(correctedPolicy)` or make a new edit.
Retries start from the original checkpoints. Writing the same value or resubscribing
without an edit keeps both stacks available for retry. The first recorded edit starts
fresh history and can be undone to the state just after recompilation.

`WtEngine.exportState()` writes `EngineStateV2`. Both wire versions omit runtime
declarations. V2 requires numeric `rowKeys` and an exact `order` permutation per
materialized collection, including empty lists. `presentContainers` contains sorted,
unique paths of present objects and collections. Exclude the root and row objects.
Nonempty collections and the ancestors of present children and stored inputs must
be present. Removing the last row or deleting the last input keeps its parent present.
An empty collection can be absent while its registry still exists. A stored `null`
remains distinct from a missing input. Invalid permutations and impossible presence
fail before mutation with `InvalidCommand` and reason `stateOrder` or `statePresence`.
Other versions fail with `UnsupportedStateVersion`. `schemaVersion` identifies your
application schema separately.

V1 restores numeric display order. Nonempty row registries and declared
live collections become present, including declared empty lists.
It infers object presence from stored inputs and present children.
A snapshot with standalone indexed fields and no collection rows includes `rowKeys: {}`.
This preserves the absence of row identities. Older snapshots that omit `rowKeys` still
allow Core to infer rows from a flat schema.
An explicitly declared collection such as `orders[0].items` can restore its own rows
without an `orders` template. A key with sequence `Number.MAX_SAFE_INTEGER` can be
restored. The next append fails if the sequence is exhausted.
To restore dynamic fields on a fresh engine, compile the same declarations before importing.

```typescript
import { EngineHistory, MigrationPolicyKind, applyMigrations, ensureDefault, renamePath } from '@welltaut/core';

const history = new EngineHistory(engine);
history.attach();
history.undo();
history.redo();

history.migrate(
  {
    kind: MigrationPolicyKind.Transform,
    transform: (state) => ({ ...renamePath(state, 'oldPrice', 'price'), schemaVersion: '2.0' }),
  },
  () => engine.compile(nextSchema, { schemaVersion: '2.0' }),
);

const migrated = applyMigrations(state, targetSchema, '2.0', [
  { from: '1.0', to: '2.0', migrate: (s) => renamePath(s, 'oldPrice', 'price') },
]);
// Optional 5-argument overload when state.schemaVersion is omitted:
// applyMigrations(state, targetSchema, '1.0', '2.0', migrations);
engine.importState(migrated.state);
```

Before running a migration step, `applyMigrations()` checks the target schema for
cycles, excessive depth and excessive expanded field count. These failures use
`ErrorCode.MigrationError`. Sibling collections receive independent mutable copies
of a shared item schema.

#### Advanced engine wrappers and detached history

If your wrapper hides Core's internal history hooks, forward the optional
`IWtEngine.getCompileRevision()` method to the underlying `WtEngine`. This lets
detached history detect recompilation even when the schema version is unchanged
or absent. Without the method, pass the recompile callback to `history.migrate()`
so history can observe the compile notification.

The counter starts at zero for each engine and advances once per successful
compilation. Failed compiles, metadata edits and row changes leave it unchanged.
Use `schemaVersion` for persisted data and `history.migrate()` for application
upgrades. The counter only identifies compilations within one engine instance.

#### Migrating 0.1 snapshots

For an unchanged application schema version, see the
[0.1 upgrade example](./docs/changelog/0.2.0.md#decimal-inputs-and-saved-state).
If your schema version also changes, include the Decimal conversion in the
migration for that version.

Before loading a legacy snapshot, rename literal bracketed keys in both the schema and
the saved data. For example, use `renamePath(state, 'rates[USD].items', 'usdRates.items')`
to move the collection, its descendant values, error paths, row key records and any
V2 order and presence paths. Keep the stable keys in each permutation. Choose
an unused destination. For a renamed item field, migrate each concrete row path.
V2 migrations reject collisions across values, diagnostics and row registries.
Use `ensureDefault` on a missing input. Its default value makes the input's object
ancestors present. Invalid destinations raise `MigrationError`.

Run `migrateLegacyDecimalState()` with the renamed target schema and the same Decimal
options as compilation. An ambiguous target declaration raises `WT_MIGRATION_ERROR`.
The helper leaves the source intact and drops malformed, wildcard and noncanonical
paths from the copied values, errors and row key records. V1 import skips those
paths. V2 rejects malformed paths. A malformed suffix such as `groups[0].items[01].price` cannot create
`groups[0]`. Numeric indices in `rowKeys` must be nonnegative safe integers.
Within each collection, both keys and indices must be unique. A duplicate causes
`importState()` to throw `WT_INVALID_COMMAND` before changing engine state.
Collection index and row limits still apply.

```typescript
import { WtEngine, applyMigrations, migrateLegacyDecimalState } from '@welltaut/core';

const { state } = applyMigrations(legacyState, targetSchema, '3.0', [
  {
    from: '2.0',
    to: '3.0',
    migrate: (snapshot, schema) => migrateLegacyDecimalState(snapshot, schema, engineOptions),
  },
]);
const upgraded = new WtEngine(engineOptions);
upgraded.compile(targetSchema, { schemaVersion: '3.0' });
upgraded.importState(state);
```

The [legacy invoice fixture](./apps/shared/legacy-invoice-state.fixture.json) contains a `v0.1.0`
export and the target authoring schema. Core, Angular, React and Edge tests check the same
upgraded values, including the total `'1878.85'`, and all sparse item and adjustment keys.
The stateless Edge `/evaluate` endpoint accepts invoice inputs and assigns fresh indices in
request order. Its totals are checked against the same fixture.

---

## `@welltaut/json-schema`

The [compiler](./packages/json-schema/README.md) has one runtime
export. Import it from `@welltaut/json-schema`. The package also exports
`JsonSchemaCode`, `JsonSchemaIssue`, `JsonSchemaAnnotations`,
`CompiledJsonSchema` and `JsonSchemaCompilation` as types.

```ts
function compileJsonSchema(schema: unknown): JsonSchemaCompilation;

type JsonSchemaCompilation =
  | { readonly ok: true; readonly value: CompiledJsonSchema }
  | { readonly ok: false; readonly issues: readonly JsonSchemaIssue[] };

interface CompiledJsonSchema {
  readonly coreSchema: WtSchema;
  readonly annotations: Readonly<Record<string, JsonSchemaAnnotations>>;
  check(data: unknown): readonly JsonSchemaIssue[];
}

interface JsonSchemaIssue {
  readonly code: JsonSchemaCode;
  readonly keyword: string;
  readonly schemaPointer: string;
  readonly instancePointer?: string;
  readonly refTrace?: readonly string[];
  readonly message: string;
}
```

Pass a decoded Draft 2020-12 object with `properties` and explicit
`additionalProperties: false` at every object. The
[keyword matrix](./packages/json-schema/README.md#keyword-matrix) lists
the entire profile. There are no flags, remote references or automatic
conversions. Compilation returns detached frozen data. Keep the source
schema for editing. A Core declaration alone cannot recover the original
assertions or references.

| Result        | Meaning                                                                                                                                                                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `coreSchema`  | Groups and dotted descendants for objects. A collection for each object array. One Standard field for a primitive array. Scalars use Standard unless explicitly Decimal.                                                                            |
| `annotations` | Metadata at source schema pointers. Optional title, description, JSON default, `readOnly`, `format: 'email'` and UI label, hint or placeholder. No defaults or write protection are applied.                                                        |
| `check(data)` | Complete instance checks. An empty frozen list means success. Formulas, visibility, drafts and Core validators are separate.                                                                                                                        |
| `issues`      | A single frozen error with a source pointer. The root pointer is `''`. A missing keyword points to its parent. Instance errors include the actual or missing member pointer. `refTrace` lists use-site `$ref` pointers from outermost to innermost. |

`required` checks own keys at each present parent. A present empty string
counts. An absent optional object skips its children. Numbers use exact
decimal comparisons of their JS round-trip text. Lengths count Unicode
code points. `pattern` uses the shared ASCII subset of the
[bounded matcher](#bounded-patterns). `x-welltaut` can opt scalar
properties into Decimal strings, calculations, visibility, synchronous
validation and UI annotations.

For example, a schema with optional `address` and required child `zip`
accepts `{}` and `{ address: { zip: '' } }`. For `{ address: {} }` the
error has code `required`, keyword `required`, schema pointer
`/properties/address/required` and instance pointer `/address/zip`.
See the [diagnostic codes and ceilings](./packages/json-schema/README.md#diagnostics-and-limits).

Check complete inputs before [structured import](#structured-domain-data).
For a patch, build the merged candidate first. Compile the Core schema on
a candidate engine, import the inputs, project and check the calculated
output. Require `validation.getValidationStatus({}).ready` separately.
Only then publish the candidate. Repeat the output checks after edits
or restores. Use `includeComputed: false` when exporting editable inputs.

## `@welltaut/core/adapter`

Use this ESM and CommonJS entry point (also re-exported from `welltaut/adapter`) to connect
a framework to existing `WtValidation` and `EngineHistory` instances. Import `FieldDraftChange`
as a type from the same subpath.

| Helper                                               | Contract                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getAdapterSnapshot(engine, validation?)`            | Reads the frozen, committed `AdapterSnapshot` for this engine and optional validation instance in constant time.                                                                                                                                                                                                                                                                                                      |
| `subscribeAdapter(engine, listener, validation?)`    | Delivers one `AdapterEvent` per publication affecting this selection. Returns an idempotent unsubscribe function.                                                                                                                                                                                                                                                                                                     |
| `captureFunctionRegistryRollback(engine)`            | Returns a callback to undo function registrations or `undefined` if the registry lacks rollback support.                                                                                                                                                                                                                                                                                                              |
| `compileWithExtensions(validation, schema, options)` | Compiles a Core schema with the engine owned by `validation`. Accepts `AdapterCompileOptions`, including functions, validator entries and plugins.                                                                                                                                                                                                                                                                    |
| `subscribeToDraftChanges(validation, listener)`      | Delivers a `FieldDraftChange` for edits and committed resets. Returns an unsubscribe function.                                                                                                                                                                                                                                                                                                                        |
| `subscribeToEditReset(validation, path, listener)`   | Clears local editor formatting on a committed reset of that path. Returns an unsubscribe function.                                                                                                                                                                                                                                                                                                                    |
| `hasValidationRule(validation, path, name)`          | Returns a boolean for the live trimmed rule name without running validation.                                                                                                                                                                                                                                                                                                                                          |
| `lookupAdapterField(engine, path)`                   | Reads committed declaration flags (`isGroup`, `isCollection`, `isComputed`), effective `visible`, and nested row-ancestor keys (`AdapterFieldLookup`) in `O(depth)` without cloning the schema or scanning unrelated rows. Returns `undefined` when uncompiled, destroyed, missing, or inside any active transaction or preview (including nested batches and preview projections). Never triggers staged evaluation. |
| `restoreOwnedState(engine, state)`                   | Restores saved inputs and keys on a `WtEngine` compiled with the exact runtime schema. Skips plugin derivations and preserves sparse declarations.                                                                                                                                                                                                                                                                    |
| `attachRestoredPlugins(engine, plugins)`             | Initializes plugins on an owned `WtEngine`. If already compiled, only the new plugins receive the current schema through `onCompile`.                                                                                                                                                                                                                                                                                 |
| `rebindOwnedHistory(history, next, mode)`            | Transfers subscriptions to the next `IWtEngine`. Use `'restore'` only after restoring identical runtime declarations and state, including row keys. Use `'replace'` to start fresh.                                                                                                                                                                                                                                   |
| `migrateHistoryToEngine(history, policy, recompile)` | Applies a `MigrationPolicy` to checkpoints across a synchronous callback that returns the compiled `IWtEngine`. Both history helpers return `void`.                                                                                                                                                                                                                                                                   |

### Committed adapter snapshots

Import `AdapterSnapshot` and `AdapterEvent` as types from either adapter
subpath. A snapshot contains five readonly numbers. Compare snapshots by
identity within a single owner. Equal numbers on a replacement engine or
another validation instance imply no relationship.

| Counter      | Advances once when                                                                                        |
| ------------ | --------------------------------------------------------------------------------------------------------- |
| `version`    | Either `state` or `schema` advances, including a commit that changes both.                                |
| `state`      | Values, errors, visibility, membership, order or presence change, or compilation succeeds.                |
| `schema`     | Declarations or bindings change, including compilation and silent metadata edits.                         |
| `validation` | The selected owner's results, dependencies, issue locations, async evidence or readiness are invalidated. |
| `draft`      | The selected owner's draft text changes or an editor resets, including equal writes.                      |

Engine counters start at zero before compilation. A new validation owner
starts its own counters at zero. Omitting it always yields zero for the
last two counters. Core tracks changes even with no listeners. Repeated
reads return the same frozen object until a selected counter advances.
A batch or either preview exposes the previous committed object. A
caught inner rollback leaves only the outer delta to publish. Failed
writes, true no-ops and obsolete async completions publish nothing.
Named validators installed during a batch survive rollback and can
produce a separate validation-only event on the restored state.

A frozen event has `snapshot` and `compiled`. Only compilation sets
`compiled` to true. Only a value emission supplies `changeSet`, the
identical frozen object passed to `engine.subscribe`. An order or presence
change can have empty value maps. A silent declaration edit advances
`schema` without that object. The optional `draftChange` carries an
edit or a single reset with affected and removed paths. An omitted
reset path set covers every editor. Compile, state import and history
restore reset all editors, including same-data restores. Structured
writes reset only affected editors. A pure move keeps drafts and
declarations intact. A current async start, cancellation, failure,
timeout or settlement can invalidate status alone.

Core finishes history and validation work for all owners before the
first adapter callback. Legacy validation, status and draft notifications
follow adapter delivery, then compile or transaction observers. Commands
dispatched during delivery run FIFO afterwards. Reentrant batches,
imports, owner swaps and validation writes from an adapter callback
throw `ReentrantTransaction`. Registrations run in insertion order.
Duplicate registrations are independent. A listener added during
delivery waits for the next event. Removing it before its turn skips it.
A throw is logged and discards only that listener's queued commands.

Subscribe after the initial read and read again immediately to catch a
change during setup. There is no initial callback. See the
[subscription example](./docs/MIGRATION-0.3.md#m6-observe-committed-changes).
Dispose subscriptions before releasing an owner. Destroying validation
leaves bare engine subscriptions intact. Disposal emits no adapter event.
A mismatched owner, invalid listener or disposed source throws
`InvalidCommand` with `details.reason` of `owner`, `listener` or `disposed`.
Creating or removing a live subscription during a preview throws
`InvalidCommand` with `reason: 'previewMutation'`.

### Editing and lifecycle helpers

Draft and reset subscriptions on a disposed `WtValidation` return an inert unsubscribe
function. Unknown history rebind modes throw `WtProtocolError` with `ErrorCode.InvalidCommand`.

`compileWithExtensions` checks transaction state, validates declarations and normalizes
Decimal defaults before creating plugins. Pass validators as `[name, callback]` pairs.
Core trims the names and installs the last
callback for each name before compile listeners run. A failed compile leaves validators
unchanged and disposes each plugin initialized for that attempt. Use plugin factories
when retrying a compile that allocates resources.

The built-in `FunctionRegistry` restores its previous registrations if compilation fails.
A custom `IFunctionRegistry` can implement `captureRegistrationRollback(): () => void`.
Core calls the returned function if registration or evaluation throws before the registry
freezes. Without this hook, the custom registry retains any functions it already accepted.

During `recompile`, an owner can call `rebindOwnedHistory(history, next, 'replace')`
and reconnect listeners. The migration policy controls the existing checkpoints until
the callback returns. If it throws after a rebind, the new engine stays active and
`history.migrate(correctedPolicy)` can retry before the next recorded edit.

```typescript
import { subscribeToDraftChanges, type FieldDraftChange } from '@welltaut/core/adapter';

const unsubscribe = subscribeToDraftChanges(validation, (change: FieldDraftChange) => {
  if (change.kind === 'edit') refreshField(change.path);
  else if (change.paths) change.paths.forEach(refreshField);
  else refreshAllFields();
});
// Call unsubscribe() when the view is disposed.
```

An edit carries a single `path`. A reset may include a `paths` set, a `removedPaths`
array for cache cleanup and `schemaOnly: true` when the schema changed without a state
emission. A reset with no `paths` covers every editor. Subscribe to the engine's regular
change events as well to observe value commits.

`captureFunctionRegistryRollback(engine)` returns a rollback callback for initial
function registrations when supported by the engine's registry (including the
default registry), or `undefined` when a custom registry omits rollback support.

## Core Types

### `WtField`

```typescript
interface WtField {
  value?: EngineValue;
  rule?: string;
  group?: boolean;
  precision?: PrecisionMode;
  validations?: FieldValidationRule[];
  visibility?: { rule: string; onHide: HiddenValueBehavior };
  collection?: { itemSchema: Record<string, WtField> };
}
```

`HiddenValueBehavior` determines what happens when a field is hidden.

- `Omit` keeps the stored value and exposes `null` to formulas.
- `Preserve` keeps the stored value available to formulas.
- `Reset` clears a stored value to `null` when the field becomes hidden or
  starts hidden on compilation or import. The key remains in exported state.
  Showing the field again leaves it cleared. For example, a checkbox with
  `value: false` starts at `null` if initially hidden. Test `value === true`
  for confirmation or use `ValidationRuleName.RequiredTrue`.

With `HiddenValueBehavior.Omit`, multiplying by a hidden input raises
`EVAL_NULL_OPERAND`. Use a lazy `IF` to select the multiplier first.
The purchase price is 50. A three-period rental costs 150.

```typescript
engine.compile({
  mode: { value: 'purchase' },
  price: { value: 50 },
  duration: {
    value: 3,
    visibility: { rule: "mode != 'purchase'", onHide: HiddenValueBehavior.Omit },
  },
  cost: { rule: "price * IF(mode == 'purchase', 1, duration)" },
});
```

### `ActionCommand`

```typescript
type ActionCommand =
  | SetValueCommand // SET_VALUE
  | DeleteCommand // DELETE
  | ResetCommand // RESET
  | PatchMetadataCommand // PATCH_METADATA
  | AppendItemCommand // APPEND_ITEM
  | RemoveItemCommand // REMOVE_ITEM
  | MoveItemCommand; // MOVE_ITEM

interface MoveItemCommand extends BaseCommand {
  type: typeof CommandType.MoveItem;
  rowKey: string;
  toPosition: number;
}
```

- Every command entering `dispatch()`, `execute()`, `batch()`, `preview()`, `withPreview()`, or plugin `deriveCommands` is validated at runtime.
- `CommandOrigin` defines `CommandOrigin.User` (`'USER'`), `CommandOrigin.System` (`'SYSTEM'`), and `CommandOrigin.Ai` (`'AI'`).
- `WtProtocolError` with `ErrorCode.InvalidCommand` is thrown for unknown command types, blank paths, invalid origins, non-finite numbers, sparse arrays, non-`EngineValue` payloads, invalid `RESET` or `REMOVE_ITEM` arguments, undeclared paths or collection roots targeted by `SET_VALUE`/`DELETE`/path `RESET`, or `PATCH_METADATA` adding `value` or `rule` to a collection root.
- Direct `SET_VALUE`, `DELETE`, and path-scoped `RESET` commands targeting a rule-bearing computed field throw `ErrorCode.ReadOnlyComputedField`.
- Update computed fields through their inputs, reset an enclosing subtree with `ResetScope.Subtree`, or update/clear the rule with `PATCH_METADATA`.

When `PATCH_METADATA` first declares a template field at a sparse index, Core fills in the missing
fields of that row and its ancestor rows from their templates. For example, a patch to
`items[3].price` inherits its Decimal precision and validators and updates sibling calculations
without creating rows 0 through 2. Existing declarations and edits are preserved. A field
absent from the template still uses the supplied metadata.
A patch to `orders[0].items[3].price` can also target a flat collection declaration
named `orders[0].items`. A rejected path leaves the schema, values and row keys intact.

With `positionBindings` enabled, a patch checks changed rules, visibility and validation
expressions. A new field can also shadow a binding in a child template before any child
exists. In that case `CompileInvalidMetadata` reports `positionCollision` and
`details.path` identifies the first affected reader in schema order.

For bulk metadata edits, use `execute(commands)` or the dispatcher passed to `batch()`.
The first metadata edit in a transaction frame takes a structural backup. The remaining
edits in that frame share it. Separate transactions and nested frames take their own backups.

### `ChangeSet`, `EvalError`, and `EvaluationTraceEvent`

```typescript
interface EvalError {
  code: ErrorCode;
  patternProblem?: PatternProblem;
  message: string;
  path?: string;
  dependencyPath?: string;
  phase?: EvalPhase;
  rowKey?: string;
  dependencyChain?: readonly string[];
}

type ReadonlyEngineValue = Primitive | readonly ReadonlyEngineValue[];

interface ChangeSet {
  readonly transactionId: string;
  readonly timestamp: number;
  readonly changes: Readonly<Record<string, ReadonlyEngineValue>>;
  readonly errors: Readonly<Record<string, Readonly<EvalError>>>;
  readonly deletedPaths: readonly string[];
  readonly visibilityChanges: Readonly<Record<string, boolean>>;
  readonly orderChangedPaths?: readonly string[];
  readonly presenceChangedPaths?: readonly string[];
  readonly visibilityErrorChanges?: Readonly<Record<string, Readonly<EvalError> | null>>;
}

interface EvaluationTraceEvent {
  readonly transactionId: string;
  readonly triggeredPaths: readonly string[];
  readonly executionPlan: readonly string[];
  readonly evaluatedPaths: readonly string[];
  readonly skippedNoOpCount: number;
  readonly durationMs: number;
  readonly visibilityErrors?: readonly EvalError[];
}
```

Every `ChangeSet` is deeply readonly and frozen at runtime. This includes the
change set passed to `withPreview()` callbacks and results from `dispatch()`,
`execute()`, `batch()`, `preview()`, `importState()`, `importStructuredData()`,
collection operations and no-ops. Plugins, subscribers and the caller share one result for
a commit. Make a deep copy before editing nested arrays or diagnostics. Command
inputs and stored values retain their own ownership.

- `presenceChangedPaths` lists concrete object and collection paths whose presence
  flipped, once each in first-touch order. The property is absent on a net
  inverse or when no bit changed. An empty object appearing or disappearing
  can emit a commit and enter history with no writes or schema revision.
  Check `orderChangedPaths` for row identities even if presence stayed the same.
- `EvalError.path` holds the owning field path matching `ChangeSet.errors[path]`.
- `EvalError.dependencyPath` records failing identifier, property, index, or callee references.
- `EvalPhase` defines `compile`, `visibility`, `evaluate`, and `derive`.
- For collection row fields, `EvalError.rowKey` holds the innermost row key and `dependencyChain` traces upstream propagation.
- Evaluation and validation issues use a row key only for a canonical index followed by a dot and field name. Standalone `items[0]` and padded `items[01].price` do not acquire a key from `items`.
- Ordinary visibility reads return `false` on error. Tracing exposes the error
  in `EvaluationTraceEvent.visibilityErrors`. Structured projection throws on
  a visited visibility error.

### `FieldExplanation` & `ExportedEngineState`

```typescript
interface FieldExplanation {
  path: string;
  exists: boolean;
  value?: EngineValue;
  error?: EvalError;
  rule?: string;
  dependencies: string[];
  dependents: string[];
  visibilityRule?: string;
  visible: boolean;
  validations: FieldValidationRule[];
}

interface EngineStateV1 {
  version: 1;
  schemaVersion?: string;
  values: Record<string, EngineValue>;
  errors: Record<string, EvalError>;
  rowKeys?: Record<string, readonly CollectionRowEntry[]>;
}

interface EngineStateV2 extends Omit<EngineStateV1, 'version' | 'rowKeys'> {
  version: 2;
  rowKeys: Record<string, readonly CollectionRowEntry[]>;
  order: Record<string, readonly string[]>;
  presentContainers: readonly string[];
}

type ExportedEngineState = EngineStateV1 | EngineStateV2;
```

### `WtPlugin`

```typescript
interface ReadonlyEngineView {
  readonly isCompiled: boolean;
  getValue(path: string): ValueNode | undefined;
  isFieldVisible(path: string): boolean;
  explain(path: string): FieldExplanation;
}

interface WtPlugin {
  readonly name: string;
  init(view: ReadonlyEngineView): void;
  onCompile?(schema: WtSchema, view: ReadonlyEngineView): void;
  deriveCommands?(command: ActionCommand, view: ReadonlyEngineView): readonly ActionCommand[];
  afterTransaction?(changeSet: ChangeSet, view: ReadonlyEngineView): void;
  onDestroy(): void;
}

type WtPluginFactory = () => WtPlugin;
type WtPluginInput = WtPlugin | WtPluginFactory;
```

- `WtEngine.registerPlugin()` calls `plugin.init(view)` before storing the plugin, so a throwing `init()` never leaves a half-registered plugin receiving later callbacks.
- `WtEngine.destroy()` isolates each `plugin.onDestroy()` call with non-throwing diagnostic logging so one failure never skips remaining cleanup.
- Custom `EngineOptions.logger` calls are wrapped in non-throwing helpers so a throwing logger cannot break post-commit isolation.
- React (`UseWtEngineOptions.plugins`, `registerPlugin`) and Angular (`WT_PLUGINS`, `provideWtPlugins()`, `WtEngineService.registerPlugin()`) accept `WtPluginInput` (`WtPlugin | (() => WtPlugin)`). Replacing `engineOptions` on a live engine or restoring after React 19 `<Activity mode="hidden">` teardown requires plugin factories (`() => WtPlugin`) and throws `WtProtocolError` (`ErrorCode.InvalidCommand`) if raw `WtPlugin` instances are present. Reusing the exact same custom `engineOptions.blackboard` or `engineOptions.registry` instance across a live `engineOptions` replacement also throws `WtProtocolError` (`ErrorCode.InvalidCommand`).

- `deriveCommands(command, view)` runs after Core applies the command, including
  a `SET_VALUE` that repeats the current value. For example, writing `'B'`
  twice to a field initially set to `'A'` calls the hook twice. Both calls
  read `'B'` from `view.getValue(path)`. Comparing the payload with that value
  cannot distinguish the first edit from the repeated write.
- Return commands from `deriveCommands` to make changes in the same transaction.
  To compare against the last commit, a plugin can cache values in `init`,
  refresh them in `onCompile` and update them in `afterTransaction`. This
  baseline stays fixed across multiple writes in a batch. It cannot tell you
  the value immediately preceding each command. Preview and rollback discard
  staged writes, so keep them out of the committed cache.
- Derivation stops with `MAX_DERIVATION_PASSES_EXCEEDED` after `maxDerivationPasses` (default `10`) or `WT_MAX_DERIVED_COMMANDS_EXCEEDED` after `maxDerivedCommands` cumulative commands in a transaction or either preview method (default `256`).
- `afterTransaction` is read-only and skipped on no-op commits.
- A queued `dispatch()` copies the command and its nested payload and returns an
  empty `ChangeSet` immediately. If copying throws, the caller receives the error
  and the queue slot becomes available again. Each copy runs in its own transaction after
  notifications finish. Validation uses the schema at execution time, so a write
  can target a row added by an earlier queued command. If a command fails,
  `onQueuedDispatchError(command, error)` receives the failure. Without a callback
  the engine logs the error. Later commands still run in order. If the callback
  itself throws, the engine logs that error and continues draining the queue.
  Direct dispatch failures still throw to the caller.
- Re-entrant `dispatch()` during `emit()` queues FIFO up to `maxReentrantQueueDepth` (default `64`). Exceeding the queue or calling `batch()`, `execute()`, `preview()`, `withPreview()`, `compile()`, `importState()`, `importStructuredData()`, `removeItemByKey()`, `moveItemByKey()`, `undo()`, or `redo()` during `emit()` throws `REENTRANT_TRANSACTION`.
- Collections enforce `maxCollectionRows` (`100_000`), `maxTotalCollectionRows` (`100_000`), and `maxCollectionIndex` (`1_000_000`) across `compile()`, `AppendItem`, `PATCH_METADATA`, `importState()` and `importStructuredData()`, throwing `ErrorCode.CollectionLimitExceeded`. Configure tighter bounds via `EngineOptions` on untrusted endpoints.

---

## Built-in Functions

| Function                                    | Arity         | Description                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ABS`                                       | 1             | Absolute value                                                                                                                                                                                                                                                                                                                                                                                |
| `MIN` / `MAX`                               | Variadic (1+) | Minimum or maximum numeric value across arguments or collection wildcards. `null` operands are skipped and an all-null set returns `null`                                                                                                                                                                                                                                                     |
| `ROUND`                                     | 2 or 3        | Round at the requested scale. Decimal rules accept an optional rounding mode                                                                                                                                                                                                                                                                                                                  |
| `DECIMAL` / `TO_NUMBER`                     | 1, 1          | Parse a decimal string with exact arithmetic or explicitly convert a decimal to a JavaScript number                                                                                                                                                                                                                                                                                           |
| `SUM` / `COUNT` / `AVG`                     | Variadic (1+) | Sum, count, or average across arguments or collection wildcards. `null` operands are skipped                                                                                                                                                                                                                                                                                                  |
| `IF`                                        | 3             | Lazy conditional branch `IF(condition, whenTrue, whenFalse)`. Both `IF` and ternary `cond ? a : b` require a boolean condition (`EVAL_TYPE_MISMATCH` otherwise)                                                                                                                                                                                                                               |
| `COALESCE` / `IS_NULL`                      | Variadic / 1  | Lazy first non-null value, and null check                                                                                                                                                                                                                                                                                                                                                     |
| `SUM_IF` / `COUNT_IF` / `ANY` / `ALL`       | 2 or 3        | Lazy filtered aggregates that bind `$item` from an array                                                                                                                                                                                                                                                                                                                                      |
| `TEXT` / `UPPER` / `LOWER`                  | 1             | Converts a finite `number`, `boolean`, or `string` to `string` (`TEXT`, rejecting `null` and arrays with `EVAL_TYPE_MISMATCH`), and uppercases or lowercases a `string`                                                                                                                                                                                                                       |
| `LEN` / `TRIM` / `MATCH`                    | 1, 1, 2       | String length, trimming, and regular expression match. See the pattern limits below.                                                                                                                                                                                                                                                                                                          |
| `DATE_DIFF` / `DATE_ADD` / `TODAY`          | 2, 2, 0       | Day difference between UTC ISO dates, adding integer days to a UTC ISO `YYYY-MM-DD` date (`DATE_ADD`), and today as `YYYY-MM-DD` formatted from `EngineOptions.clock` in `EngineOptions.timeZone` (default `TimeZone.Utc`, `UTC`). `TODAY` is marked `pure: false` and reads the configured clock whenever an expression containing it is evaluated without subscribing to wall-clock changes |
| `SQRT` / `POWER` / `MOD` / `CEIL` / `FLOOR` | 1 or 2        | Standard math operations                                                                                                                                                                                                                                                                                                                                                                      |
| `CONCAT` / `CONTAINS`                       | Variadic / 2  | String concatenation and substring/array membership check                                                                                                                                                                                                                                                                                                                                     |

- Decimal `SUM`, `AVG`, `COUNT`, `MIN` and `MAX` visit nested array leaves and skip
  `null`. `COUNT` includes nonnumeric leaves. The other four require numbers.
  Each reference to a shared subtree contributes its full multiplicity to
  `SUM`, `AVG` and `COUNT`. More than `Number.MAX_SAFE_INTEGER` non-null terms
  across all arguments raises `EVAL_NUMERIC_OVERFLOW`. For `x = [[99, 99], [-99]]`,
  Decimal `SUM(x)`, `COUNT(x)` and `AVG(x)` return `"99"`, `"3"` and `"33"`.
- Standard `SUM`, `AVG`, `COUNT`, `MIN` and `MAX` also visit nested array leaves and skip
  `null`. For the same example, Standard returns the numbers `99`, `3` and `33`.
- Array comparisons with `==` and `!=` compare elements in order, including nested arrays.
- A wildcard `SUM(items[*].lineTotal)` scans the contributing rows in numeric
  index order. Group writes and read the total after commit to share a scan.
  Blood can sum a numeric column directly. The result and error rules above
  also apply when the general evaluator handles mixed decimal scales.
- Standard `TO_NUMBER` also accepts the canonical scientific notation emitted by `TEXT`, such as `1e-7` and `1e+21`.
- Standard numbers use positive zero in defaults, writes, imports and calculations, including
  nested array elements. JSON round trips preserve that sign.
- Numeric operators and ordered comparisons fail with `EVAL_NULL_OPERAND` on `null`.
- Equality (`==`, `!=`) accepts `null` against any value and rejects non-null cross-type comparisons with `EVAL_TYPE_MISMATCH`.
- Logical `&&` and `||` verify the left operand is boolean and short-circuit lazily (`false && rhs` returns `false`, `true || rhs` returns `true` without evaluating `rhs`; both sides stay in dependency tracking).
- Any node producing `NaN` or `Infinity` fails with `EVAL_NUMERIC_OVERFLOW`. Nesting past `MAX_EXPRESSION_DEPTH` fails with `PARSE_MAX_DEPTH_EXCEEDED`.
- Decimal inputs accept strings or null. Defaults, collection overrides, commands, and imports
  normalize decimal strings before storage. Values such as `"100.00"` are stored as `"100"`.
- Decimal expressions evaluate with bounded integer coefficients and decimal scales. Arithmetic,
  aggregates, and comparisons retain the precision of literals. Decimal results are JSON strings.
  Boolean and text results retain their types. Decimal arithmetic rejects text operands, even when
  the text looks numeric. Use `DECIMAL(text)` inside a decimal expression or `TO_NUMBER(decimal)`
  for an explicit conversion to JavaScript numbers. Custom functions receive decimal arguments
  as strings and can return text for an explicit `DECIMAL(...)` conversion.
- `EngineOptions.decimal` configures input digits, scale, intermediate digits, exponent,
  division scale, and rounding mode. Default division scale is 34 and the default rounding
  mode is half away from zero. Division and averages keep bounded exact fractions within an
  expression. Explicit rounding converts the fraction at the requested scale. An unrounded
  fraction converts at the configured division scale at the expression or JavaScript function
  boundary. The linter reports division outside explicit rounding in declared decimal rules.
- If a positive integer power of a fractional Decimal would exceed `maxScale`, `POWER`
  keeps a reduced fraction until rounding or conversion. The numerator, denominator and
  exponent remain bounded. With default limits, `ROUND(POWER(0.1, 37), 2)` returns `'0'`.
- A raw `WtSchema` field can declare `precision: PrecisionMode.Decimal` on a decimal input.
  The authoring transform marks number fields for `defaultPrecision`. An explicit
  `PrecisionMode.Standard` opts a field out. Use `canonicalDecimal()` to parse an ASCII value
  outside the engine. Angular and React support `WtTextResolver.numericInput` for locale input.
  The editors retain accepted text on blur if normalizing the canonical display would
  change it. Angular `setFieldValue()` and Signal Forms accept ASCII decimal strings
  first. For example, `"1.234"` means a fraction in a model write even when the
  locale uses a dot for grouping. Pasting or dropping text over the entire field uses the locale
  parser. Editing part of a restored ASCII fraction keeps its decimal point.
  In a custom Angular control, pass the final input value as both arguments to
  `editor.input(value, value)` after a full-field paste or drop. For other edits, use
  `editor.input(value, event.data)` when insertion data is available.
- When upgrading 0.1 snapshots, use `migrateLegacyDecimalState(state, targetSchema)` within an
  explicit schema version migration and then import the migrated state. The helper converts
  only declared Decimal inputs and retains row keys, sparse indices, and hidden values.
  It skips fields and parent collections omitted from a concrete target template.
  Legacy numbers are converted from their existing JavaScript representation. Migration errors
  include the concrete field path in `WtProtocolError.details.path`.
- `CONTAINS(haystack, needle)` supports `(string, string)` substring checks and `(array, value)` membership. A string haystack with a non-string needle fails with `EVAL_TYPE_MISMATCH`.

---

### Bounded patterns

A `MATCH` validation rule uses its configured severity for both a nonmatch and a
dynamic pattern failure. A nonmatch uses the rule's message. An invalid,
unsupported or over-budget dynamic pattern reports `EVAL_INVALID_ARGUMENT` with
the pattern diagnostic. With `severity: 'warning'`, either outcome goes into
`warnings` and allows submission. Omit `severity` or set it to `'error'` to block
submission on either outcome.

`MATCH(input, pattern)`, `checkPattern` and
`testPattern` share one pattern language. The helpers are available from
`@welltaut/core` and `welltaut`. Both run without a registry or engine.

```ts
import { checkPattern, testPattern } from '@welltaut/core';

const sku = '^[A-Z][A-Z0-9]*-[A-Z0-9]+$';
checkPattern(sku); // { ok: true }
testPattern('HW-01', sku); // { ok: true, value: true }
testPattern('hw-01', sku); // { ok: true, value: false }
checkPattern('a(?=b)'); // { ok: false, reason: 'unsupported', offset: 1 }
const price = String.raw`^-?(0|[1-9][0-9]*)(\.[0-9]+)?$`;
testPattern('10.50', price); // { ok: true, value: true }
```

```ts
type PatternProblem =
  | 'syntax'
  | 'unsupported'
  | 'length'
  | 'depth'
  | 'repeat'
  | 'expansion'
  | 'states'
  | 'input'
  | 'steps'
  | 'storage';

type PatternCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: PatternProblem; readonly offset: number };

declare function checkPattern(pattern: string): PatternCheck;
declare function testPattern(input: string, pattern: string): EvalResult<boolean>;
```

`checkPattern` parses and sizes the source without running a search.
A nonstring JavaScript argument returns `syntax` at offset zero.
`MATCH` and `testPattern` require two strings. A wrong type gives
`EVAL_TYPE_MISMATCH`. A successful search returns a boolean. An invalid
dynamic pattern or a resource limit gives `EVAL_INVALID_ARGUMENT` with
`EvalError.patternProblem`. Negating that expression propagates the error.
Validation expressions report the code and include the problem in their
message. Visibility fails closed and retains the diagnostic.

#### Syntax

The table describes the actual pattern string after any outer string
literal has been decoded. Escape backslashes at each surrounding string
layer. A slash is a literal. There are no delimiters, flags, captures,
case folding or normalization.

| Construct        | Meaning                                                                                                                                                                                                                                              |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Search           | Find any matching substring. An empty pattern matches every allowed input. Use `^` and `$` for absolute start and end.                                                                                                                               |
| Text             | One literal per UTF-16 code unit, including lone surrogates. A surrogate pair takes two units. Dot excludes LF, CR, U+2028 and U+2029.                                                                                                               |
| Grouping         | `(...)` and `(?:...)` group expressions. Concatenation binds more tightly than alternation (`\|`). Empty groups and empty branches match the empty string.                                                                                           |
| Escaped literals | A backslash escapes `^`, `$`, `\`, `.`, `*`, `+`, `?`, `(`, `)`, `[`, `]`, `{`, `}`, `\|` or `/`. Inside a class it also escapes `-`.                                                                                                                |
| Controls         | `\n`, `\r`, `\t`, `\f`, `\v`. Use exactly two hex digits in `\xHH` or four in `\uHHHH`.                                                                                                                                                              |
| Shorthands       | `\d` matches ASCII digits. `\w` adds ASCII letters and underscore. `\s` matches the whitespace below. `\D`, `\W` and `\S` are their complements.                                                                                                     |
| Classes          | A nonempty union such as `[A-Z0-9_]`. Leading `^` negates it. Ranges are inclusive and ascending with single-unit endpoints. Escape literal brackets. Put a literal hyphen first or last, or escape it; avoid unescaped `--` (use `[-\-]`).          |
| Repetition       | Apply `?`, `*`, `+`, `{m}`, `{m,}` or `{m,n}` to one atom or group. Use unsigned ASCII digits without leading zeros except `0`. Require `m <= n`. Greedy repetition accepts nullable bodies.                                                         |
| `syntax`         | Malformed escapes, empty classes (`[]` and `[^]`), missing or stray delimiters, reversed ranges or bounds, stray braces, quantified anchors and successive quantifiers such as `a**`.                                                                |
| `unsupported`    | Lookaround, named groups, inline flags, lazy or possessive modifiers, backreferences, `\0`, octal or identity escapes, word boundaries, Unicode properties, `\u{...}`, nested classes, class operators `&&` and `--`, and shorthand range endpoints. |

Whitespace comprises U+0009 through U+000D, U+0020, U+00A0, U+1680,
U+2000 through U+200A, U+2028, U+2029, U+202F, U+205F, U+3000 and U+FEFF.

#### Limits and diagnostics

| Resource                                 |               Inclusive maximum | Problem                         |
| ---------------------------------------- | ------------------------------: | ------------------------------- |
| Pattern source                           |                200 UTF-16 units | `length`                        |
| Group depth                              |                              16 | `depth`                         |
| Each finite repeat bound                 |                             100 | `repeat`                        |
| Expanded syntax nodes                    |                           1,024 | `expansion`                     |
| Instructions including accept            |                             512 | `states`                        |
| Merged intervals per class               |                             256 | `storage`                       |
| Encoded program including tables         |                          32 KiB | `storage`                       |
| Transient typed array workspace          |                         128 KiB | `storage`                       |
| Input, including an empty-pattern search |             16,384 UTF-16 units | `input`                         |
| Execution work                           |                 1,048,576 units | `steps`                         |
| Engine FIFO including staged writes      | 128 entries and 512 KiB encoded | Evict on commit or skip caching |

Offsets start at zero in the decoded pattern and count UTF-16 units.
Syntax and unsupported constructs identify the offending token, or the
source length at unexpected end. Excess source length reports 200.
Depth points at the excess opening parenthesis. Repeat points at the
opening brace. Expansion, instruction and storage failures point at the
contributing token, class or quantifier. Input and step limits occur
only at runtime and have no source location.

A string literal in the second argument to the resolved built-in matcher
is checked during compilation, `PatchMetadata` and schema restoration.
This includes aliases, dead branches, visibility, validation and nested
templates with no rows. `COMPILE_INVALID_SYNTAX` includes `path`, `reason`
and `offset` in `details`. `lintSchema` reports `PATTERN_INVALID` for
`syntax` or `unsupported` and `PATTERN_LIMIT` for static resource limits.
Supply the same registry to lint and compile. A custom function named
`MATCH` keeps its own semantics. Other argument expressions are checked
when evaluated. See [migration M4](./docs/MIGRATION-0.3.md#m4-audit-patterns).

The step and workspace limits apply per invocation. A transaction or
HTTP request can run the matcher many times. Hosts that accept untrusted
rules must bound total rule evaluations, collection rows and requests
independently. See [the security notes](./SECURITY.md#bounded-patterns).

## `@welltaut/angular`

- Built on Angular 22 Signal Forms (`@angular/forms/signals`: `form()`, `FieldTree`, `FormRoot`, `FormField`).
- Published with partial Ivy compilation (`compilationMode: "partial"`) for AOT consumers.
- Root (`.`) and `./schema-transform` entrypoints contain zero `@angular/*` runtime imports.

### Entrypoints

- `@welltaut/angular`: Schema transform types and `SchemaTransform` re-exports.
- `@welltaut/angular/schema-transform`: Standalone `SchemaTransform` and authoring schema types entrypoint (free of `@angular/*` runtime imports).
- `@welltaut/angular/runtime`: Services (`WtFormService`, `WtEngineService`, `WtHistoryService`, `WtFieldRegistryService`), components (`WtFormComponent`, `WtNodeComponent`, `WtFieldComponent`, `WtFieldShellComponent`, `WtCollectionComponent`, `WtControlBase`, typed controls), `WtVisibilityDirective`, and the headless `createWtNumericEditor()` helper.
- `@welltaut/angular/runtime` DI tokens and providers: `WT_SCHEMA`, `WT_COMPILE_OPTIONS`, `WT_ENGINE_OPTIONS`, `WT_FUNCTIONS`, `WT_VALIDATORS`, `WT_PLUGINS`, `WT_TEXT_RESOLVER`, `provideWtForm()`, `provideWtEngine()`, `provideWtEngineOptions()`, `provideWtHistory()`, `provideWtFunctions()`, `provideWtValidators()`, `provideWtPlugins()`, `provideWtFieldRenderers()`, and `provideWtTextResolver()`.

### `WtEngineService` Selectors & Helpers

Before the first compile, `registerFunction()` rejects a second registration of
the same pending name immediately. Angular checks built-in names such as `SUM`
at `compile()` time because that call can supply a custom `engineOptions.registry`.
With the default registry a built-in collision raises `ErrorCode.DuplicateFunction`.

When creating or replacing an engine, Angular calls `compileWithExtensions()`.
Schema validation runs before plugin initialization. A syntax error leaves raw plugins
available for a retry. If the supplied registry already defines a pending function,
Angular keeps that definition. Implement `captureRegistrationRollback()` on custom
registries to undo new registrations if evaluation fails.

Outside a transaction, calling `registerValidator()` after compilation immediately revalidates affected fields.
When results change, `validations()`, `validations$`, `WtFormService.valid()` and `<wt-field>`
update without a value edit. Replacing a callback with an equivalent one leaves subscribers quiet.
After service destruction, `registerFunction()`, `registerValidator()` and `registerPlugin()`
throw `WtProtocolError` with `ErrorCode.InvalidCommand`.

```typescript
type WtPathSource = string | Signal<string> | (() => string);

class WtEngineService {
  readonly state: WritableSignal<Readonly<Record<string, unknown>>>;
  readonly validations: WritableSignal<readonly ValidationResult[]>;
  readonly version: WritableSignal<number>;

  registerFunction(
    name: string,
    arity: FunctionArity,
    evaluate: FunctionCallback,
    options?: FunctionRegistrationOptions,
  ): void;
  registerValidator(name: string, validate: CustomValidatorFn): void;
  registerPlugin(plugin: WtPluginInput): void;
  getUiSchema(): Readonly<AuthoringSchema> | undefined;
  getCachedSchema(): Readonly<WtSchema>;
  resolveUiField(path: string): Readonly<AuthoringField> | undefined;
  selectValue(path: WtPathSource): Signal<EngineValue | undefined>;
  selectNumber(path: WtPathSource, fallback?: number): Signal<number>;
  selectString(path: WtPathSource, fallback?: string): Signal<string>;
  selectBoolean(path: WtPathSource, fallback?: boolean): Signal<boolean>;
  selectFieldSlice(path: WtPathSource): Signal<FieldSlice>;
  setDraft(path: string, draft: FieldDraft | undefined): void;
  getValidationResults(): readonly ValidationResult[];
  getValidationStatus(paths?: readonly string[]): ValidationStatus | null;
  selectValidationStatus(paths?: readonly string[] | (() => readonly string[])): Signal<ValidationStatus | null>;
  getValidationSummary(): Promise<ValidationSummary> | null;
  withValidationSummary<T>(consume: (summary: ValidationSummary) => T): Promise<T> | null;
  withPreview<Result>(commands: ActionCommand[], project: PreviewCallback<Result>): Result;
  getEngine(): WtEngine | null;
  getValidation(): WtValidation | null;
  collectionIndices(collectionPath: string): number[];
  collectionRowKeys(collectionPath: string, order?: 'numeric' | 'presentation'): Signal<readonly string[]>;
  moveItemByKey(collectionPath: string, rowKey: string, toPosition: number): void;
  rowKeyAt(collectionPath: string, index: number): string | undefined;
  fieldPathForRowKey(collectionPath: string, rowKey: string, prop: string): string;
  removeByKey(collectionPath: string, rowKey: string): void;
  clearCollection(collectionPath: string): void;
  onStateChange(listener: () => void): () => void;
  onCompile(listener: () => void): () => void;
  // plus compile, dispatch, setValue, batch, appendItem, removeItem, explain, exportState, importState
}
```

`collectionRowKeys(path)` lists keys by concrete index. Pass `'presentation'`
for display order. `moveItemByKey` takes a zero-based destination in that
order. Both modes retain the same keys and field paths. The service
refreshes signals for committed state, validation and editor changes.
`changes$` receives actual Core emissions and stays silent on a schema-only edit.

Read `collectionRowKeys`, `selectFieldSlice`, `selectValidationStatus` and
`validations` in committed state. During a batch or preview these signals
can return their value for the current publication. If that value has
yet to be read, they throw `TransactionAlreadyActive` before Angular
can cache staged data or errors. Use the supplied preview view to inspect
proposed values. `getAdapterSnapshot` always returns the committed token.

### `WtFormService` (Signal Forms Bridge)

```typescript
type WtFormValue = string | number | boolean | null;
type WtFormModel = Record<string, WtFormValue>;
type WtSignalForm = FieldTree<WtFormModel>;
type WtSignalField = FieldTree<WtFormValue, string>;

type WtFormStatus = 'VALID' | 'INVALID' | 'PENDING' | 'DISABLED';

class WtFormService {
  readonly value: Signal<WtFormModel>;
  readonly status: Signal<WtFormStatus>;
  readonly valid: Signal<boolean>;
  readonly invalid: Signal<boolean>;
  readonly schemaVersion: Signal<number>;

  createForm(schema: NgWtSchema): WtSignalForm;
  getForm(): WtSignalForm | null;
  getField(canonicalPath: string): WtSignalField | null;
  setFieldValue(canonicalPath: string, value: WtFormValue): void;
  getStringField(canonicalPath: string): Field<string, string> | null;
  getNumberField(canonicalPath: string): Field<number | null, string> | null;
  getBooleanField(canonicalPath: string): Field<boolean, string> | null;
  hasField(canonicalPath: string): boolean;
  hasError(canonicalPath: string): boolean;
  getErrors(canonicalPath: string): readonly (ValidationError.WithFieldTree | ValidationError.WithoutFieldTree)[];
  resolveField(canonicalPath: string): Readonly<NgWtField> | undefined;
  markAllTouched(): void;
  setReadonly(isReadonly: boolean): void;
  setDisabled(isDisabled: boolean): void;
}
```

`WtFormService` reads `WtEngineService.getCachedSchema()` and calls `validateField()` at most
once per field across expression and custom rules. Decimal text and textarea fields use the numeric
editor. Clearing one commits `null` and incomplete text blocks submission. Use `getField()`
or `createWtNumericEditor()` for these nullable fields. `getStringField()` returns `null`.
A whole-form `value.set()` clears drafts for included fields restored to their displayed
values. A `value.update()` that restores the committed model also clears those drafts.
Changing a child leaves sibling drafts alone. Use `setFieldValue()` to reset one draft
to its committed value because Angular can skip equal assignments to a child signal.

On a dirty number control, an invalid draft such as `abc` takes precedence over a required
error. An incomplete edit such as `1e` shows its draft error once touched. Both block
submission. `WtFieldComponent.inputType()` reports `'text'` for number controls.
`isNumericComputed()` recognizes Decimal results by the engine's type information.
Read the exact string with `computedValue()`. `numericComputedValue()` returns `null`
for strings.

`WtNodeComponent` calls `WT_TEXT_RESOLVER.label(path, field)` for groups and collections
when provided. A missing translation falls back to `field.ui.label`, then to the path
for an unlabeled collection.

The form publishes status after synchronizing committed edits. Pending and disabled
changes remain observable. Collection actions honor the effective readonly and disabled
settings, including changes made through the service.
Visibility failures immediately set `hasError(path)` and appear as `wtEval` in
`getErrors(path)`. Only editable fields supply a `fieldTree`. A successful visibility
evaluation clears the diagnostic even when the result is `false`.

### `WtHistoryService`

- Form-scoped through `provideWtForm()` or `provideWtHistory()` (for headless `provideWtEngine()` setups).
- Wraps `EngineHistory` with `attach`, `canUndo`, `canRedo`, `undo`, `redo`, `clear`, `depth`, and `migrate`, and reattaches on recompile.
- If the recompile callback replaces the engine and then throws, history follows the new
  engine with a fresh baseline and propagates the callback error.
- Supports direct construction outside Angular DI via `new WtHistoryService(engineService)`.
- Listens for compile and state changes at construction time so it attaches automatically once `compile()` runs.
- Core preserves exact collection row keys across `undo()`, `redo()`, `applyMigrations()`, and `importState()`.

### Dependency Injection, Domain Extensions, i18n, & Custom Field Renderers

- Provide `provideWtForm()` on the host component declaring `<wt-form>`, or `provideWtEngine(schema, options)` with `provideWtHistory()` for headless UIs.
- Pass `EngineOptions` (`defaultPrecision`, `clock`, `timeZone`, `idGenerator`, `onTrace`, `onQueuedDispatchError`) via `provideWtEngineOptions(engineOptions)` or `options.engineOptions`.
- Provider helpers use `useFactory` so they run in Angular 22 AOT builds, SSR, Vitest, and plain Node without the Angular Linker.
- Multi-provider helpers register custom functions, validators, and plugins before `compile()` freezes the function registry.
- Provide `provideWtTextResolver()` with a plain object or signal-backed injectable service for reactive localization of labels, hints, errors, and option labels:

```typescript
@Component({
  providers: [
    ...provideWtForm(),
    provideWtEngineOptions({ defaultPrecision: PrecisionMode.Decimal }),
    provideWtFunctions(domainFunctions),
    provideWtValidators(domainValidators),
    provideWtPlugins(domainPlugins),
    provideWtTextResolver(AppI18nService),
    ...provideWtFieldRenderers({ currency: CurrencyFieldComponent }),
  ],
  template: `<wt-form [schema]="domainSchema" />`,
})
```

### Components & Directives

- `wt-form`: Form host (`FormRoot`); auto-renders the full schema tree via `<wt-node>` when no custom layout is projected, compiles in `ngOnInit` / `ngOnChanges`, gates `submitted` on `ValidationSummary.ready`, and emits `formReady`, `valueChange`, `statusChange`, `submitted`, and `invalidSubmit`
- `@welltaut/angular/styles.css`: Optional shared stylesheet defining `.wt-*` classes backed by `--wt-*` tokens (kept out of the JS bundle so `runtime.mjs` carries no duplicated component CSS)
- `wt-node`: Recursive schema node renderer that automatically renders nested `object` groups by depth `level`, headless `collection` rows via `<wt-collection>`, or leaf `<wt-field>` controls while respecting engine visibility rules
- `WtEngineService.collectionRows(path, order?)`: Returns a committed signal of frozen row descriptors (`{ key, index, position, path }`), defaulting to `'numeric'` order
- `wt-field`: Resolves the field control from `WtFieldRegistryService` (with optional `[field]` input auto-resolved by `fieldName`) and wraps it in `<wt-field-shell>`
- `wt-field-shell`: Shared wrapper for level-aware labels, required indicators, hints, and validation error alerts
- `wt-collection`: Headless collection orchestrator projecting a typed `<ng-template wtCollectionTemplate>` context (`rows`, `count`, `order`, `disabled`, `resolveFieldPath`, `append`, `removeByKey`, `moveByKey`, `clear`). Defaults to `order="presentation"`. `rows` are frozen descriptors containing `{ key, index, position, path }`. `moveByKey(rowKey, targetPosition)` takes a zero-based presentation rank and delegates range and invalid-key errors directly to Core.
- `[wtFocusTarget]`: Standalone directive registering a custom control's primary focusable element with `WtFormService`.
- `[wtVisibility]`: Declarative host-binding visibility directive driven by engine visibility rules

### Evaluation `causePaths`

The `evaluation` variant of `ValidationIssue` exposes optional `readonly causePaths?: readonly string[]`. Core populates it only on cold-path evaluation and visibility errors using proven AST failure-site operands and upstream error nodes, returning canonical editable dependency paths deduplicated, frozen, and sorted in UTF-16 code-unit order.

- Non-evaluation issues (`pending`, `incomplete`, `invalid`, `unavailable`) do not include `causePaths`.
- Literal errors, ambiguous or compound expressions, unknown provenance, and budget exhaustion omit `causePaths` rather than returning guesses or partial lists.
- Persisted `EvalError`, V1 snapshots, and V2 snapshots remain unchanged.
- Explicit bounds from `CausePathLimit`: `MaxCausesPerIssue` (`8`), `MaxVisitedNodesPerIssue` (`32`), and `MaxVisitedNodesPerStatus` (`512`). Per-status memoization prevents quadratic traversal across overlapping error chains.

### Validation-to-Focus Contract (React and Angular)

Both adapters stamp `data-wt-path="<canonical-path>"` on rendered field shells and built-in controls and expose equivalent owner-scoped methods on React `useWtFormContext()` and Angular `WtFormService`:

```typescript
export type FocusRequestResult = 'focused' | 'pending' | 'unavailable';

requestFocus(path: string): FocusRequestResult;
cancelFocusRequest(): void;
registerFocusTarget(path: string, element: HTMLElement | null): () => void;
registerFieldMount(path: string): () => void;
```

React also exports `WtFocusController` from `@welltaut/react`, and Angular exports `WtFocusController` from `@welltaut/angular/runtime` for headless owners. In React, `<WtForm>` creates one `WtFocusController` per engine generation so child refs registering during live engine replacement survive attachment and prior-generation callbacks are detached immediately.

- `'focused'`: a live, visible, enabled, focusable control is registered on this owner and focus succeeded synchronously.
- `'pending'`: the path resolves to an eligible editable field and live row ancestry in committed state (checked through committed-only `lookupAdapterField()`), and no field instance for that path is currently mounted. One pending request is kept per owner.
- `'unavailable'`: unknown, computed-only, group, collection, hidden, disabled, removed, mounted without a registered focus target, detached, destroyed, unmounted-after-swap, SSR, or failed focus target. Every new request supersedes any prior pending request, including `'unavailable'`.
- Registration cleanup functions are token-guarded so stale unmounts cannot remove a newer registration. In React, foreign-engine `<WtField engine={otherEngine} />` instances inside `<WtForm>` never register with the enclosing form controller.
- Row identity captures stable keys along all nested collection ancestors. Presentation moves keep the request valid. Reusing a removed row's index, swapping or destroying the owner, explicit cancellation and subsequent user pointer or keyboard intent cancel pending requests.
- A successful recompile cancels previous requests before any compile callback can fulfill them. Requests made during those callbacks belong to the new compilation and survive later compile listeners.

```typescript
function jumpToIssue(
  issue: ValidationIssue,
  requestFocus: (path: string) => FocusRequestResult,
  selectStepForPath: (path: string) => void,
): FocusRequestResult {
  const candidates = issue.kind === 'evaluation' && issue.causePaths ? [...issue.causePaths, issue.path] : [issue.path];
  for (const candidate of candidates) {
    const outcome = requestFocus(candidate);
    if (outcome === 'focused') return outcome;
    if (outcome === 'pending') {
      selectStepForPath(candidate);
      return outcome;
    }
  }
  return 'unavailable';
}
```

---

## `@welltaut/react`

### Hooks & Components

```tsx
import { WtCollection, WtField, WtForm, useWtEngine, useWtField } from '@welltaut/react';

// Declarative context usage:
<WtForm
  schema={authoringSchema}
  renderers={{ currency: CustomCurrencyInput }}
  onValidSubmit={(wt) => save(wt.exportState())}
  onInvalidSubmit={(wt, summary) => console.log(summary.errorsByPath)}
>
  <WtField path="customerName" />
  <WtCollection path="items">
    {({ rows, resolveFieldPath, append, removeByKey }) => (
      /* custom collection markup keyed by row.key */
    )}
  </WtCollection>
</WtForm>
```

- `<WtForm>` separates engine lifecycle (`useWtEngineLifecycle`) from whole-store subscriptions so static JSX children never re-render on ordinary field edits.
- If a child calls `wt.compile(schema)` in its first layout effect, the hook registers
  initial functions from `useWtEngine(undefined, options)` before functions passed to
  that compile call.
- `<WtForm>` gates `onValidSubmit` on `summary.ready` (routing rule failures and visible computation errors to `onInvalidSubmit`) and resets `submitted` on recompile.
- Generated `<WtField>` DOM IDs are scoped per form via React `useId()` unless overridden with an explicit `id` prop.
- Only render-prop children (`typeof children === 'function'`) subscribe to whole-store updates. `snapshot` and `visibility` on `UseWtEngineResult` are lazy getters cached per store version.
- Built-in `<WtField>`, `<WtCollection>`, `<WtNode>`, and `useWtHistory()` subscribe to the stable engine context so unrelated edits cause zero extra renders in sibling fields.
- Pass `textResolver?: WtTextResolver` to `<WtForm>` or `<WtField>` for reactive localization of labels, hints, validation messages, and option labels.
- Import `@welltaut/react/styles.css` for `--wt-*` design tokens. Components fall back to CSS system colors (`ButtonBorder`, `Field`, `FieldText`, `GrayText`, `ButtonFace`, `currentColor`) with zero inline color literals.
- Set CSS variables on a form or ancestor to style built-in
  fields. The defaults are `--wt-field-gap: 4px`, `--wt-field-margin-bottom: 12px`,
  `--wt-input-padding: 8px 10px`, `--wt-input-radius: 6px` and `--wt-checkbox-gap: 8px`.
  Explicit control styles passed through `style` take precedence.
- Required labels contain a visible asterisk with `aria-hidden="true"`. It
  contributes to the label's text content but is excluded from the accessible
  name. For a numeric field, query `screen.getByRole('textbox', { name: 'Target budget ($)' })`.
- `<WtNode path="..." labels={{ add, remove }} />` renders objects, collections, and leaf fields recursively (`labels` defaults to `Add` and `Remove`).
- `useWtValidationStatus(source?, paths?)` subscribes to current readiness. Pass a `WtValidation`, a
  `useWtEngine()` result, or omit the source inside a `WtForm`. Specify the inputs and outputs
  that participate in a calculation to scope the status. An inline array such as
  `['subtotal', 'total']` preserves the status object across renders when its contents, order,
  validation source and revision are unchanged.

- `useWtEngine(schema?, options?)` and `<WtForm options={...}>` accept `UseWtEngineOptions` (`engineOptions`, `functions`, `validators`, `plugins`, compile, and transform options) and expose `engine`, `validation`, `registerFunction()`, `registerValidator()`, and `registerPlugin()`.
- `useWtEngine()` records successful adapter-managed registrations (`UseWtEngineOptions`, `registerFunction()`, `registerValidator()`, `registerPlugin()`, and imperative `compile(schema, options)`) in a single owner-level extension registry, replaying them automatically across atomic `engineOptions` replacements and React 19 `<Activity mode="hidden">` restorations.
- `api.compile(schema, options)` applies extensions with `compileWithExtensions`. A failed attempt publishes no provisional validation results and adds nothing to the registrations replayed on engine replacement.
- When `engineOptions` requires a new engine, React checks validator names and the candidate schema before calling plugin factories. A blank validator name fails this check even if the hook has no schema.
- Registered functions and plugins are persistent for the hook owner lifetime. Omitting `functions` or `plugins` on later renders does not unregister them or bypass the `WtPluginFactory` guard on `engineOptions` replacement or `<Activity>` restoration.
- `useWtEngine()` applies `schemaVersion`, `schemaRegistry`, and `allowUnresolvedDependencies` from initial props and imperative `api.compile()`. Explicit declarative prop changes override the active value. Removing a prop restores its default. Failed compilations leave the prior schema and compilation configuration intact.
- React 19 Activity preserves the compiled schema, runtime patches, committed values, row identities, rejected drafts and both `useWtHistory()` stacks. Changing `engineOptions.clock`, `idGenerator`, `onTrace` or `onQueuedDispatchError` updates the current engine. Options that replace the engine start a fresh history baseline unless a synchronous migration controls the swap.
- `<WtForm>` submit callbacks see the current `snapshot` and `visibility` after undo or redo even when every field is unmounted.
- Render props and custom field renderers read the current values, visibility and validation results on remount, including edits made through undo and redo.
- `getEngineSnapshot(engine)` reads the numeric adapter `version`. `subscribeEngine(engine, listener)` and `useEngineVersion(engine)` observe state and schema on bare and owned engines, including silent patches and edits between mounts. Draft-only and validation-only changes leave this number alone. `useWtEngine()` also observes the paired validation owner.
- Each successful `compile()` advances `useEngineVersion()` once on the same engine, regardless of the number of mounted fields and subscribers.
- Prop-driven `options.validators` updates and imperative `api.registerValidator()` apply in place by normalized trimmed name without recompiling or losing user edits, undo history, collection row keys, or runtime `PATCH_METADATA` rules. Omitting a validator key does not unregister it. Validation subscribers are notified only when observable `ValidationResult` entries change. Memoize prop validator callbacks when mixing them with imperative `registerValidator()` on the same key. On `engineOptions` replacement, changed prop validators are staged on the candidate engine until compilation succeeds.
- Direct registrations on raw `wt.engine` or `wt.validation` bypass the adapter extension registry and are not replayed across engine replacement or `<Activity>` restoration.
- `useWtEngine()` makes the initial schema readable during render and SSR. Initial plugin
  factories and `init` run on the first visible layout commit. A hidden Activity that
  never becomes visible acquires no plugin resources. After a hide, the owner restores
  the exact declarations and inputs before the next visible render and layout effects.
- After an engine replacement, calling `compile` or registration methods on a stale API
  object throws `WtProtocolError` with `ErrorCode.InvalidCommand`.
- Decimal text and textarea fields use the numeric draft editor. Clearing the input commits `null`.
  An incomplete edit blocks submission until corrected or discarded.
- `useWtEngine()` handles structural `schema` prop swaps and changes to compilation or engine options while preserving user edits across structurally identical inline object literals. Declarative `schema` prop changes are diffed against the last observed prop rather than the active schema, so unchanged or structurally equivalent `schema` props do not override an imperatively compiled schema (including across `engineOptions` replacement), while a genuinely changed declarative `schema` prop replaces it.
- `<WtField>` supports `text`, `number`, `email`, `date`, `checkbox`, `select`, `radio`, `textarea`, and `computed` controls, and renders rule-bearing fields as read-only `<output>` elements.
- `useWtField(engineOrValidationOrApi, path, validation?)` subscribes to a field-scoped cached slice (`getFieldSlice(path)`).
- `useWtCollection(engineOrApi, path, order?)` returns `{ rows, count, resolveFieldPath, append, removeAt, removeByKey }`. The default is `'numeric'`. Pass `'presentation'` for display order. Use `engine.moveItemByKey(path, key, toPosition)` to move a row. Each `index`, field path and `removeAt(index)` stays numeric.
- `useWtHistory(engine?)` wraps a shared per-engine `EngineHistory` via `useSyncExternalStore` with `canUndo`, `canRedo`, `depth`, `undo`, `redo`, `clear`, and `migrate`.

### Additional Exports

Besides the primary hooks and components above, `@welltaut/react` exports these contexts, hooks, and types from `packages/react/src/index.ts`:

- Contexts and context hooks: `WtEngineContext`, `WtTextResolverContext`, `useWtEngineContext`, `useWtTextResolver`.
- Hook and collection types: `UseWtHistoryResult`, `WtEngineSource`, `UseWtFieldResult`, `WtCollectionRow`, `UseWtCollectionResult`.
- UI and context types: `WtEngineContextValue`, `WtFieldProps`, `WtFieldType`, `WtSelectOption`, `WtFormProps`, `WtFormContextValue`, `WtCustomFieldRendererProps`, `WtFieldRendererMap`, `WtCollectionProps`, `WtCollectionRenderProps`, `WtNodeProps`, `WtNodeLabels`.

---

## Error Codes

Public core throws use `WtProtocolError` carrying a canonical `ErrorCode` from `@welltaut/core`. Evaluation errors are stored on the blackboard and reported in `ChangeSet.errors`.

| Code                               | Description                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COMPILE_INVALID_SYNTAX`           | Expression syntax error during compilation                                                                                                                                                                                                                                                                                                            |
| `COMPILE_CYCLE_DETECTED`           | Circular dependency detected in rules                                                                                                                                                                                                                                                                                                                 |
| `COMPILE_UNDEFINED_IDENTIFIER`     | Rule references an unknown field path                                                                                                                                                                                                                                                                                                                 |
| `COMPILE_INVALID_METADATA`         | Invalid collection metadata, schema reference, field key, or `PATCH_METADATA` payload                                                                                                                                                                                                                                                                 |
| `EVAL_UNDEFINED_RUNTIME_VALUE`     | Referenced path has no value at evaluation time                                                                                                                                                                                                                                                                                                       |
| `EVAL_TYPE_MISMATCH`               | Operand or argument type mismatch during evaluation                                                                                                                                                                                                                                                                                                   |
| `EVAL_DIVISION_BY_ZERO`            | Division or modulo by zero                                                                                                                                                                                                                                                                                                                            |
| `EVAL_NULL_ACCESS`                 | Member or index access attempted on `null`                                                                                                                                                                                                                                                                                                            |
| `EVAL_OUT_OF_BOUNDS`               | Array index is outside available array or collection elements                                                                                                                                                                                                                                                                                         |
| `EVAL_UNKNOWN_FUNCTION`            | Function name not found in registry                                                                                                                                                                                                                                                                                                                   |
| `EVAL_INVALID_ARGUMENTS`           | Invalid argument count passed to a function                                                                                                                                                                                                                                                                                                           |
| `EVAL_INVALID_ARGUMENT`            | Built-in received a domain-invalid value                                                                                                                                                                                                                                                                                                              |
| `EVAL_NULL_OPERAND`                | Numeric operator or ordered comparison received `null`                                                                                                                                                                                                                                                                                                |
| `EVAL_NUMERIC_OVERFLOW`            | A node produced `NaN` or `Infinity`                                                                                                                                                                                                                                                                                                                   |
| `PARSE_MAX_DEPTH_EXCEEDED`         | Expression nesting exceeds `MAX_EXPRESSION_DEPTH`                                                                                                                                                                                                                                                                                                     |
| `MAX_DERIVATION_PASSES_EXCEEDED`   | Plugin `deriveCommands` exceeded 10 passes                                                                                                                                                                                                                                                                                                            |
| `MAX_HIDDEN_RESET_PASSES_EXCEEDED` | `HiddenValueBehavior.Reset` cascade failed to converge within `maxHiddenResetPasses` (default 10)                                                                                                                                                                                                                                                     |
| `REENTRANT_TRANSACTION`            | `batch()`, `execute()`, `preview()`, `withPreview()`, `compile()`, `importState()`, `importStructuredData()`, `removeItemByKey()`, `moveItemByKey()`, `undo()`, or `redo()` was called during `emit()`, or re-entrant `dispatch()` exceeded `maxReentrantQueueDepth`                                                                                  |
| `HISTORY_SCHEMA_VERSION_MISMATCH`  | Migration after recompilation, undo or redo encountered a checkpoint with a different schema version                                                                                                                                                                                                                                                  |
| `WT_UNDO_INSIDE_BATCH`             | `EngineHistory.undo()` was called while a `batch()` transaction was open                                                                                                                                                                                                                                                                              |
| `WT_REDO_INSIDE_BATCH`             | `EngineHistory.redo()` was called while a `batch()` transaction was open                                                                                                                                                                                                                                                                              |
| `WT_RECOMPILE_INSIDE_BATCH`        | `WtEngine.compile()` was called while a `batch()` transaction was open                                                                                                                                                                                                                                                                                |
| `WT_ENGINE_NOT_COMPILED`           | Engine or history operation was called before `compile()`                                                                                                                                                                                                                                                                                             |
| `WT_UNSUPPORTED_STATE_VERSION`     | `importState()` received an unsupported snapshot version                                                                                                                                                                                                                                                                                              |
| `WT_SCHEMA_VERSION_MISMATCH`       | `importState()` received a snapshot whose defined `schemaVersion` differs from the compiled schema without `{ allowSchemaVersionMismatch: true }`                                                                                                                                                                                                     |
| `WT_TRANSACTION_ALREADY_ACTIVE`    | `TransactionCoordinator.begin()`, `TransactionCoordinator.beginPreview()`, `toStructuredData()`, a committed validation query, an uncached adapter committed-state read or a preview method was called while a transaction was active                                                                                                                 |
| `WT_NO_ACTIVE_TRANSACTION`         | A transaction operation has no active transaction, a batch dispatcher was used outside its frame, or an engine preview view expired                                                                                                                                                                                                                   |
| `WT_READONLY_BLACKBOARD`           | Attempted direct `set()` or `delete()` on the read-only public blackboard view                                                                                                                                                                                                                                                                        |
| `WT_REGISTRY_FROZEN`               | Attempted to register a function after `compile()` froze the registry                                                                                                                                                                                                                                                                                 |
| `WT_DUPLICATE_FUNCTION`            | Attempted to register a function name that already exists                                                                                                                                                                                                                                                                                             |
| `WT_INVALID_VALIDATOR_NAME`        | Attempted to register a custom validator with an empty name                                                                                                                                                                                                                                                                                           |
| `WT_MIGRATION_ERROR`               | State migration has invalid version steps, an invalid target declaration or an invalid Decimal input                                                                                                                                                                                                                                                  |
| `WT_INVALID_SCHEMA_VERSION`        | `SchemaTransform.transform()` received an authoring schema with a missing or blank `version`                                                                                                                                                                                                                                                          |
| `WT_INVALID_TIME_ZONE`             | `WtEngine` receives a blank or invalid IANA `timeZone` option                                                                                                                                                                                                                                                                                         |
| `WT_INVALID_COMMAND`               | A command has an unknown type, missing or blank path, invalid origin or malformed payload, `EngineHistory` received an invalid `maxDepth`, a batch or preview callback returned a thenable, a preview attempted a persistent write, an expired validation view or a blocked committed reader was used, or a structured document violated its contract |
| `WT_PREVIEW_VALIDATOR`             | A staged custom validator threw, returned a thenable or requested the live engine. Reported on a validation error.                                                                                                                                                                                                                                    |
| `WT_READONLY_COMPUTED_FIELD`       | A direct write, delete, path reset or structured import targeted a computed field                                                                                                                                                                                                                                                                     |
| `WT_COLLECTION_LIMIT_EXCEEDED`     | Collection rows exceeded `maxCollectionRows` or `maxTotalCollectionRows`, a concrete index exceeded `[0, maxCollectionIndex]` or a structured import would exhaust the safe key range                                                                                                                                                                 |
| `WT_MAX_DERIVED_COMMANDS_EXCEEDED` | Cumulative plugin `deriveCommands()` emissions exceeded `maxDerivedCommands` in one transaction or either preview method                                                                                                                                                                                                                              |
