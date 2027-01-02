# WellTaut SDK 0.0.2

This branch implements the WellTaut 0.3.0 calculation and rules engine in Blood, including the 0.3.1 fixes. It uses the same source for a native shared library and a standalone WebAssembly module. The SDK includes five local npm packages, a Python wheel, a .NET package, a C extension layer and runnable examples. The workspace retains the 0.3.1 packages for comparison.

## Read the guides

For a first calculation, choose [TypeScript](../bindings/typescript/README.md), [Python](../bindings/python/README.md), [.NET](../bindings/dotnet/README.md) or [C](../bindings/c/README.md). Each program uses a package from the extracted SDK. They print `24.98` and `37.47` for two different quantities of the same item.

With workspace dependencies installed, run `pnpm run docs:dev` and open the documentation at `http://127.0.0.1:4300/docs`. The language selector follows you through previews, validation, sorting, saved state and extension examples. The version menu also opens the 0.3.1 npm guide.

## State transitions

All four bindings support [guarded state transitions](../apps/docs/content/transactions.md#state-transitions) in SDK 0.0.2. The [API table](../apps/docs/content/api.md#state-transitions) maps preview, commit and repeat to each language. The extension examples exercise a counter, a false guard and a partially completed run.

## Run an invoice

Use Python 3.11 or newer, Node 24.15 or newer in the 24.x line, pnpm 11.0.9, Blood 0.0.30, a native C toolchain, Clang with a wasm32 target (Clang 18+ or Apple Clang 17+ for non-Windows ARM64 builds) and `wasm-ld`. The workspace also supports Node 26. The lockfile pins Binaryen for the final WASM optimization pass. Set `WASM_CC` and `BLOOD_WASM_LD` to absolute paths if the default tools lack WebAssembly support.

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

| Host                            | Build output under `build/blood/`            | How to use it                                                                                                                            |
| ------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| JavaScript and TypeScript       | `core/`, `packages/*.tgz`                    | Use the [WellTaut API](../API.md) from ESM or CommonJS.                                                                                  |
| Browser                         | `core/`                                      | Bundle the ESM entry. Allow WebAssembly compilation in the page's content security policy.                                               |
| Worker with static WASM imports | `core/dist/worker.mjs`                       | Resolve the `workerd` export condition and let the runtime load `welltaut.wasm` as a compiled module.                                    |
| Python 3.11+                    | `sdk/python/welltaut-0.0.2-py3-none-any.whl` | Install the [typed package](../bindings/python/README.md) with Wasmtime or run the [direct example](../examples/blood/wasmtime_host.py). |
| Other WebAssembly hosts         | `welltaut.wasm`                              | Implement the [versioned ABI](BLOOD-ABI.md) or use the SDK's standalone JavaScript transport.                                            |
| C or native FFI                 | `welltaut.h` and `welltaut.native`           | Link the native library for the host. Add the [C extension layer](../bindings/c/README.md) and json-c to install callbacks.              |
| .NET 8, 9, 10 and 11            | `sdk/nuget/WellTaut.0.0.2.nupkg`             | See [supported .NET versions](../bindings/dotnet/README.md#supported-net-versions). Use `new WtEngine()` to open a document.             |

### Extend the engine

Register calculation functions before the first successful compilation. Attach named validators to declarations and async checks to paths. Plugins read the staged document through a restricted view and return commands. Blood applies the entire edit atomically. A preview discards its changes and a committed edit notifies subscribers once. Each host keeps its own callback code and schedules asynchronous I/O.

Compare the [Python](../examples/blood/extensions.py), [.NET](../examples/blood/ExtensionCheck.cs) and [C](../examples/blood/extensions.c) examples with the [TypeScript API comparison](../conformance/extensions.mjs). All use the same [pricing schema](../examples/blood/extensions.json). The examples cover callback errors, field visibility, history and cleanup. See the [SDK instructions](../bindings/SDK.md) to run them.

### Install the JavaScript build

Run `pnpm run pack:blood` in this repository. Install the local Core archive in a separate application, together with the archives for any adapters it uses. Keep their versions aligned. The React and Angular packages use the same peer dependencies as 0.3.0.

```sh
npm install /path/to/build/blood/packages/welltaut-core-0.0.2.tgz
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

Node loads `welltaut-scalar.wasm` for simple formulas, including exact decimal prices multiplied by integer quantities. Collections, repeating decimal quotients and custom precision policies load `welltaut.wasm` on demand. Keep both files beside the Node entry if copying it manually. The default browser entry embeds the compressed full engine and starts simple documents on a smaller scalar module. The [lazy browser entry](../bindings/typescript/README.md#split-the-browser-download) lets the bundler emit a deferred JavaScript chunk. The optional `@welltaut/core/external` entry lets the application supply the full engine separately. The `browser`, `module` and fallback conditions select the embedded build. When bundling server code, keep the package external or select the embedded build. Each loaded entry reuses compiled modules across engines. Create a separate engine per form or request. Keep the standalone `@welltaut/core/welltaut.wasm` asset for hosts that supply their own loader. The module has no host imports and needs SIMD, bulk memory and 64-bit integer support. The [Worker example](../conformance/worker.capnp) uses the same bytes.

### Exchange state

Blood 0.0.2, ABI v1 and snapshot V2 are separate version numbers. Continue writing V2 snapshots. The existing V1 reader and migration helpers remain available. Use structured import and export for application documents that omit internal row identifiers. See the [0.3 migration guide](MIGRATION-0.3.md) for row order and container presence.

The behavior baseline is [v0.3.1](changelog/0.3.1.md) at `c704994`. It includes the fixes after the 0.3.0 tag for hidden asynchronous checks, conflicting V1 migration paths and clearing dynamic dependencies by prefix. The framework source, demos and playground include the styling and navigation changes from that interval.

## Understand the boundary

- [Core](../core) owns parsing, built-ins, decimal arithmetic, rule evaluation, bounded pattern matching, dependency tracking, collection edits, transactions, validation, state transitions and the native and WASM exports.
- [JavaScript bindings](../bindings/typescript) translate public operations into session commands. JavaScript still owns callbacks, the authoring transform, subscriptions, asynchronous scheduling and the public history object. Session clients can instead use the built-in undo and redo commands.
- The JSON Schema compiler, UI components and framework integration remain host libraries. They call the same public Core API. The package build rejects the reference engine, evaluator, parser and graph in generated chunks.
- Direct hosts serialize commands per session. Take each reply before submitting another command, release handles when done and keep decimal values as strings. The [ABI guide](BLOOD-ABI.md) covers byte limits, callback rounds, errors and buffer ownership.

## Performance

The [benchmark report](BLOOD-BENCHMARKS.md) compares both JavaScript packages on the same workloads. In the January 1 comparison, Blood had lower median compilation times in all nine JSON Schema cases. At 64 nested collections, the median fell from 1.805 ms to 1.380 ms with the lint changes. TypeScript took 1.780 ms. At 256 source nodes the difference was smaller, with overlapping ranges.

In the earlier five-run comparison at `34a6c34`, Blood had lower medians in all 61 Core measurements. A 10,000-row decimal edit took 0.170 ms with Blood and 3.264 ms with TypeScript. Appending 16,000 rows with a shared sum took 90.293 ms and 109.127 ms respectively.

The current Node build escapes Unicode literals so V8 can store the JavaScript source in one byte per character. Across nine fresh processes per engine, import through the first invoice took 6.316 ms with Blood and 11.129 ms with TypeScript. Median resident memory grew by 5.797 MiB and 5.984 MiB respectively. The invoice uses the scalar module. Loading the full module adds memory.

The [SDK comparison](BLOOD-BENCHMARKS.md#sdk-language-comparison) measures the first 100 edits and the next 1,000 separately. At 50,000 fields, the second interval averaged 4.499 µs per edit on Blood in Node, 4.717 µs in C, 7.610 µs on .NET 11, 7.482 µs on .NET 9 and 13.500 µs in Python. The TypeScript reference took 9.846 µs.

- A single edit can update a terminal visibility predicate before publication. The transaction planner handles resets, diagnostics and dependent fields. Short arithmetic expressions can run directly, with the evaluator handling short-circuit logic and failures.
- `lintSchema` checks names and precision directly for plain inputs. It still checks template limits and decimal defaults. When no expression reads a computed or visibility-controlled field, the linter can skip a second compilation for cycle detection. Errors and concrete row indices still trigger the full check.
- When one input drives one terminal formula, Blood can locate both fields during compilation. Subsequent edits read the current values at those positions. The binding publishes compact changes without scanning for changes to the schema or row membership. History still sees the committed values before subscribers run.
- When restoring history without rows, Blood can reuse the decoded declarations. It validates the snapshot and recalculates computed fields before publishing the result.
- A direct `SUM` over a numeric wildcard column can read and add values in one pass. It still scans the column. When successive rows have a regular layout, Blood checks the expected cell by name and can skip a map lookup. The general evaluator handles mixed decimal scales, large coefficients and exceptional terms.
- For independent outputs or a linear chain, Blood can reuse the order in which it discovered affected fields. Other graphs use the general dependency planner.
- Blood reuses validated paths when appending rows. It can evaluate a staged subtotal from a single parent’s inputs, including the latest child. The general compiler handles missing inputs, chained formulas and visibility.
- The JavaScript engine can send captured edits and callback batch boundaries through [compact session operations](BLOOD-ABI.md#optional-compact-edits). The existing JSON interface remains available on both targets.
- With session history disabled, Blood can prepare independent numeric results before publication. Otherwise it keeps a rollback journal until the reply fits. JavaScript history reuses changed values and decimal tags from the reply.
- For large schemas the packaged JavaScript engine can reserve linear memory before compilation. The [memory measurements](BLOOD-BENCHMARKS.md#startup-and-memory) explain the 160 MiB reservation target and how to account for reuse.

## Build and verify the SDK

The full repository check also requires uv 0.13.6 with its built-in wheel backend, json-c development files, Node C headers and a .NET 9 SDK and runtime with the .NET 8 targeting pack. The first restore may also need the .NET trimming analyzers. Set `JSON_C_PREFIX` to the directory containing `include` and `lib` if json-c is outside the compiler search paths or standard Homebrew locations. Set `NODE_INCLUDE_DIR` if the Node headers live outside the installation prefix. The native test adapter supports macOS and Linux. The SDK includes the host native library by default. See below to include more platforms.

The compiler and linker affect the size of the WebAssembly module. To match CI on Ubuntu 24.04, install `clang-19` and `lld-19` and set these variables before running the checks. They leave the native compiler unchanged.

```sh
export WASM_CC=/usr/bin/clang-19
export BLOOD_WASM_LD=/usr/bin/wasm-ld-19
```

On macOS or Linux, run the full check from the repository root.

```sh
pnpm run check:blood
```

This command checks the sources, runs the native and WASM conformance suites, packs the SDK, verifies the Python wheel, compares C, .NET and JavaScript replies, runs the adapter and application tests and installs the five archives in an isolated consumer. To build just the SDK and check its extracted contents, use `pnpm run sdk:blood`. The packer uses Python 3’s standard library to normalize archive metadata. The .NET library records the source commit and omits checkout-specific paths. Both commands write `build/blood/welltaut-sdk-0.0.2-<platform>-<arch>.tar.gz` and a directory with [instructions and checksums](../bindings/SDK.md). Neither command publishes packages.

### Test the documented programs

After building the SDK, run `pnpm run docs:test:sdk` with `WT_WASMTIME_PYTHON` set to the interpreter with Wasmtime. It extracts the archive into a temporary directory, installs the packages and runs the same invoice and task programs that readers can download. The [documentation guide](../apps/docs/README.md) covers page links, search, browser tests and the playground.

### Build for additional native runtimes

Use the [SDK release guide](BLOOD-RELEASE.md) to verify and select the SDK with GitHub CLI. The [NuGet release guide](BLOOD-NUGET.md) covers the Linux, macOS and Windows matrix, package validation, signing and opt-in publishing. The `WellTaut` NuGet package follows the SDK version, currently 0.0.2. The 0.3.1 release defines compatibility with the original engine.

The native driver runs Blood checks and tests, builds with `BLOOD_CPU=generic`, and writes the binary, generated header and `native.json`. Use the same source tree and compiler for each runtime. For example, run the first command on Linux x64 and copy its output directory into `build/blood/extra` on the packaging machine. On an arm64 Mac with an x64-capable SDK, the second command can build an additional macOS slice.

```sh
python3 scripts/blood-native.py build/blood/extra/linux-x64
python3 scripts/blood-native.py build/blood/extra/osx-x64 --target macos-x64
WT_NATIVE_ASSETS="$PWD/build/blood/extra" pnpm run check:blood
```

Each immediate subdirectory must have the matching runtime identifier. Omit the host, which the packaging step builds locally. Collection checks the source fingerprint, native hash, executable architecture and header. The packer verifies that both managed frameworks have XML docs and that each packaged native asset matches its SDK counterpart. Test the resulting package on each target. The host test alone covers only the machine that runs it. When targeting multiple Linux distributions, build against the oldest supported glibc and test the same binary on each system.

### Test a packaged NativeAOT application

The SDK check builds a .NET 9 consumer with JSON reflection disabled and loads the native asset through NuGet. For a full NativeAOT test, install the native toolchain and publish the same consumer for a runtime in the manifest. The following example targets macOS arm64 with .NET 8. Use a fresh cache and output directory so an earlier local build with the same version and normalized timestamps cannot be selected. The source mapping restricts WellTaut to the local SDK and allows Microsoft runtime packs from NuGet.

```sh
work="$(mktemp -d)"
dotnet publish conformance/NativeConsumer.csproj -c Release -r osx-arm64 \
  -p:PublishAot=true -p:RestoreConfigFile="$PWD/conformance/NativeConsumer.nuget.config" \
  -p:RestorePackagesPath="$work/cache" --artifacts-path "$work/out" -o "$work/client"
"$work/client/NativeConsumer"
```

### Other checks

| Additional check                                                      | Command                              |
| --------------------------------------------------------------------- | ------------------------------------ |
| Production Angular and React demos in Cypress                         | `pnpm run test:blood:browser`        |
| Static Worker with `workerd` on PATH                                  | `pnpm run test:blood:worker`         |
| Operation counts and scaling                                          | `pnpm run benchmark:blood`           |
| Fresh process import, first invoice, repeat cost and memory           | `pnpm run benchmark:blood:startup`   |
| Resident memory with live documents                                   | `pnpm run benchmark:blood:memory`    |
| [Node, Python, C and C#](BLOOD-BENCHMARKS.md#sdk-language-comparison) | `pnpm run benchmark:blood:languages` |
| Core and JSON Schema timings                                          | `pnpm run benchmark:blood:report`    |
| TypeScript reference timings                                          | `pnpm run benchmark:report`          |

Set `WT_C_SANITIZERS=1` when running `pnpm run sdk:blood` or `pnpm run check:blood` to compile and run the extracted C extension consumers with AddressSanitizer and UndefinedBehaviorSanitizer. This requires the sanitizer runtimes for the chosen C compiler.

To run the Python integration tests, install the pinned Wasmtime dependency in a virtual environment. Supply the absolute path to its interpreter. The check installs the extracted wheel into a temporary directory offline, then exercises the public API and the standalone module.

```sh
python3 -m venv build/wasmtime
build/wasmtime/bin/python -m pip install -r examples/blood/requirements.txt
WT_WASMTIME_PYTHON="$PWD/build/wasmtime/bin/python" pnpm run sdk:blood
```

After building the SDK, run `python3 conformance/verify-wheel.py --test-wasmtime` from the checkout. It reads the supported range from the packaged project, installs the wheel with each supported Wasmtime major in a fresh uv environment and runs the host tests and extension example. Once version 52 is available, run `python3 conformance/verify-wheel.py --candidate 52` before raising the upper bound. Only that probe bypasses the wheel's declared range. After updating `bindings/python/pyproject.toml`, rebuild the SDK and rerun the supported matrix.

The embedded browser entry adds download and first-use costs. The build checks a separate 384 KiB gzip limit for the standalone module. The [browser bundle comparison](BLOOD-BENCHMARKS.md#browser-bundles) shows transfer sizes for the default and external entries. The package checks cover 24 imports in each mode and a 52 KiB gzip budget for `WtEngine` with `preloadWasm` from `@welltaut/core/external`. Helper-only bundles retain their existing limits. Compare representative workloads on the deployment hardware. V8 heap measurements alone exclude WASM linear memory.

## Exercise long-lived JavaScript hosts

Run `pnpm run benchmark:blood:lifecycle` to build the SDK engine and measure a million exact invoice quantity edits, 2,000 live documents switching to the full engine and 20 small-to-large-to-small compilation cycles. With a built package, run `node --expose-gc conformance/lifecycle.mjs` directly. Dispatch timing excludes result assertions. RSS includes the latency samples, runtime and allocator. Compare repeated runs on the same host. Forced garbage collection does not guarantee immediate page reclamation.

The JavaScript binding groups up to 1,000 sessions per WebAssembly instance. It reuses the compiled module and drops idle overflow instances. An idle primary instance above 64 MiB of linear memory is dropped too. This is a retention policy, not a limit on document size. Always destroy engines when finished.

The consumer checks also compare 64 deterministic edit sequences against the TypeScript source. Run `node conformance/promotion.mjs` from the repository root to reproduce a reported seed and step.
