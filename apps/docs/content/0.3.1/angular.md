# Angular adapter

Signal Forms services, history, form host, nodes, collections, and custom renderers.

## Install

Install the engine and the Angular adapter from the same release.

```sh
# pnpm
pnpm add @welltaut/core @welltaut/angular

# npm
npm install @welltaut/core @welltaut/angular

# yarn
yarn add @welltaut/core @welltaut/angular
```

## Provide the form

provideWtForm() registers a form-scoped WtEngineService, WtFormService, and WtHistoryService. Put it in the providers of the component that declares <wt-form> so each form gets its own isolated engine and undo history. For headless or custom design-system UIs, provideWtEngine(schema, options) binds WT_SCHEMA (accepting either WtSchema or AuthoringSchema) and WT_COMPILE_OPTIONS so WtEngineService compiles automatically on construction, and provideWtHistory() adds form-scoped undo and redo. Forward EngineOptions (defaultPrecision, clock, timeZone, idGenerator, onTrace, onQueuedDispatchError) through provideWtEngineOptions() or options.engineOptions.

Register domain functions, custom validators, and plugins declaratively with composable multi-providers (provideWtFunctions, provideWtValidators, provideWtPlugins). Plugins accept WtPluginInput (WtPlugin or () => WtPlugin); pass plugin factories when replacing engineOptions on a live service. WtEngineService applies functions before compile() freezes the function registry. Add provideWtTextResolver() with a plain object or signal-backed injectable service for reactive i18n in built-in components. The runtime entrypoint ships partial Ivy metadata for Angular 22 AOT builds, and provider helpers use factory providers so they also work in Vitest and Node test environments without the Angular Linker.

```ts
import { Component } from '@angular/core';
import {
  provideWtEngine,
  provideWtForm,
  provideWtFunctions,
  provideWtHistory,
  provideWtPlugins,
  provideWtTextResolver,
  provideWtValidators,
} from '@welltaut/angular/runtime';

@Component({
  standalone: true,
  providers: [
    ...provideWtForm(),
    provideWtFunctions(domainFunctions),
    provideWtValidators(domainValidators),
    provideWtPlugins(domainPlugins),
    provideWtTextResolver(AppI18nService),
  ],
  template: '<wt-form [schema]="schema" />',
})
export class OrderFormComponent {
  schema = orderSchema;
}

// Headless provider alternative (auto-compiles WtSchema or AuthoringSchema):
// providers: [
//   ...provideWtEngine(orderSchema, { schemaVersion: '1.2.0' }),
//   provideWtHistory(),
//   provideWtFunctions(domainFunctions),
// ]
```

## Form host and nodes

wt-form compiles the schema, hosts the Signal Form, and emits formReady, valueChange, statusChange, submitted, and invalidSubmit. wt-node renders a path recursively: object groups, collections, leaf controls, or computed displays. With no projected layout, wt-form renders the full schema tree automatically.

- wt-node handles nesting by level and respects engine visibility rules.
- wt-field renders one control and resolves the field from the schema by fieldName.
- wt-field-shell supplies labels, required indicators, hints, and error messages.
- wt-collection renders a paginated table keyed by stable core row keys with add, remove, and clear actions.
- [wtVisibility] hides projected content using a visibility rule.

```html
<wt-form [schema]="schema">
  <wt-node path="customerName" />
  <wt-node path="items" />
</wt-form>

<wt-field fieldName="customerEmail" />
<wt-collection collectionPath="items" />
```

## Engine state and collections in components

WtEngineService exposes signal selectors and core-backed collection row-key helpers, so components never read blackboard nodes directly. collectionRowKeys(collectionPath) returns a cached Signal per collection path using structural array equality so unrelated field edits do not recompute row lists.

