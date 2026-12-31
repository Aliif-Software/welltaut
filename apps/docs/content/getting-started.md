# Install WellTaut

The 0.0.1 SDK preview contains local packages for TypeScript, Python, .NET and C. Start in the directory that contains `manifest.json`. For the npm release, use the [0.3.1 guide](/docs/0.3.1/getting-started).

## Get the SDK

If you already have an archive, unpack it and open the `sdk` directory. Run `sha256sum -c SHA256SUMS` on Linux or `shasum -a 256 -c SHA256SUMS` on macOS. These checks compare the extracted files to the included manifest.

To build the preview from source, use the `blood` branch and the [build prerequisites](../../../docs/BLOOD.md#build-and-verify-the-sdk). The SDK target builds the packages and checks a fresh extraction.

```sh
pnpm install --frozen-lockfile
pnpm run sdk:blood
cd build/blood/sdk
```

## Install

```setup

```

## Check the result

The [first calculation](./overview.md#run-the-invoice) should print `24.98` followed by `37.47`. If the native library cannot load, compare the process architecture to the `runtimes` array in `manifest.json`.

| Host                     | What runs            | What to keep together                                                                          |
| ------------------------ | -------------------- | ---------------------------------------------------------------------------------------------- |
| TypeScript or JavaScript | Embedded WebAssembly | Install Core and any adapters from the same release.                                           |
| Python                   | Wasmtime             | The wheel includes the module. Use the interpreter from the installation step.                 |
| .NET                     | Native library       | NuGet selects a native asset for the application. The local feed can have a subset of targets. |
| C                        | Native library       | Use the matching header, library and C sources. The extension layer links json-c.              |

## Add an adapter

To bind the invoice to form controls, install [Angular](./angular.md#install) or [React](./react.md#install) alongside the matching Core package. Both guides show how to read the calculated total.

## Run the demos

Open the [invoice demo](/demo) to edit several lines or [the playground](/playground) to try your own rules. The [first calculation](./overview.md) can send a complete invoice line to the playground.

## Use the standalone module

For a direct request from the SDK directory, run the sample below with Node 24. It reads a different invoice with a total of `89.96`.

```sh
node examples/blood/invoice.mjs welltaut.wasm examples/blood/invoice.json
```

See [WebAssembly and workers](./webassembly.md) for loading choices and the [JSON protocol](../../../docs/BLOOD-ABI.md) for request and response formats.
