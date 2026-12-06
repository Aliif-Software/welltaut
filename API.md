# API Reference

## `@welltaut/core`

### `WtEngine`

Computation engine for rule compilation, dependency tracking, and transactional state updates.

```typescript
class WtEngine implements IWtEngine, IExecutionEngine {
  constructor(options?: EngineOptions)

  registerFunction(
    name: string,
    arity: FunctionArity,
    evaluate: FunctionCallback,
    options?: FunctionRegistrationOptions,
  ): void
  compile(schema: WtSchema | AuthoringSchema, options?: CompileOptions & SchemaTransformOptions): void
  dispatch(command: ActionCommand): ChangeSet
  batch(fn: (dispatch: (cmd: ActionCommand) => void) => void): ChangeSet
  execute(commands: ActionCommand[]): ChangeSet
  preview(commands: ActionCommand[]): ChangeSet
  subscribe(listener: (cs: ChangeSet) => void): () => void
  subscribeToCompiles(listener: () => void): () => void
  registerPlugin(plugin: WtPlugin): void
  destroy(): void

  getBlackboard(): ReadonlyBlackboard
  getCollectionLimits(): {
    readonly maxCollectionRows: number;
    readonly maxTotalCollectionRows: number;
    readonly maxCollectionIndex: number;
  }
  getSchema(): WtSchema
  getSchemaRevision(): number
  getSchemaVersion(): string | undefined
  getFunctionRegistry(): IFunctionRegistryView
  isCompiled(): boolean
  isInTransaction(): boolean
  isEmitting(): boolean
  evaluateVisibility(): Record<string, boolean>
  isFieldVisible(path: string): boolean
  appendItem(collectionPath: string, overrides?: Record<string, EngineValue>): ChangeSet
  removeItem(collectionPath: string, index: number): ChangeSet
  removeItemByKey(collectionPath: string, rowKey: string): ChangeSet
  getCollectionRows(collectionPath: string): readonly CollectionRowEntry[]
  getCollectionRowKey(collectionPath: string, index: number): string | undefined
  resolveCollectionPath(collectionPath: string, rowKey: string, fieldName: string): string
  explain(path: string): FieldExplanation
  exportCollectionRows(): Record<string, readonly CollectionRowEntry[]>
  exportState(): ExportedEngineState
  importState(state: ExportedEngineState, options?: ImportStateOptions): ChangeSet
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
  readonly clock?: () => number;
  readonly timeZone?: string;
  readonly idGenerator?: () => string;
  readonly onTrace?: (event: EvaluationTraceEvent) => void;
  readonly logger?: EngineLogger;
}

interface FunctionRegistrationOptions {
  readonly pure?: boolean;
}
```

Custom functions must be registered before calling `compile()`. `FunctionArity` is a discriminated union with `exact`, `range`, and `variadic` variants. Use the exported `ArityKind`, `FunctionMode`, `FunctionName`, `TimeZone`, `DateConstant`, `EvalPhase`, and `SchemaLintCode` constants instead of raw strings.

