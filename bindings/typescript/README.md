# WellTaut for TypeScript

WellTaut is a deterministic calculation and rules engine for forms, quotes, and APIs. Define calculations, validation, and field visibility once, and the engine tracks dependencies, recalculates only affected rules, preserves exact decimal arithmetic, and supports previews, undo/redo, and atomic rollback without `eval`.

This package runs the WellTaut engine in Node.js, browsers, and edge workers using WebAssembly, with the same public API as `@welltaut/core` 0.3.1. Use one `WtEngine` per document. Compile the field declarations once, dispatch edits, and read the fields that changed. The same program runs as JavaScript.

## Install from the SDK

From the extracted SDK, install the local package in a new directory. The example uses Node 24.

```sh
mkdir invoice
cd invoice
npm init -y
npm install ../npm/welltaut-core-0.0.2.tgz
```

## Calculate an invoice

Save this as `invoice.mts`. The price is a decimal string. The quantity is a whole number.

```ts
import { CommandType, PrecisionMode, WtEngine } from '@welltaut/core';

const engine = new WtEngine();
try {
  engine.compile({
    price: { value: '12.49', precision: PrecisionMode.Decimal },
    qty: { value: 2 },
    total: { rule: 'price * qty' },
  });
  console.log(engine.explain('total').value);

  const edit = { type: CommandType.SetValue, path: 'qty', payload: 3 } as const;
  console.log(engine.dispatch(edit).changes.total);
} finally {
  engine.destroy();
}
```

Run `node invoice.mts`. The program prints `24.98` and `37.47`. The second result comes from the edit's change set. Unchanged fields are absent from `changes`. To run as JavaScript, remove `as const` and use the `.mjs` extension.

## Preview a change

Inside the `try` block, insert this just before `engine.dispatch` to see the proposed total. Read the value during the callback. The preview view expires on return.

```ts
const proposed = engine.withPreview([edit], (view) => view.explain('total').value);
console.log(proposed); // '37.47'
console.log(engine.explain('total').value); // '24.98'
```

## Choose a runtime

The 0.0.2 preview implements the 0.3.1 API with a Blood engine compiled to WebAssembly. Node loads `welltaut-scalar.wasm` for simple formulas, including exact decimal prices multiplied by integer quantities. Collections, repeating decimal quotients and custom precision policies load `welltaut.wasm` on demand. Keep both files beside the Node entry if copying it manually. The default browser entry embeds the compressed full engine and starts simple documents on a smaller scalar module. The optional `@welltaut/core/external` entry lets the application supply the full engine separately. Engine calls stay synchronous. If you bundle server code, leave `@welltaut/core` external or select the `module` condition for the embedded build. In a browser, allow WebAssembly compilation in the page's content security policy.

The `workerd` export imports the precompiled module directly. Use `@welltaut/core/welltaut.wasm` for direct WebAssembly access. The JSON command ABI and V2 document snapshots have independent versions.

## Split the browser download

Use `@welltaut/core/lazy` with ESM code splitting to let your bundler emit the full engine as a separate JavaScript chunk. Deploy all emitted chunks together. No separate WASM URL is needed. Simple scalar work can start immediately.

```js
import { WtEngine, preloadEngine } from '@welltaut/core/lazy';

const engine = new WtEngine();
try {
  engine.compile({
    price: { precision: 'DECIMAL', value: '12.49' },
    qty: { value: 3 },
    total: { rule: 'price * qty' },
  });
  console.log(engine.exportState().values.total); // '37.47'
  await preloadEngine();
  console.log(engine.getSchema().qty.value); // 3
} finally {
  engine.destroy();
}
```

Await `preloadEngine()` before any operation requiring the full engine, including decimal input edits, schema inspection, validation and collections. For arbitrary schemas, await it before compiling. Concurrent calls share the same promise. The engine methods stay synchronous. The lazy entry shares the external runtime, so use only one loading method. Use `welltaut-external` for adapter imports as described below. For offline use, cache all chunks ahead of time or keep the default entry.

## Serve the full browser engine separately

Use the default entry for automatic support of all operations. For a smaller initial download, import `WtEngine` from `@welltaut/core/external`. Simple numeric formulas and edits can run immediately. Flat documents with decimal strings and integer quantities can also use the small module for addition, subtraction, multiplication and terminating division. It checks for an exact result at every step, with up to 15 coefficient digits and 15 fractional places. Install the full module before editing a decimal input, exceeding those bounds, using custom precision, or requesting collections, validation, schema inspection or transactions. A missing module causes a synchronous error. The SDK never fetches it automatically.

Serve `dist/welltaut.wasm` from the same Core package with the `application/wasm` media type. Use a versioned URL so the JavaScript and WebAssembly stay in sync.

```js
import { preloadWasm, WtEngine } from '@welltaut/core/external';

await preloadWasm('/assets/welltaut.wasm');
const engine = new WtEngine();
try {
  engine.compile({ price: { value: '12.49', precision: 'DECIMAL' }, total: { rule: 'price * 3' } });
  console.log(engine.exportState().values.total); // '37.47'
} finally {
  engine.destroy();
}
```

Call `preloadWasm(url)` when a full-engine operation is approaching. Scalar work can continue while it loads. Calls with the same URL share one promise. A failed load can be retried. A different URL is rejected while loading or after success. For a precompiled module, use `installWasm(module)` instead. Install once per entry. An existing scalar document keeps its edits when it switches to the full engine. For React, Angular or JSON Schema, add `welltaut-external` to the bundler's resolution conditions so their Core imports use the same entry. Use the same module format throughout the application.

## Plan for large documents

Reuse the loaded entry and open an engine per document. For large schemas, the binding can reserve WebAssembly pages before compilation. The target includes existing pages and tops out at 160 MiB. Later allocations can grow the instance further. Track process memory as well as the JavaScript heap.

Use `execute(commands)` for a list of known edits. Use `batch()` when you need to read intermediate results. Each evaluation of `SUM(items[*].line)` scans the column, so read the total after commit when possible.

The binding automatically packs eligible numbers, booleans and staged row edits. It also checks for the [optional callback batch export](../../docs/BLOOD-ABI.md#callback-batches) when opening a batch and publishing independent numeric changes. You can mix them with ordinary commands. Decimal inputs still take strings or null. Previews, errors and history use the same public API.

For a single edit, `dispatch()` captures the command once. If the edit only controls the visibility of one field, Blood can check the predicate and the reply size before committing. Rules that reset hidden values or affect other calculations use the transaction planner. When one input drives a single terminal formula, the compiler can save the field positions for later edits. Each calculation reads the current inputs. You can attach `EngineHistory` or subscribe to changes as usual.

## Store a document

`engine.exportState()` captures the current values, row identities and document metadata. Compile matching declarations on a new engine before calling `importState(snapshot)`. Register functions and plugins again in the host. Always release the engine with `destroy()`.

## State transitions

Create `const steps = new EngineTransitions(engine, { advance: { updates: { count: 'next' }, condition: 'can' } });`. Use `steps.previewTransition('advance')` to inspect one step, `steps.transition('advance')` to commit it and `steps.repeat('advance', 5)` to run up to five steps. A false guard returns `undefined` for a single step. A failed repeat throws `TransitionRepeatError` with `executedCount` and `cause`. Call `steps.destroy()` when finished.

Each update maps a destination input to a source field. The engine reads all sources before writing, then validates destinations and any extra paths in `validate`. A rejected step leaves earlier commits intact.
