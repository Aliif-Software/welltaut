# Upgrading from WellTaut 0.2 to `0.3.0`

Upgrade snapshot readers before enabling a new writer. The new engine always
exports V2, even when no one has moved a row. Keep an untouched V1 backup
if an older client may need to reopen the file.

| Change                                                      | Check your application                   | Action                                                                                                   |
| ----------------------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [M1](#m1-handle-the-move-command)                           | Exhaustive command handlers              | Handle `MoveItem` and keep the key. Enable position bindings only for schemas using them.                |
| [M2](#m2-observe-order-and-container-presence)              | Lists, projections and view mocks        | Observe order and presence even with empty value maps. Choose presentation order for sorted displays.    |
| [M3](#m3-persist-both-wire-versions-safely)                 | Stored files, transports and migrations  | Accept V1 and V2 before writing V2. Preserve sparse paths, explicit presence, order and default policy.  |
| [M4](#m4-audit-patterns)                                    | Static and dynamic `MATCH` rules         | Check the supported syntax and work limits before rollout.                                               |
| [M5](#m5-keep-previews-read-only)                           | Plugins, validation and scenario editors | Move registrations to setup. Read staged validation through the preview view.                            |
| [M6](#m6-observe-committed-changes)                         | External stores and autosave             | Observe committed revisions for editors. Filter emitted input changes for persistence.                   |
| [M7](#m7-migrate-angular-collections-to-headless-templates) | Angular apps using `<wt-collection>`     | Provide `<ng-template wtCollectionTemplate ...>` and move table markup and styles into your application. |

## Upgrading from a release candidate

Update every WellTaut package you use to `0.3.1` and rebuild against one
copy of Core. The [0.3.1 patch](./changelog/0.3.1.md) keeps the `0.3.0` and
[RC.4](./changelog/0.3.0-rc.4.md)
runtime, public imports and V2 snapshot format. If you are upgrading from an
earlier candidate, test a grouped paste over a restored fraction if you use
`numericInput`. In a custom Angular control, pass the new value as both
arguments to `editor.input(value, value)` after a full-field paste or drop.

## Decimal expressions

These changes first shipped in RC.3. For example, set `x` to
`[[99, 99], [-99]]` and run the following rules on a default engine.

| Rule                              | Field precision | Before (0.2.0 and RC.2) | After (RC.3 and RC.4)        |
| --------------------------------- | --------------- | ----------------------- | ---------------------------- |
| `COUNT(x)`                        | Decimal         | `"2"`                   | `"3"`                        |
| `COUNT(x)`                        | Standard        | `2`                     | `2`                          |
| `SUM(x) / COUNT(x)`               | Decimal         | `EVAL_TYPE_MISMATCH`    | `"33"`, the same as `AVG(x)` |
| `DECIMAL("0.1") + DECIMAL("0.2")` | Unspecified     | `EVAL_TYPE_MISMATCH`    | `"0.3"`                      |

Decimal `COUNT` now counts every non-null leaf, including repeated references
to the same values. If you need the number of non-null top-level entries,
set `precision: PrecisionMode.Standard` on the count field. Check callers
that expect a decimal string because Standard returns a number.

The built-in `DECIMAL(text)` now selects exact arithmetic for calculations,
visibility rules and validation rules. An explicit `PrecisionMode.Standard`
prevents the call alone from selecting exact arithmetic. Visibility and
validation still use exact arithmetic when a dependency is Decimal.
For example, a Standard text field can use `price >= DECIMAL("100")` as
its visibility rule when `price` is Decimal.

## Upgrading from beta.2

Public imports, synchronous APIs and V2 snapshots are unchanged. See the
[`0.3.0-rc.3` notes](./changelog/0.3.0-rc.3.md),
[`0.3.0-rc.2` notes](./changelog/0.3.0-rc.2.md), and
[`0.3.0-rc.1` notes](./changelog/0.3.0-rc.1.md) for the pre-stable fixes.

- **History depth validation.** `new EngineHistory(engine, { maxDepth })` now
  rejects `NaN`, negative, non-integer, non-finite, and unsafe integer values
  (`> Number.MAX_SAFE_INTEGER`) with `WT_INVALID_COMMAND`.
- **Snapshot array validation.** V2 snapshot import rejects `Array` subclasses
  in place of plain arrays.
- **Hidden reset cascades.** Chains that fail to converge within
  `maxHiddenResetPasses` (default 10) now throw `MAX_HIDDEN_RESET_PASSES_EXCEEDED`
  instead of stopping with stale hidden values.
- **React form context mocks.** Custom mocks of `WtFormContextValue` must supply
  the focus registration methods (`requestFocus`, `cancelFocusRequest`,
  `registerFocusTarget`, and `registerFieldMount`).

## Upgrading from beta.1

Upgrade all WellTaut packages together. Public imports, synchronous APIs
and V2 snapshots are unchanged. Rebuild your application to pick up the
smaller bundles. If you copy ESM files by hand, replace the complete Core
and Angular `dist` directories so the new chunks travel with their entry points.

## Upgrading from alpha.3

Update the WellTaut packages you use together. The public
imports and snapshot format are unchanged. If you copy ESM files into a
deployment by hand, include the sibling chunks in each package's `dist` directory.

Async validation requested inside a batch can resolve without running if the
field changes, becomes hidden or belongs to a removed row. Request the check
after the last edit when the result should apply to the committed value.
React and Angular cancel focus from the previous compilation. A request made
during a callback for the new compilation can still focus a later mount.

## Upgrading from alpha.2

Update the WellTaut packages you use together. The JSON Schema compiler now
uses the same Core caret range as the adapters. If you use the compiler,
check that it and your application resolve the same copy of Core.

- **History transforms.** After recompiling, set `schemaVersion` on every
  transformed undo and redo checkpoint to match the new schema. If
  `history.migrate()` raises `HISTORY_SCHEMA_VERSION_MISMATCH`, the new schema
  stays active. Retry with a corrected policy before the next recorded edit.
  That edit starts a fresh history.
- **Persistence.** During a batch or preview, `exportState()` returns the last
  committed values, rows, order and container presence together. Use the
  preview view for staged reads. The snapshot format is still V2.
- **Advanced engine wrappers.** If a wrapper hides Core's history hooks,
  forward the optional `IWtEngine.getCompileRevision()` so detached history
  detects recompiles even when the schema version stays the same. Alternatively,
  pass the recompile callback to `history.migrate()`. Applications using
  `WtEngine` directly need no additional setup. See
  [advanced wrapper guidance](../API.md#advanced-engine-wrappers-and-detached-history).

## M1. Handle the move command

Add `CommandType.MoveItem` to exhaustive switches, serializers and plugin
handlers. Replay the same command. Removing a row and appending a replacement
would lose its key, concrete paths, child rows and draft ownership.

```ts
import { CommandType, type MoveItemCommand, type WtEngine } from '@welltaut/core';

function moveFirst(engine: WtEngine, rowKey: string) {
  const command: MoveItemCommand = {
    type: CommandType.MoveItem,
    path: 'items',
    rowKey,
    toPosition: 0,
  };
  return engine.dispatch(command);
}
```

`toPosition` is the final zero-based rank in the current concrete list.
A stale key, a destination outside the list or an unknown collection throws
`InvalidCommand`. Refresh the view when drag intent has gone stale. Calling
`moveItemByKey` inside a subscriber throws `ReentrantTransaction`. Use
`dispatch` for a queued edit. A valid same-rank command reaches plugins but
produces no order event by itself.

### Opt in to position rules

Use `{ positionBindings: true }` for both `compile` and `lintSchema` and pass
the same option to an adapter that owns compilation. `$position` reads the
current row's rank. `$parent.position` and `$parent2.position` read the first
and second enclosing rows. These are Standard integers. Existing `$index`,
`$item.index` and ancestor indices keep their numeric slot meanings.

With the option off, a child reading `$parent.position` can still read a field
named `position`. With it on, a shadowed field produces `positionCollision`.
Rename the field and migrate its data before opting in, or leave bindings off.
Missing levels, `$item.position`, `$parent0`, `$parent1` and padded levels
produce `positionScope`. Late-bound dependencies do not relax these checks.

## M2. Observe order and container presence

Use `getPresentationRows` to display rows. Take `row.index` from that
snapshot when reading a field and `row.key` when moving it. For slots
`0, 3, 8` in display order `8, 0, 3`, the first visible price has path
`items[8].price`. The first numeric wildcard price is still `items[0].price`.

```ts
function observeLists(
  engine: WtEngine,
  invalidateList: (path: string) => void,
  invalidateContainer: (path: string) => void,
) {
  return engine.subscribe((change) => {
    for (const path of change.orderChangedPaths ?? []) {
      // A removed parent's old child path may no longer be a collection.
      invalidateList(path);
    }
    for (const path of change.presenceChangedPaths ?? []) {
      invalidateContainer(path);
    }
  });
}
```

Both lists are optional, frozen and unique in first-touch order. An absent
group becoming `{}` is a commit, even with empty value maps and no schema
revision. It enters history. Inverse flips in one batch cancel. Replacing
a row at the same slot can keep its container bits and change its key.
Read both lists and avoid skipping commits based on `changes` alone.

An order-only commit can have empty `changes` and the same schema revision.
It can still change validation. Use the engine subscription for lists and
the validation subscription for status. Reads of unchanged lists share a
frozen snapshot. Preview views expose the staged order and expire when the
projection returns. Give hand-built `PreviewView` mocks a real
`getPresentationRows` implementation. On structural `IWtEngine` substitutes,
check for both new methods before offering moves.

React's `useWtCollection(engine, 'items', 'presentation')` and Angular's
`service.collectionRowKeys('items', 'presentation')` follow display order.
Omit the last argument to retain numeric order. Track by key. Pass a key
and a zero-based display position to `engine.moveItemByKey` or
`service.moveItemByKey`. Keep the concrete index in field paths and
`removeAt(index)`. Position-sensitive validation follows the same path
after a move.

## Domain documents

Keep your V2 save and restore path. Use [structured data](../API.md#structured-domain-data)
when a form or service needs nested inputs in display order. Both package names
expose the functions on a concrete `WtEngine`. Existing `IWtEngine` implementors
need no new methods.

```ts
const document = toStructuredData(source, { includeComputed: false });
importStructuredData(target, document, { mode: 'replace' });
importStructuredData(target, { quote: { note: null } }, { mode: 'patch' });
```

Compile equivalent declarations on both engines first. The example assumes
a declared `quote.note`. Send Decimal values as strings or null. Remove
unknown and calculated keys at the producer. A replacement deletes omitted
inputs. A patch keeps them. Defaults are opt-in. Both modes retire every
supplied list and recreate its rows from the template, starting at slot
zero. Use keyed edits for existing rows with drafts or in-flight validation.

A dense offset cannot identify a sparse row. Keep external IDs in a declared
input or map them to the new keys after a successful import. A document
omits engine keys, diagnostics and hidden `omit` branches. Visibility and
index-dependent rules can change after import. Use V2 to preserve the
original engine identities. The remapping rule below applies to snapshots.

## M3. Persist both wire versions safely

| Reader | V1 file                    | V2 file                                                |
| ------ | -------------------------- | ------------------------------------------------------ |
| 0.2    | Existing behavior          | Rejects with `UnsupportedStateVersion` before mutation |
| 0.3    | Numeric order, defaults on | Saved order and presence, defaults off                 |

Both formats accept an explicit `applyDefaults` option. Keep application
`schemaVersion` separate from the file's `version`. Older files can omit
`rowKeys` to permit inference. An explicit empty map preserves unkeyed
ad hoc declarations. Compile the same runtime declarations and precision
options before restoring. Calculated fields and diagnostics are recomputed.

```ts
import type { EngineStateV1, EngineStateV2, ExportedEngineState } from '@welltaut/core';

interface LegacyBackup extends EngineStateV1 {
  savedAt: number;
}
type SavedFile = ExportedEngineState & { savedAt: number };

function saveAfterRestore(engine: WtEngine, file: ExportedEngineState): EngineStateV2 {
  engine.importState(file);
  return engine.exportState();
}
```

`ExportedEngineState` is now a discriminated union. Narrow on `version` to
read V2 properties. A TypeScript interface can extend one version. Use an
intersection to attach metadata to either version.

For each concrete list, including an empty one, `rowKeys` is sorted by slot
and `order` contains each local key once. `presentContainers` is the sorted
set of present object and collection paths. It omits the implicit root and
row objects. A missing group, an empty group and a child set to `null` are
distinct. A full V2 file for a reordered empty item template can look like this.

```json
{
  "version": 2,
  "values": {},
  "errors": {},
  "rowKeys": {
    "items": [
      { "key": "A", "index": 0 },
      { "key": "C", "index": 8 }
    ]
  },
  "order": { "items": ["C", "A"] },
  "presentContainers": ["items"]
}
```

Use `renamePath` to rename collection paths, including their order and
presence paths. Choose a valid, unused destination. In V2 a value cannot
replace a collection or an error at that path during migration. A path rename
preserves row keys. If an offline sync step
must replace an actual key, update the permutation too. Apply the same
transform to retained history. A separate domain ID map leaves Core keys
stable across server assignments.

```ts
function replaceKey(file: ExportedEngineState, oldKey: string, newKey: string): ExportedEngineState {
  const rows = file.rowKeys?.materials;
  if (!rows?.some((row) => row.key === oldKey)) return file;
  if (!newKey.trim() || rows.some((row) => row.key === newKey)) throw new Error('Invalid key');
  const materials = rows.map((row) => (row.key === oldKey ? { ...row, key: newKey } : row));
  const rowKeys = { ...file.rowKeys, materials };
  if (file.version === 1) return { ...file, rowKeys };
  const keys = file.order.materials;
  if (!keys) throw new Error('Missing materials order');
  const order = { ...file.order, materials: keys.map((key) => (key === oldKey ? newKey : key)) };
  return { ...file, rowKeys, order };
}
```

An inconsistent permutation fails with reason `stateOrder`. Impossible
container membership fails with `statePresence`. Preserve the original file
on failure. Changing the version number alone cannot make a V2 file safe
for a V1 reader. V1 has no representation for a distinct display order or
explicit empty groups.

See [Ordering a collection](../API.md#ordering-a-collection) and
[the presence rules](../DESIGN.md#state-v2-and-container-presence).

## M4. Audit patterns

Run `lintSchema` with the same function registry as the engine. Check
stored and generated patterns with `checkPattern`. Audit calculation,
visibility and validation expressions, including templates with no rows,
patches and schemas saved for replay. Test real subjects as well. A
source can compile and still exceed the runtime budget.

| Existing pattern or use                          | 0.3 behavior                                                                             | Migration                                                                                                            |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `^[A-Z][A-Z0-9]*-[A-Z0-9]+$`                     | Continues to accept `HW-01`.                                                             | Keep both anchors for a complete SKU.                                                                                |
| `^-?(0\|[1-9][0-9]*)(\.[0-9]+)?$`                | Continues to accept `10.50` and reject `01`.                                             | Preserve the escaped decimal point.                                                                                  |
| `^.$` on a surrogate pair                        | Still false. A lone surrogate can match.                                                 | Count UTF-16 units.                                                                                                  |
| `a*a+`, `(a\|aa)+b`                              | Former overlap rejections now have bounded boolean results.                              | Review code that expected an error.                                                                                  |
| `a(?=b)`, `(?<=a)b`                              | Lookaround is unsupported.                                                               | For these two boolean searches use `ab`. Review other assertions individually.                                       |
| `(?<part>a)`, `a+?`                              | Named groups and lazy repetition are unsupported.                                        | Use `(a)` and `a+` for these boolean cases.                                                                          |
| `[]`, `[^]`, `\0`, stray `{`                     | Empty classes and stray braces are syntax errors. The zero escape is unsupported.        | Use `[\s\S]` for any unit, `\x00` for NUL and `\{` for a literal brace.                                              |
| `MATCH(text, '[')`                               | Invalid string literals fail even in dead branches.                                      | Handle `COMPILE_INVALID_SYNTAX` on compile, patch and schema restore. Inspect `details.reason` and `details.offset`. |
| `MATCH(text, source)` with `source` equal to `[` | The dynamic call reports `EVAL_INVALID_ARGUMENT` and `patternProblem` equal to `syntax`. | Keep failures distinct from a successful false result.                                                               |
| Subject longer than 16,384 units                 | Even an empty pattern fails with `input`.                                                | Validate size before evaluation. Truncation can change a match.                                                      |

```ts
import { checkPattern, testPattern } from '@welltaut/core';

function checkCode(text: string, source: string) {
  const check = checkPattern(source);
  if (!check.ok) return { problem: check.reason, offset: check.offset };
  const result = testPattern(text, source);
  if (!result.ok) return { problem: result.error.patternProblem ?? result.error.code };
  return { matched: result.value };
}
```

Add `PATTERN_INVALID` and `PATTERN_LIMIT` to exhaustive lint handlers.
Keep `patternProblem` when copying errors or persisting V2 state. Update
subscribers that compare diagnostics. A failing visibility expression
hides its field. A failing validation expression reports an error even
if its ordinary failed predicate would be a warning.

Review the [full syntax and resource table](../API.md#bounded-patterns).
Source length stays at 200 UTF-16 units and finite counts at 100. Check
group depth 16, expansion 1,024, instructions 512, merged class intervals
256 and encoded program size 32 KiB. Each invocation allows 1,048,576
work units and 128 KiB of transient typed arrays. Each engine owns up to
128 cache entries in 512 KiB. Limit total rule evaluations, collection
rows and request volume independently.

## M5. Keep previews read-only

In 0.2 a plugin could call `registerValidator` during `deriveCommands`.
The registration took effect after the preview ended, even if a later
derivation threw. Move registration to setup or a real transaction.
Preview plugins can still return commands to change the scenario.

```ts
import { CommandType, type WtValidation } from '@welltaut/core';

function installChecks(validation: WtValidation) {
  validation.registerValidator('positive', (value) => typeof value === 'number' && value > 0);
}

function propose(validation: WtValidation, rowKey: string, qty: number) {
  const path = validation.engine.resolveCollectionPath('items', rowKey, 'qty');
  return validation.withPreview([{ type: CommandType.SetValue, path, payload: qty }], (view) =>
    view.getValidationStatus({
      scopes: [{ kind: 'row', path: 'items', rowKey }],
    }),
  );
}
```

All preview entry points reject attempts to change validators, drafts,
subscriptions, async checks, history or owner lifetime before they take
effect. The error has `code: ErrorCode.InvalidCommand` and
`details.reason: 'previewMutation'`. A real batch keeps the earlier
registration behavior.

Inside a validation preview, read values and status through the supplied
view. A typed query on the owner throws `TransactionAlreadyActive` during
any batch or preview. Keep the callback synchronous and return the status
or other detached data. A retained validation view throws `InvalidCommand`.

Use expressions for checks that depend on other fields. A custom
validator should depend only on the supplied value and path. Reading
`context.engine`, throwing or returning a promise produces an error with
code `WT_PREVIEW_VALIDATOR`, even for a warning rule. A visible async
registration can leave a valid proposal unready. Check `unverifiedPaths`,
commit the accepted edits, run the remote checks, then read the committed
query before submitting. See [staged validation](../API.md#staged-validation).

## M6. Observe committed changes

In 0.2 React could miss a schema-only patch on a bare engine. Now
`getEngineSnapshot` starts at zero before compilation and advances once
for each committed change to state or schema, even without listeners.
`subscribeEngine` observes both. A patch that turns an input into a
calculation with the same value refreshes the editor. It emits no Core
value event. Draft and validation changes alone leave this number intact.

For autosave of scalar edits, replace `subscribeEngine(engine, saveInputs)`
with a filtered Core subscription. If your persistence format also stores
order, presence or errors, include those changes in your filter.

```ts
import type { WtEngine } from '@welltaut/core';

function watchValues(engine: WtEngine, saveInputs: () => void) {
  return engine.subscribe((change) => {
    if (Object.keys(change.changes).length || change.deletedPaths.length) saveInputs();
  });
}
```

For an editor, keep using `useEngineVersion` or `subscribeEngine`. For
a custom integration that needs validation and drafts too, bind both
owners. Read again after subscribing to close the gap during setup.

```ts
import type { WtValidation } from '@welltaut/core';
import { getAdapterSnapshot, subscribeAdapter, type AdapterSnapshot } from '@welltaut/core/adapter';

function watchEditor(validation: WtValidation, refresh: (next: AdapterSnapshot) => void) {
  const engine = validation.engine;
  let last = getAdapterSnapshot(engine, validation);
  refresh(last);
  const update = (next: AdapterSnapshot) => {
    if (next === last) return;
    last = next;
    refresh(next);
  };
  const stop = subscribeAdapter(engine, (event) => update(event.snapshot), validation);
  update(getAdapterSnapshot(engine, validation));
  return stop;
}
```

A snapshot is a frozen invalidation token. Compare identity within one
engine and validation pair. Rebind when either owner changes, including
when both versions happen to match. Call the returned cleanup on teardown.
Rereading after a gap gives the current counters. It cannot replay missed
change sets. The existing adapter helpers remain available.

In Angular, read row, field-slice and validation signals before entering a
batch or preview. A first read inside a frame throws `TransactionAlreadyActive`.
Use the preview view to inspect a proposal. The direct adapter snapshot
remains available during the frame.

See
[committed adapter snapshots](../API.md#committed-adapter-snapshots)
for silent operations, callback order and preview restrictions.

## M7. Migrate Angular collections to headless templates

Starting with `0.3.0-alpha.2`, Angular `<wt-collection>` ships without table markup,
pagination controls, or `.wt-collection-*` styles in `@welltaut/angular/styles.css`.
It projects a typed `<ng-template wtCollectionTemplate>` context instead,
matching React's headless `<WtCollection>` responsibility.

Before (`0.3.0-alpha.1`)

```html
<wt-collection collectionPath="items" [field]="itemsField">
  <h2 slot="title">Line Items</h2>
</wt-collection>
```

After (`0.3.0-alpha.2` and later)

```html
<wt-collection collectionPath="items" order="presentation">
  <ng-template
    wtCollectionTemplate
    let-rows
    let-count="count"
    let-disabled="disabled"
    let-resolveFieldPath="resolveFieldPath"
    let-append="append"
    let-removeByKey="removeByKey"
    let-moveByKey="moveByKey"
    let-clear="clear"
  >
    <button type="button" [disabled]="disabled" (click)="append()">Add</button>
    @for (row of rows; track row.key; let pos = $index) {
    <div>
      <wt-field [fieldName]="resolveFieldPath(row.key, 'description')" [hideLabel]="true" />
      <button type="button" [disabled]="disabled || pos === 0" (click)="moveByKey(row.key, pos - 1)">Up</button>
      <button type="button" [disabled]="disabled" (click)="removeByKey(row.key)">Remove</button>
    </div>
    }
  </ng-template>
</wt-collection>
```

Key differences:

- Remove `[field]` and `[form]` bindings on `<wt-collection>`. Only `[collectionPath]` and optional `[order]` (`'presentation'` by default, or `'numeric'`) are accepted.
- Import `WtCollectionTemplateDirective` alongside `WtCollectionComponent` from `@welltaut/angular/runtime`.
- Remove any application overrides of package-private `.wt-collection-*` CSS selectors. Own table, pagination, and alignment styles in your application.
- `moveByKey(rowKey, targetPosition)` takes a zero-based presentation position, never a concrete sparse index.

### Evaluation `causePaths`, committed-only lookup, and validation-to-focus

`ValidationIssue` evaluation entries may now include `readonly causePaths?: readonly string[]`, containing proven editable dependency paths sorted in UTF-16 code-unit order. When focusing an issue with `useWtFormContext().requestFocus()` (React), `WtFormService.requestFocus()` (Angular), or headless `WtFocusController`, try `causePaths` in order before falling back to `issue.path`, and stop on the first `'focused'` or `'pending'` result.

Custom field wrappers that do not register a focus target should still report mount state via `registerFieldMount(path)` so mounted fields without an actionable control return `'unavailable'` rather than `'pending'`. Headless focus integrations use committed-only `lookupAdapterField(engine, path)` from `@welltaut/core/adapter`, which returns `undefined` while uncompiled, destroyed, or inside any active transaction or preview.
