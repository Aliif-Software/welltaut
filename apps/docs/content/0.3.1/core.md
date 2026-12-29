# Core engine

Schema compilation, transactions, precision, rules, validation, collections, history, and migrations.

## Schema format

An authoring schema adds a version and UI metadata to the flat core schema. SchemaTransform converts it into a core schema, a UI schema, and a bidirectional path map. WtEngine.compile() accepts either form directly.

Authoring field names cannot contain dots or brackets. A flat WtSchema can use dotted paths and concrete row fields such as items[0].price. Literal brackets, padded indices such as items[01].price and standalone row paths such as items[0] are invalid declarations.

```ts
const authoring = {
  version: '1.0',
  fields: {
    customerName: {
      type: 'text',
      value: '',
      ui: { label: 'Customer' },
      validations: [{ rule: 'required', message: 'Customer is required' }],
    },
    price: { type: 'number', value: 100, ui: { label: 'Price' } },
    qty: { type: 'number', value: 2, ui: { label: 'Quantity' } },
    total: { type: 'computed', rule: 'price * qty' },
    items: {
      type: 'collection',
      collection: {
        itemSchema: {
          version: '1.0',
          fields: { description: { type: 'text', value: '' } },
        },
      },
    },
  },
};
```

## Compiling

Compilation checks calculation, visibility and validation expressions before the first collection row exists. It stops at the first error. Use lintSchema() on a flat schema to collect static errors and warnings together.

Register custom functions before compiling. Named validators can be registered or replaced later. Calling compile() while a batch() transaction is open throws WtProtocolError with WT_RECOMPILE_INSIDE_BATCH.

- Use compile(schema, { schemaVersion }) to stamp exports.
- To add missing fields later, pass { allowUnresolvedDependencies: true } to compile() and lintSchema(). Both still check syntax, cycles and row scope.
- Use isCompiled() to check for an active schema. Read it with getSchema() and getSchemaVersion().

```ts
import { ArityKind, WtEngine, lintSchema } from '@welltaut/core';

const engine = new WtEngine();
engine.registerFunction('DOUBLE', { kind: ArityKind.Exact, count: 1 }, ([value]) => Number(value) * 2);
const schema = { price: { value: 12 }, total: { rule: 'DOUBLE(price)' } };
const report = lintSchema(schema);
if (report.ok) engine.compile(schema, { schemaVersion: '1.0' });
```

## Values and transactions

Mutations go through typed ActionCommand objects. dispatch() runs a single command and batch() groups commands into one atomic transaction so subscribers receive a single ChangeSet. Nested batch() calls push savepoints: if an inner batch throws and the outer batch catches it, only the inner frame rolls back, and only the outermost batch commits and emits.

SetValue suppresses no-op writes when the incoming value already matches the current value, and a batch with no value or schema changes leaves history alone. A schema-only edit can update history and field subscriptions without a state ChangeSet. A batch can update many prices and calculate the sum once at commit. Use explain(path) or the plugin view for staged results. The public blackboard shows committed values.

Calling dispatch() from a subscriber queues a separate transaction and returns an empty ChangeSet. The engine reports a failed queued command to onQueuedDispatchError(command, error) or the logger and runs the remaining commands in order. Calling batch(), execute(), preview(), withPreview(), compile(), importState(), removeItemByKey(), moveItemByKey(), undo(), or redo() during emit() throws WtProtocolError with REENTRANT_TRANSACTION.

- dispatch(command): send one ActionCommand; queues in bounded FIFO order if called during emit().
- batch(fn) and execute(commands): run commands atomically with nested savepoint rollback support and incremental ChangeSet.visibilityChanges.
- preview(commands) returns a sparse ChangeSet and rolls back the scenario.
- withPreview(commands, project) reads unchanged fields, projected values and new rows before rollback.
- isInTransaction() and isEmitting(): inspect active transaction and subscriber emit state.
- Core writes V2 snapshots with row order and container presence. During a batch or preview, exportState() returns the last committed state. V2 keeps missing inputs absent. V1 applies defaults. Set applyDefaults explicitly to override either behavior.
- subscribe(listener): observe committed ChangeSets; returns an unsubscribe function.
- getBlackboard() returns ReadonlyBlackboard (get and snapshot), and explain(path) inspects raw value and error nodes, dependencies, visibility, and validations.

