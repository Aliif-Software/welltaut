# @welltaut/angular

WellTaut is a deterministic calculation and rules engine for forms, quotes, pricing tools, and APIs. Define formulas, validation, and visibility once, and the engine tracks dependencies, recalculates only affected fields, preserves exact decimal arithmetic, and supports previews, undo/redo, and atomic rollback without `eval`.

`@welltaut/angular` connects `@welltaut/core` to Angular 22 Signal Forms (`@angular/forms/signals`) with SSR-safe form-scoped DI, a recursive schema renderer, and an extensible field registry. Core owns all calculations, visibility, and validation rules; components render Core state directly.

[API Reference](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/API.md) | [Known Limitations](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/docs/LIMITATIONS.md) | [Invoice Demo](https://github.com/Aliif-Software/welltaut/tree/v0.3.1/apps/angular/invoice-demo)

## Installation

```bash
pnpm add @welltaut/angular @welltaut/core
# peerDependencies: @angular/core @angular/common @angular/forms (^22.0.0), rxjs (^7.8.0)
```

Upgrading from 0.2? See the [0.3 migration guide](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/docs/MIGRATION-0.3.md). Upgrading from 0.1? See the [0.2.0 migration guide](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/docs/changelog/0.2.0.md#upgrading-from-01).

## Entrypoints

| Import                               | Description                                                                                                                                                                                                                                                                                            |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@welltaut/angular`                  | `SchemaTransform` and `NgWtSchema` types (zero `@angular/*` runtime imports)                                                                                                                                                                                                                           |
| `@welltaut/angular/schema-transform` | Standalone `SchemaTransform` and authoring schema types entrypoint (zero `@angular/*` runtime imports)                                                                                                                                                                                                 |
| `@welltaut/angular/runtime`          | Partial Ivy AOT Signal Form services, DI providers (`provideWtForm`, `provideWtEngine`, `provideWtEngineOptions`, `provideWtHistory`, `provideWtFunctions`, `provideWtValidators`, `provideWtPlugins`, `provideWtTextResolver`, `provideWtFieldRenderers`), components, typed controls, and directives |
| `@welltaut/angular/styles.css`       | Optional global styles with a TypeScript declaration for side-effect imports                                                                                                                                                                                                                           |

## Automatic and Custom Layout Rendering

Provide `provideWtForm()` on the host component that declares `<wt-form>`:

- **Automatic full-tree rendering:** `<wt-form [schema]="schema" />` renders every root field, nested `object` group, headless `collection` list via `<wt-collection>`, and `computed` field via `<wt-node>`.
- **Committed row descriptors:** `WtEngineService.collectionRows(path, order?)` returns a committed signal of frozen row descriptors (`{ key, index, position, path }`), defaulting to `'numeric'` order.
- **Custom layout projection:** project `<wt-node path="..." />`, `<wt-field fieldName="..." />`, or headless `<wt-collection collectionPath="...">` with `<ng-template wtCollectionTemplate ...>` inside `<wt-form [schema]="schema">...</wt-form>`. The `[field]` input on `<wt-node>` and `<wt-field>` is optional and resolves from the schema automatically when omitted.
- **Per-form DI scoping:** `WtEngineService`, `WtFormService`, and `WtHistoryService` are form-scoped rather than root singletons, so multiple `<wt-form>` components render independently on the same page.

```typescript
import { Component } from '@angular/core';
import { WtFormComponent, WtNodeComponent, provideWtForm } from '@welltaut/angular/runtime';

@Component({
  standalone: true,
  imports: [WtFormComponent, WtNodeComponent],
  providers: provideWtForm(),
  template: `
    <wt-form [schema]="schema">
      <div class="grid grid-cols-2 gap-4">
        <wt-node path="price" />
        <wt-node path="total" />
      </div>
    </wt-form>
  `,
})
export class PricePageComponent {
  schema = {
    version: '1.0',
    fields: {
      price: { type: 'number' as const, value: 100, ui: { label: 'Price' } },
      total: { type: 'computed' as const, rule: 'price * 2', ui: { label: 'Total' } },
    },
  };
}
```

## Engine Selectors and Collection Helpers

Use `WtEngineService.withPreview(commands, project)` to read projected values
and rows without updating signals or emitting changes. Return data from the
synchronous callback. The view expires when the callback finishes.

`WtEngineService.batch(callback)` is strictly synchronous and returns `void`.
Await external work before calling it. Use the dispatcher only inside its own
callback. A failed dispatch rolls back that batch and rethrows the original
error even if the callback catches it. Returning a promise also rolls back
the batch. Each `changes$` emission is a deeply frozen `ChangeSet`, including
nested values, paths and diagnostics.

A dispatch during commit notifications is queued. Use
`provideWtEngineOptions({ onQueuedDispatchError })` or set the callback in
`compile(schema, { engineOptions })` to receive the failed command and error.
Later commands still run in order. `WtEngineService.dispatch()` returns `void`.
Observe subsequent commits through `changes$`.

`WtEngineService` exposes reactive signal selectors and collection helpers so components do not read blackboard nodes or parse paths manually:

```typescript
readonly subtotal = this.engineService.selectNumber('subtotal');
readonly customer = this.engineService.selectString('customerName');
readonly taxable = this.engineService.selectBoolean('isTaxable');
readonly discount = this.engineService.selectValue('discountAmount');
readonly amountSlice = this.engineService.selectFieldSlice('amount');
readonly items = computed(() => this.engineService.collectionIndices('items'));
readonly rowKeys = this.engineService.collectionRowKeys('items');

this.engineService.clearCollection('items');
```

- `selectValue(path)`, `selectNumber(path, fallback?)`, `selectString(path, fallback?)`, and `selectBoolean(path, fallback?)`: reactive selectors accepting a path string, a `Signal<string>`, or a lazy getter `() => string`.
- `selectFieldSlice(path)`: returns a cached `FieldSlice` with `Object.is` equality so unrelated field edits or async validations trigger zero downstream recomputations.
- `createWtNumericEditor(engineService, path, options)` is available from
  `@welltaut/angular/runtime`. Bind `editor.text()` and call `editor.blur()` on blur.
  Pass `editor.input(value, event.data)` for ordinary input. After a full-field
  paste or drop, pass the new value as both arguments with `editor.input(value, value)`. Custom controls can supply localization and an issue code.
  `editor.draft()` reads the rejected text and issue from the field slice.
- Decimal text and textarea fields use the numeric editor. An empty edit commits `null`.
  Incomplete edits block submission. Use `WtFormService.setFieldValue()` to replace a
  rejected draft with a value that matches the current display.
- Collection actions honor the form's readonly and disabled settings. Status listeners
  see the synchronized model and engine value after a committed edit.
- `getUiSchema()` and `resolveUiField(path)`: expose resolved `AuthoringSchema` UI metadata directly on `WtEngineService`.
- `getValidationResults()` and `getValidationSummary()`: surface merged synchronous and resolved asynchronous validation results (or await pending async checks before submit).
- `onStateChange(fn)` and `onCompile(fn)`: subscribe to lightweight imperative notifications and return an unsubscribe function.
- `collectionRowKeys(collectionPath, order?)` returns a signal of stable keys.
  It defaults to `'numeric'`. Unrelated field edits preserve the key array.
- `moveItemByKey(collectionPath, rowKey, toPosition)` moves a row to a
  zero-based display position and retains its concrete index.
- `rowKeyAt(collectionPath, index)` and `fieldPathForRowKey(collectionPath, rowKey, prop)`: resolve concrete engine indices to stable keys and sparse-index-safe field paths (returning `''` for deleted rows).
- Declare `price` once in the collection item schema and bind the current row with
  `fieldPathForRowKey('items', rowKey, 'price')`. Use `SUM(items[*].price)` in a rule.
  Core checks template expressions when the form compiles, even with no rows.
- `removeByKey(collectionPath, rowKey)` and `clearCollection(collectionPath)`: remove rows without tracking raw numeric indices; core preserves exact row keys across rollback, undo, redo, and `importState()`.

## Domain Extensions, SSR, and Reactive i18n

Register custom functions, validators, plugins, history, and an optional initial `WtSchema` or `AuthoringSchema` through composable DI providers so extensions apply before `compile()` freezes the function registry:

```typescript
@Component({
  providers: [
    ...provideWtEngine(domainSchema, { schemaVersion: '1.2.0' }),
    provideWtHistory(),
    provideWtFunctions(domainFunctions),
    provideWtValidators(domainValidators),
    provideWtPlugins(domainPlugins),
    provideWtTextResolver(AppI18nService),
  ],
})
```

- **Composable extensions:** `provideWtEngineOptions()`, `provideWtFunctions()`, `provideWtValidators()`, and `provideWtPlugins()` register `EngineOptions` and extensions (including `pure?: boolean` function metadata) prior to compilation.
- **Per-call `EngineOptions`:** `provideWtEngine(schema, { engineOptions })` and `WtEngineService.compile(schema, { engineOptions })` also accept per-call `EngineOptions`.
- **Plugin factories (`WtPluginInput`):** `WT_PLUGINS`, `provideWtPlugins()`, and `WtEngineService.registerPlugin()` accept `WtPlugin | (() => WtPlugin)`. Use plugin factories (`() => WtPlugin`) when replacing `engineOptions` on a live service so replacement engines compile losslessly with fresh plugin instances; raw `WtPlugin` instances (including raw plugins destroyed after a failed initial compile) and reused custom `blackboard` / `registry` instances throw `WtProtocolError` (`ErrorCode.InvalidCommand`).
- **Angular 22 AOT and SSR safety:** `@welltaut/angular/runtime` ships partial Ivy compiled metadata for AOT builds, and all provider helpers use `useFactory` so they run cleanly in Angular SSR, Vitest, and non-DOM Node environments without the Angular Linker (verified in `tests/ssr.spec.ts`).
- **History:** `provideWtHistory()` (or `provideWtForm()`) registers form-scoped `WtHistoryService`, wrapping `EngineHistory` with `canUndo`, `canRedo`, `depth`, `undo()`, `redo()`, `clear()`, and `migrate()`.
- **Reactive i18n:** `provideWtTextResolver()` binds `WT_TEXT_RESOLVER` to a plain object (`useValue`) or an injectable signal-backed service (`useExisting`) so built-in `<wt-field-shell>`, `<wt-field>`, `<wt-select-control>`, `<wt-radio-control>`, and `<wt-checkbox-control>` components resolve labels, hints, validation messages, and option labels reactively when locale signals change.
- **Visibility and validation rules:** every visibility rule requires an explicit `onHide` policy (`omit`, `preserve`, or `reset`). Hidden paths are skipped by validation in both Core and the Signal Forms adapter. Use `requiredTrue` for consent checkboxes because `required` accepts `false`.

You can register a function such as `SUM` before passing a custom registry to
`compile(schema, { engineOptions: { registry } })`. A definition already in that
registry takes precedence. With the default registry, `compile()` rejects built-in
names with `ErrorCode.DuplicateFunction`. A second `registerFunction()` for the same
pending name fails immediately.

You can call `WtEngineService.registerValidator(name, validate)` after compilation. A changed
result updates `validations()`, `validations$`, `WtFormService.valid()` and rendered fields
immediately. The current values, history and row keys stay intact. An equivalent result causes
no extra validation emission. After destruction, registering a function, validator or plugin
throws `WtProtocolError` with `ErrorCode.InvalidCommand`.

A `PATCH_METADATA` edit updates the editable controls, required indicators and validation rules
even when the field value stays the same. Undo and redo restore those settings. Importing with
`applyDefaults: false` keeps missing inputs absent. Core writes V2
snapshots and defaults to this behavior. V1 still applies defaults.

Use `service.collectionRowKeys('items', 'presentation')` to display a
sortable list. Track each row by key. A call to
`service.moveItemByKey('items', key, 0)` moves it to the front. Keep
using `fieldPathForRowKey` for the concrete path. Pass `positionBindings: true`
in the compile options for rules that read ranks.

The service observes committed snapshots from `@welltaut/core/adapter`.
It updates field, status and row signals before synchronous RxJS callbacks.
A successful compile or owner replacement refreshes selectors even when
revision numbers coincide. A schema-only patch can update controls while
`changes$` stays silent. An order change can emit with no edited values.
Read row, field-slice and validation signals in committed state. Inside
a batch or preview they can reuse a value already read for this publication.
A first read throws `TransactionAlreadyActive`. Inspect staged data through
the preview view.

Use a single Angular module format per injector. Mixing ESM and CommonJS
can create distinct service and token identities.

`WtHistoryService.migrate(policy, recompile?)` keeps undo and redo during a synchronous
schema upgrade. For example, call `history.migrate(policy, () => service.compile(nextSchema))`.
The history follows a replacement engine when the compile options include `engineOptions`.
A plain compile clears history. A failed compile leaves the previous history active.
If the transform fails after compilation, retry with `history.migrate(correctedPolicy)` before
the first new edit. That edit starts fresh history and can be undone.

Checkboxes display the required indicator for `requiredTrue`. The `required` rule accepts
`false`. A validator replacement updates `validations()` and `validations$` before status
listeners run.

## Custom Field Renderers

- `WtFieldRegistryService` comes pre-seeded with typed Signal Form controls (`text`, `email`, `date`, `number`, `textarea`, `select`, `checkbox`, `radio`, `computed`).
- Override any built-in type or register custom control components extending `WtControlBase` via `provideWtFieldRenderers()`:

```typescript
@Component({
  providers: [
    ...provideWtForm(),
    ...provideWtFieldRenderers({
      currency: CustomCurrencyFieldComponent,
    }),
  ],
  // ...
})
```

## Components and Directives

- `wt-form`: Signal Form host (`FormRoot`); auto-renders the schema tree by default, compiles in `ngOnInit` / `ngOnChanges`, gates `submitted` on `ValidationSummary.ready`, and emits `formReady`, `valueChange`, `statusChange`, `submitted`, and `invalidSubmit`.
- `wt-node`: recursive schema node renderer dispatching by depth `level`, `type` (`object`, `collection`, leaf field), and engine `visibility` rule.
- `wt-field`: resolves the field control from `WtFieldRegistryService` and wraps it in `<wt-field-shell>`.
- `wt-field-shell`: shared field presentation wrapper handling labels, required indicators, hints, and validation error alerts.
- `wt-collection`: headless collection orchestrator projecting a typed `<ng-template wtCollectionTemplate>` context (`rows`, `count`, `order`, `disabled`, `resolveFieldPath`, `append`, `removeByKey`, `moveByKey`, `clear`). Defaults to `order="presentation"`. Ships no table markup or pagination styles.
- `[wtFocusTarget]`: registers a custom control's primary focusable element with the enclosing `WtFormService`.
- `[wtVisibility]`: declarative host-binding visibility directive for arbitrary DOM elements.

### Headless collection table example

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
    <button type="button" [disabled]="disabled" (click)="append()">Add row</button>
    <button type="button" [disabled]="disabled || count === 0" (click)="clear()">Clear</button>
    <table>
      <tbody>
        @for (row of rows; track row.key; let pos = $index) {
        <tr>
          <td>{{ row.position + 1 }}</td>
          <td><wt-field [fieldName]="resolveFieldPath(row.key, 'description')" [hideLabel]="true" /></td>
          <td><wt-field [fieldName]="resolveFieldPath(row.key, 'unitPrice')" [hideLabel]="true" /></td>
          <td>
            <button type="button" [disabled]="disabled || pos === 0" (click)="moveByKey(row.key, pos - 1)">Up</button>
            <button type="button" [disabled]="disabled || pos === count - 1" (click)="moveByKey(row.key, pos + 1)">
              Down
            </button>
            <button type="button" [disabled]="disabled" (click)="removeByKey(row.key)">Remove</button>
          </td>
        </tr>
        }
      </tbody>
    </table>
  </ng-template>
</wt-collection>
```

Each row descriptor exposes `key`, concrete sparse `index`, zero-based presentation `position`, and canonical `path`. `moveByKey(rowKey, targetPosition)` always takes a zero-based presentation position, never a concrete sparse index, and delegates range and invalid-key errors directly to Core.

### Validation-to-focus

`WtFormService` stamps `data-wt-path` on rendered field shells and built-in controls and exposes owner-scoped `requestFocus(path)` (returning `'focused' | 'pending' | 'unavailable'`), `cancelFocusRequest()`, `registerFocusTarget(path, element)`, and `registerFieldMount(path)`. Mounted fields without a registered focus target return `'unavailable'`. Custom controls attach `[wtFocusTarget]="fieldName()"` to register their primary focusable element. `WtFocusController` is also exported from `@welltaut/angular/runtime` for headless owners.

## Styling

- Styles are exported as an optional stylesheet (`@welltaut/angular/styles.css`) backed by `--wt-*` CSS custom properties with standard system-color fallbacks.
- Import it once in your global stylesheet when using the built-in component layouts:

```css
@import '@welltaut/angular/styles.css';
```

## Calculation Readiness

Use `engineService.selectValidationStatus(paths?)` for reactive readiness and `getValidationStatus(paths?)` for an immediate snapshot. Field slices expose `evaluationError` for calculation and visibility failures. Decimal inputs are text-backed. Write strings or `null` and use `WtTextResolver.numericInput` to normalize locale-specific input.

When a visibility rule fails, `formService.hasError(path)` returns `true` and
`formService.getErrors(path)` reports `wtEval`. This applies to computed fields and editable
inputs, even before the user touches an input. For editable inputs, the error includes the
input's `fieldTree`. Computed fields have no field tree, so guard `error.fieldTree`
before using it. A rule that evaluates successfully to `false` hides the field without
reporting an error.

## License

MIT
