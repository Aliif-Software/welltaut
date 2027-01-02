# WellTaut design contract

This file records the permanent design rules, settled contracts, and verified invariants for this
repository. If a change conflicts with this file, update this file in the same change and explain
why.

## Writing style

- Use plain prose and short sentences with ordinary words.
- Prefer bullet points over lengthy paragraphs.
- Do not use em dashes, en dashes, arrows, emojis, decorative symbols, section signs, or heavy emphasis.
- Avoid generated sounding filler such as "binding specification", "governing principles", and "in particular".
- Keep code and file paths in backticks.

## 1. Code style

- Use named constants for every fixed value in both source and tests. Keep shared error codes in `ErrorCode` and shared limits in `constants.ts`.
- Use `CommandType`, `CommandOrigin`, `FunctionName`, `ErrorCode`, `HiddenValueBehavior`, `PrecisionMode`, `EvalPhase`, `SchemaLintCode`, and `TimeZone` instead of repeated raw literals.
- Scan the full diff for quoted literals that match a named constant before calling a change complete.
- Use globally defined design tokens instead of raw color or size literals in components.
- Keep functions small and focused on one job, with clear names, early returns, and shallow nesting.
- Keep modules cohesive, dependencies explicit, and mutable state inside one owner.
- Prefer discriminated unions and exhaustive switches over boolean flag arguments.
- Avoid `any`, non-null assertions and TypeScript suppression directives in source and tests. Handle `undefined` and `null` explicitly.
- Prefer composition over inheritance. Avoid base classes, interfaces, factories, or layers until a second real caller needs them.
- Comments explain why a choice exists rather than restating code. Tests use plain names and cover one case each.
- Add a named constant or small helper in the same change when it makes a rule clearer.

## 2. Design rules

1. No implicit defaults. Any behavior that can surprise a caller needs an explicit typed contract:
   `onHide`, `historyPolicy`, `arity`, `HiddenValueBehavior`, submit callbacks, empty aggregate
   results, and pending async submit behavior.
2. Strict modular TypeScript. Prefer discriminated unions over optional flags. Do not use
   `args[0]!` in evaluator code. Do not keep dead fallback branches.
3. Invalid input is an error. Unknown identifiers, non-finite numbers, out-of-range arguments,
   re-entrant dispatch, schema version mismatches, and arity errors fail instead of being coerced.
4. Breaking changes are allowed at this stage. Do not add deprecated aliases or legacy overloads
   to keep old APIs working. Update all call sites in the same change.
5. Core owns the rules. Adapters read Core state. Do not reimplement visibility, validation, or
   coercion in adapter code.

### Blood execution and publication

The SDK shares the public value and error contracts with the TypeScript engine.
Its implementation uses the following shortcuts.

- `core/wildcard_values.blood` sums a bound numeric column in numeric row order
  without materializing an array. The distance between the last two cell
  offsets predicts the next one. Each prediction requires an in-bounds
  offset and an exact path match. On a miss the engine looks up the path
  in the map and continues in the same column order. The scan allocates
  no additional index and retains no offsets across edits.
  The exact path requires at least 18 intermediate digits. Nonzero
  coefficients must share a nonnegative scale within the policy.
  Each coefficient and running sum must have magnitude below `10^18`.
  A failed guard retries ordinary evaluation to preserve error ordering.
- `core/transaction.blood` reuses dirty paths only for independent sinks or a
  verified single chain without expanded edges. Other cases run the graph planner.
