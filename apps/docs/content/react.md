# React

Use `WtForm` when you want the adapter to handle submission. For a custom editor, the hooks expose the same engine and committed field values.

## Install

From a React 18 or 19 application, install both packages from the same SDK. Replace `/path/to/sdk` with the extracted directory.

```sh
npm install /path/to/sdk/npm/welltaut-core-0.0.2.tgz /path/to/sdk/npm/welltaut-react-0.0.2.tgz
```

## Form setup

```tsx
import { PrecisionMode } from '@welltaut/core';
import { WtField, WtForm } from '@welltaut/react';

const schema = {
  price: { value: '12.49', precision: PrecisionMode.Decimal },
  qty: { value: 2 },
  total: { rule: 'price * qty' },
};

export function Invoice() {
  return (
    <WtForm schema={schema} onValidSubmit={(wt) => console.log(wt.exportState())}>
      <WtField path="price" label="Unit price" type="number" />
      <WtField path="qty" label="Quantity" type="number" />
      <WtField path="total" label="Total" type="computed" />
      <button type="submit">Save</button>
    </WtForm>
  );
}
```

Change the quantity to 3. The computed field shows 37.47. On a successful submission the example logs the snapshot. In an application, pass it to the draft store.

## Fields and nodes

`WtField` binds a leaf path. `WtNode` renders an entire subtree from an authoring schema. To use the packaged styles, import `@welltaut/react/styles.css` once.

## Collections

`WtCollection` exposes rows to a render callback. Use `row.key` as the React key. Resolve a child's field path using the stable key, especially when the table can be sorted. See [collections](./collections.md).

## Hooks

`useWtEngine` owns an engine for the component. Use `useWtField` for a single input, `useWtCollection` for rows and `useWtHistory` for undo and redo. Read the subscribed value in the render and dispatch from an event handler.

## Validation

`showErrorsOnTouchOnly` controls when a field displays issues. It does not remove the underlying checks. Use `onInvalidSubmit` to display a summary. Its second argument includes `errorsByPath` and `evaluationErrors`.

## Exports

The [React API](../../../API.md#hooks-components) covers hooks, components, renderers, schema changes and field subscriptions.