```ts
import { CommandOrigin, CommandType } from '@welltaut/core';

const unsubscribe = engine.subscribe((changeSet) => {
  console.log(changeSet.changes, changeSet.errors);
});

engine.batch((dispatch) => {
  dispatch({ type: CommandType.SetValue, path: 'qty', payload: 5, origin: CommandOrigin.User });
  try {
    engine.batch((innerDispatch) => {
      innerDispatch({ type: CommandType.SetValue, path: 'price', payload: 999, origin: CommandOrigin.User });
      throw new Error('rollback inner savepoint only');
    });
  } catch {
    // outer batch still commits qty = 5
  }
});

unsubscribe();
```

## Projecting a scenario

After calculations and hidden resets finish, withPreview() calls project(view, changeSet). Use view.getValue(path), view.explain(path), view.isFieldVisible(path) and view.getCollectionRows(path) to read the scenario. React exposes wt.engine.withPreview(). Angular exposes WtEngineService.withPreview().

Return the data synchronously. The view expires when the callback returns or throws. Later reads fail with WT_NO_ACTIVE_TRANSACTION. Returning a promise or thenable throws WT_INVALID_COMMAND. Core always rolls back and publishes no changes.

```ts
import { CommandType, WtEngine } from '@welltaut/core';

const engine = new WtEngine();
engine.compile({
  items: { collection: { itemSchema: { price: { value: 0 } } } },
  total: { rule: 'SUM(items[*].price)' },
});

const scenario = engine.withPreview(
  [{ type: CommandType.AppendItem, path: 'items', payload: { price: 25 } }],
  (view) => ({
    total: view.explain('total').value,
    rows: view.getCollectionRows('items'),
  }),
);
```

## Rules and functions

Rules are expressions over paths. They support arithmetic, comparisons, boolean operators, string literals, strict boolean ternary cond ? a : b conditionals, and a fixed set of built-in functions. Custom functions must be registered before compile().

MATCH(text, pattern) uses the same bounded search as testPattern. Check stored patterns with checkPattern. Lookaround and lazy quantifiers are unsupported. Invalid literals fail compilation or patching. Dynamic errors include patternProblem.

Patterns allow 200 UTF-16 units, 16 nested groups and repeat bounds up to 100. Each search allows 16,384 input units and 1,048,576 work units. Limit rows, rule evaluations and requests separately.

| Function                          | Arity   | Purpose                                                                                              |
| --------------------------------- | ------- | ---------------------------------------------------------------------------------------------------- |
| ABS                               | 1       | Absolute value                                                                                       |
| MIN / MAX                         | 1+      | Minimum or maximum; supports collection wildcards                                                    |
| ROUND                             | 2 to 3  | Round at an explicit scale. Decimal rules accept an optional rounding mode                           |
| DECIMAL                           | 1       | Interpret decimal text within an exact rule                                                          |
| TO_NUMBER                         | 1       | Explicitly convert an exact decimal value to a JavaScript number                                     |
| SUM / COUNT / AVG                 | 1+      | Aggregate arguments or a collection wildcard                                                         |
| IF                                | 3       | Lazy conditional branch IF(condition, whenTrue, whenFalse)                                           |
| COALESCE / IS_NULL                | 1+ / 1  | First non-null value and null check                                                                  |
| SUM_IF / COUNT_IF / ANY / ALL     | 2 or 3  | Filtered aggregates binding $item over arrays                                                        |
| TEXT / UPPER / LOWER              | 1       | Explicit scalar-to-string conversion and ASCII/Unicode casing                                        |
| LEN / TRIM / MATCH                | 1, 1, 2 | String length, trimming, and regex match                                                             |
| DATE_DIFF / DATE_ADD / TODAY      | 2, 2, 0 | UTC ISO date difference, day addition, and ISO date for today from the configured clock and timeZone |
| SQRT / POWER / MOD / CEIL / FLOOR | 1 or 2  | Standard math operations                                                                             |
| CONCAT / CONTAINS                 | 1+ / 2  | String concatenation and substring or array membership checks                                        |

```ts
const schema = {
  items: {
    collection: { itemSchema: { amount: { value: 0 } } },
  },
  subtotal: { rule: 'SUM(items[*].amount)' },
  shipping: { rule: 'IF(subtotal > 500, 0, 25)' },
  total: { rule: 'subtotal + shipping' },
};
```