- `EngineOptions.defaultPrecision` sets the engine-wide default `PrecisionMode` (`PrecisionMode.Standard` or `PrecisionMode.Decimal`) for fields without an explicit `field.precision` (for example `PrecisionMode.Decimal` for financial schemas). Individual fields can still override with explicit `field.precision`. Unannotated rule fields (`field.precision === undefined`) automatically promote to `PrecisionMode.Decimal` when any direct, transitive, or wildcard dependency resolves to `PrecisionMode.Decimal`, while honoring explicit `PrecisionMode.Standard` opt-outs. Wildcard promotion scans all matching concrete rows for unannotated rule or overridden columns (independent of declaration order) and falls back to the nearest concrete collection's `itemSchema` before the normalized root template when no concrete rows match. `WtEngine.getSchemaRevision()` returns a counter incremented on every schema entry change (used by adapters for zero-clone schema caching), and `WtEngine.exportCollectionRows()` returns current transactional row key mappings without cloning blackboard values.
- `EngineOptions.clock` defaults to `() => Date.now()`. `EngineOptions.timeZone` defaults to `TimeZone.Utc` (`UTC`) and is validated as an IANA time zone at construction (invalid zones throw `WtProtocolError` with `ErrorCode.InvalidTimeZone`). `EngineOptions.idGenerator` overrides transaction ID generation. Given identical schemas, initial states, command sequences, fixed `clock`, `timeZone`, and `idGenerator`, and custom functions that return identical outputs for identical inputs, two engines produce deeply identical `ChangeSet` values and `exportState()` snapshots. Injecting `clock` and `idGenerator` does not control external state read by custom `pure: false` functions.
- `FunctionRegistrationOptions.pure` (and `FunctionDefinition.pure` / `WtFunctionRegistration.pure`) defaults to `true`. Built-in `TODAY` is marked `pure: false`. `pure` is an author-declared static-analysis contract indicating whether a function depends on hidden external or contextual state; the engine trusts the declaration and does not alter runtime scheduling, dependency tracking, or caching based on `pure`.
- `EngineOptions.onTrace` is an opt-in per-transaction profiling callback. `durationMs` uses wall-clock `performance.now()` (not `EngineOptions.clock`), and `onTrace` never mutates state or affects `ChangeSet` equality. When omitted, tracing performs zero allocations and zero timing calls.
- `EngineOptions.logger` defaults to `console` and routes internal warnings and non-fatal listener or trace error logs across `WtEngine` and `WtValidation` (pass `{}` for silent logging). `EngineOptions.blackboard` and `EngineOptions.registry` override the default `InMemoryBlackboard` and per-engine `FunctionRegistry.createWithBuiltins()`.
- `preview(commands)` evaluates `commands` inside an isolated transaction frame (including plugin `deriveCommands`, dependent recomputation, `HiddenValueBehavior.Reset` cascades, and incremental `visibilityChanges`), returns the resulting `ChangeSet`, and rolls back completely without writing to the blackboard, mutating `visibilityCache` or `rowKeySeq`, consuming `idGenerator`, notifying subscribers or `EngineHistory`, invoking `afterTransaction` or `onTrace`, or cancelling in-flight async validations. Calling `preview()` during `emit()` throws `WtProtocolError` with `ErrorCode.ReentrantTransaction`, and calling it inside an active transaction throws `ErrorCode.TransactionAlreadyActive`.
- `compile(schema, options?)` validates authoring transforms and schema metadata before mutating engine state and restores the prior compiled state, values, visibility snapshot, and `schemaVersion` if recompilation throws.
- `importState(state, options?)` rejects differing defined `schemaVersion` values with `ErrorCode.SchemaVersionMismatch` unless `options?.allowSchemaVersionMismatch === true` is passed, ensures missing collection rows exist, prunes excess rows (including empty-`itemSchema` rows), restores editable values from `state.values`, resets or deletes absent non-rule scalar and surviving collection row fields using schema defaults, recomputes dependents, and restores collection `rowKeys`.

### `WtValidation`

Composed validation runtime that attaches to any `WtEngine` (`new WtValidation(engine)`), providing synchronous field validation, pluggable named validators, the `value` expression alias, async validation merging, and cached per-field slices without subclassing `WtEngine`.

```typescript
class WtValidation {
  readonly engine: WtEngine;
  constructor(engine: WtEngine);
  registerValidator(name: string, validate: CustomValidatorFn): void
  hasValidator(name: string): boolean
  validateField(path: string): ValidationResult
  validateFieldValue(path: string, value: EngineValue): ValidationResult
  validateAll(): readonly ValidationResult[]
  validatePaths(paths: readonly string[]): readonly ValidationResult[]
  validateSubtree(prefix: string): readonly ValidationResult[]
  setAsyncValidationSource(source: AsyncValidationSource | null): void
  clearAsyncValidationSource(source: AsyncValidationSource): void
  getValidationResults(): readonly ValidationResult[]
  getValidationSummary(): Promise<ValidationSummary>
  getValidationState(path: string): ValidationResult | undefined
  getFieldSlice(path: string): FieldSlice
  subscribeToValidations(listener: (results: readonly ValidationResult[]) => void): () => void
  notifyValidationListeners(): void
  destroy(): void
}
```

Validation rule forms:

| Rule | Behavior |
|------|----------|
| `required` | Built-in validator that accepts `0` and `false` and rejects `null`, `undefined`, and `''` |
| `requiredTrue` | Built-in validator that accepts only `true`, for consent checkboxes |
| `email` | Built-in validator checking email format when non-empty |
| Custom named validator | Registered via `registerValidator('iban', (value, ctx) => boolean)` where `ctx` is `{ path, engine }` |
| Expression | Any valid WellTaut expression where `value` aliases the field under validation (e.g. `value > 0`) |

`validateField()` and `validateAll()` skip hidden paths. Both expression validation rules and custom named validators enforce strict boolean `=== true` outcomes; truthy non-boolean values (such as `"false"`, `[false]`, or `1`) fail validation. Visibility rules likewise require a strict boolean result (`typeof value === 'boolean'`) and fail closed (`false`) with `EVAL_TYPE_MISMATCH` reported to trace/error hooks on non-boolean results. Synchronous validation outcomes are cached per field and deeply frozen along with all returned `ValidationResult`, `ValidationSummary`, `FieldSlice`, and `AsyncValidationService.getResolvedResults()` snapshots so callers cannot mutate cached readiness state. Cached entries are invalidated incrementally on dependency, visibility, and wildcard edits, while validation rules referencing `pure: false` functions (such as `TODAY()`) or named custom validators that read `ctx.engine` bypass the synchronous cache so `validateField()` and `validateAll()` always read current cross-field runtime state (while self-only custom validators remain incrementally cached). Expression validation resolves `value` to the validated field unless the schema defines a distinct literal root field named `value`. `getValidationResults()` merges synchronous results with resolved async results and returns the same list used by React `validations`. `getValidationSummary()` awaits in-flight async validators and returns `{ valid, ready, results, errorsByPath, evaluationErrors }`, where `evaluationErrors` contains active visible blackboard error nodes and `ready` is `engine.isCompiled() && valid && Object.keys(evaluationErrors).length === 0`. An `AsyncValidationSource` implements `waitForPending()` and `getResolvedResults()`.