- selectValue(), selectNumber(), selectString(), and selectBoolean(): reactive selectors bound to field paths.
- selectFieldSlice(path): O(1) field-scoped Signal backed by core getFieldSlice() with Object.is equality.
- getUiSchema(), resolveUiField(path), selectValidationStatus(), and getValidationSummary(): authoring UI metadata and merged validation access directly on WtEngineService.
- collectionRowKeys(collectionPath): cached Signal of stable row keys for @for tracking.
- rowKeyAt(collectionPath, index) and fieldPathForRowKey(collectionPath, rowKey, prop): map row keys to field paths.
- removeByKey(collectionPath, rowKey) and clearCollection(collectionPath): transactional row mutations.
- registerFunction(), registerValidator(), registerPlugin(), provideWtFunctions(), provideWtValidators(), provideWtPlugins(), and provideWtTextResolver(): modular domain and i18n extension hooks.
- WtFormService.schemaVersion: reactive signal incremented whenever the form recompiles or re-initializes.

```ts
readonly subtotal = this.engine.selectString('subtotal');
readonly customer = this.engine.selectString('customerName');
readonly itemKeys = this.engine.collectionRowKeys('items');

itemDescPath(rowKey: string): string {
  return this.engine.fieldPathForRowKey('items', rowKey, 'description');
}

removeRow(rowKey: string): void {
  this.engine.removeByKey('items', rowKey);
}
```

## History

WtHistoryService wraps core EngineHistory with reactive computed() signals (canUndo, canRedo, depth) and automatic DestroyRef cleanup. It is registered by provideWtForm() or standalone provideWtHistory(), listens for compile and state events at construction time, and reattaches automatically when the schema recompiles.

Call WtHistoryService.migrate(policy, recompile?) when changing schemas. The service follows a replacement engine even when the callback throws after the swap.

Outside an Angular injection context, instantiate it headlessly with new WtHistoryService(engineService). Exact collection row keys are restored across undo, redo, applyMigrations(), and importState().

```ts
import { inject } from '@angular/core';
import { WtHistoryService } from '@welltaut/angular/runtime';

// Inside a component under provideWtForm():
protected readonly history = inject(WtHistoryService);
// Template: [disabled]="!history.canUndo()" (click)="history.undo()"

// Headless usage outside DI:
const headlessHistory = new WtHistoryService(engineService);
```

## Validation

WtFormService bridges Core validateFieldValue() results into Signal Forms errors, mapping required, requiredTrue, and email violations to built-in Signal Forms error kinds. Marking the form touched reveals errors without discarding the engine result.

Numeric inputs use type="text" with inputmode="decimal" or inputmode="numeric" for integers. createWtNumericEditor(service, path, options?) lets a custom control preserve incomplete text and submit canonical Decimal strings.

WtEngineService.withValidationSummary(consume) waits for async validators before consuming the current summary. It returns null without a validation runtime.

- metadata(REQUIRED) drives the asterisk in field shells.
- Warning-severity rules do not invalidate a field.
- A failing visibility rule hides the field. WtFormService.hasError(path) and getErrors(path) expose wtEval immediately on editable and computed fields. A successful false result clears the error while keeping the field hidden.
- setReadonly() and setDisabled() switch the whole form state and gate wt-form submit handling.

## Custom renderers

provideWtFieldRenderers() maps a field type or a ui.component name to a component. The registry resolves the renderer before falling back to the built-in control.

```ts
@Component({
  providers: [...provideWtForm(), ...provideWtFieldRenderers({ currency: CurrencyFieldComponent })],
  template: '<wt-form [schema]="schema" />',
})
export class OrderFormComponent {}
```

## Entry points

- @welltaut/angular: schema transform types and SchemaTransform re-exports (zero @angular/* runtime imports).
- @welltaut/angular/runtime: partial Ivy AOT compiled WtEngineService, WtFormService, WtHistoryService, WtFieldRegistryService, WT_SCHEMA, WT_COMPILE_OPTIONS, WT_ENGINE_OPTIONS, WT_FUNCTIONS, WT_VALIDATORS, WT_PLUGINS, WT_TEXT_RESOLVER, provideWtEngine(), provideWtEngineOptions(), provideWtHistory(), provideWtFunctions(), provideWtValidators(), provideWtPlugins(), provideWtTextResolver(), provideWtForm(), provideWtFieldRenderers(), createWtNumericEditor(), components, and directives.
- @welltaut/angular/schema-transform: the transform entry point on its own.
- Import @welltaut/angular/styles.css once to use the optional component styles.