## Precision and rounding

Decimal fields accept canonicalizable strings and expose canonical strings. Set EngineOptions.decimal to bound precision and choose the division scale and rounding mode. Use DECIMAL(text) to parse exact numbers in a rule, TO_NUMBER(value) for explicit number conversion, and roundFixed() for display. Use canonicalDecimal() to normalize external input and migrateLegacyDecimalState() for older snapshots. UnroundedDecimalDivision flags implicit rounding.

canonicalDecimal(text, options?) returns a canonical decimal string. DecimalOptions controls digit, scale and exponent limits, division scale and rounding. Invalid input or arithmetic overflow raises DecimalError in the standalone helper.

Use parseNumericDraft(raw, { exact: true }) to distinguish empty, incomplete, invalid and accepted text. Pass a normalize callback using normalizeNumericText(raw, separator) to translate Arabic digits and a chosen decimal separator.

- roundFixed(value, fractionDigits, mode?): rounds a number or decimal string to exact fixed fractional places.
- roundSignificant(value, sigFigs, mode?): rounds a number or decimal string to exact significant figures.
- RoundingMode: named modes HalfUp (default), HalfEven, Floor, and Ceil.

```ts
import { RoundingMode, roundFixed, roundSignificant } from '@welltaut/core';

roundFixed(1.005, 2); // '1.01'
roundFixed(2.5, 0, RoundingMode.HalfEven); // '2'
roundSignificant(1234.56, 3); // '1230'
```

## Validation

WtValidation composes around any WtEngine to evaluate synchronous validation rules and merge resolved async validation results. Built-in rules cover required, requiredTrue, and email; any other expression can reference value to validate the field itself, and a named validator can be registered before or after compilation.

AsyncValidationService auto-registers with WtValidation when constructed. It cancels stale in-flight checks automatically using a monotonic per-path epoch on commit, undo, redo, compile, or destroy, and notifies validation listeners directly without emitting state ChangeSets or mutating history.

- validateAll(), validateField(path), validateFieldValue(path, value), validatePaths(paths), and validateSubtree(prefix): run synchronous validation checks.
- getValidationStatus(paths?) reports live readiness and pending work. Use getValidationSummary() to wait for pending validators before submit.
- registerValidators(entries) installs [name, callback] pairs together. If a trimmed name repeats, the last callback wins. Batch subscribers see only committed results.
- setDraft(path, { text, message }) records a rejected edit and blocks submission without replacing the committed value. Pass undefined to clear it.
- withValidationSummary(consume) waits for pending work and calls consume with the current summary in the same turn. Check summary.ready before submitting.
- getValidationState(path) and getFieldSlice(path): read cached per-field state and validation slices.
- subscribeToValidations(listener): react to sync and async validation changes.
- AsyncValidationService: debounced async validators with AbortController cancellation, execution timeoutMs enforcement (default 5000ms), and automatic epoch invalidation.

```ts
import { AsyncValidationService, WtEngine, WtValidation } from '@welltaut/core';

const engine = new WtEngine();
const validation = new WtValidation(engine);
validation.registerValidator('iban', (value) => /^[A-Z]{2}\d{2}/.test(String(value)));
engine.compile({
  iban: {
    value: '',
    validations: [
      { rule: 'required', message: 'IBAN is required' },
      { rule: 'iban', message: 'Enter a valid IBAN' },
      { rule: 'LEN(value) > 8', message: 'IBAN is too short' },
    ],
  },
});

// Auto-registers with validation and invalidates stale async results by epoch
const asyncValidation = new AsyncValidationService(validation);
const summary = await validation.getValidationSummary();
```

## Collections

A collection owns an item schema. Appending uses the next slot after the highest live index. Moving a stable key changes its display position. Numeric paths, wildcard order and the indices of surviving rows stay fixed.

Opt in with positionBindings: true to read $position or $parent.position in a rule. Observe orderChangedPaths even on a commit with no field changes.

A row reads siblings by name and its own index through $index or $item.index. Use $parent.rate for the enclosing rate and $parent2.rate for the next ancestor. In a top-level row, $parent.rate can read the root rate.