### `SchemaTransform` & `AuthoringSchema`

Transforms a versioned authoring schema (`{ version, fields }`, including optional `ui` metadata and collection `schemaRef` definitions) into a flat `WtSchema`, `UiSchema`, and bidirectional `PathMap`.

```typescript
const { coreSchema, uiSchema, pathMaps } = new SchemaTransform({
  schemaRegistry: { LineItem: lineItemSchema },
}).transform(authoringSchema);
```

`WtEngine.compile()` also accepts an `AuthoringSchema` directly and records its `version` for `getSchemaVersion()` and `exportState()`.

Parser number literals support decimal and scientific notation (`1e6`, `1E-3`, `2.5e+4`) and reject malformed exponents (`1e`, `1e+`, `1e2.5`). Collections support recursive parent removal (deleting all materialized descendant fields and nested row keys with atomic rollback) as well as wildcard error propagation (an errored collection item propagates `EvalError` with `dependencyPath` and `dependencyChain` through wildcard aggregates such as `SUM(items[*].lineTotal)`).

Nested object fields inside a collection item schema are flattened into dotted paths. Collections can be nested inside collection item schemas, and wildcard paths normalize every index segment. Rules in a nested row can read ancestor values through `$parent.field` and `$index`. `$parent.field` is canonicalized to the enclosing concrete row path, so edits to the parent row recompute child rules. Both compile validation (`validateSchemaDefinition()`) and `lintSchema()` accept `$parent`, `$index`, and `$item` runtime bindings, including pre-materialized items in flat schemas. See `packages/core/tests/schema-transform.spec.ts`, `packages/core/tests/nested-collections.spec.ts`, and `packages/core/tests/visibility-runtime.spec.ts` for regression coverage.

### `AsyncValidationService`

Constructed with `new AsyncValidationService(validation, options?)` (`{ debounceMs?: number; timeoutMs?: number }`), managing debounced asynchronous field validators with automatic `AbortController` cancellation on superseding edits, hidden transitions, compile, and destroy, plus a service-level execution timeout (`timeoutMs`, defaulting to `EngineLimit.AsyncValidationTimeoutMs` = `5000`, or `0` to disable; excluding `debounceMs`). Timed-out requests run through a single finalization path that aborts `AbortController`, records an `'Async validation timed out'` failure result once so `validateAsync()` and `getValidationSummary()` settle cleanly, and discards any late completion or throw. The latest resolved result for each path is retained until that path is edited again, so submit gating still sees async failures.

### `lintSchema(schema, options?)`

```typescript
interface SchemaLintOptions {
  readonly registry?: IFunctionRegistryView;
  readonly defaultPrecision?: PrecisionMode;
}

function lintSchema(schema: WtSchema, options?: SchemaLintOptions): SchemaLintResult;
```

Emits `SchemaLintCode.ImpureFunctionCall` warnings for calls to `TODAY()` or custom `pure: false` functions, `SchemaLintCode.NonDecimalRound` warnings when `ROUND(...)` is called on rules whose effective precision (`field.precision ?? options?.defaultPrecision`) is not `PrecisionMode.Decimal`, `SchemaLintCode.RedundantFieldValue` warnings when a field defines both `value` and `rule`, and `SchemaLintCode.InvalidCollectionField` errors when a `collection` field defines `value` or `rule`.

Performs static analysis on an `WtSchema` without requiring engine compilation. Checks empty rules, syntax errors, undefined dependencies, value and visibility dependency cycles, unused computed fields, and calls to functions declared with `pure: false` across calculation rules, visibility rules, validation expressions, and nested `collection.itemSchema` definitions (including lazy branches such as `IF` and `COALESCE`).

When `options.registry` is omitted, `lintSchema()` resolves functions against `FunctionRegistry.createWithBuiltins()` and will not see custom functions registered on an engine instance. Calls to impure functions emit a `warning` issue with `SchemaLintCode.ImpureFunctionCall` (`IMPURE_FUNCTION_CALL`), deduplicated by function name within each expression AST.

```typescript
import { ArityKind, WtEngine, lintSchema } from '@welltaut/core';

const engine = new WtEngine();
engine.registerFunction('NEXT_SEQ', { kind: ArityKind.Exact, count: 0 }, () => 1, { pure: false });

const result = lintSchema(
  { seq: { rule: 'NEXT_SEQ()' } },
  { registry: engine.getFunctionRegistry() },
);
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

### `EngineHistory` & Migrations

```typescript
import {
  EngineHistory,
  MigrationPolicyKind,
  applyMigrations,
  ensureDefault,
  renamePath,
} from '@welltaut/core';

