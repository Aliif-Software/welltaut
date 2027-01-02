# WellTaut SDK

WellTaut is a deterministic calculation and rules engine for forms, quotes, and APIs. Define calculations, validation, and field visibility once, then run them in a browser, server, or native process without `eval`. The engine tracks dependencies between fields, recalculates only affected rules on each edit, supports exact decimal strings, and handles previews, undo/redo, and atomic rollback.

This SDK packages the same WellTaut 0.3.1 engine built in Blood for WebAssembly and native hosts, with bindings for TypeScript, Python, .NET, and C. Start in the extracted SDK directory and run `shasum -a 256 -c SHA256SUMS` or `sha256sum -c SHA256SUMS` to verify the files.

## Calculate an invoice

Choose a language. Each guide starts with a complete program. At a unit price of 12.49, two units cost 24.98. Change the quantity to three and the engine recalculates the total as 37.47.

| Guide                                                         | Package in this SDK                      | Runtime                    |
| ------------------------------------------------------------- | ---------------------------------------- | -------------------------- |
| [TypeScript and JavaScript](../bindings/typescript/README.md) | `npm/welltaut-core-0.0.2.tgz`            | WebAssembly                |
| [Python](../bindings/python/README.md)                        | `python/welltaut-0.0.2-py3-none-any.whl` | Python 3.11+ with Wasmtime |
| [.NET](../bindings/dotnet/README.md)                          | `nuget/WellTaut.0.0.2.nupkg`             | Packaged native library    |
| [C](../bindings/c/README.md)                                  | `bindings/c` and `welltaut.native`       | C11 with json-c            |

Check `runtimes` in `manifest.json` for your process architecture. The root `welltaut.native` matches `rid`. Other native libraries, when included, live in `native/<rid>/welltaut.native`. The archive name identifies the packaging host. The standalone `welltaut.wasm` works across platforms. See the [ABI guide](../docs/BLOOD-ABI.md) for direct JSON calls.

## Work with large documents

Compile once per document and send related edits together. A wildcard sum scans the rows when it runs. Reading the total after the last write lets the edits share that scan.

When measuring the npm package, separate the first invoice from subsequent edits. The entry shares a WebAssembly instance across engines. For large schemas it can reserve linear memory in advance, up to a target of 160 MiB. Normal allocations can grow beyond that target. Other hosts manage their own instances or native libraries.

## Try an extension

The Python, .NET and C examples use the same [pricing schema](../examples/blood/extensions.json). Each installs `TWICE` and a validator named `underLimit`. A plugin calculates the fee from the staged line total and adds a discount and tax. A subscriber sees one committed total of 19. The preview returns 23 without updating the document. A later rejected edit leaves the total at 19.

| Host                 | Start here                                    | Example                                               |
| -------------------- | --------------------------------------------- | ----------------------------------------------------- |
| Python with Wasmtime | [Python guide](../bindings/python/README.md)  | [Pricing plugin](../examples/blood/extensions.py)     |
| .NET 8, 9, 10 and 11 | [Managed guide](../bindings/dotnet/README.md) | [Pricing plugin](../examples/blood/ExtensionCheck.cs) |
| C11 with json-c      | [C guide](../bindings/c/README.md)            | [Pricing plugin](../examples/blood/extensions.c)      |

Install callback code on each engine. V2 snapshots contain document state. Keep subscriptions, validators and functions in the host process. Use a separate engine per document and release it when the owner finishes.

## WebAssembly

Run the samples with Node 24. No package installation is required.

```sh
node examples/blood/invoice.mjs welltaut.wasm examples/blood/invoice.json
node examples/blood/session.mjs welltaut.wasm examples/blood/commands/*.json
```

The low-level ESM client in `bindings/typescript/calculate.mjs` also accepts a precompiled module in browsers. Use `createRuntime(module).createSession()`, then call `execute(command)` and finally `dispose()`. See the [ABI and command reference](../docs/BLOOD-ABI.md).

## Python and Wasmtime

Python 3.11 or newer can run the same module without a JavaScript runtime or a native WellTaut library. The wheel embeds the module. The direct request example below uses the standalone file.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install python/welltaut-0.0.2-py3-none-any.whl
.venv/bin/python examples/blood/extensions.py
.venv/bin/python examples/blood/wasmtime_host.py --calculate welltaut.wasm examples/blood/invoice.json
.venv/bin/python examples/blood/wasmtime_host.py welltaut.wasm examples/blood/commands/*.json
```

To reuse a compiled module, use `with Runtime(Path("welltaut.wasm")) as runtime`. Use `with runtime.session() as execute` for each independent document. Pass UTF-8 bytes to `execute` and inspect `reply["ok"]` before reading values. A transport exception should end that session because the write may already have committed.

## .NET

For .NET 10 (LTS) and .NET 11 (STS), install `WellTaut` from the `nuget` folder into your application. NuGet selects the `net9.0` assembly automatically. Your application runs on its own runtime. `new WtEngine()` opens a document. `WtEngine.Calculate(request)` runs a stateless calculation. Both share the packaged library. Use [an explicit runtime](../bindings/dotnet/README.md#when-to-use-wtruntime) for custom library paths, raw sessions or control over unloading. See the [supported versions and tested platforms](../bindings/dotnet/README.md#supported-net-versions) for details, including .NET 8 and 9 compatibility.

The bundled example targets `net9.0` and requires the .NET 9 runtime. It references the binding source and loads the native library at the specified path.

```sh
dotnet build examples/blood/Invoice.csproj -p:NuGetAudit=false
dotnet examples/blood/bin/Debug/net9.0/Invoice.dll ./welltaut.native --extensions examples/blood/extensions.json
dotnet examples/blood/bin/Debug/net9.0/Invoice.dll ./welltaut.native --session examples/blood/commands/*.json
```

## C

The [C extension API](../bindings/c/welltaut_extensions.h) exposes opaque JSON handles. Building its implementation requires json-c. For direct protocol calls the raw header only needs the native library. On macOS, compile the following example and keep the executable next to the library. On Linux replace `@loader_path` with the single-quoted literal `'$ORIGIN'`.

```sh
cc -std=c11 -I. examples/blood/session.c ./welltaut.native -Wl,-rpath,@loader_path -o session
./session examples/blood/commands/*.json
```

The invoice calculation returns `89.96`. The eight session commands commit `43.73`, preview `103.7`, export the committed total, undo and redo the edit, then attempt an invalid write. The last read returns `43.73`. The rejected write is intentional.

## npm

The `npm` directory contains the five versioned archives. Install the core archive alongside any adapters you use. The React and Angular packages require their usual framework peers. In a new project, for example, run the following command with an absolute path to the archive.

```sh
npm install /path/to/sdk/npm/welltaut-core-0.0.2.tgz
```

Node loads `welltaut-scalar.wasm` for simple formulas, including exact decimal prices multiplied by integer quantities. Collections, repeating decimal quotients and custom precision policies load `welltaut.wasm` on demand. Keep both files beside the Node entry if copying it manually. The default browser entry embeds the compressed full engine and starts simple documents on a smaller scalar module. The optional `@welltaut/core/external` entry lets the application supply the full engine separately. The `workerd` export uses a static WASM import. The snapshot format is V2. The v1 suffix on the native entry points identifies the ABI.

## State transitions

The extension examples use `count`, `next` and `can` in `examples/blood/extensions.json`. Each step copies the computed `next` into `count` while `can` is true. Preview leaves the document unchanged. A repeat returns the number of completed steps. If a later step fails, previous commits remain available. See the language guides above for the method names.
