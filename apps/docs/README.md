# WellTaut documentation

The [first calculation](content/overview.md) starts with one invoice line. The site reads the language examples from the package guides and builds standalone HTML. Both invoice demos serve that output at `/docs`.

## Preview locally

From the repository root, use Node 24.15+ on the 24.x line or Node 26 and pnpm 11.0.9.

```sh
pnpm install --frozen-lockfile
pnpm run docs:dev
```

Open [the preview](http://127.0.0.1:4300/docs). Set `PORT` to change the port. The preview includes the React invoice demo at `/` and the playground at `/playground`. It works without a native build. Save a change to a guide, stylesheet or browser script, then refresh after the build message. Restart the server when changing the renderer or adding pages to the catalog. To use the Angular demo instead, run `pnpm run demo:angular` and open [its documentation](http://localhost:4200/docs).

For a static build run `pnpm run docs:build`. The result is `apps/docs/dist/docs/`. To serve the complete site, build either demo with its package's `build` script. The final step adds the guides, sitemap, language model files and playground page. Use a static host that serves `index.html` in each directory. Keep `/docs/` out of any catch-all application rewrite.

## Choose the source

| Change                                               | File                                                                                                                                                                     |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| First calculation, guides or integration examples    | [Current content](content)                                                                                                                                               |
| A package installation command or invoice            | [TypeScript](../../bindings/typescript/README.md), [Python](../../bindings/python/README.md), [.NET](../../bindings/dotnet/README.md) or [C](../../bindings/c/README.md) |
| Python, .NET or C API                                | [Python API](content/python-api.md), [.NET API](content/dotnet-api.md), [C API](content/c-api.md)                                                                        |
| TypeScript declarations, built-ins or errors         | [API.md](../../API.md)                                                                                                                                                   |
| SDK build, ABI or limits                             | [Build guide](../../docs/BLOOD.md), [ABI](../../docs/BLOOD-ABI.md), [limits](../../docs/LIMITATIONS.md)                                                                  |
| Blood and TypeScript timing comparison               | [Benchmarks](../../docs/BLOOD-BENCHMARKS.md)                                                                                                                             |
| Navigation order, editions or API chapter boundaries | [Page catalog](src/catalog.mjs)                                                                                                                                          |
| Site layout, search and interaction                  | [HTML renderer](src/layout.mjs), [client](client), [styles](styles)                                                                                                      |

The unversioned route and `/docs/0.0.1` describe the SDK preview. The version comes from [core/package.blood](../../core/package.blood). The seven earlier npm guides are preserved under [0.3.1](content/0.3.1). Each edition has its own search results. The chapter names in [API.md](../../API.md) and the setup and invoice headings in the package guides are build inputs. Update their selectors when renaming them.

## Write a guide

1. Add a Markdown file under `content/` and a page in the catalog. Use one H1, a short paragraph about the reader's task and H2 headings for the outline.
2. Link to repository files using relative Markdown links, including fragments. The builder resolves the corresponding article when available. For the TypeScript reference, link to a heading in `../../../API.md`. Keep old section links working when renaming headings.
3. Show the expected result and explain what changed. Use regular fenced blocks for code. Raw HTML is disabled.
4. Regenerate the consolidated reference and run the checks below.

A `json playground` fence is a complete WellTaut schema. The builder compiles it, exports the inputs and encodes a link with the demo's share format. The invoice diagram uses the [Core guide's schema](content/core.md) and twelve quantities evaluated during the build. Following a link opens a live engine with the same data.

For a task with four runnable examples, use consecutive fences tagged `ts example`, `python example`, `cs example` and `c example` in that order. See [previews](content/transactions.md). Add the expected program output to [the SDK runner](../../conformance/documentation.mjs) and the page to [the download test](tests/site.test.mjs). The empty `invoice`, `programs` and `setup` fences on the first two pages insert the diagram, package programs and installation commands. Plain Markdown downloads include the code.

## Verify changes

```sh
pnpm run docs:generate
pnpm run docs:check
pnpm run docs:test
pnpm --filter @welltaut/docs run lint
pnpm --filter @welltaut/docs run format:check
```

The static checks cover rendered links, old bookmarks, raw Markdown, downloaded programs, search results and duplicate IDs. The browser suite uses Chromium and axe. Build the demo first, or reuse the build from `docs:dev`.

```sh
pnpm --filter @welltaut/docs exec playwright install --only-shell chromium
pnpm --filter @welltaut/react-invoice-demo run build
pnpm run docs:test:browser
```

For executable examples, follow the [SDK prerequisites](../../docs/BLOOD.md#build-and-verify-the-sdk). Set `WT_WASMTIME_PYTHON` to the interpreter with Wasmtime installed. The script uses the extracted package archive in a temporary directory. It compares packaged guides, checks public names, runs the programs and type-checks the Angular template and React component.

```sh
pnpm run sdk:blood
pnpm run docs:test:sdk
```

A change to a package README requires rebuilding the SDK. For edits confined to the task guides, use the existing archive and rerun `docs:test:sdk`.