const history = new EngineHistory(engine);
history.attach();
history.undo();
history.redo();

// After a schema version change, handle recorded snapshots explicitly.
history.migrate({
  kind: MigrationPolicyKind.Transform,
  transform: (state) => applyMigrationToState(state),
});

const unsubscribe = history.subscribe(() => console.log(history.getSnapshot()));

const migrated = applyMigrations(state, targetSchema, '2.0', [
  { from: '1.0', to: '2.0', migrate: (s) => renamePath(s, 'oldPrice', 'price') },
]);
// Optional 5-argument overload when state.schemaVersion is omitted:
// applyMigrations(state, targetSchema, '1.0', '2.0', migrations);
engine.importState(migrated.state);
```

---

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

`HiddenValueBehavior` is one of `omit`, `preserve`, or `reset`. With `omit`, hidden fields read as `null` in formulas while the raw value stays stored. With `reset`, the visible to hidden transition commits `null`.

### `ActionCommand`

```typescript
type ActionCommand =
  | SetValueCommand      // SET_VALUE
  | DeleteCommand        // DELETE
  | ResetCommand         // RESET
  | PatchMetadataCommand // PATCH_METADATA
  | AppendItemCommand    // APPEND_ITEM
  | RemoveItemCommand;   // REMOVE_ITEM
```

Every command entering `dispatch()`, `execute()`, `batch()`, `preview()`, or plugin `deriveCommands` is validated at runtime. Unknown command types, blank paths, invalid origins, non-finite numbers, sparse arrays, non-`EngineValue` payloads, invalid `RESET` or `REMOVE_ITEM` arguments, `SET_VALUE`, `DELETE`, or path-scoped `RESET` targeting undeclared paths or collection roots, and `PATCH_METADATA` adding `value` or `rule` to a collection root throw `WtProtocolError` with `ErrorCode.InvalidCommand`. Direct `SET_VALUE`, `DELETE`, and path-scoped `RESET` commands targeting a computed (rule-bearing) field throw `WtProtocolError` with `ErrorCode.ReadOnlyComputedField`. Update computed fields through their inputs, reset an enclosing subtree with `ResetScope.Subtree`, or modify/clear the rule with `PATCH_METADATA`.

### `ChangeSet`, `EvalError`, and `EvaluationTraceEvent`

```typescript
interface EvalError {
  code: ErrorCode;
  message: string;
  path?: string;
  dependencyPath?: string;
  phase?: EvalPhase;
  rowKey?: string;
  dependencyChain?: readonly string[];
}

