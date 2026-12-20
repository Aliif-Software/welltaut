import { type DocsPage } from './docs-model';
export const adapterPages: DocsPage[] = [
  {
    slug: 'angular',
    title: 'Angular adapter',
    summary: 'Signal Forms services, history, form host, nodes, collections, and custom renderers.',
    group: 'Adapters',
    sections: [
      {
        title: 'Install',
        paragraphs: ['Install the engine and the Angular adapter from the next tag.'],
        code: `# pnpm
pnpm add @welltaut/core@next @welltaut/angular@next

# npm
npm install @welltaut/core@next @welltaut/angular@next

# yarn
yarn add @welltaut/core@next @welltaut/angular@next`,
      },
      {
        title: 'Provide the form',
        paragraphs: [
          'provideWtForm() registers a form-scoped WtEngineService, WtFormService, and WtHistoryService. Put it in the providers of the component that declares <wt-form> so each form gets its own isolated engine and undo history. For headless or custom design-system UIs, provideWtEngine(schema, options) binds WT_SCHEMA (accepting either WtSchema or AuthoringSchema) and WT_COMPILE_OPTIONS so WtEngineService compiles automatically on construction, and provideWtHistory() adds form-scoped undo and redo. Forward EngineOptions (defaultPrecision, clock, timeZone, idGenerator, onTrace, onQueuedDispatchError) through provideWtEngineOptions() or options.engineOptions.',
          'Register domain functions, custom validators, and plugins declaratively with composable multi-providers (provideWtFunctions, provideWtValidators, provideWtPlugins). Plugins accept WtPluginInput (WtPlugin or () => WtPlugin); pass plugin factories when replacing engineOptions on a live service. WtEngineService applies functions before compile() freezes the function registry. Add provideWtTextResolver() with a plain object or signal-backed injectable service for reactive i18n in built-in components. The runtime entrypoint ships partial Ivy metadata for Angular 22 AOT builds, and provider helpers use factory providers so they also work in Vitest and Node test environments without the Angular Linker.',
        ],
        code: `import { Component } from '@angular/core';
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
// ]`,
      },
      {
        title: 'Form host and nodes',
        paragraphs: [
          'wt-form compiles the schema, hosts the Signal Form, and emits formReady, valueChange, statusChange, submitted, and invalidSubmit. wt-node renders a path recursively: object groups, collections, leaf controls, or computed displays. With no projected layout, wt-form renders the full schema tree automatically.',
        ],
        bullets: [
          'wt-node handles nesting by level and respects engine visibility rules.',
          'wt-field renders one control and resolves the field from the schema by fieldName.',
          'wt-field-shell supplies labels, required indicators, hints, and error messages.',
          'wt-collection renders a paginated table keyed by stable core row keys with add, remove, and clear actions.',
          '[wtVisibility] hides projected content using a visibility rule.',
        ],
        code: `<wt-form [schema]="schema">
  <wt-node path="customerName" />
  <wt-node path="items" />
</wt-form>

<wt-field fieldName="customerEmail" />
<wt-collection collectionPath="items" />`,
      },
      {
        title: 'Engine state and collections in components',
        paragraphs: [
          'WtEngineService exposes signal selectors and core-backed collection row-key helpers, so components never read blackboard nodes directly. collectionRowKeys(collectionPath) returns a cached Signal per collection path using structural array equality so unrelated field edits do not recompute row lists.',
        ],
        bullets: [
          'selectValue(), selectNumber(), selectString(), and selectBoolean(): reactive selectors bound to field paths.',
          'selectFieldSlice(path): O(1) field-scoped Signal backed by core getFieldSlice() with Object.is equality.',
          'getUiSchema(), resolveUiField(path), selectValidationStatus(), and getValidationSummary(): authoring UI metadata and merged validation access directly on WtEngineService.',
          'collectionRowKeys(collectionPath): cached Signal of stable row keys for @for tracking.',
          'rowKeyAt(collectionPath, index) and fieldPathForRowKey(collectionPath, rowKey, prop): map row keys to field paths.',
          'removeByKey(collectionPath, rowKey) and clearCollection(collectionPath): transactional row mutations.',
          'registerFunction(), registerValidator(), registerPlugin(), provideWtFunctions(), provideWtValidators(), provideWtPlugins(), and provideWtTextResolver(): modular domain and i18n extension hooks.',
          'WtFormService.schemaVersion: reactive signal incremented whenever the form recompiles or re-initializes.',
        ],
        code: `readonly subtotal = this.engine.selectString('subtotal');
readonly customer = this.engine.selectString('customerName');
readonly itemKeys = this.engine.collectionRowKeys('items');

itemDescPath(rowKey: string): string {
  return this.engine.fieldPathForRowKey('items', rowKey, 'description');
}

removeRow(rowKey: string): void {
  this.engine.removeByKey('items', rowKey);
}`,
      },
      {
        title: 'History',
        paragraphs: [
          'WtHistoryService wraps core EngineHistory with reactive computed() signals (canUndo, canRedo, depth) and automatic DestroyRef cleanup. It is registered by provideWtForm() or standalone provideWtHistory(), listens for compile and state events at construction time, and reattaches automatically when the schema recompiles.',
          'Call WtHistoryService.migrate(policy, recompile?) when changing schemas. The service follows a replacement engine even when the callback throws after the swap.',
          'Outside an Angular injection context, instantiate it headlessly with new WtHistoryService(engineService). Exact collection row keys are restored across undo, redo, applyMigrations(), and importState().',
        ],
        code: `import { inject } from '@angular/core';
import { WtHistoryService } from '@welltaut/angular/runtime';

// Inside a component under provideWtForm():
protected readonly history = inject(WtHistoryService);
// Template: [disabled]="!history.canUndo()" (click)="history.undo()"

// Headless usage outside DI:
const headlessHistory = new WtHistoryService(engineService);`,
      },
      {
        title: 'Validation',
        paragraphs: [
          'WtFormService bridges Core validateFieldValue() results into Signal Forms errors, mapping required, requiredTrue, and email violations to built-in Signal Forms error kinds. Marking the form touched reveals errors without discarding the engine result.',
          'Numeric inputs use type="text" with inputmode="decimal" or inputmode="numeric" for integers. createWtNumericEditor(service, path, options?) lets a custom control preserve incomplete text and submit canonical Decimal strings.',
          'WtEngineService.withValidationSummary(consume) waits for async validators before consuming the current summary. It returns null without a validation runtime.',
        ],
        bullets: [
          'metadata(REQUIRED) drives the asterisk in field shells.',
          'Warning-severity rules do not invalidate a field.',
          'A failing visibility rule hides the field. WtFormService.hasError(path) and getErrors(path) expose wtEval immediately on editable and computed fields. A successful false result clears the error while keeping the field hidden.',
          'setReadonly() and setDisabled() switch the whole form state and gate wt-form submit handling.',
        ],
      },
      {
        title: 'Custom renderers',
        paragraphs: [
          'provideWtFieldRenderers() maps a field type or a ui.component name to a component. The registry resolves the renderer before falling back to the built-in control.',
        ],
        code: `@Component({
  providers: [
    ...provideWtForm(),
    ...provideWtFieldRenderers({ currency: CurrencyFieldComponent }),
  ],
  template: '<wt-form [schema]="schema" />',
})
export class OrderFormComponent {}`,
      },
      {
        title: 'Entry points',
        bullets: [
          '@welltaut/angular: schema transform types and SchemaTransform re-exports (zero @angular/* runtime imports).',
          '@welltaut/angular/runtime: partial Ivy AOT compiled WtEngineService, WtFormService, WtHistoryService, WtFieldRegistryService, WT_SCHEMA, WT_COMPILE_OPTIONS, WT_ENGINE_OPTIONS, WT_FUNCTIONS, WT_VALIDATORS, WT_PLUGINS, WT_TEXT_RESOLVER, provideWtEngine(), provideWtEngineOptions(), provideWtHistory(), provideWtFunctions(), provideWtValidators(), provideWtPlugins(), provideWtTextResolver(), provideWtForm(), provideWtFieldRenderers(), createWtNumericEditor(), components, and directives.',
          '@welltaut/angular/schema-transform: the transform entry point on its own.',
          'Import @welltaut/angular/styles.css once to use the optional component styles.',
        ],
      },
    ],
  },
  {
    slug: 'react',
    title: 'React adapter',
    summary: 'Hooks, history, form context, and headless field, node, and collection primitives.',
    group: 'Adapters',
    sections: [
      {
        title: 'Install',
        paragraphs: ['Install the engine and the React adapter from the next tag.'],
        code: `# pnpm
pnpm add @welltaut/core@next @welltaut/react@next

# npm
npm install @welltaut/core@next @welltaut/react@next

# yarn
yarn add @welltaut/core@next @welltaut/react@next`,
      },
      {
        title: 'Form setup',
        paragraphs: [
          'To load the optional design tokens, import @welltaut/react/styles.css for its side effects in a CSS-aware bundler.',
          'WtForm compiles the schema, creates one engine, and shares a stable WtEngineContext alongside WtTextResolverContext and WtFormContext so built-in WtField, WtCollection, WtNode, and useWtHistory consumers do not re-render when unrelated fields change. Pass an optional textResolver prop for reactive i18n of labels, hints, validation messages, and option labels. It renders the form element and calls onValidSubmit only after validation succeeds, including any pending async validators. Use onInvalidSubmit to inspect field errors, or render subtrees recursively with WtNode.',
        ],
        code: `import { WtField, WtForm, WtNode } from '@welltaut/react';

<WtForm
  schema={invoiceSchema}
  onValidSubmit={(wt) => save(wt.exportState())}
  onInvalidSubmit={(_wt, summary) => console.log(summary.errorsByPath)}
>
  <WtField path="customerName" />
  <WtNode path="billingAddress" />
  <button type="submit">Save</button>
</WtForm>`,
      },
      {
        title: 'Fields and nodes',
        paragraphs: [
          'WtField is a controlled input bound to one path. It reads the authoring field for type, label, options, required state, and error text, and accepts overrides for common cases. WtNode renders any schema subtree recursively, handling nested object groups, collections, and leaf fields while respecting visibility rules.',
        ],
        bullets: [
          'WtField props: path, type, label, options, rows, renderer, and showErrorsOnTouchOnly.',
          'WtNode props: path and optional labels ({ add, remove }) for nested collections.',
          'Errors render under the input; showErrorsOnTouchOnly defers them until edit or blur.',
          'A custom renderer receives path, field, engine, uiField, label, type, and options.',
        ],
        code: `<WtField path="customerName" />
<WtField path="invoiceDate" type="date" />
<WtField path="notes" rows={4} />
<WtNode path="items" labels={{ add: 'Add item', remove: 'Delete' }} />`,
      },
      {
        title: 'Collections',
        paragraphs: [
          'WtCollection is headless and backed by core transactional row identity through useWtCollection(). Key rendered rows with row.key, resolve cell paths with resolveFieldPath(row.key, field), and remove rows with removeByKey(row.key). Calling clear() removes all rows in a single atomic batch.',
        ],
        code: `<WtCollection path="items">
  {({ rows, resolveFieldPath, append, removeByKey, clear }) => (
    <>
      <button onClick={() => append({ description: 'New item' })}>Add</button>
      <button onClick={clear}>Clear</button>
      {rows.map((row) => (
        <div key={row.key}>
          <WtField path={resolveFieldPath(row.key, 'description')} label="" />
          <button onClick={() => removeByKey(row.key)}>Remove</button>
        </div>
      ))}
    </>
  )}
</WtCollection>`,
      },
      {
        title: 'Hooks',
        paragraphs: [
          'useWtEngine owns the engine, state, validation and extension registrations. Pass engineOptions, functions, validators and plugins through UseWtEngineOptions or WtForm options. Use WtPluginFactory for engine replacements and React 19 Activity restoration. Changes to options.validators apply in place by trimmed name.',
          'Set options.engineOptions.onQueuedDispatchError to receive the command and error if a queued dispatch fails. Changing this callback keeps the current engine and history.',
          'Call useWtField(wt.engine, path) for field-scoped subscriptions and useWtCollection for stable row keys. useWtEngine and useEngineVersion update on schema-only patches and history replay even when computed values stay equal.',
          'useWtHistory(wt.engine) provides undo and redo. React 19 Activity preserves both stacks and runtime declarations across hide and reveal. Replacing engine options normally starts a new baseline. Call history.migrate(policy, recompile?) for an explicit synchronous schema migration.',
        ],
        code: `import {
  useWtCollection,
  useWtEngine,
  useWtField,
  useWtHistory,
  useWtValidationStatus,
} from '@welltaut/react';

function useInvoice() {
  const wt = useWtEngine(invoiceSchema);
  const customer = useWtField(wt.engine, 'customerName');
  const items = useWtCollection(wt.engine, 'items');
  const history = useWtHistory(wt.engine);
  const status = useWtValidationStatus(wt);
  return { customer, items, history, status };
}`,
      },
      {
        title: 'Validation',
        paragraphs: [
          'useWtValidationStatus(wt, paths?) subscribes to calculation or form readiness. wt.validations contains merged synchronous and resolved async ValidationResult items; a result is valid when errors is empty. For submit handlers with async validators or computation error gating, await wt.validation.getValidationSummary() to inspect { valid, ready, results, errorsByPath, evaluationErrors }.',
        ],
        bullets: [
          'visibility is a map of path to boolean from wt.visibility.',
          'useEngineVersion(), subscribeEngine(), and getEngineSnapshot() power external subscriptions.',
          'Custom validators can be registered before or after compile via wt.registerValidator() or reactive options.validators props.',
        ],
      },
      {
        title: 'Exports',
        bullets: [
          'Hooks: useWtEngine, useWtField, useWtCollection, useWtHistory, useWtValidationStatus, useEngineVersion, subscribeEngine, getEngineSnapshot.',
          'Components and contexts: WtForm, WtField, WtCollection, WtNode, WtEngineContext, useWtEngineContext, WtTextResolverContext, useWtTextResolver, WtFormContext, useWtFormContext.',
          'Types: WtFunctionRegistration, WtPluginFactory, WtPluginInput, WtTextResolver, UseWtEngineOptions, WtEngineContextValue, UseWtEngineResult, UseWtFieldResult, UseWtCollectionResult, WtCollectionRow, UseWtHistoryResult, WtFieldProps, WtCollectionProps, WtCollectionRenderProps, WtNodeProps, WtNodeLabels, renderer types.',
        ],
      },
    ],
  },
];
