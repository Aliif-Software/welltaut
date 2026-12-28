# WellTaut Blood

The 0.0.1 preview exposes the WellTaut 0.3.0 API through a Blood engine compiled to WebAssembly. The JavaScript package supports synchronous ESM and CommonJS consumers. It compiles the embedded module on first use. The workerd export imports the compiled WebAssembly asset directly.

Use a separate engine per form or request. Call destroy when done.

~~~js
import { WtEngine } from '@welltaut/core';

const engine = new WtEngine();
try {
  engine.compile({ price: { value: 12 }, qty: { value: 3 }, total: { rule: 'price * qty' } });
  console.log(engine.exportState().values.total);
} finally {
  engine.destroy();
}
~~~

The standalone WebAssembly module is exported as @welltaut/core/welltaut.wasm. The snapshot format is V2. The versioned session ABI is independent of the snapshot format.
