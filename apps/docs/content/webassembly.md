# WebAssembly and workers

For an application that uses the public TypeScript API, install Core. Choose the standalone module when your host supplies a WebAssembly loader or needs to exchange raw JSON requests.

## Browser and Node

Node loads `welltaut-scalar.wasm` for simple formulas, including exact decimal prices multiplied by integer quantities. Collections, repeating decimal quotients and custom precision policies load `welltaut.wasm` on demand. Keep both files beside the Node entry if copying it manually. The default browser entry embeds the compressed full engine and starts simple documents on a smaller scalar module. The optional `@welltaut/core/external` entry lets the application supply the full engine separately. For server bundles, leave the package external or select the `module` condition for the embedded build.

Reuse the loaded entry and open a separate engine per document. Call `destroy()` when the document closes. Check the page's content security policy if WebAssembly compilation is blocked.

The SDK also includes a standalone module with no host imports. It requires SIMD, bulk memory and support for 64-bit integers. In the extracted SDK, save this example as `quote.mjs` and run `node quote.mjs`.

```js
import { readFile } from 'node:fs/promises';

import { createRuntime } from './bindings/typescript/calculate.mjs';

const bytes = await readFile('./welltaut.wasm');
const runtime = createRuntime(await WebAssembly.compile(bytes));
const reply = runtime.calculate({
  inputs: { price: '12.49', qty: 2 },
  precision: { price: 'DECIMAL' },
  rules: { total: 'price * qty' },
});
if (!reply.ok || reply.errors.total) throw new Error(JSON.stringify(reply));
console.log(reply.values.total);
```

This prints `24.98`. A stateless request can also carry a `schema` of declarations. For incremental edits, use `runtime.createSession()`, send commands in order and release the session with `dispose()`.

## Serve the full browser engine separately

Use the default entry for automatic support of all operations. For a smaller initial download, import `WtEngine` from `@welltaut/core/external`. Simple numeric formulas and edits can run immediately. Flat documents with decimal strings and integer quantities can also use the small module for addition, subtraction, multiplication and terminating division. It checks for an exact result at every step, with up to 15 coefficient digits and 15 fractional places. Install the full module before editing a decimal input, exceeding those bounds, using custom precision, or requesting collections, validation, schema inspection or transactions. A missing module causes a synchronous error. The SDK never fetches it automatically.

Serve `dist/welltaut.wasm` from the same Core package with the `application/wasm` media type. Use a versioned URL so the JavaScript and WebAssembly stay in sync.

```js
import { installWasm, WtEngine } from '@welltaut/core/external';

installWasm(await WebAssembly.compileStreaming(fetch('/assets/welltaut.wasm')));
const engine = new WtEngine();
try {
  engine.compile({ price: { value: '12.49', precision: 'DECIMAL' }, total: { rule: 'price * 3' } });
  console.log(engine.exportState().values.total); // '37.47'
} finally {
  engine.destroy();
}
```

Install once per entry. An existing scalar document keeps its edits when it switches to the full engine. For React, Angular or JSON Schema, add `welltaut-external` to the bundler's resolution conditions so their Core imports use the same entry. Use the same module format throughout the application.

## Plan for large schemas

The packaged JavaScript engine estimates how much linear memory it needs from the number of top-level fields and rules. For large schemas it can grow the shared instance to a target of up to 160 MiB before compilation. The allocator can still grow beyond that target. Closing a document frees its storage for reuse within the instance.

Measure process memory alongside JavaScript heap use. The heap figures exclude WebAssembly linear memory. The [startup and memory measurements](../../../docs/BLOOD-BENCHMARKS.md#startup-and-memory) separate the first invoice from later ones.

## Static worker imports

A worker that forbids dynamic WebAssembly compilation needs the module at bundle time. Resolve the `workerd` condition of `@welltaut/core` and configure the bundler to supply the `.wasm` import as a compiled module. The [worker test](../../../conformance/worker.capnp) exercises the static entry.

## Other hosts

The Core package can use [compact edits](../../../docs/BLOOD-ABI.md#optional-compact-edits) automatically. For [callback batches](../../../docs/BLOOD-ABI.md#callback-batches), it detects support for compact start and finish calls at runtime. Existing raw hosts can continue sending JSON for every operation.

Use the [JSON protocol](../../../docs/BLOOD-ABI.md) for buffer ownership, command limits and reply handling. A raw native session follows the same command sequence. Submit a mutating command once and take its reply before submitting the next command.
