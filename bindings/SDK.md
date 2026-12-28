# WellTaut Blood SDK

The SDK contains a portable WebAssembly module and a native shared library for the host identified in [manifest.json](manifest.json). The JavaScript and .NET examples accept UTF-8 JSON files. The C example demonstrates the native session ABI.

Use this directory as the working directory. Verify the extracted files with `shasum -a 256 -c SHA256SUMS` or `sha256sum -c SHA256SUMS`.

## WebAssembly

Run the samples with Node 24. No package installation is required.

```sh
node examples/blood/invoice.mjs welltaut.wasm examples/blood/invoice.json
node examples/blood/session.mjs welltaut.wasm examples/blood/commands/*.json
```

The low-level ESM client in `bindings/typescript/calculate.mjs` also accepts a precompiled module in browsers. Use `createRuntime(module).createSession()`, then call `execute(command)` and finally `dispose()`. See the [ABI and command reference](docs/BLOOD-ABI.md).

## Python and Wasmtime

Python can run the same module without a JavaScript runtime or a native WellTaut library. The example reads binary UTF-8 input, checks byte counts and releases the session on exit. Install the pinned runtime in a virtual environment.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r examples/blood/requirements.txt
.venv/bin/python examples/blood/wasmtime_host.py --calculate welltaut.wasm examples/blood/invoice.json
.venv/bin/python examples/blood/wasmtime_host.py welltaut.wasm examples/blood/commands/*.json
```

To reuse a compiled module, construct `Runtime(Path("welltaut.wasm"))` once. Use `with runtime.session() as execute` for each independent document. Pass UTF-8 bytes to `execute` and inspect `reply["ok"]` before reading values. A transport exception should end that session because the write may already have committed.

## .NET

A .NET 9 runtime and a compatible SDK can build the example from the included project. The [managed binding guide](bindings/dotnet/README.md) shows the client API. To reference the prebuilt binding in another project, install the local `WellTaut.Blood` package from the `nuget` folder. Keep the matching native library available to the host.

```sh
dotnet build examples/blood/Invoice.csproj -p:NuGetAudit=false
dotnet examples/blood/bin/Debug/net9.0/Invoice.dll ./welltaut.native --session examples/blood/commands/*.json
```

## C

On macOS, compile the example and keep the executable next to the library. On Linux replace `@loader_path` with the single-quoted literal `'$ORIGIN'`.

```sh
cc -std=c11 -I. examples/blood/session.c ./welltaut.native -Wl,-rpath,@loader_path -o session
./session examples/blood/commands/*.json
```

The invoice calculation returns `89.96`. The eight session commands commit `43.73`, preview `103.7`, export the committed total, undo and redo the edit, then attempt an invalid write. The last read returns `43.73`. The rejected write is intentional.

## npm

The `npm` directory contains the five versioned archives. Install the core archive alongside any adapters you use. The React and Angular packages require their usual framework peers. In a new project, for example, run the following command with an absolute path to the archive.

```sh
npm install /path/to/sdk/npm/welltaut-core-0.0.1.tgz
```

The public `@welltaut/core` API embeds the module and supports ESM and CommonJS. The `workerd` export uses a static WASM import. The snapshot format is V2. The v1 suffix on the native entry points identifies the ABI.
