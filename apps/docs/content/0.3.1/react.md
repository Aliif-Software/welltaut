# React adapter

Hooks, history, form context, and headless field, node, and collection primitives.

## Install

Install the engine and the React adapter from the same release.

```sh
# pnpm
pnpm add @welltaut/core @welltaut/react

# npm
npm install @welltaut/core @welltaut/react

# yarn
yarn add @welltaut/core @welltaut/react
```

## Form setup

To load the optional design tokens, import @welltaut/react/styles.css for its side effects in a CSS-aware bundler.

WtForm compiles the schema, creates one engine, and shares a stable WtEngineContext alongside WtTextResolverContext and WtFormContext so built-in WtField, WtCollection, WtNode, and useWtHistory consumers do not re-render when unrelated fields change. Pass an optional textResolver prop for reactive i18n of labels, hints, validation messages, and option labels. It renders the form element and calls onValidSubmit only after validation succeeds, including any pending async validators. Use onInvalidSubmit to inspect field errors, or render subtrees recursively with WtNode.

```tsx
import { WtField, WtForm, WtNode } from '@welltaut/react';

<WtForm
  schema={invoiceSchema}
  onValidSubmit={(wt) => save(wt.exportState())}
  onInvalidSubmit={(_wt, summary) => console.log(summary.errorsByPath)}
>
  <WtField path="customerName" />
  <WtNode path="billingAddress" />
  <button type="submit">Save</button>
</WtForm>;
```

## Fields and nodes

WtField is a controlled input bound to one path. It reads the authoring field for type, label, options, required state, and error text, and accepts overrides for common cases. WtNode renders any schema subtree recursively, handling nested object groups, collections, and leaf fields while respecting visibility rules.

- WtField props: path, type, label, options, rows, renderer, and showErrorsOnTouchOnly.
- WtNode props: path and optional labels ({ add, remove }) for nested collections.
- Errors render under the input; showErrorsOnTouchOnly defers them until edit or blur.
- A custom renderer receives path, field, engine, uiField, label, type, and options.

```tsx
<WtField path="customerName" />
<WtField path="invoiceDate" type="date" />
<WtField path="notes" rows={4} />
<WtNode path="items" labels={{ add: 'Add item', remove: 'Delete' }} />
```

## Collections

WtCollection is headless and backed by core transactional row identity through useWtCollection(). Key rendered rows with row.key, resolve cell paths with resolveFieldPath(row.key, field), and remove rows with removeByKey(row.key). Calling clear() removes all rows in a single atomic batch.

```tsx
<WtCollection path="items">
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
</WtCollection>
```

## Hooks

useWtEngine owns the engine, state, validation and extension registrations. Pass engineOptions, functions, validators and plugins through UseWtEngineOptions or WtForm options. Use WtPluginFactory for engine replacements and React 19 Activity restoration. Changes to options.validators apply in place by trimmed name.

Set options.engineOptions.onQueuedDispatchError to receive the command and error if a queued dispatch fails. Changing this callback keeps the current engine and history.

Call useWtField(wt.engine, path) for field-scoped subscriptions and useWtCollection for stable row keys. useWtEngine and useEngineVersion update on schema-only patches and history replay even when computed values stay equal.

useWtHistory(wt.engine) provides undo and redo. React 19 Activity preserves both stacks and runtime declarations across hide and reveal. Replacing engine options normally starts a new baseline. Call history.migrate(policy, recompile?) for an explicit synchronous schema migration.

```tsx
import { useWtCollection, useWtEngine, useWtField, useWtHistory, useWtValidationStatus } from '@welltaut/react';

function useInvoice() {
  const wt = useWtEngine(invoiceSchema);
  const customer = useWtField(wt.engine, 'customerName');
  const items = useWtCollection(wt.engine, 'items');
  const history = useWtHistory(wt.engine);
  const status = useWtValidationStatus(wt);
  return { customer, items, history, status };
}
```

## Validation

useWtValidationStatus(wt, paths?) subscribes to calculation or form readiness. wt.validations contains merged synchronous and resolved async ValidationResult items; a result is valid when errors is empty. For submit handlers with async validators or computation error gating, await wt.validation.getValidationSummary() to inspect { valid, ready, results, errorsByPath, evaluationErrors }.

- visibility is a map of path to boolean from wt.visibility.
- useEngineVersion(), subscribeEngine(), and getEngineSnapshot() power external subscriptions.
- Custom validators can be registered before or after compile via wt.registerValidator() or reactive options.validators props.

## Exports

- Hooks: useWtEngine, useWtField, useWtCollection, useWtHistory, useWtValidationStatus, useEngineVersion, subscribeEngine, getEngineSnapshot.
- Components and contexts: WtForm, WtField, WtCollection, WtNode, WtEngineContext, useWtEngineContext, WtTextResolverContext, useWtTextResolver, WtFormContext, useWtFormContext.
- Types: WtFunctionRegistration, WtPluginFactory, WtPluginInput, WtTextResolver, UseWtEngineOptions, WtEngineContextValue, UseWtEngineResult, UseWtFieldResult, UseWtCollectionResult, WtCollectionRow, UseWtHistoryResult, WtFieldProps, WtCollectionProps, WtCollectionRenderProps, WtNodeProps, WtNodeLabels, renderer types.