Declare price once in the item schema. Use SUM(items[*].price) in a rule. To introduce another row scope, declare a nested collection with its own item schema.

Row indices require a real row at the requested level. $parent.index requires two nested collections and $parent2.index requires three. Compilation, metadata patches and linting reject out-of-scope indices.

- appendItem(collectionPath, overrides?): append a row and assign a stable row key.
- removeItem(collectionPath, index) and removeItemByKey(collectionPath, rowKey): delete a row by index or key.
- getCollectionRows(collectionPath) returns rows in numeric index order.
- getPresentationRows(collectionPath) returns a frozen snapshot in display order.
- moveItemByKey(collectionPath, key, toPosition) moves a row to a final zero-based position.
- getCollectionRowKey(collectionPath, index) and resolveCollectionPath(collectionPath, rowKey, fieldName): resolve stable keys to concrete paths.

```ts
engine.appendItem('items', { description: 'Consulting', amount: 400 });
engine.appendItem('items', { description: 'Design', amount: 250 });

const rows = engine.getCollectionRows('items');
engine.moveItemByKey('items', rows[1].key, 0);
const display = engine.getPresentationRows('items');
const descPath = engine.resolveCollectionPath('items', display[0].key, 'description');
engine.getBlackboard().get(descPath);
engine.removeItemByKey('items', rows[1].key);
```

## History

EngineHistory stores compact deltas for values and moves. Full checkpoints retain collection row keys and runtime declarations, so undo and redo also restore metadata patches and dynamically added fields. Attach history once or subscribe through an adapter.

Use history.migrate(policy, recompile?) for schema upgrades. Choose a clear policy for a new baseline or transform checkpoints to preserve undo and redo. After recompilation, every transformed checkpoint must match the new schemaVersion. Retry a failed migration before the next recorded edit. Run undo and redo outside a batch.

```ts
import { CommandOrigin, CommandType, EngineHistory } from '@welltaut/core';

const history = new EngineHistory(engine);
history.attach();

engine.dispatch({ type: CommandType.SetValue, path: 'qty', payload: 5, origin: CommandOrigin.User });
history.undo(); // restores previous value and exact collection row keys
history.redo(); // reapplies the change
history.clear();
```

## Migrations

Use applyMigrations() to upgrade a versioned snapshot. Rename legacy keys with literal brackets in both the schema and the saved data. For example, rename rates[USD].items to an unused path such as usdRates.items. Import skips malformed paths.

After renaming, run migrateLegacyDecimalState(snapshot, targetSchema, options?) to convert older numeric Decimal inputs to strings before import.

```ts
import { applyMigrations, ensureDefault, renamePath } from '@welltaut/core';

const result = applyMigrations(exportedState, targetSchema, '2.1', [
  { from: '1.0', to: '2.0', migrate: (state) => renamePath(state, 'oldPrice', 'price') },
  { from: '2.0', to: '2.1', migrate: (state) => ensureDefault(state, 'currency', 'USD') },
]);

engine.importState(result.state);
```

## Building a framework adapter

Import the typed adapter contract from @welltaut/core/adapter. The same helpers serve React, Angular and custom integrations such as Vue, Svelte or Solid.

getAdapterSnapshot(engine, validation?) and subscribeAdapter(engine, listener, validation?) observe committed state, schema, validation and draft counters in one frozen snapshot. Previews and rolled-back batches leave it intact.

subscribeToDraftChanges(validation, listener) emits FieldDraftChange edits and resets. A reset with schemaOnly marks a silent schema change. subscribeToEditReset(validation, path, listener) clears local formatting for one editor. Both return unsubscribe functions.

Read live validator membership through hasValidationRule(). Use rebindOwnedHistory() after an exact restore or an engine replacement. Use migrateHistoryToEngine() when a synchronous migration can return a new engine.

```ts
import { subscribeToEditReset } from '@welltaut/core/adapter';

const unsubscribe = subscribeToEditReset(validation, 'amount', clearLocalText);
// During component teardown
unsubscribe();
```

## Protocol errors and error codes

Protocol and lifecycle violations throw WtProtocolError carrying a documented ErrorCode from the exported ErrorCode constant. Evaluation errors are stored as error nodes on the blackboard and reported in ChangeSet.errors.

