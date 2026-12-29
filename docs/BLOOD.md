# WellTaut Blood 0.0.1

This branch implements the WellTaut 0.3.0 calculation and rules engine in Blood. It uses the same source for a native shared library and a standalone WebAssembly module. The build produces five local npm packages, a .NET binding and an SDK with runnable examples. Existing workspace packages stay at 0.3.0 for comparison.

## Run an invoice

Use Node 24.15 or newer in the 24.x line, pnpm 11.0.9, Blood 0.0.25, a native C toolchain, Clang with a wasm32 target and `wasm-ld`. The workspace also supports Node 26. The lockfile pins Binaryen for the final WASM optimization pass. Set `WASM_CC` and `BLOOD_WASM_LD` to absolute paths if the default tools lack WebAssembly support.

```sh
pnpm install --frozen-lockfile
pnpm run build:blood
node examples/blood/invoice.mjs build/blood/welltaut.wasm examples/blood/invoice.json
```

The invoice returns a total of 89.96. To exercise a live session with preview, undo and rollback, run the command sequence in order. The seventh command intentionally fails. The last read still returns 43.73.

```sh
node examples/blood/session.mjs build/blood/welltaut.wasm examples/blood/commands/*.json
```

## Choose a host

| Host                            | Build output under `build/blood/`      | How to use it                                                                                                                                     |
| ------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| JavaScript and TypeScript       | `core/`, `packages/*.tgz`              | Use the [WellTaut API](../API.md) from ESM or CommonJS.                                                                                           |
| Browser                         | `core/`                                | Bundle the ESM entry. Allow WebAssembly compilation in the page's content security policy.                                                        |
| Worker with static WASM imports | `core/dist/worker.mjs`                 | Resolve the `workerd` export condition and let the runtime load `welltaut.wasm` as a compiled module.                                             |
| Python                          | `welltaut.wasm`                        | Run the [Wasmtime example](../examples/blood/wasmtime_host.py) with the pinned runtime in [requirements.txt](../examples/blood/requirements.txt). |
| Other WebAssembly hosts         | `welltaut.wasm`                        | Implement the [versioned ABI](BLOOD-ABI.md) or use the SDK's standalone JavaScript transport.                                                     |
| C or native FFI                 | `welltaut.h` and `welltaut.native`     | Link the library built for the host OS and CPU. See the [C example](../examples/blood/session.c).                                                 |
| .NET 9                          | `sdk/nuget/WellTaut.Blood.0.0.1.nupkg` | Reference the [managed package](../bindings/dotnet/README.md) and supply the path to the matching native library.                                 |

### Install the JavaScript build

Run `pnpm run pack:blood` in this repository. Install the local Core archive in a separate application, together with the archives for any adapters it uses. Keep their versions aligned. The React and Angular packages use the same peer dependencies as 0.3.0.

```sh
npm install /path/to/build/blood/packages/welltaut-core-0.0.1.tgz
```

```js
import { WtEngine } from '@welltaut/core';

const engine = new WtEngine();
try {
  engine.compile({ price: { value: 12 }, quantity: { value: 3 }, total: { rule: 'price * quantity' } });
  console.log(engine.exportState().values.total); // 36
} finally {
  engine.destroy();
}
```

The standard entry compiles the embedded bytes synchronously on first use. Each loaded entry reuses its module across engines. Create a separate engine per form or request. Keep the standalone `@welltaut/core/welltaut.wasm` asset for hosts that supply their own loader. The module has no host imports and needs SIMD, bulk memory and 64-bit integer support. The [Worker example](../conformance/worker.capnp) uses the same bytes.

### Exchange state

Blood 0.0.1, ABI v1 and snapshot V2 are separate version numbers. Continue writing V2 snapshots. The existing V1 reader and migration helpers remain available. Use structured import and export for application documents that omit internal row identifiers. See the [0.3 migration guide](MIGRATION-0.3.md) for row order and container presence.

The behavior baseline is commit `a1af808`. It includes the fixes after the 0.3.0 tag for hidden asynchronous checks, conflicting V1 migration paths and clearing dynamic dependencies by prefix. The framework source, demos and playground include the styling and navigation changes from that interval.

## Understand the boundary

- [Core](../core) owns parsing, built-ins, decimal arithmetic, rule evaluation, bounded pattern matching, dependency tracking, collection edits, transactions, validation, state transitions and the native and WASM exports.
- [JavaScript bindings](../bindings/typescript) translate public operations into session commands. JavaScript still owns callbacks, the authoring transform, subscriptions, asynchronous scheduling and the public history object. Session clients can instead use the built-in undo and redo commands.
- The JSON Schema compiler, UI components and framework integration remain host libraries. They call the same public Core API. The package build rejects the reference engine, evaluator, parser and graph in generated chunks.
- Direct hosts serialize commands per session. Take each reply before submitting another command, release handles when done and keep decimal values as strings. The [ABI guide](BLOOD-ABI.md) covers byte limits, callback rounds, errors and buffer ownership.

## Build and verify the SDK

The full check also requires Python 3, Node C headers and a .NET 9 SDK and runtime. Set `NODE_INCLUDE_DIR` if the Node headers live outside the installation prefix. The native test adapter supports macOS and Linux. The native SDK is specific to the machine it was built for.

```sh
pnpm run check:blood
```

This command checks the sources, runs the native and WASM conformance suites, packs the SDK, compares C, .NET and JavaScript replies, runs the adapter and application tests and installs the five archives in an isolated consumer. To build just the SDK and check its extracted contents, use `pnpm run sdk:blood`. The packer uses Python 3’s standard library to normalize archive metadata. The .NET library records the source commit and omits checkout-specific paths. Both commands write `build/blood/welltaut-blood-0.0.1-<platform>-<arch>.tar.gz` and a directory with [instructions and checksums](../bindings/SDK.md). Neither command publishes packages.

| Additional check                                            | Command                            |
| ----------------------------------------------------------- | ---------------------------------- |
| Production Angular and React demos in Cypress               | `pnpm run test:blood:browser`      |
| Static Worker with `workerd` on PATH                        | `pnpm run test:blood:worker`       |
| Operation counts and scaling                                | `pnpm run benchmark:blood`         |
| Fresh process import, first invoice, repeat cost and memory | `pnpm run benchmark:blood:startup` |
| Core and JSON Schema timings                                | `pnpm run benchmark:blood:report`  |
| TypeScript reference timings                                | `pnpm run benchmark:report`        |

To compare Python and JavaScript with the same extracted module, install the optional Wasmtime dependency in a virtual environment. Supply the absolute path to its Python interpreter when running the SDK check.

```sh
python3 -m venv build/wasmtime
build/wasmtime/bin/python -m pip install -r examples/blood/requirements.txt
WT_WASMTIME_PYTHON="$PWD/build/wasmtime/bin/python" pnpm run sdk:blood
```

The synchronous entry adds a substantial download and first-use cost. The build checks a separate 384 KiB gzip limit for the standalone module. The engine-loading bundle budgets include an additional 544 KiB for the embedded module. Helper-only bundles retain their existing limits. Compare representative workloads on the deployment hardware. V8 heap measurements alone exclude WASM linear memory.
