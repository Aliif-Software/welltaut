# WebAssembly and workers

For an application that uses the public TypeScript API, install Core. Choose the standalone module when your host supplies a WebAssembly loader or needs to exchange raw JSON requests.

## Browser and Node

The Node ESM and CommonJS entries read the adjacent `welltaut.wasm` file synchronously on the first engine or expression session. Browser bundles embed the module and decode it on first use. If you copy the Node entry manually, keep the file beside it. For server bundles, leave the package external or select the `module` condition for the embedded build.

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

## Plan for large schemas

The packaged JavaScript engine estimates how much linear memory it needs from the number of top-level fields and rules. For large schemas it can grow the shared instance to a target of up to 160 MiB before compilation. The allocator can still grow beyond that target. Closing a document frees its storage for reuse within the instance.

Measure process memory alongside JavaScript heap use. The heap figures exclude WebAssembly linear memory. The [startup and memory measurements](../../../docs/BLOOD-BENCHMARKS.md#startup-and-memory) separate the first invoice from later ones.

## Static worker imports

A worker that forbids dynamic WebAssembly compilation needs the module at bundle time. Resolve the `workerd` condition of `@welltaut/core` and configure the bundler to supply the `.wasm` import as a compiled module. The [worker test](../../../conformance/worker.capnp) exercises the static entry.

## Other hosts

The Core package can use [compact edits](../../../docs/BLOOD-ABI.md#optional-compact-edits) automatically. For [callback batches](../../../docs/BLOOD-ABI.md#callback-batches), it detects support for compact start and finish calls at runtime. Existing raw hosts can continue sending JSON for every operation.

Use the [JSON protocol](../../../docs/BLOOD-ABI.md) for buffer ownership, command limits and reply handling. A raw native session follows the same command sequence. Submit a mutating command once and take its reply before submitting the next command.