| Code                             | Meaning                                                                                        |
| -------------------------------- | ---------------------------------------------------------------------------------------------- |
| COMPILE_INVALID_SYNTAX           | An expression could not be parsed                                                              |
| COMPILE_CYCLE_DETECTED           | Rules form a circular dependency                                                               |
| COMPILE_UNDEFINED_IDENTIFIER     | A rule references an unknown path                                                              |
| COMPILE_INVALID_METADATA         | Invalid collection metadata, schema reference, field key, or PATCH_METADATA payload            |
| EVAL_UNDEFINED_RUNTIME_VALUE     | A referenced path has no value at evaluation time                                              |
| EVAL_TYPE_MISMATCH               | An operand or argument has the wrong type                                                      |
| EVAL_DIVISION_BY_ZERO            | Division or modulo by zero                                                                     |
| EVAL_NULL_ACCESS                 | Member or index access attempted on null                                                       |
| EVAL_OUT_OF_BOUNDS               | Array index is outside collection or array bounds                                              |
| EVAL_UNKNOWN_FUNCTION            | The function name is not registered                                                            |
| EVAL_INVALID_ARGUMENTS           | Wrong argument count passed to a function                                                      |
| EVAL_INVALID_ARGUMENT            | Built-in received a domain-invalid value                                                       |
| EVAL_NULL_OPERAND                | Numeric operator or ordered comparison received null                                           |
| EVAL_NUMERIC_OVERFLOW            | Evaluation produced NaN or Infinity                                                            |
| PARSE_MAX_DEPTH_EXCEEDED         | Expression nesting exceeded MAX_EXPRESSION_DEPTH                                               |
| MAX_DERIVATION_PASSES_EXCEEDED   | Plugin deriveCommands exceeded 10 passes                                                       |
| REENTRANT_TRANSACTION            | Forbidden mutation called during emit(), or re-entrant dispatch() exceeded max queue depth     |
| HISTORY_SCHEMA_VERSION_MISMATCH  | Undo or redo hit a snapshot from another schema version                                        |
| WT_UNDO_INSIDE_BATCH             | EngineHistory.undo() was called while a batch() was open                                       |
| WT_REDO_INSIDE_BATCH             | EngineHistory.redo() was called while a batch() was open                                       |
| WT_RECOMPILE_INSIDE_BATCH        | WtEngine.compile() was called while a batch() was open                                         |
| WT_ENGINE_NOT_COMPILED           | Engine or history operation called before compile()                                            |
| WT_UNSUPPORTED_STATE_VERSION     | importState() received an unsupported snapshot version                                         |
| WT_SCHEMA_VERSION_MISMATCH       | importState() received a mismatched defined schemaVersion without allowSchemaVersionMismatch   |
| WT_TRANSACTION_ALREADY_ACTIVE    | Transaction begin() called while already active                                                |
| WT_NO_ACTIVE_TRANSACTION         | Transaction operation called without an active transaction                                     |
| WT_READONLY_BLACKBOARD           | Direct mutation attempted on read-only public blackboard                                       |
| WT_COLLECTION_LIMIT_EXCEEDED     | Collection row count or sparse index exceeded EngineLimit / EngineOptions bounds               |
| WT_MAX_DERIVED_COMMANDS_EXCEEDED | Cumulative plugin deriveCommands() emissions exceeded maxDerivedCommands in one transaction    |
| WT_REGISTRY_FROZEN               | Function registration attempted after compile()                                                |
| WT_DUPLICATE_FUNCTION            | Function name was registered more than once                                                    |
| WT_INVALID_VALIDATOR_NAME        | Validator registered with an empty name                                                        |
| WT_MIGRATION_ERROR               | Invalid migration steps, target field path or legacy Decimal input                             |
| WT_INVALID_SCHEMA_VERSION        | Authoring schema version is missing or blank                                                   |
| WT_INVALID_TIME_ZONE             | Invalid IANA time zone passed in EngineOptions.timeZone                                        |
| WT_INVALID_COMMAND               | Invalid command path, payload, value or imported state structure                               |
| WT_PREVIEW_VALIDATOR             | Staged custom validator threw, returned a thenable, or accessed the live engine during preview |
| WT_READONLY_COMPUTED_FIELD       | Attempted to write or mutate a rule-bearing computed field                                     |