interface ChangeSet {
  transactionId: string;
  timestamp: number;
  changes: Record<string, EngineValue>;
  errors: Record<string, EvalError>;
  deletedPaths: string[];
  visibilityChanges: Record<string, boolean>;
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

`EvalError.path` consistently holds the owning field path matching `ChangeSet.errors[path]`. Failing identifier, property, index, or callee references produced by the evaluator are recorded on `EvalError.dependencyPath`. `EvalPhase` defines `compile`, `visibility`, `evaluate`, and `derive`. When a field belongs to a collection row, `EvalError.rowKey` holds its innermost row key, and `dependencyChain` traces upstream propagation. Visibility errors remain non-throwing (`false`) and are reported on `EvaluationTraceEvent.visibilityErrors` when `onTrace` is active.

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

interface ExportedEngineState {
  version: 1;
  schemaVersion?: string;
  values: Record<string, EngineValue>;
  errors: Record<string, EvalError>;
  rowKeys?: Record<string, readonly CollectionRowEntry[]>;
}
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
```

`deriveCommands` is the only mutation channel for a plugin. It runs inside the transaction and stops with `MAX_DERIVATION_PASSES_EXCEEDED` after `maxDerivationPasses` passes (default 10) or `WT_MAX_DERIVED_COMMANDS_EXCEEDED` once cumulative derived commands in the transaction or `preview()` exceed `maxDerivedCommands` (default 256). `afterTransaction` is read-only and skipped on no-op commits. Re-entrant `dispatch()` during `emit()` queues in bounded FIFO order (up to `maxReentrantQueueDepth`, default 64); exceeding the bound or calling `batch()`, `execute()`, `compile()`, `importState()`, `removeItemByKey()`, `undo()`, or `redo()` during `emit()` throws `WtProtocolError` with `REENTRANT_TRANSACTION`.

Collections enforce `maxCollectionRows` (default `EngineLimit.MaxCollectionRows` = `100_000`), `maxTotalCollectionRows` (default `EngineLimit.MaxTotalCollectionRows` = `100_000`), and `maxCollectionIndex` (default `EngineLimit.MaxCollectionIndex` = `1_000_000`) across `compile()`, `AppendItem`, and `importState()`, rejecting overflows with `ErrorCode.CollectionLimitExceeded`. These defaults are compatibility ceilings; untrusted or public-facing endpoints must configure tighter bounds via `EngineOptions`.

---

## Built-in Functions

| Function | Arity | Description |
|----------|-------|-------------|
| `ABS` | 1 | Absolute value |
| `MIN` / `MAX` | Variadic (1+) | Minimum or maximum numeric value across arguments or collection wildcards. `null` operands are skipped and an all-null set returns `null` |
| `ROUND` | 2 | Round a number to an integer digit count between `-15` and `15`, with halves away from zero |
| `SUM` / `COUNT` / `AVG` | Variadic (1+) | Sum, count, or average across arguments or collection wildcards. `null` operands are skipped |
| `IF` | 3 | Lazy conditional branch `IF(condition, whenTrue, whenFalse)`. Both `IF` and ternary `cond ? a : b` require a boolean condition (`EVAL_TYPE_MISMATCH` otherwise) |
| `COALESCE` / `IS_NULL` | Variadic / 1 | Lazy first non-null value, and null check |
| `SUM_IF` / `COUNT_IF` / `ANY` / `ALL` | 2 or 3 | Lazy filtered aggregates that bind `$item` from an array |
| `TEXT` / `UPPER` / `LOWER` | 1 | Converts a finite `number`, `boolean`, or `string` to `string` (`TEXT`, rejecting `null` and arrays with `EVAL_TYPE_MISMATCH`), and uppercases or lowercases a `string` |
| `LEN` / `TRIM` / `MATCH` | 1, 1, 2 | String length, trimming, and regular expression match |
| `DATE_DIFF` / `DATE_ADD` / `TODAY` | 2, 2, 0 | Day difference between UTC ISO dates, adding integer days to a UTC ISO `YYYY-MM-DD` date (`DATE_ADD`), and today as `YYYY-MM-DD` formatted from `EngineOptions.clock` in `EngineOptions.timeZone` (default `TimeZone.Utc`, `UTC`). `TODAY` is marked `pure: false` and reads the configured clock whenever an expression containing it is evaluated without subscribing to wall-clock changes |
| `SQRT` / `POWER` / `MOD` / `CEIL` / `FLOOR` | 1 or 2 | Standard math operations |
| `CONCAT` / `CONTAINS` | Variadic / 2 | String concatenation and substring/array membership check |

Numeric operators and ordered comparisons fail with `EVAL_NULL_OPERAND` on `null`. Equality (`==`, `!=`) works with `null` against any value while rejecting non-null cross-type comparisons with `EVAL_TYPE_MISMATCH`. Logical `&&` and `||` short-circuit lazily after verifying the left operand is a boolean (`false && rhs` returns `false` and `true || rhs` returns `true` without evaluating `rhs`; dependency tracking still includes both sides). Any node producing `NaN` or `Infinity` fails with `EVAL_NUMERIC_OVERFLOW`. Expression nesting deeper than `MAX_EXPRESSION_DEPTH` fails with `PARSE_MAX_DEPTH_EXCEEDED`.

Fields with `precision: DECIMAL` use `ScaledBigIntDecimalAdapter`. Other fields use `Ieee754Adapter`. Both implement `NumericAdapter`.

The decimal adapter performs fixed-point arithmetic using six decimal places in `BigInt` intermediates (`EngineLimit.ScaledDecimalPlaces = 6`) with half-away-from-zero rounding on division and decimal scaling. It enforces `EngineLimit.MaxDecimalMagnitude` (`1e9`, `MAX_SCALED_BIGINT = 1_000_000_000n * 1_000_000n`) on all inputs, arithmetic results (`mul`, `div`, `add`, `sub`), final `SUM` totals, final `AVG` totals, and scaled conversions so values stay safely within `Number.MAX_SAFE_INTEGER`. Running `SUM` accumulation uses a bounded intermediate `BigInt` accumulator (`10n ** 30n`) so results do not depend on item order. Non-zero divisors smaller than `5e-7` round to `0` at 6-decimal scale and fail with `ErrorCode.EvalNumericOverflow`. `MOD` and `POWER` use IEEE-754 floating-point math directly. Any input or result exceeding `1e9` returns `NaN` from the adapter and surfaces `ErrorCode.EvalNumericOverflow` in `Evaluator`. Values returned to callers are JavaScript `number`s (IEEE-754 double precision, up to 15 significant digits total, exact to six decimals up to `1e9`). Keep values requiring wider range or exact arbitrary precision as strings or scaled integers in application storage.

`CONTAINS(haystack, needle)` accepts a string haystack with a string needle for substring checks, and an array haystack with a value for membership. A string haystack with a non-string needle fails with `EVAL_TYPE_MISMATCH`.

---

## `@welltaut/angular`

Built on Angular 22 Signal Forms (`@angular/forms/signals`: `form()`, `FieldTree`, `FormRoot`, `FormField`). Published with Angular partial Ivy compilation (`ngc` `compilationMode: "partial"`) for AOT consumers while keeping the root (`.`) and `./schema-transform` entrypoints free of `@angular/*` runtime imports.

### Entrypoints

- `@welltaut/angular`: Schema transform types and `SchemaTransform` re-exports
- `@welltaut/angular/schema-transform`: Standalone `SchemaTransform` and authoring schema types entrypoint (free of `@angular/*` runtime imports)
- `@welltaut/angular/runtime`: Signal Form services (`WtFormService`, `WtEngineService`, `WtHistoryService`, `WtFieldRegistryService`), components (`WtFormComponent`, `WtNodeComponent`, `WtFieldComponent`, `WtFieldShellComponent`, `WtCollectionComponent`), `WtControlBase` and typed control components, `WtVisibilityDirective`, `WT_SCHEMA`, `WT_COMPILE_OPTIONS`, `WT_ENGINE_OPTIONS`, `WT_FUNCTIONS`, `WT_VALIDATORS`, `WT_PLUGINS`, `WT_TEXT_RESOLVER`, `provideWtForm()`, `provideWtEngine()`, `provideWtEngineOptions()`, `provideWtHistory()`, `provideWtFunctions()`, `provideWtValidators()`, `provideWtPlugins()`, `provideWtFieldRenderers()`, and `provideWtTextResolver()`

### `WtEngineService` Selectors & Helpers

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
  registerPlugin(plugin: WtPlugin): void;
  getUiSchema(): Readonly<AuthoringSchema> | undefined;
  getCachedSchema(): Readonly<WtSchema>;
  resolveUiField(path: string): Readonly<AuthoringField> | undefined;
  selectValue(path: WtPathSource): Signal<EngineValue | undefined>;
  selectNumber(path: WtPathSource, fallback?: number): Signal<number>;
  selectString(path: WtPathSource, fallback?: string): Signal<string>;
  selectBoolean(path: WtPathSource, fallback?: boolean): Signal<boolean>;
  selectFieldSlice(path: WtPathSource): Signal<FieldSlice>;
  getValidationResults(): readonly ValidationResult[];
  getValidationSummary(): Promise<ValidationSummary> | null;
  getEngine(): WtEngine | null;
  getValidation(): WtValidation | null;
  collectionIndices(collectionPath: string): number[];
  collectionRowKeys(collectionPath: string): Signal<readonly string[]>;
  rowKeyAt(collectionPath: string, index: number): string | undefined;
  fieldPathForRowKey(collectionPath: string, rowKey: string, prop: string): string;
  removeByKey(collectionPath: string, rowKey: string): void;
  clearCollection(collectionPath: string): void;
  onStateChange(listener: () => void): () => void;
  onCompile(listener: () => void): () => void;
  // plus compile, dispatch, setValue, batch, appendItem, removeItem, explain, exportState, importState
}
```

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
  getStringField(canonicalPath: string): Field<string, string> | null;
  getNumberField(canonicalPath: string): Field<number | null, string> | null;
  getBooleanField(canonicalPath: string): Field<boolean, string> | null;
  hasField(canonicalPath: string): boolean;
  resolveField(canonicalPath: string): Readonly<NgWtField> | undefined;
  markAllTouched(): void;
  setReadonly(isReadonly: boolean): void;
  setDisabled(isDisabled: boolean): void;
}
```

`WtFormService` reads `WtEngineService.getCachedSchema()` to avoid deep-cloning the core schema on keystrokes and validation passes, and evaluates `validateFieldValue()` at most once per field across multiple expression or custom rules.

### `WtHistoryService`

`WtHistoryService` is form scoped through `provideWtForm()` or `provideWtHistory()` (for headless `provideWtEngine()` setups). It wraps `EngineHistory` with `attach`, `canUndo`, `canRedo`, `undo`, `redo`, `clear`, `depth`, and `migrate`. It reattaches when the form engine is recompiled. It can also be constructed outside an injection context with `new WtHistoryService(engineService)`. In both cases it listens for compile and state changes at construction time, so it attaches as soon as `compile()` runs without an explicit `attach()` call. Core preserves exact collection row keys across `undo()`, `redo()`, `applyMigrations()`, and `importState()`.

### Dependency Injection, Domain Extensions, i18n, & Custom Field Renderers

Provide `provideWtForm()` on the host component that declares `<wt-form>`, or `provideWtEngine(schema, options)` with `provideWtHistory()` for custom design-system UIs. Pass `EngineOptions` (`defaultPrecision`, `clock`, `timeZone`, `idGenerator`, `onTrace`) via `provideWtEngineOptions(engineOptions)` or `options.engineOptions` on `provideWtEngine()` / `WtEngineService.compile()`. Adapter provider helpers use `useFactory` so they work in both Angular 22 AOT apps (via partial Ivy linking) and plain Vitest or Node environments without the Angular Linker. Multi-provider helpers register custom domain functions, validators, and plugins before `compile()` freezes the function registry. Provide `provideWtTextResolver()` with a plain object or signal-backed injectable service to localize labels, hints, errors, and option labels reactively:

```typescript
@Component({
  providers: [
    ...provideWtEngine(domainSchema, {
      schemaVersion: '1.2.0',
      engineOptions: { defaultPrecision: PrecisionMode.Decimal },
    }),
    provideWtHistory(),
    provideWtFunctions(domainFunctions),
    provideWtValidators(domainValidators),
    provideWtPlugins(domainPlugins),
    provideWtTextResolver(AppI18nService),
    ...provideWtFieldRenderers({ currency: CurrencyFieldComponent }),
  ],
  template: `<wt-form [schema]="schema" />`,
})
```

### Components & Directives

- `wt-form`: Form host (`FormRoot`); auto-renders the full schema tree via `<wt-node>` when no custom layout is projected, compiles in `ngOnInit` / `ngOnChanges`, gates `submitted` on `ValidationSummary.ready`, and emits `formReady`, `valueChange`, `statusChange`, `submitted`, and `invalidSubmit`
- `@welltaut/angular/styles.css`: Optional shared stylesheet defining `.wt-*` classes backed by `--wt-*` tokens (kept out of the JS bundle so `runtime.mjs` carries no duplicated component CSS)
- `wt-node`: Recursive schema node renderer that automatically renders nested `object` groups by depth `level`, `collection` tables, or leaf `<wt-field>` controls while respecting engine visibility rules
- `wt-field`: Resolves the field control from `WtFieldRegistryService` (with optional `[field]` input auto-resolved by `fieldName`) and wraps it in `<wt-field-shell>`
- `wt-field-shell`: Shared wrapper for level-aware labels, required indicators, hints, and validation error alerts
- `wt-collection`: Dynamic collection table with pagination and add/remove/clear actions (optional `[field]` input auto-resolved by `collectionPath`)
- `[wtVisibility]`: Declarative host-binding visibility directive driven by engine visibility rules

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

`<WtForm>` separates engine lifecycle (`useWtEngineLifecycle`) from whole-store subscriptions so static JSX children never re-render on ordinary field edits, gates `onValidSubmit` on `summary.ready` (routing rule failures and active visible computation errors to `onInvalidSubmit`), and scopes generated `<WtField>` DOM IDs per form instance via React `useId()` unless overridden with an explicit `id` prop. Only render-prop children (`typeof children === 'function'`) subscribe to whole-store updates, and `snapshot` and `visibility` on `UseWtEngineResult` are lazy getters cached per store version so neither `getBlackboard().snapshot()` nor `evaluateVisibility()` executes unless read. Built-in `<WtField>`, `<WtCollection>`, `<WtNode>`, and `useWtHistory()` subscribe to the stable engine context so unrelated field edits cause zero extra renders in sibling fields. Pass an optional `textResolver?: WtTextResolver` prop to `<WtForm>` (or `<WtField>`) to localize labels, hints, validation messages, and option labels reactively. Import `@welltaut/react/styles.css` for the `--wt-*` design tokens; components fall back to standard CSS system colors (`ButtonBorder`, `Field`, `FieldText`, `GrayText`, `ButtonFace`, `currentColor`) with no inline color literals.

`<WtNode path="..." labels={{ add, remove }}/>` renders a schema subtree recursively, including objects, collections, and leaf fields. The `labels` prop is optional and defaults to English `Add` and `Remove`. `useWtEngine(schema?, options?)` and `<WtForm options={...}>` accept `UseWtEngineOptions` (`engineOptions`, `functions`, `validators`, `plugins` alongside compile and schema-transform options) registered before `compile()` freezes the function registry, and `UseWtEngineResult` exposes `engine` (`WtEngine`), `validation` (`WtValidation`), and `registerFunction()`. `useWtEngine()` manages store subscriptions and microtask-deferred teardown of hook-owned `WtEngine` and `WtValidation` instances through `useSyncExternalStore` with zero `useEffect` hooks. It destroys owned engines on real unmount while preserving state across `<StrictMode>` double-invocation and React 19 `<Activity mode="hidden">` hide and reveal cycles. `<WtField>` supports `text`, `number`, `email`, `date`, `checkbox`, `select`, `radio`, `textarea`, and `computed` controls (and automatically renders rule-bearing fields as read-only outputs). `useWtField(engineOrValidationOrApi, path, validation?)` subscribes to a field-scoped cached slice (`getFieldSlice(path)`). `useWtCollection(engineOrApi, path)` exposes `{ rows, count, resolveFieldPath, append, removeAt, removeByKey }` backed by core transactional row keys. `useWtHistory(engine?)` wraps `EngineHistory` through `useSyncExternalStore`, with `canUndo`, `canRedo`, `depth`, `undo`, `redo`, `clear`, and `migrate`.

---

## Error Codes

Public core throws use `WtProtocolError` carrying a canonical `ErrorCode` from `@welltaut/core`. Evaluation errors are stored on the blackboard and reported in `ChangeSet.errors`.

| Code | Description |
|------|-------------|
| `COMPILE_INVALID_SYNTAX` | Expression syntax error during compilation |
| `COMPILE_CYCLE_DETECTED` | Circular dependency detected in rules |
| `COMPILE_UNDEFINED_IDENTIFIER` | Rule references an unknown field path |
| `COMPILE_INVALID_METADATA` | Invalid collection metadata, schema reference, field key, or `PATCH_METADATA` payload |
| `EVAL_UNDEFINED_RUNTIME_VALUE` | Referenced path has no value at evaluation time |
| `EVAL_TYPE_MISMATCH` | Operand or argument type mismatch during evaluation |
| `EVAL_DIVISION_BY_ZERO` | Division or modulo by zero |
| `EVAL_NULL_ACCESS` | Member or index access attempted on `null` |
| `EVAL_OUT_OF_BOUNDS` | Array index is outside available array or collection elements |
| `EVAL_UNKNOWN_FUNCTION` | Function name not found in registry |
| `EVAL_INVALID_ARGUMENTS` | Invalid argument count passed to a function |
| `EVAL_INVALID_ARGUMENT` | Built-in received a domain-invalid value |
| `EVAL_NULL_OPERAND` | Numeric operator or ordered comparison received `null` |
| `EVAL_NUMERIC_OVERFLOW` | A node produced `NaN` or `Infinity` |
| `PARSE_MAX_DEPTH_EXCEEDED` | Expression nesting exceeds `MAX_EXPRESSION_DEPTH` |
| `MAX_DERIVATION_PASSES_EXCEEDED` | Plugin `deriveCommands` exceeded 10 passes |
| `REENTRANT_TRANSACTION` | `batch()`, `execute()`, `preview()`, `compile()`, `importState()`, `removeItemByKey()`, `undo()`, or `redo()` was called during `emit()`, or re-entrant `dispatch()` exceeded `maxReentrantQueueDepth` |
| `HISTORY_SCHEMA_VERSION_MISMATCH` | Undo or redo encountered a snapshot with a different schema version |
| `WT_UNDO_INSIDE_BATCH` | `EngineHistory.undo()` was called while a `batch()` transaction was open |
| `WT_REDO_INSIDE_BATCH` | `EngineHistory.redo()` was called while a `batch()` transaction was open |
| `WT_RECOMPILE_INSIDE_BATCH` | `WtEngine.compile()` was called while a `batch()` transaction was open |
| `WT_ENGINE_NOT_COMPILED` | Engine or history operation was called before `compile()` |
| `WT_UNSUPPORTED_STATE_VERSION` | `importState()` received an unsupported snapshot version |
| `WT_SCHEMA_VERSION_MISMATCH` | `importState()` received a snapshot whose defined `schemaVersion` differs from the compiled schema without `{ allowSchemaVersionMismatch: true }` |
| `WT_TRANSACTION_ALREADY_ACTIVE` | `TransactionCoordinator.begin()`, `TransactionCoordinator.beginPreview()`, or `WtEngine.preview()` was called while a transaction was active |
| `WT_NO_ACTIVE_TRANSACTION` | Transaction operation was called without an active transaction |
| `WT_READONLY_BLACKBOARD` | Attempted direct `set()` or `delete()` on the read-only public blackboard view |
| `WT_REGISTRY_FROZEN` | Attempted to register a function after `compile()` froze the registry |
| `WT_DUPLICATE_FUNCTION` | Attempted to register a function name that already exists |
| `WT_INVALID_VALIDATOR_NAME` | Attempted to register a custom validator with an empty name |
| `WT_MIGRATION_ERROR` | State migration could not infer version, had duplicate steps, or failed to reach target version |
| `WT_INVALID_SCHEMA_VERSION` | `SchemaTransform.transform()` received an authoring schema with a missing or blank `version` |
| `WT_INVALID_TIME_ZONE` | `WtEngine` receives a blank or invalid IANA `timeZone` option |
| `WT_INVALID_COMMAND` | Command has an unknown type, missing or blank path, invalid origin, or malformed payload |
| `WT_READONLY_COMPUTED_FIELD` | Direct `SET_VALUE`, `DELETE`, or path-scoped `RESET` targeted a rule-bearing computed field |
| `WT_COLLECTION_LIMIT_EXCEEDED` | Collection rows exceeded `maxCollectionRows` or `maxTotalCollectionRows`, or a concrete index exceeded `[0, maxCollectionIndex]` |
| `WT_MAX_DERIVED_COMMANDS_EXCEEDED` | Cumulative plugin `deriveCommands()` emissions exceeded `maxDerivedCommands` in one transaction or `preview()` |
