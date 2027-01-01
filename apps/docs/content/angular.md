# Angular

Give each form its own engine with `provideWtForm()`. The Angular adapter connects Signal Forms to the document, including field values, visibility, validation and history.

## Install

From an Angular 22 application, install Core and the adapter from the same SDK. Replace `/path/to/sdk` with the extracted directory.

```sh
npm install /path/to/sdk/npm/welltaut-core-0.0.2.tgz /path/to/sdk/npm/welltaut-angular-0.0.2.tgz
```

## Provide the form

Use the runtime entry for Angular components and providers. This version of the invoice adds field types and labels for the renderer.

```ts
import { Component } from '@angular/core';
import { WtFormComponent, provideWtForm } from '@welltaut/angular/runtime';
import { PrecisionMode } from '@welltaut/core';

@Component({
  selector: 'app-invoice',
  standalone: true,
  imports: [WtFormComponent],
  providers: provideWtForm(),
  template: '<wt-form [schema]="schema" />',
})
export class InvoiceComponent {
  readonly schema = {
    version: '1.0',
    fields: {
      price: {
        type: 'number' as const,
        value: '12.49',
        precision: PrecisionMode.Decimal,
        ui: { label: 'Unit price' },
      },
      qty: { type: 'number' as const, value: 2, ui: { label: 'Quantity' } },
      total: { type: 'computed' as const, rule: 'price * qty' },
    },
  };
}
```

Render `<app-invoice />` in a component that imports `InvoiceComponent`. Change the quantity to 3 and the total becomes 37.47. To use the default styling, import `@welltaut/angular/styles.css` once in the application stylesheet.

## Form host and nodes

The empty `wt-form` renders the schema in declaration order. For a custom layout, project a `wt-node` for a complete subtree or `wt-field` for one input. Import the corresponding standalone components alongside `WtFormComponent`.

## Engine state and collections in components

Read `WtEngineService.collectionRows(path, 'presentation')` for a displayed list. Track the entries by `key` and use their field paths for binding. The [collection example](./collections.md) shows why a position and an index can differ.

## History

Inject `WtHistoryService` within the same form scope for undo and redo. Scope the providers on the form owner so editing one invoice leaves a second invoice untouched.

## Validation

Keep numeric drafts in the editor until the user enters a valid number. Check calculation readiness on submit. The [focus contract](../../../API.md#validation-to-focus-contract-react-and-angular) describes how a failed submit finds the first focusable error.

## Custom renderers

Register application-specific controls with `provideWtFieldRenderers` in the form's provider list. Bind the supplied field state and keep its original path for error focus.

## Entry points

Use `@welltaut/angular/runtime` for components and services. Use `@welltaut/angular/schema-transform` when you only need the transform. The [Angular API](../../../API.md#wtformservice-signal-forms-bridge) lists the service methods and their lifetimes.
