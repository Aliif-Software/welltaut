# Known Limitations

These limits cover `0.3.1` and, where noted, `0.2.0`.
See the [0.3 migration guide](./MIGRATION-0.3.md) before upgrading from 0.2, or
the [upgrade guide](./changelog/0.2.0.md#upgrading-from-01) before loading
saved data from 0.1.

## Schema keys and validation expressions

- The root schema counts as one level. Nested authoring groups and collection schemas
  can reach `EngineLimit.MaxSchemaDepth` (256). Core reports excessive nesting as
  invalid metadata. This limit applies to declarations, independently of array values.
  `SchemaTransform` allows 65,536 expanded authoring nodes, including groups.
  Core compilation and migration allow 100,000 expanded field declarations.
  Each use of a shared collection template counts toward that limit. Migration
  reports cycles and limit violations as `ErrorCode.MigrationError`.
- Flat schemas and metadata patches can address `orders[2].items[0].price`. Each row
  index must be a nonnegative safe integer without leading zeros. A key must end in a
  field name. Empty path segments, literal brackets, `items[0]` and `items[*].price`
  cannot declare fields. Array indexing and wildcards remain available in expressions.
- In a flat `itemSchema`, use `tax.amount` for a nested field. Declare a nested
  collection with its own `itemSchema` to introduce another row scope.
- Empty or malformed validation expressions fail compilation, including in unused
  templates. A bare validator name may be registered later. For field references
  supplied later by metadata patches, pass `{ allowUnresolvedDependencies: true }`
  to both `compile()` and `lintSchema()`. Row scope, syntax and cycles are still checked.
- Defaults must be finite primitives or dense arrays of valid engine values.
  Circular arrays, missing visibility policies and invalid validation metadata
  fail at compile time. Each collection in an imported snapshot requires unique
  row keys and indices.

### Scoped validation

`validation.getValidationStatus(query)` requires committed state. A query
object inside an active batch or preview throws `ErrorCode.TransactionAlreadyActive`.
The no-argument and string-array overloads keep their existing behavior
inside batches and engine previews.

Use [staged validation](../API.md#staged-validation) to check hypothetical
commands. Read through the view inside `validation.withPreview`. It only
runs synchronous checks. Visible async registrations block readiness
even on an empty command list. An opaque source leaves every selected
visible input and calculation unverified. Preview cannot certify remote
checks. Run them on accepted values before submission.

A staged custom validator can use the value and path. Use a declarative
rule for cross-field checks. Do not capture mutable state or start I/O.
Core blocks mutations of the active engine, validation, async service and
history. Application callbacks remain responsible for external effects.
See [migration M5](./MIGRATION-0.3.md#m5-keep-previews-read-only).

`getValidationStatus({ scopes })` limits reporting. A selected aggregate
can still read every contributing row. Full-result subscribers request
the entire result list on a commit. Use a status subscription and a narrow
query when a screen only needs one step.

A built-in async check certifies the submitted path and value. Recheck
external dependencies yourself. A custom `AsyncValidationSource` without
indexed evidence leaves selected visible inputs and calculations unready.
No query starts requests. The existing exact-path and summary APIs retain
their original policy. See [scoped validation](../API.md#scoped-validation).

## Expression Language

- **Array Indexing:** Rules cannot compute dynamic array indices at runtime (e.g. `items[i].price`). Use wildcard expressions (`items[*].lineTotal`) with aggregate functions (`SUM`, `AVG`, `COUNT`, `MIN`, `MAX`) or static indices (`items[0].price`).
- **Strict String Concatenation:** `CONCAT` requires string arguments. Convert numbers or booleans explicitly with `TEXT(...)` (which rejects `null`, arrays, and non-finite numbers with `EVAL_TYPE_MISMATCH`).
- **Negative Indices:** Negative array indices are not supported.
- **Comparison Chaining:** Comparisons are non-associative; chained expressions such as `a > b > c` are rejected at compile time. Combine comparisons with logical operators (`a > b && b > c`).
- **Function Registration Order:** Custom functions must be registered on the engine before `compile()` is called. The function registry freezes at compile time so rule validation is deterministic.
- **Expression Depth:** Nesting deeper than `MAX_EXPRESSION_DEPTH` (100 by default) fails with `PARSE_MAX_DEPTH_EXCEEDED`. Raise `ParserOptions.maxDepth` only for trusted schemas.
- **Null Operands:** Numeric operators and ordered comparisons fail with `EVAL_NULL_OPERAND` on `null`. Use `COALESCE` for fallbacks. Equality (`==`, `!=`) works with `null` against any value, and logical `&&` and `||` short-circuit lazily.
- **Clock-Dependent `TODAY()`:** Defaults to `TimeZone.Utc` (`UTC`) and reads `EngineOptions.clock` at evaluation time (rules, visibility, and validations).
- **No Wall-Clock Subscriptions:** `TODAY()` does not react to midnight rollovers. Bind an explicit date input (such as `effectiveDate`) for reactive updates, and use `lintSchema()` to flag impure calls.
- **Async Validation Timeout:** `AsyncValidationService` defaults `timeoutMs` to `EngineLimit.AsyncValidationTimeoutMs` (`5000`) once debounce elapses (`0` disables timeout). Timed-out validators abort `AbortSignal`, resolve `getValidationSummary()` with `valid: false` / `ready: false` (`'Async validation timed out'`), and discard late completions.

### Bounded patterns

`MATCH` and `testPattern` search UTF-16 units. A single dot skips line
terminators and cannot consume a surrogate pair. Use absolute anchors
for a whole value. There are no flags, lookarounds, named groups,
backreferences, Unicode properties or lazy or possessive quantifiers.
Invalid literals fail compilation or metadata patching, including in
dead branches and empty row templates. See the [syntax table](../API.md#syntax)
and [M4 migration guide](./MIGRATION-0.3.md#m4-audit-patterns).

| Limit                                                   | Maximum                                      |
| ------------------------------------------------------- | -------------------------------------------- |
| Source length, group depth, finite repeat count         | 200 UTF-16 units, 16, 100                    |
| Expanded nodes, instructions, intervals per class       | 1,024, 512, 256                              |
| Encoded program and transient typed arrays              | 32 KiB and 128 KiB                           |
| Subject length and work                                 | 16,384 UTF-16 units and 1,048,576 work units |
| Encoded cache per engine, including speculative records | 128 entries and 512 KiB                      |

A valid pattern can still fail with `input` or `steps`. Handle a failed
`EvalResult` before reading its boolean. The work and workspace budgets
apply per invocation. Hosts must independently restrict rule evaluations,
rows and requests when running untrusted rules. No aggregate transaction
or HTTP request budget is implied.

## State Export, Import, and History

- Rename literal bracketed keys in old schemas and saved snapshots before importing or
  converting legacy Decimal inputs. For example, use `renamePath(state, 'rates[USD].items', 'usdRates.items')`
  with an unused destination. V1 skips malformed paths. V2 rejects them.
- **Editable vs. Computed Paths:** `importState()` restores values for editable (non-rule) fields and deletes unpopulated scalar fields so that all rule-driven fields recompute deterministically from the imported inputs.
- **Collection Rehydration:** `importState()` materializes the saved rows, prunes absent rows and preserves sparse indices. Row diagnostics use the saved key of the innermost collection.
- **Collection Bounds:** `compile()`, `AppendItem`, `PATCH_METADATA`, and `importState()` enforce `EngineLimit.MaxCollectionRows` (`100_000`), `MaxTotalCollectionRows` (`100_000`), and `MaxCollectionIndex` (`1_000_000`), throwing `ErrorCode.CollectionLimitExceeded` with rollback. Configure tighter `EngineOptions` bounds on untrusted endpoints.
- `exportState()` writes a V2 snapshot of the last commit, even during a batch
  or preview. Engines on the 0.2 line reject V2.
  Keep a V1 backup and upgrade readers first. V1 applies defaults for missing
  inputs. V2 preserves absence by default. See [migration notes](./MIGRATION-0.3.md).
- Presentation order leaves sparse paths and numeric wildcard order unchanged.
  A move can invalidate every position reader between the two ranks. Reading
  a changed list or subscribing to all validation results costs at least the
  size of that output. Core cannot infer external order dependencies in
  custom callbacks. Use a position expression on a declared field.
- `EngineHistory` records compact value and move deltas. A membership,
  declaration or presence change requires a full snapshot. Removing rows
  one commit at a time with automatic checkpoints can copy a quadratic number
  of entries in total. Batch related removals to capture one checkpoint.
  Runtime declarations are private to history. Compile the equivalent
  schema before loading either file format into a fresh engine. To preserve subscribed history, pass a synchronous compile callback to
  `history.migrate(policy, recompile)`. After recompilation, migration and retries reject
  any transformed checkpoint whose `schemaVersion` differs from the compiled schema.
  Undo and redo also check the version when restoring a checkpoint.
- **Long-Term Persistence:** Persist the schema version alongside `exportState()`. `importState()` rejects differing defined `schemaVersion` values with `ErrorCode.SchemaVersionMismatch` unless `{ allowSchemaVersionMismatch: true }` is passed. When loading state into a newer schema version, transform the state with `applyMigrations()` before passing it to `importState()`.
- **Submission Readiness vs. Validation Validity:** `ValidationSummary.valid` reflects field validation rules, while `ValidationSummary.evaluationErrors` tracks visible blackboard `EvalError` nodes and `ValidationSummary.ready` checks both. `<WtForm>` and the Edge rules API gate submission readiness on `summary.ready` so overflow or division errors cannot silently finalize or return `200 OK`.

## Structured data

- [Domain documents](../API.md#structured-domain-data) require an unambiguous
  object shape. Flat paths that overlap a leaf and a container or index a
  missing collection owner cannot be projected or imported. Leaf arrays can
  nest primitives. Object rows require a collection declaration.
- Projection uses committed results. A hidden `omit` removes a whole branch.
  A visited visibility error or included error fails the read. Use
  `includeComputed: false` to skip calculated fields and their errors.
  Input-only output can still lose hidden values, concrete overrides and
  slot-dependent behavior. Store V2 snapshots for sparse identity and order.
- Both import modes replace every supplied collection. Even identical rows
  get fresh keys. Replaced drafts and pending checks retire on success.
  Keep external IDs in your domain model or maintain a separate mapping.
  A plugin can change other inputs. Engine rollback cannot undo external
  side effects. Use the ordinary submission checks after a successful import.
- Use decoded JSON. Reject duplicate keys upstream if relevant. Ordinary
  getters are rejected without invocation. A Proxy can run traps during
  reflection. Import rejects shared references. Export copies and counts each
  occurrence of a shared array separately. Cycles, sparse arrays, ambiguous
  keys and custom prototypes fail. Decimal inputs require text or null. Standard
  fractions retain JavaScript precision. Unsafe integers fail in either
  direction, including on export from an existing flat engine.
- Limits apply to the input and to the emitted tree. Root depth is zero,
  maximum depth is 64 and the tree can contain 1,000,000 nodes including
  the root. Keys and string values share 16,777,216 UTF-16 code units.
  Each property name allows 256 units and each concrete path 4,096.
  Bound transport size separately in bytes. Configured engine limits
  still apply, including aggregate row capacity across untouched lists.

## JSON Schema

- The [closed profile](../packages/json-schema/README.md#keyword-matrix)
  supports typed Draft 2020-12 records. Explicitly close every object.
  An open renderer schema fails with `openObject`. Never discard unknown
  data to make a document pass. Local `$ref` nodes must stand alone.
  Boolean schemas, tuples, nested array items, object uniqueness,
  recursive references and unlisted keywords are rejected.
- Presence, integer constraints, Unicode lengths and primitive uniqueness
  are instance checks. Defaults, `readOnly` and email format are annotations.
  Applications must enforce authorization separately. Standard numbers
  may already have been rounded by a JSON decoder. Use canonical Decimal
  strings and a text editor for exact money. Numeric widgets can convert
  values before the middleware sees them.
- Check complete input and evaluated output. A direct write, restore or
  history step can invalidate the instance. A partial patch is insufficient
  for this check. Visibility cannot suspend a JSON assertion. Keep JSON
  Pointer errors alongside committed Core readiness and editor drafts.
- Compilation and checks stop at one issue. The
  [resource ceilings](../packages/json-schema/README.md#diagnostics-and-limits)
  also apply to valid schemas and data. Shared schema fragments cost their
  full size per occurrence. Instances follow the structured import rules
  above and permit at most 10,000 elements per array. Own descriptor checks
  avoid ordinary getters. Reflection can execute arbitrary Proxy traps.

## Numeric Precision

- Decimal evaluation preserves base-10 literals and stores numeric results as canonical strings.
  Standard evaluation uses JavaScript numbers.
- Default limits are 64 input digits, 36 fractional places, 128 intermediate digits, and
  exponent magnitude 100. `EngineOptions.decimal` can tune these limits within the engine bounds.
- Division and average keep bounded fractions until explicit rounding or a value crosses an
  expression boundary. Unrounded fractions and square roots use the configured division scale
  and rounding mode.
  Addition, subtraction, multiplication, and comparison use exact intermediates within the limits.
  Exact multiplication that exceeds the scale limit reports an overflow.
- Explicit rounding should follow the calculation policy. Decimal errors appear in validation
  readiness and can be read from the affected field slice.

## Blood SDK performance

- The JavaScript package loads WebAssembly on first use. Large schemas can
  prompt an advance reservation of up to 160 MiB of total linear memory.
  The instance can grow further and keeps pages for reuse. Include process
  memory when comparing it with the TypeScript engine.
- A direct numeric column sum can skip a temporary array. It still scans
  the column. Mixed decimal scales and large coefficients can require the
  general evaluator. See the [measured workloads](BLOOD-BENCHMARKS.md).

## Transactions

- Incremental edits evaluate only affected rules. A single field can feed many
  outputs, and several edits can share a deferred aggregate. A dense update
  across thousands of rows still validates every command and evaluates the
  affected expression trees. A tight native JavaScript loop can run faster
  for a full recalculation. Measure both paths with representative data.
- `withPreview()` exposes staged rows and values only during its synchronous
  callback. Return the data you need before starting asynchronous work.
  Retained engine views throw `ErrorCode.NoActiveTransaction`. Retained
  validation views throw `ErrorCode.InvalidCommand`.

- A wildcard aggregate such as `SUM(items[*].price)` scans its input rows each
  time it runs. Group writes in `execute()` or `batch()` to share one evaluation
  at commit. Reading the total in `deriveCommands` or a batch callback after
  each write still incurs a scan per edit. A hidden-field reset can also change
  an input and require another evaluation.
- Use `engine.explain(path)` or the plugin view for staged values. The public
  blackboard shows committed values during a batch.
- Named validators registered in a batch stay installed after rollback.
  A nested rollback waits for the outer batch to finish. On outer rollback,
  Core compares the old and new callbacks on the restored fields. Only
  changed results trigger a validation-only adapter event, followed by
  result and status notifications. The bare engine emits no value change.
  If a registration depends on a successful batch, install it after the batch returns.
- A custom rule function can run fewer times than the number of commands.
  Keep side effects out of calculations. Use `deriveCommands` to inspect each
  command or a subscription to observe committed changes.

## Plugins

- A queued `dispatch()` copies its command and immediately returns an empty
  `ChangeSet`. Validation waits until the command runs. Observe later commits
  through a subscription. A failed queued command is reported to
  `onQueuedDispatchError(command, error)` or the logger, and the queue continues
  in order.
- `afterTransaction` receives a read-only view and is skipped on no-op commits.
- Re-entrant `dispatch()` during `emit()` queues FIFO up to `maxReentrantQueueDepth` (default `64`). Exceeding the queue or calling `batch()`, `execute()`, `preview()`, `withPreview()`, `compile()`, `importState()`, `importStructuredData()`, `removeItemByKey()`, `moveItemByKey()`, `undo()`, or `redo()` during `emit()` throws `REENTRANT_TRANSACTION`.
- `deriveCommands` runs inside the transaction and stops after `maxDerivationPasses` passes (default 10) with `MAX_DERIVATION_PASSES_EXCEEDED`, or after `maxDerivedCommands` cumulative derived commands in a transaction or either preview method (default 256) with `WT_MAX_DERIVED_COMMANDS_EXCEEDED`.
- `HiddenValueBehavior.Reset` cascades fail the transaction or compile with `MAX_HIDDEN_RESET_PASSES_EXCEEDED` if hidden non-null values remain after `maxHiddenResetPasses` (default 10).

## Observing committed changes

- An adapter snapshot contains revision numbers. Read field values through
  the appropriate engine or validation API. During a batch or preview
  the committed snapshot stays fixed while transaction reads can see staged
  values. Never cache staged reads under a committed version.
- The same number can occur on different engines. Rebind subscriptions
  after replacement and read again after subscribing. A bare snapshot
  omits validation and draft updates. For changes to saved input values,
  filter `engine.subscribe` as in [M6](./MIGRATION-0.3.md#m6-observe-committed-changes).
- Schema-only edits can refresh the UI without a value emission. A change
  to order or presence can emit with no changed scalar values. Reading a
  full state snapshot or checking all validation results still visits
  the requested data. Opaque async sources can invalidate all selectors.
- A preview rejects adapter subscription changes with `InvalidCommand`
  and `reason: 'previewMutation'`. Queue a command with `dispatch` when
  reacting to delivery. Synchronous validation writes, imports, batches
  and owner swaps in an adapter callback throw `ReentrantTransaction`.

## Angular Adapter (`@welltaut/angular`)

- Use one Angular runtime format per injector. Loading ESM and CommonJS
  together can produce distinct service and injection-token identities.
  Cross-format Angular dependency injection is unsupported. Core adapter
  helpers can operate on the same engine through both module formats.

- Read row, field-slice and validation signals before opening a batch or
  preview. Inside the frame a signal can reuse a value already read for
  this publication. A first read throws `TransactionAlreadyActive`.
  The preview view exposes staged values. After rollback a normal signal
  read sees the committed data.
- Angular signals can skip writes equal to the current display value. Use the built-in
  numeric editor or `WtFormService.setFieldValue()` to clear a rejected draft by
  re-entering the committed value.
- **Angular 22 Signal Forms:** `@welltaut/angular` is built on `@angular/forms/signals` (`^22.0.0`).
- **Headless Collections:** `<wt-collection>` ships no table markup, pagination, or collection CSS. Consumers supply `<ng-template wtCollectionTemplate ...>` and own table styles.
- **Evaluation `causePaths` Ceilings:** Attribution runs only on failure paths with `CausePathLimit.MaxCausesPerIssue` (`8`), `MaxVisitedNodesPerIssue` (`32`), and `MaxVisitedNodesPerStatus` (`512`). Literal failures, ambiguous expressions (including non-decimal `==` and `!=` type mismatches), unknown provenance, and budget exhaustion omit `causePaths`.
- **Committed-Only Adapter Lookup:** `lookupAdapterField(engine, path)` returns `undefined` during any active transaction, nested batch, or preview projection, and never triggers staged evaluation.
- **Nested Savepoint Boundaries:** Sibling savepoints use lazy first-write undo journals with linear cumulative work in touched deltas. Arbitrary nesting depth, subtree `Reset` commands, and large output projections still incur work proportional to nesting depth, affected pending paths, or output size.
- **Focus Scope:** `requestFocus(path)` is owner-scoped and SSR-safe (returning `'unavailable'` outside a usable client owner, when detached, or when a field is mounted without a registered focusable control). Applications own wizard-step navigation and route changes.
- **Host Dependency Injection:** Projected `<wt-node>`, `<wt-field>`, and `<wt-collection>` elements resolve `WtEngineService` and `WtFormService` from their declaring parent component's injector. Always add `providers: provideWtForm()` to the host component that declares `<wt-form>`.
- **Provider Scoping:** `WtEngineService` is intentionally scoped per form rather than `providedIn: 'root'` so multiple `<wt-form>` instances can coexist on the same page. Providing `provideWtForm()` at multiple nested levels inside the same form will create separate engine instances.

## React Adapter (`@welltaut/react`)

- Inline schema comparisons allow 100,000 open objects or arrays. If a `toJSON`
  hook fails or the path is deeper, React retries with the underlying data up to
  200,000 levels. Each pass allows 100,000 dynamically generated children.
  If both passes fail, the adapter reports invalid metadata to protect live edits.
- Initial plugins run at the first visible layout commit. Use plugin factories when
  restoring an Activity or replacing an engine. Start with a fresh API reference
  after replacement when compiling a schema or registering extensions.
- **Minimal Primitives:** `<WtForm>`, `<WtField>`, and `<WtCollection>` ship headless markup. Import `@welltaut/react/styles.css` for `--wt-*` tokens, or supply custom components via `renderers`.
- **System Color Fallbacks:** Components fall back to CSS system colors (`ButtonBorder`, `Field`, `FieldText`, `GrayText`, `ButtonFace`, `currentColor`) with zero inline color literals.

## Reporting Issues

Report bugs or edge cases at [github.com/aliif-software/welltaut/issues](https://github.com/aliif-software/welltaut/issues).
