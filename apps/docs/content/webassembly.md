# WebAssembly and workers

For an application that uses the public TypeScript API, install Core. Choose the standalone module when your host supplies a WebAssembly loader or needs to exchange raw JSON requests.

## Browser and Node

The default package compiles its embedded module on first use. Reuse the loaded entry and open a separate engine per document. Call `destroy()` when the document closes. Check the page's content security policy if WebAssembly compilation is blocked.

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

## Static worker imports

A worker that forbids dynamic WebAssembly compilation needs the module at bundle time. Resolve the `workerd` condition of `@welltaut/core` and configure the bundler to supply the `.wasm` import as a compiled module. The [worker test](../../../conformance/worker.capnp) exercises the static entry.

## Other hosts

Use the [JSON protocol](../../../docs/BLOOD-ABI.md) for buffer ownership, command limits and reply handling. A raw native session follows the same command sequence. Submit a mutating command once and take its reply before submitting the next command.
