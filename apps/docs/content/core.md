# Core engine

A WellTaut document holds the current inputs, the rules that read them and the results of those rules. Compile a document once. Send edits as the user works.

## Schema format

A field declaration pairs a path with its metadata. This is the complete schema for the [invoice program](./overview.md#run-the-invoice).

```json playground
{
  "price": { "value": "12.49", "precision": "DECIMAL" },
  "qty": { "value": 2 },
  "total": { "rule": "price * qty" }
}
```

`value` supplies a starting input. `rule` makes a field computed. A declaration of `{}` reserves a path without giving it a value. Use flat paths such as `customer.name` for nested records. The [structured data API](./state.md) translates these paths into objects at the application boundary.

## Compiling

Compile checks declarations, resolves identifiers and orders the calculations. In the invoice, the engine can calculate `total` after it knows `price` and `qty`. A rule that refers to `quanity` instead of `qty` fails at this point.

Register any [custom functions](./extensions.md) before compilation. When checking a schema in an editor, use the linter to collect issues without replacing a live document.

## Values and transactions

Set `qty` to `3`. The engine revisits the rules that read it. The result includes `qty` and `total`. The unchanged `price` need not appear. Use the [read API](./api.md#read-fields) to retrieve current values between edits.

A change set describes one transition. Replacing the saved document with the last change set would lose the price. Use a [snapshot](./state.md#resume-an-editing-session) to reopen a document.

## Projecting a scenario

A [preview](./transactions.md#preview-an-edit) runs the proposed commands against a temporary view. Read the proposed total during the callback and return the value you need. Leaving the callback discards the preview. Save by sending the actual edit.

## Rules and functions

`price * qty` is an expression in the WellTaut [rule language](./expressions.md). It can read fields and call [built-in functions](./api.md#built-in-functions). Application code runs through named host callbacks.

## Precision and rounding

Supply a decimal input as a string and declare `"precision": "DECIMAL"`. A number converted to text after a loss of precision stays imprecise. [Decimal rules](./precision.md) show why it matters where you round.

## Validation

A calculation answers “What is the total?” A validator answers “May this order be submitted?” Setting the quantity to zero can yield a total of zero and a failed validation at the same time. Check [validation status](./validation.md) at submission.

## Collections

[Collections](./collections.md) repeat a field schema for each row. Keep the row key when rendering a table, the numeric index when addressing a field and the presentation position when sorting.

## History

Undo and redo operate on the current session. In TypeScript, attach an `EngineHistory` after compiling. The other high-level hosts expose undo and redo directly. A preview leaves history untouched.

The TypeScript SDK keeps checkpoints in the host. During notification, history can read changed values and their decimal tags directly from the commit reply. A raw [JSON session](../../../docs/BLOOD-ABI.md) keeps its own undo stack by default.

## Migrations

Save the schema version used to write a snapshot. Apply explicit rename and default steps when the schema changes. [Restore the result](./state.md#change-the-schema) against the destination declarations.

## Building a framework adapter

Read one committed revision for all fields in a render. Subscribe to changes and release the subscription on teardown. The [adapter API](../../../API.md#committed-adapter-snapshots) explains how to observe a consistent set of field and validation values.

## Protocol errors and error codes

A rejected edit and a field evaluation failure require different recovery. Check [troubleshooting](./troubleshooting.md) for examples and the [error list](./api.md#error-codes) for the exact identifiers.