- The binding can send captured numeric batches, single edits, staged row
  operations and callback batch boundaries through
  [optional compact exports](docs/BLOOD-ABI.md#optional-compact-edits).
  A declined operation can use JSON. A pending reply must be taken exactly once.
  The handle owns a boxed session so moving the handle during a call does
  not copy the entire session.
- Compilation indexes the full graph by declaration order and records direct
  edges before expanded edges, counting shared edges once. Kahn’s queue
  preserves the order of the general planner. Callback stages reuse locality
  checks for immutable row templates until another edit or a binding step.
- Appends validate template members before reserving a key. Installation
  consumes the prepared paths and inputs in declaration order. The AVL tree
  updates sizes and maximum slots along the right branch, stopping height
  calculations once the subtree height stabilizes. Moving an existing row
  preserves its position subscriptions through the general insertion path.
- During an append-only stage, a point read of the row’s only formula can
  bind the expression against its local inputs. The evaluator uses concrete
  members in numeric slot order and infers precision from those inputs.
  Missing members, empty columns, chained rules, validation and visibility
  use the scoped or full compiler. A read never publishes the draft.
- With session history disabled, an isolated edit can compute a terminal
  expression before changing either cell. A prepared numeric batch checks
  for repeated inputs and shared outputs before publishing in declaration
  order. Immediate numeric batches can reuse the plan when inputs have
  no dependents and write order already matches declaration order. Each
  immediate write still passes the usual validation. A flat numeric checkpoint
  can reuse pure expressions after snapshot validation and comparison of all
  declarations. Other edits use the journal.
  Both paths check the reply size before committing. An oversized reply
  leaves the document and revision unchanged.
- Root formulas that use only declared, plain field references can bind
  directly in expression order. Row scopes, positional references and
  validation use the general binder. Precision inference can read ordinary
  value dependencies from the graph. Templates retain their own inputs,
  and visibility dependencies stay separate from value dependencies.
- Compile and export have separate session handlers so a WebAssembly runtime
  with lazy compilation can defer other commands until they are used.
- Short binary expressions evaluate left to right with a limit of four
  operator levels. Logical operators, errors and unsupported operands go
  through the evaluator. An isolated visibility predicate reads stored values.
  Resets, diagnostics and downstream consumers require the transaction planner.
- While linting, Blood records whether any field or nested template
  declares a calculation, visibility rule or validation. If none do,
  declaration and default checks suffice. An invalid rule still counts
  so the linter can report independent cycles in the same schema.
- On a schema without rows or visibility rules, Blood caches up to 1,024
  inputs with a single terminal formula lazily on the first eligible
  numeric edit. Each entry stores the positions of the input, target and
  expression. Every edit reads the current operands. Recompilation creates
  a fresh session. In-place row edits are confined to collection schemas.
- Flat schemas without templates, dots or brackets mark `Shape.flat` true
  and skip building `Shape.children` at compile time. Callers that need
  ordered children compute them on demand.
- Optional compact exports `wt_session_compile_v1`, `wt_session_export_v1`,
  `wt_session_edit_v2`, and `wt_session_numbers_v2` handle flat ASCII schemas,
  flat primitive exports, single edits with exact decimals or retained history,
  and numeric or boolean batch replies without JSON encoding.
  `wt_session_edit_v2` adds tag 5 for canonical ASCII `Value.Exact` strings
  (recorded in `decimals`), tag 6 for `canUndo: true`, and tag 7 for
  `canRedo: true`. The C, .NET, Python, and TypeScript bindings use
  `wt_session_edit_v2` when exported. The Python binding caches Wasmtime's
  unchecked call path and a reusable scratch buffer with safe fallback.
  The .NET binding formats compact replies into UTF-8 bytes directly for
  `Protocol.Read`, formatting exact safe integer doubles without float
  formatting overhead. Any unsupported input, error, non-ASCII string,
  diagnostic, or oversized reply returns zero or falls back to the pending
  JSON mailbox before mutating state.
- The Node package also ships a slim import-free `welltaut-scalar.wasm`
  module built from `scalar_core/`. It omits collections, visibility,
  validation, custom precision policies, host extensions, retained history, `std.json`,
  `std.num.parse_f64`, `std.text`, `std.bytes`, `Map`, and nested `Vec`
  types. Names, string values, and rule sources live in one flat byte
  buffer indexed by `u32` offsets and an FNV-1a table with a 64-probe
  limit. Numeric literals use exact up-to-15-digit decimal parsing.
  Under the default policy, a flat document with decimal string inputs
  and integer operands can use checked fixed-point arithmetic. Slots
  store an integer coefficient of at most 15 digits and a scale of at
  most 15. Division must terminate within those bounds. Numeric branches
  of a decimal expression must also stay exact. A failed check rolls
  back tentative writes before the full engine evaluates the action.
  Plain `WtEngine` instances in Node and browsers start on `welltaut-scalar.wasm`,
  answer `isComputedField()` via `wt_scalar_is_rule_v1` without
  promoting, and promote lazily to `welltaut.wasm` on any unsupported
  schema feature, edit, error, inspection, or transaction API.
  `dispatch()` invokes `clock` and `idGenerator` before mutating the
  scalar session and re-checks whether a callback promoted the engine.
  Promotion compiles the original compact schema bytes into
  `welltaut.wasm`, reserves WebAssembly memory for large schemas, and
  replays only edited scalar inputs so schema defaults remain intact
  without exporting or importing the full document. If promotion fails,
  the scalar session stays active.
- The default browser entry embeds the full engine compressed with Zstandard.
  It expands the bytes synchronously once, on first full use. The external
  entry accepts a precompiled module through `installWasm`. Browser pattern
  helpers use a separate build of Core's bounded matcher. Worker and Python
  consumers use the full module. C and .NET use the native library.
- Schemas without templates reuse `layout.fields` for symbol lookups
  instead of copying all field names into a separate `Set`. Fresh compile
  registrations skip `Graph.unregister` for unseen nodes.
- The JavaScript binding defers builtin `FunctionRegistry` wrapper
  creation until `getFunctionRegistry()` reads a builtin, fuses schema
  depth, default, normalization and calendar checks into one pass, reuses
  a single stateless lint session per runtime, and assigns monotonic
  `transactionId` suffixes per engine.
- A positive compact edit reply contains only primitive values and
  visibility flags. The JavaScript binding checks the reply identity
  before skipping structural work. A JSON reply, including one returned
  through the pending mailbox, goes through full publication. Each
  notification uses the observer list in effect when it started.
- A restored checkpoint without rows can transfer its decoded declarations
  into the new layout. Container presence comes from the snapshot. Inputs
  still pass validation, and computed fields are recalculated.
- Compact transport applies only to the exact command the JavaScript binding
  submits synchronously. The binding consumes eligibility once and restores
  the enclosing scope when a nested write returns or throws.
- The JavaScript lifecycle exposes committed values and decimal tags to
  synchronous observers during notification. Nested notifications restore
  the outer context on exit. Missing values use the normal session read.
- Large schema compilation can reserve WebAssembly pages once, accounting
  for existing pages. The maximum advance target is 160 MiB. The allocator
  may grow further. See the [benchmark report](docs/BLOOD-BENCHMARKS.md).

## 3. Verified invariants

These behaviors are verified in the source. Do not rewrite or break them. If evidence contradicts
an entry here, update this table first.

| Area                 | Invariant                                                                                                                                                                                                                                                                                                                                                                 | Source                                                                                                                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Function registry    | `FunctionRegistry.createWithBuiltins()` is constructed per engine instance, so there is no module global leakage.                                                                                                                                                                                                                                                         | `packages/core/src/core/engine.ts` (`FunctionRegistry.createWithBuiltins`)                                                                                                                      |
| Async validation     | 300 ms debounce plus `requestId`, `AbortController`, and `isCurrentRequest()` after each `await`. A stale response test exists.                                                                                                                                                                                                                                           | `packages/core/src/validation/async-validation.ts` (`isCurrentRequest`), `packages/core/tests/validation-async.spec.ts`                                                                         |
| State import         | `importEngineState()` prunes excess collections first, skips rule bearing fields, resets or deletes absent non-rule scalar and surviving collection fields, and recomputes dependents. V1 and V2 recompute derived values. V2 validates order and presence before writes.                                                                                                 | `packages/core/src/core/engine-state-io.ts` (`importEngineState`)                                                                                                                               |
| Row local fan out    | Editing `items[k].qty` recomputes only `[items[k].lineTotal, grandTotal]`.                                                                                                                                                                                                                                                                                                | `packages/core/src/core/engine-evaluation.ts`                                                                                                                                                   |
| Transaction rollback | Two-tier per-frame savepoints record touched blackboard value deltas for value-only commands (`SET_VALUE`, `DELETE`, `RESET`), lightweight LIFO structural undo deltas for `APPEND_ITEM`, `REMOVE_ITEM` and `MOVE_ITEM`, and lazy full structural backups for `PATCH_METADATA` and `restoreCollectionRows()`. Only the outermost frame commits and emits one `ChangeSet`. | `packages/core/src/core/engine-transactions.ts`, `packages/core/src/core/engine-compiler.ts`, `packages/core/src/core/transaction-frame.ts`, `packages/core/tests/incremental-hotpaths.spec.ts` |
| Incremental DAG      | `DependencyGraph` maintains incremental static and ref-counted dynamic reverse edges and runs index-pointer Kahn topological sorting over affected nodes only. `explain()` reads `getDependents()` directly.                                                                                                                                                              | `packages/core/src/graph/dependency-graph.ts` (`getDependents`, `getExecutionPlan`), `packages/core/tests/dependency-graph.spec.ts`                                                             |
| Core `required`      | Accepts `0` and `false`. Rejects `null`, `undefined`, and `''`.                                                                                                                                                                                                                                                                                                           | `packages/core/src/validation/wt-validation.ts`                                                                                                                                                 |
| Numeric `+`          | Requires two numbers. `"" + 10` raises `EVAL_TYPE_MISMATCH`, never string concatenation.                                                                                                                                                                                                                                                                                  | `packages/core/src/parser/evaluator.ts`                                                                                                                                                         |
| React number draft   | `WtInputField` keeps a `rawDraft` buffer so `"1."` is not overwritten.                                                                                                                                                                                                                                                                                                    | `packages/react/src/ui/wt-input-field.tsx` (`rawDraft`)                                                                                                                                         |
| Wildcard evaluation  | `evaluateWildcardPath()` matches actual context keys (no `0..length-1` holes) and propagates the first errored item node (`EvalError`), matching direct identifier lookups.                                                                                                                                                                                               | `packages/core/src/parser/value-evaluation.ts` (`evaluateWildcardPath`)                                                                                                                         |
| UI row keying        | Core owns transactional collection row keys (`rowKey` to concrete engine index), preserved across rollback, undo, redo, and `importState()`. Both Angular and React read core row identity.                                                                                                                                                                               | `packages/core/src/core/engine.ts` (`getCollectionRows`, `resolveCollectionPath`), `packages/angular/src/components/wt-collection.component.ts`, `packages/react/src/use-wt-collection.ts`      |
| Adapter snapshots    | Core owns committed `AdapterSnapshot` counters (`version`, `state`, `schema`, `validation`, `draft`) via `AdapterPublisher` in `@welltaut/core/adapter`, deduplicating reads and routing field/collection invalidations across React and Angular.                                                                                                                         | `packages/core/src/core/adapter-publication.ts`, `packages/react/src/engine-version.ts`, `packages/angular/src/services/engine-signals.ts`                                                      |

## 4. Settled contracts

### 4.1 Null arithmetic: strict, no `null` to `0` coercion

- Numeric operators (`+ - * /`, unary `-`) and ordered comparisons (`< <= > >=`) return
  `EVAL_NULL_OPERAND` when either operand is `null`. Other non numbers return `EVAL_TYPE_MISMATCH`.
- Equality (`==`, `!=`) works with `null` against any value (`null == null` is `true`, `null == x`
  for non-null `x` is `false`). Non-null cross-type comparisons return `EVAL_TYPE_MISMATCH`.
- Logical `&&` and `||` short-circuit lazily. Both evaluate the left operand first and require a
  boolean (`EVAL_TYPE_MISMATCH` otherwise). `&&` returns `false` immediately when the left operand
  is `false`, and `||` returns `true` immediately when the left operand is `true`. Otherwise they
  evaluate the right operand and require a boolean. Static dependency extraction visits both
  operands so dependency tracking stays complete.
- Empty number inputs commit `null`, not `''`.
- `COALESCE(...)` and `IF(...)` are lazy. `IS_NULL(x)` may be eager.
- `SUM` and `AVG` skip `null` operands. When no non-null operands remain, `SUM` returns `0` and
  `AVG` returns `null`. Authors write `COALESCE` inside item formulas when they need zero.
- `MIN` and `MAX` skip `null` operands. When no non-null operands remain, both return `null`.

### 4.2 Functions: discriminated union, one arity gate

```ts
type FunctionArity =
  | { readonly kind: 'exact'; readonly count: number }
  | { readonly kind: 'range'; readonly min: number; readonly max: number }
  | { readonly kind: 'variadic'; readonly min: number };

interface EvalRuntimeContext {
  readonly clock: () => number;
  readonly timeZone: string;
}

type FunctionDefinition =
  | {
      readonly mode: 'eager';
      name: string;
      arity: FunctionArity;
      readonly pure?: boolean;
      evaluate(args: readonly EngineValue[], runtime?: EvalRuntimeContext): EvalResult<EngineValue>;
    }
  | {
      readonly mode: 'lazy';
      name: string;
      arity: FunctionArity;
      readonly pure?: boolean;
      evaluate(args: readonly ASTNode[], ctx: LazyEvalContext): EvalResult<EngineValue>;
    };
```

- There are no `arity: number | 'variadic'` overloads.
- `pure` defaults to `true` when omitted on `FunctionDefinition` and `WtFunctionRegistration`.
  `todayDefinition` is marked `pure: false`. `pure` is an author-declared static-analysis contract
  indicating whether a function depends on hidden external or contextual state. The engine trusts
  the declaration and does not alter runtime scheduling, dependency tracking, or caching based on
  `pure`.
- Purity inspection lives in `lintSchema(schema, options?)` rather than runtime engine or registry
  query methods. `lintSchema()` accepts optional `{ registry?: IFunctionRegistryView }` (defaulting
  to `FunctionRegistry.createWithBuiltins()`), walks every parsed expression AST across rules,
  visibility, validations, and nested `collection.itemSchema` definitions (including lazy branches),
  and emits a warning with `SchemaLintCode.ImpureFunctionCall` (`IMPURE_FUNCTION_CALL`) per distinct
  impure callee in each expression. All 23 `SchemaLintCode` entries live in
  `packages/core/src/constants.ts` and are documented in `API.md`.
- `ROUND` takes two or three arguments and requires an integer `digits` argument. Standard precision uses
  `|digits| <= 15`. Out-of-range or non-integer `digits` fail with `EVAL_INVALID_ARGUMENT`.
- `TODAY()` reads from the engine `clock` and formats `YYYY-MM-DD` in `timeZone` (default `TimeZone.Utc`, `'UTC'`) during evaluation, preventing drift across host time zones.
- `TODAY()` does not subscribe to wall-clock changes; bind an explicit date input field such as `effectiveDate` for reactive updates.
- `TODAY()` uses a fast UTC path when `timeZone` is `'UTC'` and `Intl.DateTimeFormat` (with `era: 'short'` for year `0`) for other IANA zones, clamped to ISO years `[0, 9999]`.
- Invalid `timeZone` values throw `WtProtocolError` with `WT_INVALID_TIME_ZONE` at construction.
- `MIN` and `MAX` accept nested arrays from wildcard paths and skip `null` operands. `CONTAINS`
  accepts `(string, string)` for substring checks and `(array, value)` for membership.
- `COUNT` skips null arguments and null array entries in both precision modes. Terminal
  wildcards such as `items[*]` read ordered keys from the row registry. Membership changes
  invalidate calculations, visibility and validation even for rows with no fields.
- The evaluator checks arity once before dispatch, then branches on `mode`.
- `ROUND` defaults to rounding halves away from zero. Decimal rules can choose an explicit rounding mode
  from `RoundingMode`: `RoundingMode.HalfUp` (`'half-up'`), `RoundingMode.HalfEven` (`'half-even'`),
  `RoundingMode.Floor` (`'floor'`), or `RoundingMode.Ceil` (`'ceil'`).
  Exact `SUM`, `AVG`, and `SUM_IF` accumulate with bounded intermediate headroom.
  Explicit rounding acts on exact quotients and directly rounded square roots. Other square roots
  use the configured division scale.
- `evaluateChecked()` wraps every node boundary. Any `NaN` or `Infinity` fails with
  `EVAL_NUMERIC_OVERFLOW`, including inside custom functions.

### 4.3 Parser and lookups

- `MAX_EXPRESSION_DEPTH = 100` in `ParserOptions`. One `withDepth()` wraps `parseExpression`,
  `parseConditional`, and `parseUnary`. Exceeding the limit fails with `PARSE_MAX_DEPTH_EXCEEDED`.
- `parseNumberLiteral()` supports scientific notation literals (`1e6`, `1E-3`, `2.5e+4`) and rejects malformed exponents (`1e`, `1e+`, `1e2.5`).
- Compilation, metadata patches and lint check row-index and parent scope against concrete
  and wildcard collection segments in the owning path. `$index`, `$item.index` and `$parent.*`
  require an enclosing row (`depth >= 1`). An ancestor index requires one additional row per
  ancestor level. At depth one and deeper, a field reference such as `$parent.price` resolves
  at the root when no intermediate ancestor row exists. Runtime bindings stay out of the
  dependency graph.
- Ancestor aliases use `$parent` for level one, then `$parent2`, `$parent3` and higher.
  Reject `$parent0`, `$parent1` and padded numbers in rules, visibility and validation.
  Runtime index bindings never contribute schema dependencies or Decimal precision.
- `cloneValue()` normalizes negative zero recursively. The evaluator copies custom function
  arrays before initial compilation can write them directly to the blackboard.
- `MATCH` and the two root helpers use the
  [bounded pattern language](./API.md#bounded-patterns). Resolve the built-in
  evaluator by identity. Check literal second arguments in every expression
  at compile, lint, patch and restore time, including dead branches and
  dormant templates. Preserve `patternProblem` when comparing, copying,
  publishing and restoring diagnostics.
- `Object.hasOwn()` guards both `evaluateIdentifier` and `evaluateMemberExpression`.
- Schema lint rejects visibility and value feedback cycles in addition to `field.rule` cycles.

#### Bounded pattern execution

A `MATCH` validation rule uses its configured severity for both a nonmatch and a
dynamic pattern failure. A nonmatch uses the rule's message. An invalid,
unsupported or over-budget dynamic pattern reports `EVAL_INVALID_ARGUMENT` with
the pattern diagnostic. With `severity: 'warning'`, either outcome goes into
`warnings` and allows submission. Omit `severity` or set it to `'error'` to block
submission on either outcome.

Parse at most 200 UTF-16 units with an explicit stack of at most 16 groups.
Accumulate each finite count only up to the first value over 100. Size
the tree from its leaves before emitting any repetition. Count atoms,
empty jumps, group wrappers, concatenations, choices, repeat copies and
split nodes. A zero count emits one empty jump. Reject more than 1,024
expanded nodes or 512 instructions including accept.

The compiler emits Thompson instructions backwards into a typed array.
A continuation identifies the next instruction. Only loop splits need
a later fixup. Store one sorted, merged table per class site, with at
most 256 intervals. Four 16-bit words encode the header and four encode
each instruction. Each interval uses two words. The program limit is
32 KiB. Sorting and emission take `O(p log(p + 1) + e)` work for source
length `p` and expansion size `e`.

For `n` input units and `s` instructions, inject one start into the current
frontier at each of `n + 1` boundaries, including the end. Mark before
enqueueing. A state can enter each boundary once, even through nullable
cycles. The two queues and two generation tables use `8(s + 1)` bytes.
The largest generation is 16,385. The input limit is 16,384 UTF-16 units.

Charge before each operation. Each boundary costs one reset and one
injection. A visit costs one, plus at most two epsilon edges. An assertion
costs one test and at most one edge after its visit. A consuming visit
costs at most 12 units including the visit, one test, nine interval
comparisons and one edge. Every edge includes its generation probe, even
when the destination is a duplicate. Thus `2 + 12s <= 1 + 13s` for
`s >= 1`. Refuse the next unit after 1,048,576. That budget and the
128 KiB transient typed array ceiling apply per invocation. Hosts must
limit total rule evaluations, rows and requests.

The engine owns a FIFO arena allocated on first insertion. A record contains
its length, source length, rejection identifier, offset, UTF-16 key and
optional program. Committed and speculative records share 128 slots and
512 KiB. Reserve one slot and space for a maximum record on commit. A
full speculative suffix skips further inserts. Each savepoint stores
only its start index. A successful nested frame keeps its suffix for
the parent. Aborts, previews and recompilation discard it. Inside a
transaction, eviction waits for outer commit; outside a transaction,
`put()` reserves room immediately. Destroy releases the arena. Registry
sharing never shares cache ownership. Standalone helpers run uncached.

### 4.4 Plugins: read only observers and explicit derivations

```ts
interface ReadonlyEngineView {
  readonly isCompiled: boolean;
  getValue(path: string): ValueNode | undefined; // cloned nodes only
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

- Each transaction frame tracks the paths affected by staged edits. A read evaluates
  the pending dependencies of the requested path in topological order. It builds
  the plan from those dependencies without visiting unrelated consumers.
  Each calculation leaves the pending set only after it returns. The outermost
  commit and both preview methods finish pending calculations before applying hidden resets.
  Nested frames inherit pending work, merge it on success and discard it on rollback.
  Traces record actual evaluations, including any repeated work after a read.
- `deriveCommands` is the only mutation channel for a plugin. Plugins run in registration order
  after each applied command, including equal-value writes, and read the staged result.
  The view supplies no pre-command snapshot. Derivation stops with
  `MAX_DERIVATION_PASSES_EXCEEDED` after 10 passes by default.
- `CommandOrigin` defines `CommandOrigin.User` (`'USER'`), `CommandOrigin.System` (`'SYSTEM'`), and
  `CommandOrigin.Ai` (`'AI'`).
- `afterTransaction` runs only after a committed transaction with non-empty changes (`runTransaction()` is the single source of truth, including `collectionRowsChanged`). It is skipped on rollback or no-op transactions.
- When a commit has no value, deletion or error delta, `EngineHistory` checks row identities
  and changed schema declarations. A visibility or validation edit can be reversible even when
  the blackboard stays unchanged. Repeating the same declaration creates no checkpoint.
- `schema-analyzer.ts` collects field declarations and parses expressions across the root
  and nested item templates. It then resolves sibling and ancestor references against
  the complete declaration set. Forward references work regardless of declaration order.
  Calculation and visibility dependencies form the cycle graph. A relative aggregate
  such as `SUM(items[*].price)` in `groups[*].total` includes concrete overrides of
  `groups[*].items[*].price`. Analysis resolves missing template rules at the
  referenced indices, so a sibling reference stays within its row. Validation
  dependencies drive invalidation separately. Bare validator names can be registered later.
- `validateSchemaDefinition()` throws the first protocol error. `lintSchema()` collects
  all diagnostics and adds usage, purity and precision checks. Both honor
  `allowUnresolvedDependencies` for late declarations and still enforce scope and syntax.
  Compilation reuses parsed expressions. The runtime graph contains only materialized
  fields, so symbolic template nodes stay in analysis. Structural edits still check cycles.
- `compile()` transforms authoring schemas and runs `validateSchemaDefinition()` before mutating engine state, and restores the prior compiled state, blackboard snapshot, visibility snapshot, `adHocRowPrefixes`, and `schemaVersion` if compilation throws.
- `WtEngine.registerPlugin()` invokes `plugin.init()` before recording the plugin, and `WtEngine.destroy()` snapshots and clears observers and plugins before invoking teardown callbacks (preventing reentrant recursion) while aborting active transactions and isolating each `plugin.onDestroy()` call with non-throwing logger helpers (`safeLogError` / `safeLogWarn`).
- Adapters accept `WtPluginInput` (`WtPlugin | WtPluginFactory`). Replacing `engineOptions` on a live engine or restoring after React 19 `<Activity mode="hidden">` teardown requires plugin factories (`() => WtPlugin`) so candidate engines compile losslessly before disposing the prior engine without sharing or reusing destroyed plugin state; raw `WtPlugin` instances fail fast with `ErrorCode.InvalidCommand`. Reusing the exact same custom `engineOptions.blackboard` or `engineOptions.registry` instance across a live `engineOptions` replacement also fails fast with `ErrorCode.InvalidCommand`.
- `batch()`, `execute()`, `preview()`, `withPreview()`, `compile()`, `importState()`, `removeItemByKey()`, `moveItemByKey()`, `undo()`, and `redo()` throw
  `REENTRANT_TRANSACTION` when called during `emit()`. Re-entrant `dispatch()` calls during `emit()`
  queue FIFO up to `maxReentrantQueueDepth` and throw `REENTRANT_TRANSACTION` if the bound is
  exceeded. A snapshot reserves a slot while getters run and releases it on failure.
  An accepted dispatch snapshots the command and its nested payload
  and returns an empty `ChangeSet`. The engine validates each snapshot when it
  reaches the front of the queue. If it fails, `onQueuedDispatchError(command, error)` or
  the logger receives the failure before the next queued command runs.

### 4.5 Hidden fields: required `onHide`

```ts
type HiddenValueBehavior = 'omit' | 'preserve' | 'reset';
interface FieldVisibilityRule {
  readonly rule: string;
  readonly onHide: HiddenValueBehavior; // required, no default
}
```

- Validation skips paths where `!isFieldVisible(path)`.
- `recomputeField()` reads effective values. Hidden with `omit` reads as `null`. Hidden with
  `preserve` reads the raw value. Computed fields keep their rule result. A hidden input with `reset` commits `null` when it transitions from
  visible to hidden, and on `compile()` or `importEngineState()` if the field starts hidden with a
  non-null value.
- Visibility is evaluated from raw blackboard values. Rule recomputation reads effective values
  through a scoped evaluation context built from the field's dependencies rather than cloning the
  full blackboard on every recomputed field.
- `WtEngine` pre-indexes fields configured with `HiddenValueBehavior.Omit` and
  `HiddenValueBehavior.Reset` during `compile()` and keeps both indexes updated on `PatchMetadata`,
  `AppendItem`, and `RemoveItem`. Neither visibility masking nor hidden resets scan
  `Object.entries(schema)`. Committed visibility for visibility-bearing fields is cached in
  `visibilityCache` (initialized on `compile()` and updated on commit only for affected visibility
  paths). During a transaction, live visibility checks share a per-transaction `txVisibilityCache`
  that invalidates only affected dependents when staged values change.
- Each committed or previewed `ChangeSet` reports incremental `visibilityChanges: Readonly<Record<string, boolean>>`
  for paths whose visibility flipped relative to their pre-transaction baseline. Non-empty
  `visibilityChanges` triggers subscriber emission even when stored values do not change (such as a
  `HiddenValueBehavior.Preserve` visibility toggle).
- Visibility evaluation stays non-throwing, requires a strict boolean result (`typeof value === 'boolean'`), and fails closed (`false`) on evaluation errors or non-boolean results (reporting `EVAL_TYPE_MISMATCH` to `onError`). When the opt-in `onTrace` hook is enabled, visibility errors are surfaced in the trace event.
- Object group nodes with `visibility` in an `AuthoringSchema` compile to non-editable `group: true` fields in `coreSchema` so `isFieldVisible(groupPath)` evaluates accurately without exposing the group path to scalar writes (`SET_VALUE`, `DELETE`, path-scoped `RESET`) or flat form models. Group visibility controls the group node itself unless child fields declare their own `visibility`.
- `resolveVisibilityEvaluator()` selects `decimalEvaluator` when the visibility field or any
  dependency of its rule has `precision: DECIMAL`. This keeps Nisab style boundaries exact.
- Reset policies check current visibility only for affected or staged `Reset` paths and recompute
  dependents until no further reset is needed.

### 4.6 Validation and submit

- Validation is implemented by composition via `WtValidation(engine)` rather than subclassing
  `WtEngine`. `WtEngine` exposes zero `protected` members and provides a narrow internal
  symbol seam (`ENGINE_INTERNAL_HOST` in `packages/core/src/core/engine-internal.ts`) for lifecycle
  observation and read-only field expression evaluation. `AsyncValidationService` attaches to an
  `WtValidation` instance (`new AsyncValidationService(validation)`).
- `WtEngine` connects the public API to the modules that own engine state.
  `EngineSchema` holds the compiled graph, row registry and visibility indexes.
  `TransactionSession` owns the blackboard, savepoints and active trace.
  `EngineCommands` stages edits and `EngineEvaluation` resolves affected fields.
  `EngineTransactions` coordinates commit, preview and rollback. `EngineEvents`
  owns subscribers, plugins and the queue of re-entrant dispatches.
- `required` means not null, not undefined, and not empty string. It accepts `0` and `false` in
  Core, Angular, React, and the linter. `requiredTrue` checks `value === true` for consent boxes
  and must be registered in all four places, including the named validator skip list in
  `schema-analyzer.ts`. Both expression validation rules and custom JS validators require strict
  boolean `true` (`=== true`); truthy non-boolean values such as `"false"`, `[false]`, or `1` fail
  validation.
- `<WtForm>` exposes `onValidSubmit(api)` and optional `onInvalidSubmit(api, summary)`.
- `validateAll()` stays synchronous and returns `readonly ValidationResult[]`. `validatePaths(paths)` and
  `validateSubtree(prefix)` validate scoped subsets without scanning the full schema. Validation
  rule dependencies are cached at compile time, and expression validation selects `decimalEvaluator`
  when the field (including transitively promoted computed fields) or its dependencies resolve to
  `PrecisionMode.Decimal`. Named custom validators that read `context.engine` are tracked as
  cross-field/impure and bypass the synchronous cache, while self-only custom validators stay
  incrementally cached. All returned `ValidationResult`,
  `ValidationSummary`, `FieldSlice`, and `AsyncValidationService.getResolvedResults()` snapshots are
  deeply frozen so caller mutations cannot corrupt cached validation state or form readiness.
- `WtValidation` maintains `syncResultCache` and reverse edges across each validated path's rule
  dependencies, visibility dependencies, and wildcard prefixes (`ENGINE_INTERNAL_HOST.getReadonlySchema()`
  avoids cloning `this.schema`). On `onBeforeEmit(changeSet)`, only dirty validated paths touched by
  changes, deletions, errors, or visibility flips need refreshing. Bulk value edits with no
  full-result subscriber drop the affected cache entries. Each becomes current on its first
  read. Position and structural commits retain their targeted refresh. Full-result subscribers
  still receive complete merged results.
  `getValidationSummary()` awaits in-flight async validators and returns `Promise<ValidationSummary>`.
  The adapters use `withValidationSummary()` to read the summary and make the submit decision in
  one turn after async checks settle.
  `<WtForm>` awaits that result and gates `onValidSubmit` on `summary.ready`.
- `ValidationSummary` contains `readonly valid`, `readonly ready`, `readonly results: readonly ValidationResult[]`,
  `readonly errorsByPath: Readonly<Record<string, readonly string[]>>`, and
  `readonly evaluationErrors: Readonly<Record<string, Readonly<EvalError>>>`.
  `valid` strictly reflects validation rules, while `evaluationErrors` collects active visible
  blackboard error nodes (`node.kind === 'error'`) and committed visibility rule failures.
  `ready` requires a compiled engine, valid inputs, and no evaluation errors.
- `getValidationStatus(paths?)` adds live pending paths and typed issues with collection row keys.
  A scope lists the fields and outputs required for the calculation. Omit the scope for the full
  form. `subscribeToValidationStatus()` also observes pending and settled async checks.
- The owner's `getValidationStatus(query)` requires committed state. Reject an
  active transaction before selection with `TransactionAlreadyActive`. Preserve
  exact-path and no-argument calls in batches and engine-only previews.
- A `ValidationQuery` resolves against the live `StructuredShape` and row registry.
  A field uses a direct declaration lookup. A row key selects one sparse slot.
  Collection traversal uses presentation order. Separate sets track expanded branches
  and selected paths so a field followed by an ancestor still visits its descendants.
  Child names sort once per visited branch and structural changes invalidate that order.
  Flat collisions retain their exact declarations and dotted descendants. The legacy
  `validateSubtree` filters a concrete branch and keeps rule insertion order.
- Query status reads drafts, current values, visibility errors and async evidence by path.
  A completed check certifies just its supplied value, row key, registration generation
  and epoch. Adding a validator invalidates a prior answer. The built-in service captures
  array arguments and isolates validators from each other's mutations. An opaque async
  source leaves visible selected inputs and calculations uncertified. Query readiness
  requires current evidence. The existing summary and exact-path reads keep their policy.
- `WtValidation.registerValidators(entries)` validates every trimmed name before installing
  callbacks. Repeated names use the last entry. A group produces at most one result update
  followed by a status update. `registerValidator()` uses the same operation for one entry.
- Schema restoration inside a transaction rebuilds validation indexes without populating the
  result cache. Validator registrations refresh affected rules and invalidate their cached
  results. Core tracks the original callbacks separately from schema and draft changes.
  Synchronous registrations survive inner and outer rollback. Only the outer boundary publishes.
  After a validator-only commit or an outer rollback, Core compares the original and
  final callbacks on committed values. A changed result advances only the owner's
  validation clock, then notifies adapter, result and status listeners in that order.
  Equal results preserve the snapshot and produce no notifications.
- Outside a transaction, replacing a named validator compares results for every affected path.
  Only a change in the observable result advances the validation status revision. Angular publishes
  changed results immediately to its signal and observable. React keys a status scope by its ordered
  path contents so recreating the array alone preserves the snapshot.
- Both adapters read required rules from the live schema. A schema edit with no value or
  visibility changes updates Angular's editable controls through the field reset notification.
  It does not create a state `ChangeSet`. Only Core applies declared defaults.
- Rejected numeric edits are atomic `FieldDraft` records on `FieldSlice`. The issue in validation
  results derives from the record. Draft-only text changes notify the affected path and never emit
  a state ChangeSet or enter history. Same-value writes and resets discard the affected edit.
  Successful full import, undo, and redo discard all drafts and focused formatting; incremental
  move replay clears only affected fields. A draft follows
  its sparse collection path, and committed removal or schema hide clears it.
- Angular reads draft text as well as the validation message. A dirty invalid numeric edit
  takes precedence over required errors. An incomplete edit shows the draft error on touch.
  Number controls use text inputs. Computed Decimal strings retain their exact value and
  use the engine's Decimal result tag for numeric classification. Group and collection
  labels use the same optional text resolver as field labels.
- `WtValidation` installs the next async source before destroying the previous one.
  Teardown failures go through `safeLogError` so the new results and status still publish.
- Field slices include `evaluationError` when an active field evaluation fails or its visibility
  rule fails. Changesets carry visibility diagnostic changes even when the boolean stays false.
  Trace events receive copies of diagnostics. Post-commit callbacks share the dispatch queue.
  A failed visibility rule hides the field and preserves its stored value.
  Hidden-value resets require a successful visibility rule that returns false.
- `getValidationResults()` merges synchronous and resolved async results. React `validations` reads
  that list, so async failures reach field components without a separate summary call.
- Cancelling or retrying a settled async check publishes the cleared result immediately.
  During a commit, the normal validation notification includes that change.
- Commit invalidates existing async checks before starting requests queued by the batch.
  Each queued request captures the staged field value, the candidate and every ancestor row key.
  At commit the field must still be visible, the keys must match and the final value must
  equal the staged value or the candidate. Discarding stale requests before scheduling
  them keeps them out of pending status and preserves any current check.

### 4.7 DAG cleanup and incremental reverse edges

- `dynamicEdges` is `Map<target, Map<wildcardPath, Set<concretePath>>>`.
- `DependencyGraph` maintains incremental reverse edge indexes alongside `staticEdges` and
  `dynamicEdges` across `register()`, `unregister()`, `replaceWildcardEdges()`,
  `clearDynamicEdgesForPrefix()`, `resetDynamic()`, and `clone()`.
- `IDependencyGraph` requires `getDependents(path: string): string[]`. `WtEngine.explain(path)`
  uses the graph reverse index instead of scanning all `compiledFields`.
- `getExecutionPlan(changedPaths)` counts incoming edges as it discovers affected nodes
  through the reverse indexes. A static reference and a wildcard that reach the same
  field count once. Kahn's algorithm sorts these nodes without scanning other inputs
  to a shared aggregate.
- When a row edit changes a relative binding, the planner checks the affected readers
  and any new row formulas for cycles. A failed sort triggers a full graph check to
  report the fields in each cycle before rollback.
- `replaceWildcardEdges()` replaces a bucket. `clearDynamicEdgesForPrefix(prefix)` removes stale
  buckets. One `syncCollectionWildcards(collectionPath)` helper serves append, remove, and
  `importEngineState()`.

### Framework adapter boundary

`@welltaut/core/adapter` and `welltaut/adapter` expose `getAdapterSnapshot`,
`subscribeAdapter` and their types alongside the existing extension, draft and history
helpers. The root entries keep the application API. Both module formats use versioned
`Symbol.for` keys to reach the original engine and validation instance.

Each engine owns the committed state and schema counters and one serial for their
union. An accepted identical metadata patch increments the raw schema revision.
Savepoints count these writes so the adapter can exclude them from schema
invalidation while retaining any editor resets. Each associated validation
instance has separate validation and draft counters.
The publisher keeps weak owner keys and a single frozen snapshot per observed pair.
It advances counters even when the last observer has gone away. Reads during an open
frame see the previous snapshot. Preview writes cannot register or detach listeners.
Failed frames discard staged draft and async work. A validation instance attached
mid-batch gets a rollback handle for every open nested frame. Nested success
contributes to the outer publication only. On outer rollback, all instances finish
cleanup and prepare validator changes in one publication. The publisher updates
every affected counter before listeners run and drains queued edits last.

On commit, Core prepares history, draft resets and validation invalidations, then
updates all selected counters before the first callback. One event per observed pair
shares the Core change set. Standalone validation and draft events use the same guard.
The publisher visits a copy of the registrations in insertion order, skipping removed
listeners. A throw discards that callback's queued writes. Legacy notifications follow
adapter callbacks, then the queue drains. [The event rules](./API.md#committed-adapter-snapshots)
distinguish a silent schema change, an editor reset and a real no-op.

Both frameworks route invalidations by concrete field and collection path. A frame
records patched declarations, including silent metadata edits on bare engines.
The undo log already records added and removed row fields. Successful child frames
merge both records. Rollback discards them. A private
immutable list combines those paths with value changes, reverse validation dependencies
and custom rules that read the engine. Compilation, a complete restore or an opaque
source can invalidate all selected fields. Requesting a complete blackboard or a
merged result list still costs the size of that projection.

React's external store snapshot holds a version and change set. The hook reads
validation results on demand from the current owner and caches them against the
full adapter snapshot. A retained store snapshot cannot acquire newer results.

Angular binds one subscription to the active engine and validation pair. It prepares
and subscribes a candidate before replacing the old binding. The owner advances
signals for the selected paths and counters before synchronous RxJS delivery.
Whole-form state and results materialize on demand. Row, field-slice and validation
signals guard the first read outside the reactive computation, since Angular caches
thrown errors as well as values. An open frame can reuse a read from the current
publication. It cannot seed a cache with a staged row. `changes$` follows Core emissions.
Numeric and presentation order have separate cached key signals. Injection, Signal
Forms and teardown stay in Angular. Use one Angular module format per injector.

Only an owner that restored the same runtime declarations, row keys and values can use
`restore` to retain both history stacks. A replacement starts a fresh baseline unless an
active migration owns the checkpoints. The migration callback returns the compiled engine.
An unknown mode fails before history disconnects. Draft and reset listeners added after
validation teardown receive an inert unsubscribe function.

Compile guards, declaration validation and Decimal default normalization run before
plugin factories. If a later step fails, the engine tears down only the plugins added
during that attempt. An owner activating a restored engine can attach a new set of
plugins and deliver the current schema to that set alone.

### 4.8 React adapter (React 18 and 19)

- `useWtEngine()` makes the initial schema readable during render and SSR.
  `EngineOwner` guards initial compilation. Initial plugins acquire resources
  at the first visible layout commit, once under `StrictMode`. With no initial schema,
  function registration waits for activation or the first child layout compile.
  Either path defers freezing the supplied registry until activation succeeds.
  A failed activation rolls back registrations when the registry supports it.
- Explicit `useEffect` exception: `useWtEngineLifecycle()` in `packages/react/src/use-wt-engine.ts`
  uses one `useEffect` hook to call `owner.update(initialSchema, options, ...)` after commit so
  declarative prop changes synchronize without mutating owner state during render.
- Layout cleanup marks a hidden Activity. Insertion effect cleanup marks actual unmount.
  A deferred teardown skips immediate reconnections. A retained owner restores its
  engine and requests a render before layout effects reconnect. Stale compile and
  registration callbacks cannot change the active owner's schema or extensions.
- One private `RegisteredExtensions` registry on `EngineOwner` records successful
  adapter-managed functions, trimmed-name validators, and `WtPluginInput` entries across initial
  `UseWtEngineOptions`, imperative helpers (`registerFunction`, `registerValidator`,
  `registerPlugin`), imperative `compile()`, and prop-driven `options.validators` updates. Both
  atomic `engineOptions` replacement and React 19 `<Activity>` restoration replay that registry
  once. Direct calls on raw `wt.engine` or `wt.validation` bypass adapter-managed replay.
- For an `engineOptions` replacement with a schema, React passes recorded extensions
  and staged validators to `compileWithExtensions()`. Core checks validator names
  and the schema before invoking plugin factories. Without a schema, React installs
  validators before attaching plugins to the new engine.
- For a compile with extensions, React records a candidate set before synchronous listeners
  run. A listener's registration takes precedence on replay. On failure React restores the
  previous set. Core delays validator installation until compilation succeeds, removes and
  disposes newly initialized plugins on failure, and uses `captureRegistrationRollback()`
  to undo function registration in registries that support it.
- `EngineOwner` tracks the last observed declarative `schema` prop separately from the active
  compiled `lastSchema` so unchanged or structurally equivalent declarative `schema` props never
  override an imperatively compiled schema on rerender or `engineOptions` replacement.
  Only a changed declarative `schema` prop replaces it, and failed compiles leave both untouched.
- `EngineOwner` stores `lastCompileOptions` (`schemaVersion`, `schemaRegistry` and `allowUnresolvedDependencies`) only after
  compilation succeeds, preserving imperative `api.compile()` configuration across `engineOptions`
  replacements and React 19 `<Activity>` restorations while honoring explicit declarative prop
  overrides and removals. Failed same-engine recompiles leave `lastSchema`, `lastSchemaSignature`,
  and `lastCompileOptions` untouched.
- Prop-driven `options.validators` updates are decoupled from `haveCompileOptionsChanged()` and
  applied in place by collapsed normalized trimmed name (also notifying subscribers from imperative
  `registerValidator()`), preserving engine identity, user edits, history, and row keys, and
  emitting validation notifications only when observable `ValidationResult` values change.
- `useSyncExternalStore` reads the same Core counters on the server and client.
  Bare and owned engine subscriptions observe silent metadata and catch up on remount.
  React retains local field equality, collection order selection, lazy form projections
  and numeric editor formatting. The owner records the last change set between mounts.
  Core advances the version once even if an imperative wrapper initiated the edit.
- After React 19 Activity teardown, the owner restores the saved schema and inputs before
  rebinding shared history. With injected storage, the candidate restores privately
  until the previous owner clears its board. Both stacks keep their compact deltas and per-checkpoint schemas.
  Ordinary engine replacements reset the baseline. A synchronous migration owns its policy
  until the recompile callback returns.
- Render children directly inside `WtFormContext.Provider`. Do not mutate React context refs during render.
- `<WtNode>` takes optional `labels` for the collection `add` and `remove` buttons. Keep the English defaults for callers that do not localize.
- One headless `useWtField` return shape. All field components wire `onInteract` and `onBlur`.
- Use only `--wt-*` tokens in component code. Do not put color literals in components. Define the
  values once in the exported `@welltaut/react/styles.css`. `apps/shared/theme.css` aliases
  `--wt-*` explicitly.

#### State transitions

A transition reads its guard and all sources from the committed document before applying any destination write.
Blood prepares the ordered commands. Bindings run plugin derivations and supply named validator outcomes against
the staged document. Recheck destination metadata after derivation and require successful evaluation and ready
validation for the selected paths. Preview discards the candidate. Each completed iteration is an independent
transaction, so a failed iteration preserves the completed prefix. TypeScript retains its deterministic preview
and execute contract and its private reference planner for parity tests.

### 4.9 History and migrations

- Automatic history records committed values, errors and deletions as deltas when
  membership, declarations and presence stay fixed. A move also records the key, old
  and new ranks and any changed input preimages. Undo runs inverse moves in reverse
  order. Redo runs the original sequence. Both replay accepted input edits without
  repeating plugin derivations and retain unrelated drafts and async requests.
- A structural edit, import, presence change or manual checkpoint captures a full
  snapshot. A transform can leave the saved tip different from the live state.
  The first subsequent edit then needs a full checkpoint to resume compact history.
  Eviction folds deltas into the retained baseline. The first evicted move for a
  collection builds one private rank tree from the baseline order. Later moves
  update it incrementally. Listing, migration or a full restore materializes order.
  Stack operations also depend on `maxDepth`. Snapshot cost scales with declarations,
  keys, order and values. Removing n rows one at a time with automatic history
  serializes n(n - 1)/2 surviving row entries, even with bounded depth.
- During a transaction, exports and history captures use the committed blackboard.
  Reconstruct matching declarations and row order on demand by reversing the open
  frames' structural changes on detached maps. The earliest full backup already
  excludes later changes. Restore container presence from inner to outer journals.
- Full `WtEngine` checkpoints privately clone the committed declarations, including added fields
  and patched row metadata. Full replay uses the last full checkpoint at or before the target.
  Schema restoration rebuilds field, dependency, wildcard, visibility and validation indexes
  inside the import transaction. Saved keys bind before input writes. Errors produced while
  materializing rows receive the restored innermost key before observers run.
- History and adapter restoration validate and write saved inputs without repeating
  `deriveCommands`. The checkpoint already includes derived writes and later user
  overrides. Calculations still run. Public imports retain plugin derivations.
- Reusing an index within a transaction creates a new row. It cannot inherit pending deletions,
  values, visibility diagnostics or async checks from the prior row. Wildcard arrays and error
  selection follow numeric indices at each nesting level, independent of insertion order.
- Neither `EngineStateV1` nor `EngineStateV2` contains a runtime schema. A schema change drops old
  declarations during migration. Migrated checkpoints acquire the new declarations as their
  rows are restored. Within one compilation, transforms preserve each step's schema.
  When a transform changes row membership, keep the original row bindings with the schema.
  Replay restores these declarations before pruning and materializing the transformed rows.
- `applyMigrations()` stays pure. `EngineHistory.migrate(policy, recompile?)` accepts
  `MigrationPolicyKind.Clear` or `MigrationPolicyKind.Transform`. During the synchronous
  callback history suspends recording and the normal compile reset. Angular rebinds the
  preserved history if compilation replaces its engine. Subscriptions resume on failure.
  If the callback throws after an Angular engine swap, the service attaches to the live
  engine and refreshes its signals from the new baseline.
  Track successful compilations with the engine's compile revision. For wrappers that
  omit the optional counter, observe compile notifications during the callback and
  compare schema versions across detached intervals. Copy each transform result and validate the rows.
  After recompilation, check the target schema version on every checkpoint, including on retry.
  Finish comparing the migrated tip with the live state and capturing the live declarations
  before replacing either stack or consuming a retry.
  If migration fails after recompilation, capture the new baseline immediately. Save the
  previous stacks for retry until a checkpoint is recorded, history is cleared or a new schema
  replaces it. A no-op commit keeps both stacks. The first new edit can undo to the new baseline.
  A same-compilation transform keeps the prior live state for comparison on reconnect
  when the saved checkpoint differs. The history observer reconciles the restored
  declarations and makes the replayed checkpoint the new comparison point before
  listeners can reconnect. Manual recording never creates a checkpoint on reconnect.
- Public wrappers can drain queued edits before `importState()` returns. History
  buffers up to `maxDepth + 1` checkpoints during replay. It compares the first
  notification with the returned change set to identify the restore and records the
  queued edits separately. A silent restore leaves the first queued edit intact.
- `undo()` and `redo()` reject calls inside an active batch (`WT_UNDO_INSIDE_BATCH`,
  `WT_REDO_INSIDE_BATCH`) or during `emit()` (`REENTRANT_TRANSACTION`). They update stacks before
  replay and restore prior stacks if the transaction throws.
- `importState()` marks `TransactionFrameSavepoint.importedState` inside `batch()` and propagates it
  through nested frame merges; `runTransaction()` fires `EngineLifecycleObserver.onAfterImportCommit()`
  only after an outermost transaction commits cleanly so rejected or rolled-back imports never
  cancel pending async validations.
- `subscribeToCompiles()` clears history atomically when a new schema compiles.
- `undo()` and `redo()` throw `HISTORY_SCHEMA_VERSION_MISMATCH` when a snapshot version differs
  from `engine.getSchemaVersion()`.

#### Two orders for the same rows

`CollectionRowRegistry` keeps numeric slots and stable keys independent of each
collection's `RowOrder`. Numeric lookup, allocation, indices, wildcard projections,
precision inference and first-error selection keep their original order. A new slot
joins the display end. A move inserts its existing key at the final zero-based rank.
Only a fresh compile or V1 load derives display order from numeric slots.
Numeric listings walk the set bits of the existing sparse slot index from low
to high. An export builds detached rows directly, without sorting display keys
or creating a frozen numeric snapshot for each structural checkpoint.

The implicit AVL tree stores a key map, parent links, subtree sizes, heights and
reader counts. Bulk construction from a known permutation takes linear work.
A local move detaches and reinserts one node in logarithmic time. It changes at
most three predecessor links, those of the moved key and its old and new successors.
An absent predecessor denotes the head. First-touch records include the slot and
distinguish a new or removed key. Comparing these records suffices because each key
and predecessor uniquely determines the sequence. Transaction frames merge the earliest
records. Rollback applies inverse edits in reverse order and restores the allocator,
rank readers and snapshot references. Rebalancing may choose another valid tree shape.

`getPresentationRows()` builds a frozen list on demand. Each frame keeps the first
prior cache entry per touched collection. A successful child transfers that
entry even if it only read its parent's staged order. A rollback restores it.
Inverse moves can produce different staged references, then recover the
original committed one.
A move keeps numeric and sibling snapshots. A net change publishes one frozen
`orderChangedPaths` list in first-touch order, including removed nonempty child
lists. A same-rank command still reaches plugins. React `useWtCollection` and Angular
`collectionRowKeys` default to numeric order and accept `'presentation'` for display order.

With `positionBindings` enabled, the analyzer checks row scope and field collisions
in templates and concrete declarations. A `PatchMetadata` command checks changed
expressions against the current schema and nearest template. `PositionDeclarations`
indexes live bindings and dormant templates by the field each binding could shadow.
A new declaration checks its exact target and matching wildcard targets. Preserve
schema order across replacements and rollback so the first error names the same
reader as full analysis. The first structural backup in a frame is shared by all
metadata patches in that frame.

`PositionReaders` indexes rules,
visibility and validation by the actual row whose rank they read. A descendant can
observe several ancestors. Subtree counts prune unmarked owners in the shifted
interval. With n rows, interval width k and r observed owners, discovery costs
`O(log(n + 1) + min(k, (r + 1) log(n + 1)))` plus the reader sites visited.
Rank sources are Standard integers and never become field dependencies.

Staged reads flush the required calculation closure. Dirty sites coalesce until
the next read or commit. An unchanged value, error or omission mask can stop
propagation. Numeric aggregates that consume changed rank-derived results still run.
Each savepoint records the first observed rank of each validation owner.
At commit, only owners whose final rank changed invalidate position validators,
even when the public value maps are empty. An inverse move in a batch does
not invalidate a sibling that returned to its initial rank. Subscribers requesting every result
pay for that output. An async result cannot restore an obsolete sync verdict.
Opaque callbacks must declare dependencies through ordinary fields or expressions.

#### State V2 and container presence

A snapshot lists every concrete collection, including empty ones. `rowKeys` gives numeric
membership and `order` gives the permutation of those keys. `presentContainers` is a sorted
set of concrete collection and object paths. An empty list can have a registry entry and
still be absent. The root and registered rows have no separate bit. Dotted object prefixes
count even without explicit group metadata.

| Operation                        | Presence after success                                                                                                                                                                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Compile and V1 import            | Include all nonempty row registries and declared live collections, even empty ones. Include object ancestors of those collections and of stored inputs, including null and applied defaults. A computed field alone adds nothing.                       |
| V2 import                        | Use the recorded set, including empty objects and lists. Require every stored input, present child and nonempty collection to have its container ancestors. Require live row ancestry for declared collections. Flat paths may have inferred ancestors. |
| Defaults                         | V1 applies defaults unless disabled. V2 leaves absent inputs missing unless explicitly enabled. Each actual default write marks its ancestors. No default creates a row.                                                                                |
| Append or materialize a new slot | Mark the owning collection and its ancestors. Include declared collections on the new row, even empty ones. Treat the new row's inputs as ordinary writes.                                                                                              |
| Remove a row                     | Drop presence under that row. Keep the owning collection and its ancestors, including after the last removal. Slot reuse starts with a fresh key and fresh container membership.                                                                        |
| Write, reset or delete           | A stored input, including null or a reset value, marks its ancestors. Deleting the last leaf preserves an empty parent. A missing input has no stored node.                                                                                             |
| Metadata                         | Preserve existing bits on unrelated edits. Account for new declarations, their real input writes and retired paths. A migration renames corresponding presence and order paths together.                                                                |
| Move                             | Preserve all bits. Apply any actual input changes induced by rules or visibility as usual.                                                                                                                                                              |
| Hide or show                     | Visibility alone leaves membership intact. A reset on hide follows the same write and deletion rules as an explicit reset.                                                                                                                              |
| Savepoint, preview and history   | Restore the exact prior bits on rollback or preview exit. A net presence change requires a full history checkpoint, including when it changes no field values.                                                                                          |

Keep presence separate from visibility, validation and calculated values.
`ContainerPresence` journals the earliest bit in each frame. Merge child journals on
success and restore them on rollback. `ChangeSet.presenceChangedPaths` lists unique net
flips in first-touch order. Omit the property when no bit differs. A presence-only
change publishes once, invalidates adapter versions and records a history checkpoint.
A new key at a reused path can change membership without flipping presence.

#### Structured domain data

The two [structured functions](./API.md#structured-domain-data) use a private host
on the concrete engine. `IWtEngine` stays unchanged. The flat blackboard, row registry
and container bits remain authoritative. `StructuredShape` indexes the declared field
segments, concrete row branches and independent item templates. Maintain it with
field compilation, row retirement and structural undo. A partial append rolls back
only its added declarations. Rebuild on schema restore. Record incompatible flat
declarations so a structured operation can reject an ambiguous shape without
enumerating the schema.

Projection visits committed branches in UTF-16 name order and rows in display order.
Skip excluded rule fields and absent containers first. For a visited field check
its visibility error before pruning hidden `omit` branches. Fail on any included
error. Read no live expressions. Copy and freeze the emitted tree. Reject array
cycles on the active path. Copy and count each occurrence of a shared array.
An output row may be empty. Its dense offset is independent of its sparse slot and key.

Import validates ordinary data descriptors, copies the document and options and
resolves input precision before mutation. Reject repeated object and array references
anywhere in the input document. Import plans against the current declaration
for a patch and the item template for new rows. A supplied collection always replaces
its rows. Count unaffected rows once from the registry total, subtracting each
retired subtree once. Retire planned regions in name order and each list in reverse
display order before allocating any rows. Append in payload order, suppress automatic
defaults and nested list presence, then apply the planned presence and writes.

Run the plan in a batch or nested savepoint. Derive from `CommandOrigin.System`
commands, never from presence bits. Protect explicit inputs, absent parents,
declarations and replacement identities throughout derivation, including completed
targets. A derived write to an omitted leaf in a present object is allowed. Check
final keys, slots, shapes, presence and capacity before returning. An unrelated
write still participates in normal evaluation. Hidden resets and validation use
the existing outer commit. Retired keys lose drafts and pending work on success.
Keep snapshot restoration separate from domain import.

Charge traversal to inspected nodes, path units, replacement declarations and
affected rows. Sorting costs the sum of `k log k` comparisons across sibling lists
plus inspected string units. Count AVL edits, dependency and validation fan-out,
emitted data and structural history checkpoints separately. A local scalar patch
does no unrelated row enumeration. A subscriber requesting a complete projection
pays for that traversal.

### 4.10 Collections and precision

- A sparse patch to a declared scalar, group or collection materializes missing fields at each enclosing index.
  Existing fields keep their metadata and current values. New fields receive their template
  defaults, rules and validators in the patch transaction.
- `core/path.ts` owns field, numeric index and wildcard parsing. Flat declaration paths
  end in a field. Nested item declarations have no bracket tokens. Template lookups
  and expressions also admit wildcards. Terminal numeric subscripts read array
  elements. Normalizing `items[0].matrix[0][1]` yields `items[*].matrix[0][1]`
  because only an index followed by a dot and field establishes a row owner.
- Snapshot restoration validates the whole path before inferring rows. Flat collections
  such as `orders[2].items` can have inferred parents. A numeric path prefix
  alone never creates an additional key registry in a V2 import. A flat
  declaration can share its prefix with a later unkeyed field. A declared
  collection always requires membership at every live slot. Decimal migration rejects
  ambiguous target declarations before filtering malformed snapshot paths. Use
  `renamePath()` on legacy data first. Explicit empty `rowKeys` records survive migration.
  Import enforces unique keys and indices within each collection and checks collection
  limits before modifying the live schema.
  With `applyDefaults: false`, materializing a row compiles its declarations without
  staging default inputs. This keeps reset behavior intact and avoids synthetic deletions
  for missing values.
  For partially registered rows, explicit materialization fills gaps in the template while
  preserving existing declarations and keys. A V2 partial flat row that has never
  materialized its child registry can stay partial. A materialized child always
  requires its own entry. V2 binds final keys in one pass. During a bulk prune,
  shifted ranks can be rebound once unless a plugin can observe intermediate
  commands. Import rebinds calculations, visibility
  and validation in those rows before restoring inputs. A cycle rolls back the import
  and restores the previous dependencies.
- Decimal evaluation recognizes built-in callbacks by a shared symbol and function name
  across ESM and CommonJS. Replacing the callback in a copied definition retains custom
  function semantics.
- `new Evaluator(registry, precisionContext?, runtime?, decimal?)` performs Standard arithmetic
  with IEEE-754 operators. Passing `DecimalOptions` constructs the exact arithmetic runtime.
  The engine can pass its existing arithmetic instance. Removing the 0.1 `NumericAdapter`
  exports and fixed-scale aggregate implementation keeps one exact evaluation path.
- Precision metadata flows through arithmetic, unary negation and the selected branch of a
  conditional, including a top-level conditional. A literal contributes no field precision. A conflict under
  `PrecisionPolicy(false)` produces `EVAL_TYPE_MISMATCH`. The evaluator caches intermediate
  precisions for one evaluation because the same AST can run in another row scope.
  Resolving metadata never evaluates the unselected branch. Built-in calls propagate
  value arguments and ignore control arguments. Iterator predicates and projections
  bind `$item` to the nearest source precision. Explicit conversions set the result
  precision directly.
  The built-in promoting policy skips the precision walk and cache allocation. Custom
  policies and callbacks retain their own semantics.
- `CollectionRowRegistry` indexes row keys and concrete indices in both directions.
  It maintains the total row count across edits, imports and rollback so appending a
  row can check identity and capacity without scanning existing rows.
- Collection structural removal collects row paths via `collectCollectionRowPaths()` (`O(|itemSchema|)` for flat schemas, recursive over `rowRegistry` descendants for nested collections, plus ad-hoc patched row fields).
- Structural rollback restores `RemoveItem` in three passes: restore all schema entries, rewire dynamic wildcard edges in both directions, then fire `onFieldCompiled`.
- `EngineOptions.defaultPrecision?: PrecisionMode` sets an opt-in engine-wide default for fields without an explicit `field.precision`.
- `recomputeField()` promotes unannotated rule fields (`field.precision === undefined`) to `PrecisionMode.Decimal` when any direct, transitive, or wildcard dependency resolves to `PrecisionMode.Decimal`, while honoring explicit `PrecisionMode.Standard` opt-outs.
- Wildcard precision resolution memoizes per schema revision (`effectiveDecimalCache`) and tracks concrete-row overrides (`overriddenWildcardPaths`, restored across rollback and both preview methods).
- Unoverridden leaf or explicitly annotated columns take the O(1) template shortcut; unannotated rule or overridden columns scan matching concrete rows (order-independent, short-circuiting on the first decimal match) and fall back to the nearest concrete `itemSchema` before the root template.
- Empty and partially matched wildcards follow the template rule through sibling, nested,
  ancestor and root dependencies. A cycle stops that branch without caching an incomplete result.
  A template can depend on a different collection before its first row exists. Metadata edits,
  row additions, removals and imports check wildcards and concrete paths without materialized
  rows. Indexed array reads inherit precision from the array field. Downstream validators
  refresh along the execution plan even when an intermediate result remains `null`.
- `hasConcreteRowPrecisionOverride()` checks concrete rows against every matching ancestor collection template. Both evaluation and compilation use `normalizeToWildcard()` from `core/path.ts`.
- `initializePrecision()` inspects nested `collection.itemSchema` definitions recursively and
  `ensureDecimalEvaluator()` instantiates `decimalEvaluator` lazily. Rounding diagnostics in
  `lintSchema()` account for Decimal promotion through rule dependencies and collection templates.
  They apply built-in arithmetic and exact comparison rules only to registered built-in
  callbacks. Lint also rejects group values and rules and forbidden prototype segments.
- `SchemaTransform.transformFields()` recurses into `field.fields`, including inside collection
  item schemas, and flattens nested objects to dotted paths.
- Wildcard paths normalize every index segment in `syncCollectionWildcards()`.
  `bindExpression()` resolves relative names and `$parent` references at compile time.
  `buildScopedEvaluationContextForPath()` binds row indices and reads live values and wildcard
  members. For indexed names under an implicit collection ancestor, `RelativeBindingIndex`
  records the possible local path even while the name resolves to a root field. Append, removal
  and structural rollback look up readers by the concrete paths added or removed.
  Metadata patches also use reverse lookups for missing siblings, root fallbacks,
  collection bases and validation `value` aliases. A partial restore can still
  rebind a whole scope after all of its declarations are present.
- Decimal expressions keep an integer coefficient and scale until the blackboard or JavaScript
  function boundary. Decimal value tags distinguish canonical strings from text within
  evaluation. The snapshot carries only the canonical value. Schema input types and recomputation
  reconstruct tags after import.
- Decimal inputs normalize before no-op checks or transaction staging. Defaults, append overrides,
  metadata, and restored state use the same parser. `EngineOptions.decimal` bounds input,
  exponents, scales, and intermediate values. Quotients retain exact fractions within an
  expression. Explicit rounding or a boundary determines when a fraction becomes a decimal.
- Positive integer powers that would exceed `maxScale` use the same reduced-fraction
  exponentiation as fractional reciprocals. Each multiplication checks both components
  against `fractionLimit` before the final normalization.
- Browser controls keep draft text separate from committed values. Decimal and declared integer
  controls share the Core numeric draft parser. An invalid draft blocks adapter form submission.
- Dependencies in collection item rules resolve to root paths only when no sibling or nested item
  field with the same name exists. Append inserts every sibling into the schema before compiling
  any of them so the check sees the full item.
- Built ins include `TO_NUMBER`, `SQRT`, `POWER`, `MOD`, `CEIL`, `FLOOR`, `LEN`, `TRIM`, `DATE_DIFF`, `SUM_IF`, `COUNT_IF`, `ANY`, `ALL`, `TEXT`, `UPPER`, `LOWER`, `DATE_ADD`, and string and date helpers. `CONCAT` stays strict on strings so callers convert explicitly with `TEXT(...)`, and both `IF(cond, a, b)` and ternary `cond ? a : b` require a boolean condition (`ErrorCode.EvalTypeMismatch` otherwise).
- `validateSchemaDefinition()` rejects `collection` fields that also define `value` or `rule` (`ErrorCode.CompileInvalidMetadata`), including nested `itemSchema` fields, and `lintSchema()` emits `SchemaLintCode.InvalidCollectionField` errors and `SchemaLintCode.RedundantFieldValue` warnings.
- `validateCommand()` rejects `SetValue`, `Delete`, and path-scoped `Reset` on undeclared paths (`!Object.hasOwn(schema, path)`) and collection roots with `ErrorCode.InvalidCommand`, while keeping `ResetScope.Subtree` working across dotted prefixes.

### 4.11 Determinism and injectable runtime sources

- `WtEngine` takes a single optional `options?: EngineOptions` parameter (`blackboard`, `registry`, `logger`, `clock`, `timeZone`, `idGenerator`, `defaultPrecision`, `onTrace`, `maxCollectionRows`, `maxTotalCollectionRows`, `maxCollectionIndex`, `maxDerivedCommands`, queue and pass bounds). `EngineOptions.logger` defaults to `console` and routes internal warnings and non-fatal errors across `WtEngine` and `WtValidation` (`ENGINE_INTERNAL_HOST.getLogger()`).
- `WtEngine.getBlackboard()`, `IWtEngine.getBlackboard()`, `EngineStateIoHost.getBlackboard()`, and Angular `WtEngineService.getBlackboard()` return `ReadonlyBlackboard` backed by deeply frozen cloned `ValueNode` objects.
- `WtEngine.getFunctionRegistry()` returns a cached, frozen `IFunctionRegistryView`, and `FunctionRegistry.register()` freezes each stored `FunctionDefinition` and its `arity`.
- Internal runtime helpers (`collection-runtime`, `state-io`, and `visibility-runtime`) remain module-scoped outside the public `@welltaut/core` barrel.
- `AsyncValidationService` enforces a per-request execution `timeoutMs` (default `EngineLimit.AsyncValidationTimeoutMs` = `5000`, `0` to disable; started after debounce) through a single `finalized`-guarded exit path so hung validators abort, record a single timeout failure notification, settle `validateAsync()` and `getValidationSummary()`, and discard late completions or external-cancellation races.
- `clock` and `idGenerator` flow into `TransactionCoordinator`, `generateTransactionId()`, and
  `emptyChangeSet()`. `clock` and `timeZone` flow into `Evaluator` and `decimalEvaluator`.
- Given identical schemas, initial states, command sequences, fixed `clock`, `timeZone`, and
  `idGenerator`, and custom functions that return identical outputs for identical inputs, two
  engines produce deeply identical `ChangeSet` values (including `transactionId` and `timestamp`)
  and `exportState()` snapshots. Injecting `clock` and `idGenerator` does not control external
  state read by custom `pure: false` functions.

### 4.12 Two-tier transaction savepoints

- Each synchronous `batch()` dispatcher checks its callback lifetime and frame identity
  before inspecting a command. A nested frame suspends its parent's dispatcher. Callback
  exit clears the frame reference even on exceptions. The engine's destruction counter
  invalidates dispatchers before teardown callbacks run.
- The first command or derivation failure makes that batch rollback-only. Its dispatcher
  refuses further commands and Core rethrows the original failure before commit. This
  uses the same rollback path as a thrown callback. Catching an inner batch failure after
  rollback leaves the parent free to continue.
- Core checks the callback result after expiring the dispatcher. It observes promise
  rejections and rejects thenables synchronously with `ErrorCode.InvalidCommand`.
- Value-only transactions (`SetValue`, `Delete`, `Reset`) do not deep-clone `schema`,
  `compiledFields`, `dependencyGraph`, or the full blackboard. Each active transaction frame records
  lightweight deltas for touched pending values and deleted paths.
- A top-level transaction or preview can discard the entire pending overlay on
  rollback. Only nested frames save the overlay they will need to resume.
  Order-only edits reuse frozen empty field maps.
- Collection commands (`AppendItem`, `RemoveItem` and `MoveItem`) record inverse
  operations in execution order. Rollback applies them in reverse. A move
  preserves slots and declarations. Adding or removing a row also records
  the affected fields and nested membership needed for rollback.
- Full-schema mutations (`PatchMetadata` and `restoreCollectionRows`) lazily capture a structural
  backup (`schema`, `compiledFields`, `dependencyGraph`, `collectionRows`, visibility indexes, and
  validation rules) immediately before the first full structural mutation in a frame.
- When an inner frame commits into an outer frame, its undo entries merge into the outer frame
  without overwriting the outer frame's pre-outer value baselines. Inner rollbacks restore only the
  inner frame, and an outer failure still rolls back value and structural changes committed by inner
  frames. Nested rollback also restores pending validation work from the enclosing batch.
- `WtEngine.preview(commands)` runs commands in an isolated transaction frame (including `deriveCommands`, recomputation, hidden resets, and `visibilityChanges`), builds the `ChangeSet`, and rolls back completely in `finally`.
- `withPreview(commands, project)` uses that same frame. After pending calculations,
  hidden resets and visibility preparation, Core calls `project(view, changeSet)`
  before rollback. The callback receives the final sparse change set and a
  `PreviewView` with the read methods of `ReadonlyEngineView` plus
  `getCollectionRows()` and `getPresentationRows()`. It reads staged nodes and the current row registry.
  It never needs a full blackboard or schema copy to project a few values.
- The projection blocks engine writes. On return or throw, the view releases
  its references to the engine and row registry. Every later read raises
  `ErrorCode.NoActiveTransaction`. Core checks the result for a thenable after
  expiration and applies the same rejection handling as `batch()`. Both a
  callback exception and an invalid result follow the normal preview rollback.
- React uses `wt.engine.withPreview()`. Angular's service delegates directly to
  Core. Neither adapter publishes the projected data as committed state.
- The coordinator copies and freezes changed arrays, errors, dependency chains and
  deleted paths when building a `ChangeSet`. Core attaches frozen visibility changes
  and detached diagnostics before publication. Empty results share frozen empty
  containers. The caller, plugins and subscribers share the final frozen result.
  Publication work scales with the changed data and requires no per-listener copies.
- `WtValidation.withPreview` composes one engine preview. The chosen owner supplies
  the validators and draft map. Resolve the same indexed scopes in that frame, without
  caching child names. The frame records recompiled paths because preview compilation
  skips lifecycle observers. Combine them with accepted resets, unchanged writes, value
  changes, errors, deletions and hides to mask committed drafts.
- Read staged nodes and visibility diagnostics. Evaluate the selected declarations'
  current rules with staged bindings and precision. A private map retains only selected
  synchronous results for the callback. The precision resolver swaps its memo table
  for a temporary one and restores the original by reference. Discard speculative pattern
  entries, evaluation results and the draft mask on every exit.
- Empty and scoped previews ignore committed async answers and pending state. Read
  registration metadata by path. List each selected visible registration once in
  `unverifiedPaths`. For an opaque source, include every selected visible input or
  calculation. An unverified path blocks readiness. Omit the property when empty
  and on committed reads. `pendingPaths` stays empty in a preview.
- Staged custom validators receive a detached value and path. Throws, thenables and
  requests for the live engine produce `WT_PREVIEW_VALIDATOR` errors. A false result
  uses the declared severity. M5 rejects persistent mutations before they take effect,
  even during derivation or validation. Propagate `InvalidCommand` with
  `reason: 'previewMutation'`. A plugin can return ordinary derived commands.
- Only the validation view can read staged status. Direct legacy validation reads
  inside that projection fail with `stagedRead`. The view releases the engine and
  overlay before thenable inspection. Every expired validation view reader throws
  `InvalidCommand`. The original engine preview view retains `NoActiveTransaction`.
- Neither `preview()` nor `withPreview()` writes to `blackboard`, consumes `idGenerator`, leaks `rowKeySeq`, mutates `visibilityCache`, emits to subscribers or `EngineHistory`, invokes `afterTransaction` or `onTrace`, or cancels async validations.
- Calling either preview method during `emit()` throws `REENTRANT_TRANSACTION`. Calling it inside an active transaction throws `WT_TRANSACTION_ALREADY_ACTIVE`.

### 4.13 Structured evaluation diagnostics and trace hook

- `EvalPhase` defines `compile`, `visibility`, `evaluate`, and `derive`.
- Validation issues and evaluation diagnostics share the same row-field pattern.
  A terminal index or a padded index cannot attach the key of an unrelated row.
- `EvalError.path` consistently holds the owning field path matching `ChangeSet.errors[path]`.
  Failing identifier, property, index, or callee references produced by `Evaluator` are placed on
  `EvalError.dependencyPath`.
- `EvalError` accepts optional `phase?: EvalPhase`, `rowKey?: string`, and
  `dependencyChain?: readonly string[]`. Error messages must not interpolate sensitive runtime
  values.
- `EngineOptions` accepts optional `onTrace?: (event: EvaluationTraceEvent) => void`. Each trace
  event reports `transactionId`, `triggeredPaths`, `executionPlan`, `evaluatedPaths`,
  `skippedNoOpCount`, `durationMs`, and optional `visibilityErrors`. `durationMs` uses wall-clock
  `performance.now()` (not `EngineOptions.clock`) so profiling traces remain meaningful under a
  fixed mock clock, and `onTrace` never mutates engine state or affects `ChangeSet` equality. When
  `onTrace` is omitted, no trace allocations or timing calls run.

### 4.14 Error codes

Keep all error codes in `ErrorCode` inside `constants.ts` and document them in `API.md`.

| ErrorCode                          | Condition                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COMPILE_INVALID_SYNTAX`           | Expression syntax error during compilation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `COMPILE_CYCLE_DETECTED`           | Circular dependency detected across static or dynamic rules.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `COMPILE_UNDEFINED_IDENTIFIER`     | Rule references an unknown field path.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `COMPILE_INVALID_METADATA`         | Invalid collection metadata, schema reference, field key, parser `maxDepth`, or `PATCH_METADATA` payload.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `EVAL_UNDEFINED_RUNTIME_VALUE`     | Referenced path has no value at evaluation time.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `EVAL_TYPE_MISMATCH`               | Operand, condition, or argument has the wrong type.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `EVAL_DIVISION_BY_ZERO`            | Division or modulo by zero.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `EVAL_UNKNOWN_FUNCTION`            | Function name is not registered.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `EVAL_INVALID_ARGUMENTS`           | Wrong argument count passed to a function.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `EVAL_NULL_ACCESS`                 | Member or index access is attempted on `null`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `EVAL_OUT_OF_BOUNDS`               | Array index falls outside the available elements.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `EVAL_NULL_OPERAND`                | Numeric operator or ordered comparison receives `null`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `EVAL_INVALID_ARGUMENT`            | Built-in receives a domain-invalid value, such as `ROUND` with non-integer digits or `                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | digits | > 15`. |
| `EVAL_NUMERIC_OVERFLOW`            | Any evaluated node produces `NaN` or `Infinity`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `PARSE_MAX_DEPTH_EXCEEDED`         | Expression nesting exceeds `MAX_EXPRESSION_DEPTH`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `MAX_DERIVATION_PASSES_EXCEEDED`   | Plugin `deriveCommands` loop exceeds 10 passes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `MAX_HIDDEN_RESET_PASSES_EXCEEDED` | `HiddenValueBehavior.Reset` cascade fails to converge within `maxHiddenResetPasses` (default 10).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `REENTRANT_TRANSACTION`            | `batch()`, `execute()`, `preview()`, `withPreview()`, `compile()`, `importState()`, `importStructuredData()`, `removeItemByKey()`, `moveItemByKey()`, `undo()`, or `redo()` is called during `emit()`, or re-entrant `dispatch()` exceeds `maxReentrantQueueDepth`.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `HISTORY_SCHEMA_VERSION_MISMATCH`  | Migration after recompilation, `undo()`, or `redo()` encounters a snapshot whose version differs from `engine.getSchemaVersion()`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `WT_UNDO_INSIDE_BATCH`             | `EngineHistory.undo()` is called while a `batch()` transaction is open.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `WT_REDO_INSIDE_BATCH`             | `EngineHistory.redo()` is called while a `batch()` transaction is open.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `WT_RECOMPILE_INSIDE_BATCH`        | `WtEngine.compile()` is called while a `batch()` transaction is open.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `WT_ENGINE_NOT_COMPILED`           | Public engine or history operation is called before `compile()`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `WT_UNSUPPORTED_STATE_VERSION`     | `importState()` receives an unsupported snapshot version.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `WT_SCHEMA_VERSION_MISMATCH`       | `importState()` receives a snapshot whose defined `schemaVersion` differs from `engine.getSchemaVersion()` without `{ allowSchemaVersionMismatch: true }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `WT_TRANSACTION_ALREADY_ACTIVE`    | `TransactionCoordinator.begin()`, `TransactionCoordinator.beginPreview()`, `toStructuredData()`, a committed validation query, an uncached adapter committed-state read, or a preview method is called while a transaction is active.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `WT_NO_ACTIVE_TRANSACTION`         | A transaction operation has no active transaction, a batch dispatcher is used outside its frame, or an engine preview view has expired.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `WT_READONLY_BLACKBOARD`           | Direct `set()` or `delete()` is attempted on the read-only public blackboard view.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `WT_REGISTRY_FROZEN`               | A function is registered after `compile()` froze the function registry.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `WT_DUPLICATE_FUNCTION`            | A function name is registered twice.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `WT_INVALID_VALIDATOR_NAME`        | A custom validator is registered with an empty name.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `WT_MIGRATION_ERROR`               | State migration has invalid version steps, an invalid target declaration, an incomplete path, or an invalid Decimal input.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `WT_INVALID_SCHEMA_VERSION`        | `SchemaTransform.transform()` receives an authoring schema with a missing or blank `version`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `WT_INVALID_TIME_ZONE`             | `WtEngine` receives a blank or invalid IANA `timeZone` option.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `WT_INVALID_COMMAND`               | `dispatch()`, `execute()`, `batch()`, `preview()`, `withPreview()`, or `TransactionCoordinator.applyCommand()` receives an unknown command type, missing or blank path, invalid origin, non-finite or non-`EngineValue` payload, invalid command arguments, `SET_VALUE`, `DELETE`, or path-scoped `RESET` targeting an undeclared path or collection root, or `PATCH_METADATA` adding `value` or `rule` to a collection root. Also applies to invalid `EngineHistory` `maxDepth`, thenable results from batches or projections, preview mutations, expired validation views, disposed validation previews, direct validation reads during a validation projection, and structured document contract violations. |
| `WT_PREVIEW_VALIDATOR`             | A staged custom validator throws, returns a thenable or requests the live engine. This code accompanies a validation message.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `WT_READONLY_COMPUTED_FIELD`       | `SET_VALUE`, `DELETE`, path-scoped `RESET`, or structured import targets a field with an active `rule`. Update its inputs, run a subtree `RESET`, or use `PATCH_METADATA` to change or clear the rule.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `WT_COLLECTION_LIMIT_EXCEEDED`     | Collection `compile()`, `AppendItem`, `PATCH_METADATA`, `importState()`, or structured import exceeds `maxCollectionRows`, `maxTotalCollectionRows`, `[0, maxCollectionIndex]`, or the safe key range.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `WT_MAX_DERIVED_COMMANDS_EXCEEDED` | Cumulative plugin `deriveCommands()` emissions exceed `maxDerivedCommands` in one transaction or either preview method.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

### 4.15 Closed JSON Schema profile

`@welltaut/json-schema` owns the [Draft 2020-12 profile](./packages/json-schema/README.md#keyword-matrix).
It imports the public Core root. Core and its convenience package expose
no compiler. Both compiler bundles resolve the consumer's matching Core.
Ajv, Decimal.js and JSON Forms serve as independent checks in tests.

1. Inspect own data descriptors and charge keys and strings before copying
   a decoded tree. Refuse cycles. Validate only schema nodes under `$defs`,
   `items` and `properties`. Defaults and UI text stay data.
2. Resolve the local definition graph with an active stack and memoized
   sizes. Count each expanded use, reference chain and full template path.
   Reject over-budget output before constructing declarations. Keys use
   UTF-16 order. Array indices increase from zero.
3. Emit dotted children, groups and collection templates. Primitive arrays
   remain a single field. The compiler checks explicit expressions with
   Core's parser, built-in function registry and strict static analysis.
   Evaluation belongs to the application engine.
4. Walk complete instances with the frozen plan. Use exact scaled integer
   comparisons, tagged scalar keys and the bounded Core matcher. Missing
   parents, empty objects and explicit null have distinct meanings.
   The first issue identifies the source pointer and, when relevant, the
   reference chain and instance pointer. No partial schema escapes.
5. To accept an edit atomically, check full input, import into a candidate,
   then check the projected result and committed validation readiness.
   Publish only a successful candidate. Keep the original schema to
   preserve assertions that cannot be reconstructed from `WtSchema`.

### 4.16 Headless Angular collections, evaluation `causePaths`, and validation-to-focus

- Angular `WtCollectionComponent` is headless and projects a typed `WtCollectionTemplateContext` through `<ng-template wtCollectionTemplate>`. It ships no table markup, pagination, or `.wt-collection-*` CSS in `@welltaut/angular/styles.css`. `order` defaults to `'presentation'` (with `'numeric'` opt-in), `WtEngineService.collectionRows()` defaults to `'numeric'`, and `moveByKey(rowKey, targetPosition)` takes a zero-based presentation rank while preserving key and concrete sparse index.
- The `evaluation` variant of `ValidationIssue` exposes optional `readonly causePaths?: readonly string[]`. Cold-path failure operands are captured in a module-scoped `WeakMap` only on failure branches (zero success-path allocations). Decimal `==` and `!=` attribute only operands failing numeric conversion, skip literals, and omit ambiguous non-decimal type mismatches.
- Both `TransactionCoordinator` and `TransactionFrameManager` use transaction-local working state with lazy first-write undo journals (`FrameUndo` and per-frame savepoint undo maps using `ABSENT_ENTRY` sentinels and explicit `undefined` provenance tombstones). Indexed-precision undo entries bind to the exact baseline `Map` identity (including `applyRemoveItemCommand()` writes), so replacing a baseline map on a full flush never replays entries into an earlier baseline on rollback. `WtValidation` likewise uses lazy first-write undo journals driven by the internal `beginNestedTransaction()` handle (`commit` / `rollback`), keeping `allPaths` as a scalar flag on `pendingValidation` so child invalidations never copy `pendingValidation.paths`, `stagedDrafts`, `pendingDirtyPaths`, or `pendingCandidatePaths`, and preserving parent dirty/candidate sets on nested `onSchemaRestored(schema, true)`. Non-nested frames allocate zero undo journals, and depth-2 commits into the outermost frame skip undo merges. Sibling nested-batch workloads scale linearly with touched deltas; arbitrary nesting depth, subtree resets, and full output sets still carry their own proportional costs.
- `CausePathResolver` memoizes per status projection with explicit bounds from `CausePathLimit`: `MaxCausesPerIssue` (`8`), `MaxVisitedNodesPerIssue` (`32`), and `MaxVisitedNodesPerStatus` (`512`). Literal failures, ambiguous expressions, unknown provenance, cycles, and budget exhaustion omit `causePaths` rather than returning partial guesses. Output paths are deduplicated, frozen, and sorted in UTF-16 code-unit order.
- `@welltaut/core/adapter` exposes committed-only `lookupAdapterField(engine, path)` returning declaration flags, effective visibility, and nested row-ancestor keys in `O(depth)` without cloning the schema or scanning unrelated rows. It returns `undefined` when uncompiled, destroyed, or inside any active transaction or preview, including nested batches and preview projections.
- React (`useWtFormContext()`, `WtFocusController`) and Angular (`WtFormService`, `WtFocusController`) expose owner-scoped `requestFocus(path): FocusRequestResult`, `cancelFocusRequest()`, `registerFocusTarget(path, element)`, and `registerFieldMount(path)`. React `<WtForm>` and the React playground instantiate one `WtFocusController` per engine generation so new-generation child refs survive attachment during live engine replacement while old-generation callbacks become detached (`'unavailable'`). Built-in controls stamp `data-wt-path` without global registries, document-wide DOM queries, router imports, or Core DOM dependencies. Mounted fields without a registered focus target return `'unavailable'`; only genuinely unmounted eligible fields return `'pending'`. Pending focus captures stable row ancestry keys, preserves identity across presentation moves, cancels on slot reuse, recompile, owner swap, destroy, explicit cancel, and subsequent armed user pointer or keyboard intent, and returns `'unavailable'` safely in SSR.

Both adapters bundle the private [focus session](./internal/focus/src/index.ts).
It tracks mounted targets, row identity and pending requests. Each request records
`getCompileRevision()`. The session checks the live counter before fulfilling a
request because adapters, plugins and earlier listeners can run before the
session's own compile listener. React handles
ref registration before attachment. Angular synchronizes the active engine and
supplies the form's disabled state. Each adapter retains its own public
`WtFocusController` and owns its lifecycle.

## 5. Working agreements

- Tests: `pnpm -r run test` from the repo root. `pnpm run check` runs typecheck, lint, format,
  tests, benchmarks, build, `verify:pack`, `docs:check`, and `verify:release`. `pnpm run benchmark:report` runs
  scale benchmarks. Record the results in `docs/BENCHMARKS.md`.
- Test style: Vitest with `environment: 'node'` in Core, Angular, React, and the edge API. React
  DOM tests use a per file `// @vitest-environment jsdom` directive and the jsdom and react-dom dev
  dependencies. `packages/angular/tests/ssr.spec.ts` verifies Angular DI, visibility, and history
  in a non-DOM Node environment.
- Shared reference schemas: `apps/shared/invoice-schema.ts` is the single invoice authoring schema
  shared by the Angular demo, React demo, and Cloudflare Workers Hono reference app
  (`apps/edge/rules-api`).
- Packaging: `scripts/verify-pack.mjs` checks package exports, stylesheet exports, the
  absence of raw `--color-*` references in React sources, and CJS and ESM smoke imports. It packs
  all five packages (`@welltaut/core`, `@welltaut/json-schema`, `@welltaut/angular`, `@welltaut/react` and
  `welltaut`), installs the tarballs in an isolated temporary consumer directory, verifies their
  TypeScript declaration resolution and runtime entrypoints, and runs a four-way CJS and ESM
  dual-package interop check for `WtValidation(WtEngine)`.
- The workspace runs on Node 24 or 26. Core, `welltaut`, JSON Schema and React also support
  Node 22 from 22.12.0. Angular 22 sets a higher minimum of 22.22.3. CI builds
  on Node 24, then installs all five tarballs with strict engine checks and
  runs the isolated ESM and CommonJS consumer tests on Node 22.
- Docs: when a contract changes, update `API.md`, `docs`, and `CHANGELOG.md` in the same change.
