# Blood and TypeScript benchmarks

In Node, importing Blood and finishing the first invoice took **6.316 ms** against **11.129 ms** for TypeScript. The median resident memory increase was **5.797 MiB** for Blood and **5.984 MiB** for TypeScript. This invoice uses the scalar WebAssembly module. Workloads that need the full module have a different memory profile.

The [SDK language comparison](#sdk-language-comparison) covers Node, Python, C and C# with [`wt_session_edit_v2`](BLOOD-ABI.md). The startup, browser, SDK and live memory tests use the December 31 build. The Core tables from Flat graph through Formulas, removals and imports record the five-run comparison at `34a6c34`. The [JSON Schema results](#json-schema) use the January 1 lint changes.

In the earlier comparison, Blood had the lower median in **61 of 61 Core cases**. The median of the 61 TypeScript-to-Blood time ratios was 1.61. Blood led in all five pairs on 59 Core workloads. On 18, its median time was at most half the TypeScript median. Editing a 10,000-row decimal invoice took 0.170 ms with Blood and 3.264 ms with TypeScript. With automatic checkpoints enabled, the edit took 0.180 ms and 3.300 ms respectively.

On January 1, Blood had the lower median in **all nine JSON Schema compilation cases**. At 64 nested collections, Blood took 1.380 ms against 1.780 ms for TypeScript and led in all 12 rounds. At 256 source nodes, Blood took 1.385 ms against 1.420 ms and led in eight rounds. The small difference at that size can vary with machine load.

## How to read the results

We measured the 0.0.1 SDK preview from December 30, 2026 through January 1, 2027, with Node 24.22.1 on an Apple M3 Pro running macOS arm64. The TypeScript reference is the 0.3.1 workspace build. Blood timings include JavaScript binding work, command transport and WebAssembly execution. The SDK comparison measures native hosts separately. The browser measurements use Chrome 159.

- Times are in milliseconds unless a column specifies microseconds. In the workload tables from Flat graph through Formulas, removals and imports, each engine column gives the median and the lowest and highest results across five processes. The ranges show variation between runs. Each run contributes its p50 for sampled operations, median for bulk work or single compile time.
- We alternated which engine ran first in each pair. All five runs per engine are included. A Blood / TS ratio below 1 means Blood took less time. Counts use the reported times before rounding the ratio. Small differences can reflect measurement noise.
- Earlier Blood gives the five-run median from commit `db81b4e` on this machine. These historical numbers come from a different run. Comparing absolute times from different runs can confound engine changes with machine load. The [startup comparison](#changes-since-the-previous-build) isolates the effect of escaping Unicode literals in the Node entry.

## Browser bundles

### Opt-in code splitting

The `@welltaut/core/lazy` entry with `WtEngine` and `preloadEngine` measured 50.35 KiB gzip on initial load and 324.44 KiB deferred (374.79 KiB combined). The default self-contained entry measured 374.28 KiB. Splitting saves initial transfer only when the caller can delay loading the full engine. These figures include all statically reachable chunks, each compressed independently with gzip level 9 after minification by esbuild 0.28.2 for ES2022. The [package test](../scripts/blood-lazy.mjs) caps initial transfer at 52 KiB and combined transfer at 384 KiB.

### Decoder comparison

With the same engine bytes and session pooling, replacing the embedded WebAssembly Zstandard decoder with bundled `fzstd` reduced the default `WtEngine` browser entry from 398.85 to 374.27 KiB gzip and from 385.24 to 365.26 KiB Brotli. The external entry remained 49.33 KiB gzip. The package checks cap the self-contained `WtEngine` import at 384 KiB gzip.

On Chrome 159 (macOS arm64), the median time to import and calculate an exact invoice was 8.4 ms before and 8.7 ms after. The first `getSchema()` and state check then took 13.6 ms before and 26.5 ms after. This step loads the full engine synchronously once per entry. For latency-sensitive applications, the external entry can preload a separately served module.

The comparison alternated two minified ES2022 ESM bundles over 11 fresh contexts each. Each context imported a local blob without network transfer, multiplied decimal price `12.49` by quantity 3 and checked `37.47` before and after loading the full engine. These timings exclude download savings.

### Earlier embedded WebAssembly decoder

On December 31, 2026, we compared the packaged TypeScript 0.3.1 and Blood 0.0.1 entries using the [consumer bundle checks](../scripts/consumer-bundles.mjs). Each row is a separate minified, tree-shaken ES2022 browser ESM bundle from esbuild 0.28.2. Values are KiB with gzip level 9. Framework peers are external. The previous Blood build is `c2f06f7`.

| Import              | TypeScript | Previous Blood | Default Blood | External JS and embedded modules |
| ------------------- | ---------: | -------------: | ------------: | -------------------------------: |
| `compareDecimal`    |       4.38 |           4.39 |          4.39 |                             4.39 |
| `checkPattern`      |       2.54 |         528.12 |         15.40 |                            15.40 |
| `lintSchema`        |      21.99 |         529.18 |        371.25 |                            21.81 |
| `WtEngine`          |      71.84 |         534.10 |        398.58 |                            49.12 |
| `compileJsonSchema` |      32.11 |         542.85 |        400.10 |                            50.09 |
| `useWtEngine`       |      88.97 |         547.09 |        410.53 |                            61.89 |
| `WtEngineService`   |      88.62 |         546.59 |        410.11 |                            61.41 |

The default entry needs no asset setup. Its `WtEngine` bundle is 385.93 KiB with Brotli quality 11. Checked decimal arithmetic adds 1.78 KiB gzipped to the 396.80 KiB compressed build. The [external entry](../bindings/typescript/README.md#serve-the-full-browser-engine-separately) includes the scalar module and excludes the separate full module. With `WtEngine` and `installWasm`, the JavaScript bundle costs 49.41 KiB gzipped. Adding the 376.62 KiB full module brings a cold download to 426.03 KiB gzipped or 343.67 KiB with Brotli. Separate delivery can reuse a cached or precompiled module.

### Chrome first invoice

Each cell gives the median time in milliseconds from dynamic import through engine creation, compilation, verifying the exported total and destruction. The test rotated the five builds over nine fresh contexts per case in Chrome 159 on macOS arm64. It used uncompressed bundles over loopback with HTTP caching disabled. Production transfer times depend on deployment.

| Workload                           | TypeScript | Blood `c2f06f7` | Compressed before decimal support in the scalar module | Default Blood | External Blood |
| ---------------------------------- | ---------: | --------------: | -----------------------------------------------------: | ------------: | -------------: |
| Numeric price                      |      9.870 |          12.485 |                                                  8.050 |         8.145 |          7.275 |
| Exact decimal price                |     10.270 |          14.875 |                                                 18.975 |         8.170 |          7.470 |
| Exact decimal total divided by two |     10.675 |          15.330 |                                                 18.960 |         8.260 |          7.670 |

All three invoices use quantity 3. The numeric price is 12 and the decimal price is the string `12.49`. The division case checks the exact result `18.735`. The compressed build before this change expanded the full engine for both decimal cases. The current default and external builds finish all three on the scalar module. The [distribution tests](../conformance/distribution.mjs) guard against decompressing or compiling the full engine for the decimal invoice. Wider arithmetic, repeating quotients, schema inspection and other full-engine operations still pay the cost of synchronous decompression on first use with the default entry.

## Startup and memory

The first invoice creates an engine, compiles three fields, checks the exported total and destroys the engine. Node loads the 32,267-byte scalar module for this workload. It loads the 1,078,455-byte full module on demand, for example when a document uses collections. The default browser build embeds both modules.

| Engine     | Import (ms) | First invoice (ms) | Combined (ms) | Repeat (ms) | RSS change (MiB) |
| ---------- | ----------: | -----------------: | ------------: | ----------: | ---------------: |
| TypeScript |       7.816 |              3.314 |        11.129 |       0.080 |            5.984 |
| Blood      |       3.710 |              2.315 |         6.316 |       0.025 |            5.797 |

Each column is a separate median across nine fresh processes per engine with the Node compile cache disabled. Import excludes process startup. Combined measures import through the first invoice. Repeat averages the next 100 invoices per process. Resident set size (RSS) includes code pages and temporary allocations. An earlier 31-round check before the addition of `wt_session_edit_v2` alternated which engine ran first. Blood had the lower RSS increase and combined time in all 31 pairs. The respective median RSS increases were 5.750 MiB and 5.969 MiB. This small difference can vary with the runtime and installation path.

## Memory with live documents

The [memory benchmark](../conformance/memory.mjs) creates equal numbers of input fields and calculated outputs. It runs garbage collection before the baseline, imports the package, compiles the document and checks each of 100 edits. The input schema and engine stay live across the final forced collection. Each cell shows the median RSS increase in MiB across five fresh processes per engine and size. These samples do not measure peak memory.

| Fields | Engine     | After import | After compile | After 100 edits | After GC |
| -----: | ---------- | -----------: | ------------: | --------------: | -------: |
|    100 | TypeScript |        3.641 |         6.016 |           7.203 |    7.281 |
|    100 | Blood      |        2.734 |         4.469 |           4.938 |    5.234 |
|  1,000 | TypeScript |        3.516 |        14.719 |          15.859 |   16.047 |
|  1,000 | Blood      |        2.688 |         6.469 |           8.078 |    8.500 |
| 10,000 | TypeScript |        3.219 |        58.703 |          59.172 |   57.109 |
| 10,000 | Blood      |        2.438 |        17.016 |          17.234 |   17.469 |
| 50,000 | TypeScript |        1.797 |       175.500 |         175.922 |  165.750 |
| 50,000 | Blood      |        1.609 |        28.438 |          28.906 |   27.859 |

All four sizes used the scalar module. In a five-run probe on the earlier build, calling `engine.getFunctionRegistry()` after the edits loaded the full module. After another garbage collection, Blood used 7.719 MiB against 7.609 MiB for TypeScript at 100 fields and 107.797 MiB against 170.094 MiB at 50,000 fields.

The JavaScript binding reuses a 64 KiB reply buffer per full WebAssembly instance for compact operations. A scalar instance shares one edit buffer across sessions. It grows on demand to at most 128 KiB plus 256 bytes for the field path. A session that finishes eligible numeric batches can retain up to 64 KiB of additional scratch space until disposal.

For large schemas, the packaged JavaScript engine estimates space from top-level field and rule counts. It can grow linear memory in advance to a target of up to 160 MiB. Existing pages count toward that target. Normal allocation can grow beyond it. The instance retains pages for reuse after a document closes. V8 heap deltas omit this memory.

## Changes since the previous build

The Node ESM and CommonJS builds now escape non-ASCII literals. This lets V8 keep the source in a one-byte string while preserving the Unicode values at runtime. In a comparison before the addition of `wt_session_edit_v2`, both builds used identical scalar and full WebAssembly binaries. In that test, the median RSS increase through the first invoice fell from 6.438 MiB to 5.766 MiB in two consecutive nine-process runs. The TypeScript medians were 6.000 MiB and 5.953 MiB. The [distribution tests](../conformance/distribution.mjs) check both the source encoding and the behavior of Unicode case folding and migration labels.

## SDK language comparison

Blood on Node edited the exact decimal invoice in 2.826 µs against 7.803 µs for TypeScript. Numeric invoice edits took 2.540 µs and 6.516 µs respectively. Both invoices use the scalar module for integer quantity edits. The original price string and precision survive promotion to the full module.

At all four graph sizes, both .NET versions took longer than TypeScript for the first 100 edits and less time per edit for the next 1,000. Python showed the opposite pattern. At 50,000 fields, Python took 13.500 µs per edit in the second interval against 9.846 µs for TypeScript. Blood on Node and C beat TypeScript in both intervals at every size.

The [cross-language benchmark](../conformance/languages/run.py) runs the public SDK bindings on macOS arm64 with an Apple M3 Pro. Each cell is the median of nine fresh processes. These results include the work done by each binding, including conversion of input and output values. The runner rotates host order and reverses workload order between rounds. It checks every invoice total and edited output. All 324 runs are included.

The TypeScript row uses the original 0.3.1 workspace engine. Both JavaScript implementations run on Node 24.22.1 with the compile cache disabled. Blood on Node reads the 0.0.1 npm package. Python 3.15.2 uses the wheel and Wasmtime 51.0.0. C uses Apple Clang 21 with `-O3` and json-c 0.19. The C# clients use Release builds and the local NuGet package on .NET 9.0.22 and 11.0.0. C and C# use the native library. Python uses the full WebAssembly module. Node uses the scalar module for both invoices and all four flat graphs.

Each host uses its public defaults. C, Python and C# retain undo history in Blood. The [Node adapter](../bindings/typescript/client.ts) delegates checkpoints to JavaScript and disables history in Blood. The compact `wt_session_edit_v2` reply can carry exact decimals and undo and redo flags. This lets hosts keep those features on eligible edits without decoding a full JSON reply.

**RSS is total process memory** in this section. The parent reads the child's resident set with `ps` while the child waits. It includes the language runtime and any memory awaiting collection. The earlier Node-only test measures the increase from a baseline inside an already running process. Neither measure gives peak memory.

For each invoice, launch time starts before spawning the process and ends when the parent receives the success signal after the first engine closes. This includes runtime startup, loading the binding, compiling the three fields, exporting state and checking the total. RSS is sampled at that point. Repeat time is the mean cost per invoice for 100 new engines sharing a loaded runtime. Edit time is the mean of 1,000 verified writes to one open engine after 100 warm-up writes. Quantity alternates between two and three. The numeric unit price is 12 and the decimal unit price is the exact string `12.49`.

### Numeric invoice

| Host              | Launch to invoice (ms) | RSS (MiB) | Repeat (µs) | Edit (µs) |
| ----------------- | ---------------------: | --------: | ----------: | --------: |
| TypeScript        |                 37.297 |    51.891 |      76.175 |     6.516 |
| Blood / Node      |                 31.862 |    51.125 |      27.695 |     2.540 |
| Python / Wasmtime |                129.666 |    88.125 |     269.266 |    12.706 |
| C / json-c        |                  3.673 |     3.281 |      11.050 |     3.849 |
| C# / .NET 9       |                 41.472 |    46.797 |      13.222 |     6.402 |
| C# / .NET 11      |                 36.807 |    49.359 |      13.289 |     6.429 |

### Exact decimal invoice

| Host              | Launch to invoice (ms) | RSS (MiB) | Repeat (µs) | Edit (µs) |
| ----------------- | ---------------------: | --------: | ----------: | --------: |
| TypeScript        |                 37.353 |    52.406 |      88.054 |     7.803 |
| Blood / Node      |                 32.219 |    51.062 |      28.733 |     2.826 |
| Python / Wasmtime |                129.258 |    88.578 |     275.236 |    15.070 |
| C / json-c        |                  3.705 |     3.391 |      12.470 |     4.559 |
| C# / .NET 9       |                 38.802 |    46.891 |      14.988 |     7.403 |
| C# / .NET 11      |                 35.715 |    49.375 |      15.682 |     7.283 |

### Live documents

Each pair of fields contains one input and one rule, `out_i = in_i * 2 + 1`. Compile time covers the public compile call after parsing the schema and constructing the engine. Each edit writes the next input in order, wrapping at the end of the document, and checks its calculated output.

The first 100 edits include any first-use costs such as just-in-time compilation. The parent then samples RSS with the original schema and engine live, without forcing garbage collection. The same process resumes for 1,000 more edits on the same document. Each edit column reports the median of the per-process mean times per write. Both intervals exclude the pause for RSS sampling.

#### 100 fields

| Host              | Compile (ms) | RSS (MiB) | First 100 (µs/edit) | Next 1,000 (µs/edit) |
| ----------------- | -----------: | --------: | ------------------: | -------------------: |
| TypeScript        |        4.249 |    55.016 |              32.743 |                7.702 |
| Blood / Node      |        1.255 |    52.703 |              13.175 |                3.196 |
| Python / Wasmtime |        0.614 |    88.938 |              12.503 |               12.692 |
| C / json-c        |        0.212 |     4.688 |               3.250 |                4.076 |
| C# / .NET 9       |        3.203 |    50.500 |              73.976 |                6.359 |
| C# / .NET 11      |        2.910 |    53.500 |              54.807 |                6.321 |

#### 1,000 fields

| Host              | Compile (ms) | RSS (MiB) | First 100 (µs/edit) | Next 1,000 (µs/edit) |
| ----------------- | -----------: | --------: | ------------------: | -------------------: |
| TypeScript        |       12.017 |    64.375 |              30.094 |                7.924 |
| Blood / Node      |        2.795 |    56.922 |              15.650 |                3.617 |
| Python / Wasmtime |        2.164 |    91.562 |              12.042 |               12.866 |
| C / json-c        |        1.008 |     8.016 |               3.290 |                4.266 |
| C# / .NET 9       |        4.093 |    52.828 |              75.178 |                6.729 |
| C# / .NET 11      |        3.893 |    55.781 |              57.804 |                6.907 |

#### 10,000 fields

| Host              | Compile (ms) | RSS (MiB) | First 100 (µs/edit) | Next 1,000 (µs/edit) |
| ----------------- | -----------: | --------: | ------------------: | -------------------: |
| TypeScript        |       58.799 |   108.688 |              38.653 |                8.427 |
| Blood / Node      |        8.946 |    69.078 |              11.912 |                4.776 |
| Python / Wasmtime |       18.866 |   112.406 |              12.679 |               13.337 |
| C / json-c        |        9.545 |    37.578 |               3.700 |                4.453 |
| C# / .NET 9       |       13.664 |    74.953 |              76.053 |                7.212 |
| C# / .NET 11      |       12.863 |    77.203 |              55.153 |                7.168 |

#### 50,000 fields

| Host              | Compile (ms) | RSS (MiB) | First 100 (µs/edit) | Next 1,000 (µs/edit) |
| ----------------- | -----------: | --------: | ------------------: | -------------------: |
| TypeScript        |      251.371 |   258.125 |              31.960 |                9.846 |
| Blood / Node      |       29.559 |    96.750 |              12.214 |                4.499 |
| Python / Wasmtime |      100.646 |   210.734 |              13.868 |               13.500 |
| C / json-c        |       54.589 |   171.109 |               4.670 |                4.717 |
| C# / .NET 9       |       58.989 |   172.156 |              76.388 |                7.482 |
| C# / .NET 11      |       57.577 |   174.203 |              58.577 |                7.610 |

## Flat graph

Each input drives one calculated field. An edit evaluates one rule even at 50,000 fields.

| Operation             |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| --------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| Compile 1,000 fields  |    12.976 (12.536 to 14.002) |     10.652 (9.699 to 14.202) |      0.821 |        10.987 |
| Edit 1,000 fields     |       0.011 (0.011 to 0.012) |  0.00554 (0.00508 to 0.0065) |      0.504 |       0.00558 |
| Compile 10,000 fields |    73.613 (69.325 to 84.233) |    41.275 (38.655 to 62.981) |      0.561 |        40.956 |
| Edit 10,000 fields    |        0.013 (0.011 to 0.03) | 0.00521 (0.00475 to 0.00675) |      0.401 |       0.00517 |
| Compile 50,000 fields | 291.805 (282.255 to 312.408) | 187.586 (169.143 to 225.971) |      0.643 |       193.327 |
| Edit 50,000 fields    |       0.011 (0.011 to 0.012) | 0.00417 (0.00408 to 0.00446) |      0.379 |       0.00421 |

## Deep chain

Changing the first input recalculates every rule in the chain.

| Operation            |                TypeScript |                     Blood | Blood / TS | Earlier Blood |
| -------------------- | ------------------------: | ------------------------: | ---------: | ------------: |
| Compile 100 levels   |    1.622 (1.507 to 1.966) |    0.588 (0.578 to 0.633) |      0.363 |         0.607 |
| Cascade 100 levels   |    0.132 (0.127 to 0.143) |    0.073 (0.072 to 0.077) |      0.553 |         0.071 |
| Compile 1,000 levels |    8.599 (8.271 to 9.323) |    3.055 (2.805 to 7.233) |      0.355 |         3.116 |
| Cascade 1,000 levels |    0.862 (0.837 to 0.941) |    0.766 (0.745 to 0.814) |      0.889 |         0.743 |
| Compile 5,000 levels | 41.029 (39.583 to 42.109) | 14.604 (14.186 to 16.113) |      0.356 |        14.824 |
| Cascade 5,000 levels |    5.432 (5.149 to 5.676) |      4.53 (4.129 to 4.97) |      0.834 |         4.125 |

## Standard collections

The total is `SUM(items[*].lineTotal)`. A row edit evaluates the line and the total. Removal evaluates the total. The scan still grows with the number of rows.

| Operation                      |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| ------------------------------ | ---------------------: | ---------------------: | ---------: | ------------: |
| Single row edit, 100 rows      | 0.029 (0.027 to 0.033) |   0.01 (0.01 to 0.011) |      0.345 |          0.01 |
| `appendItem`, 100 rows         | 0.072 (0.067 to 0.078) | 0.045 (0.043 to 0.048) |      0.625 |         0.045 |
| `removeItemByKey`, 100 rows    |  0.06 (0.055 to 0.063) | 0.031 (0.029 to 0.032) |      0.517 |         0.029 |
| Single row edit, 1,000 rows    | 0.143 (0.136 to 0.158) | 0.022 (0.021 to 0.023) |      0.154 |         0.022 |
| `appendItem`, 1,000 rows       | 0.211 (0.208 to 0.248) | 0.057 (0.054 to 0.073) |      0.270 |         0.054 |
| `removeItemByKey`, 1,000 rows  |   0.162 (0.16 to 0.19) |  0.043 (0.04 to 0.055) |      0.265 |          0.04 |
| Single row edit, 10,000 rows   |  1.308 (1.293 to 1.41) | 0.131 (0.128 to 0.132) |      0.100 |         0.125 |
| `appendItem`, 10,000 rows      | 1.781 (1.755 to 1.809) | 0.234 (0.191 to 0.344) |      0.131 |         0.199 |
| `removeItemByKey`, 10,000 rows |  1.394 (1.374 to 1.43) | 0.603 (0.361 to 0.768) |      0.433 |         0.333 |

## Nested collections

The invoice has 20 groups of 50 items. Changing a parent rate updates all 50 child lines and the shared total.

| Operation                                    |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| -------------------------------------------- | ---------------------: | ---------------------: | ---------: | ------------: |
| Leaf row edit                                |  0.165 (0.16 to 0.347) | 0.066 (0.064 to 0.069) |      0.400 |         0.065 |
| Parent rate edit (50 child rows + aggregate) | 0.273 (0.266 to 0.282) |  0.18 (0.176 to 0.189) |      0.659 |         0.176 |

## Commands

Each input drives its own formula. The individual case dispatches once per input. The batch case sends the same commands through one synchronous `batch()` callback.

| Operation                  |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| -------------------------- | ---------------------: | ---------------------: | ---------: | ------------: |
| Individual, 10 commands    |  0.04 (0.037 to 0.045) |  0.021 (0.02 to 0.024) |      0.525 |          0.02 |
| Batch, 10 commands         | 0.026 (0.025 to 0.026) | 0.024 (0.023 to 0.024) |      0.923 |         0.023 |
| Individual, 100 commands   | 0.284 (0.277 to 0.303) |  0.17 (0.163 to 0.188) |      0.599 |         0.164 |
| Batch, 100 commands        |  0.163 (0.16 to 0.166) |  0.142 (0.138 to 0.15) |      0.871 |         0.137 |
| Individual, 1,000 commands | 2.574 (2.533 to 2.762) | 1.594 (1.446 to 1.599) |      0.619 |         1.428 |
| Batch, 1,000 commands      | 1.765 (1.702 to 1.947) | 1.317 (1.165 to 1.398) |      0.746 |         1.139 |

## History

A 100-field engine records automatic `EngineHistory` checkpoints. Record measures a dispatch including the checkpoint. Undo measures one reversal.

| Operation                 |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| ------------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| Record, 100 checkpoints   |   0.00475 (0.00458 to 0.005) |   0.00433 (0.004 to 0.00462) |      0.912 |       0.00429 |
| Undo, 100 checkpoints     |       0.151 (0.144 to 0.358) |        0.11 (0.106 to 0.115) |      0.728 |         0.109 |
| Record, 1,000 checkpoints | 0.00313 (0.00308 to 0.00338) | 0.00288 (0.00267 to 0.00296) |      0.920 |       0.00275 |
| Undo, 1,000 checkpoints   |       0.232 (0.226 to 0.239) |       0.205 (0.198 to 0.216) |      0.884 |         0.209 |

## Decimal collections

A quantity edit changes one line and the shared sum across 10,000 rows. Prices are decimal strings with whole-number values. The engine can sum these exact coefficients directly. Different scales or larger coefficients may require the general decimal evaluator.

| Operation             |             TypeScript |                 Blood | Blood / TS | Earlier Blood |
| --------------------- | ---------------------: | --------------------: | ---------: | ------------: |
| No history            | 3.264 (3.175 to 4.038) | 0.17 (0.166 to 0.184) |      0.052 |         0.175 |
| Automatic checkpoints |   3.3 (3.096 to 3.597) | 0.18 (0.173 to 0.185) |      0.055 |         0.187 |

## Visibility

Each edit flips one visibility rule. Preview calculates the proposed change and rolls it back.

| Operation                              |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| -------------------------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| Single toggle `dispatch`, 1,000 rules  |  0.00758 (0.0075 to 0.00771) | 0.00388 (0.00383 to 0.00396) |      0.512 |       0.00379 |
| Single toggle `preview`, 1,000 rules   | 0.00829 (0.00813 to 0.00917) | 0.00454 (0.00437 to 0.00496) |      0.548 |        0.0045 |
| Single toggle `dispatch`, 10,000 rules | 0.00783 (0.00779 to 0.00825) | 0.00367 (0.00367 to 0.00375) |      0.469 |       0.00367 |
| Single toggle `preview`, 10,000 rules  | 0.00887 (0.00858 to 0.00942) | 0.00496 (0.00475 to 0.00504) |      0.559 |       0.00492 |

## Bulk operations

Each sample starts with a fresh engine. `execute()` changes all prices from 1 to 2. Batch append and `importState()` populate an empty collection with prices of 2. Timings exclude compilation and snapshot creation.

| Operation                                 |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| ----------------------------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| execute, 4,000 rows without SUM           |       4.718 (4.589 to 5.707) |       3.991 (3.938 to 4.322) |      0.846 |         4.096 |
| execute, 4,000 rows with SUM              |       6.011 (5.102 to 6.462) |       5.495 (5.028 to 5.681) |      0.914 |         5.535 |
| AppendItem in batch, 4,000 rows with SUM  |    26.936 (25.583 to 27.469) |    23.765 (22.563 to 24.669) |      0.882 |        23.235 |
| AppendItem in batch, 16,000 rows with SUM |  109.127 (103.544 to 114.57) |    90.293 (87.856 to 93.822) |      0.827 |        92.092 |
| importState, 4,000 rows with SUM          |    42.109 (37.611 to 43.698) |    25.281 (25.099 to 27.237) |      0.600 |        24.719 |
| importState, 16,000 rows with SUM         | 163.585 (156.768 to 173.445) | 103.639 (102.202 to 111.538) |      0.634 |       102.167 |

## Formulas, removals and imports

Rows compute `line = p * 2` for a shared sum. Replacement removes the highest slot and appends a row once per original row. Nested cases have one child per parent. The staged subtotal case reads each new parent’s decimal subtotal inside the batch and has no shared sum.

| Operation                       |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| ------------------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| Standard append, 1,024 rows     |     16.823 (16.298 to 18.46) |       9.506 (9.376 to 9.812) |      0.565 |         9.584 |
| Standard append, 4,096 rows     |    71.264 (64.932 to 72.074) |     38.194 (37.307 to 42.29) |      0.536 |        38.638 |
| Decimal append, 1,024 rows      |    20.489 (19.018 to 20.709) |    12.851 (12.555 to 13.825) |      0.627 |        12.425 |
| Decimal append, 4,096 rows      |    79.501 (74.008 to 83.745) |    54.634 (52.076 to 59.183) |      0.687 |        55.047 |
| One override append, 1,024 rows |      15.27 (15.01 to 15.849) |     11.47 (11.088 to 11.927) |      0.751 |        11.023 |
| One override append, 4,096 rows |    63.321 (56.983 to 68.294) |    47.561 (46.437 to 47.819) |      0.751 |        45.065 |
| Reverse remove, 1,024 rows      |     10.422 (10.226 to 12.85) |        7.261 (6.71 to 7.377) |      0.697 |         7.018 |
| Reverse remove, 4,096 rows      |      42.032 (41.045 to 44.4) |    28.221 (27.338 to 28.724) |      0.671 |        27.971 |
| Replace highest, 1,024 rows     |    25.222 (24.614 to 27.521) |    17.997 (17.647 to 19.432) |      0.714 |        18.315 |
| Replace highest, 4,096 rows     |  103.092 (96.233 to 104.426) |    76.811 (72.304 to 77.843) |      0.745 |        74.652 |
| Nested import, 1,024 rows       |     53.307 (51.31 to 55.218) |    19.248 (18.952 to 20.497) |      0.361 |        19.631 |
| Nested import, 4,096 rows       |  208.541 (200.83 to 216.213) |     83.072 (81.943 to 86.31) |      0.398 |        85.823 |
| Nested remove, 1,024 rows       |    21.725 (21.271 to 22.049) |     14.95 (13.631 to 16.745) |      0.688 |        14.445 |
| Nested remove, 4,096 rows       |    84.534 (84.164 to 95.412) |    62.802 (58.183 to 64.585) |      0.743 |        61.993 |
| Staged subtotal, 1,024 rows     |    51.495 (48.884 to 52.462) |    42.889 (41.899 to 44.727) |      0.833 |        43.767 |
| Staged subtotal, 4,096 rows     | 191.259 (189.791 to 209.922) | 170.368 (165.013 to 185.951) |      0.891 |       165.914 |

## JSON Schema

On January 1, 2027, we compared TypeScript 0.3.1 with Blood before (`709b8b4`) and after the lint changes in `11e5cf2`. Both Blood builds used compiler 0.0.30 and LLD 22.1.6. The comparison preceded the unrelated JavaScript export and validation cleanup included in the same commit.

The same JavaScript compiler calls each Core build for analysis. Blood now checks plain input names and precision without allocating full declarations. It also avoids compiling a second graph when independent rules cannot form a cycle. The largest gain came from nested collections, where many templates repeat the same independent calculation.

Each cell shows the median in milliseconds and the range across 12 fresh Node processes. Each process reports the median of seven timed samples after warmup. The three builds ran in all six possible orders twice. The driver rounds process medians to 0.01 ms, so the midpoint of two observations can have three decimal places.

The [unique string check](../packages/json-schema/src/check.ts) reuses a compiled plan. All three builds execute the same JavaScript loop and `Set` lookup for these rows. The timed check makes no Core calls.

| Operation                        |              TypeScript |            Blood before |             Blood after | After / TS |
| -------------------------------- | ----------------------: | ----------------------: | ----------------------: | ---------: |
| Compile source nodes, 256        |    1.420 (1.38 to 1.59) |    1.420 (1.37 to 1.53) |    1.385 (1.34 to 1.49) |      0.975 |
| Compile source nodes, 1024       |    5.615 (5.53 to 6.13) |    5.175 (5.06 to 6.21) |    5.165 (4.93 to 5.52) |      0.920 |
| Compile source nodes, 4096       | 21.785 (20.95 to 22.55) | 19.490 (19.15 to 20.48) | 19.365 (19.09 to 20.04) |      0.889 |
| Compile nested collections, 64   |    1.780 (1.73 to 1.84) |    1.805 (1.70 to 1.92) |    1.380 (1.33 to 1.74) |      0.775 |
| Compile nested collections, 256  |    5.940 (5.85 to 6.13) |    5.460 (5.33 to 5.56) |    4.325 (4.15 to 4.45) |      0.728 |
| Compile nested collections, 1024 | 21.525 (20.35 to 22.48) | 19.860 (19.32 to 21.25) | 15.915 (15.10 to 16.97) |      0.739 |
| Compile expanded nodes, 1025     |    3.030 (2.97 to 3.13) |    2.570 (2.51 to 3.11) |    2.585 (2.54 to 2.77) |      0.853 |
| Compile expanded nodes, 4097     |  10.095 (9.24 to 10.59) |    8.635 (8.47 to 8.88) |    8.720 (8.40 to 9.14) |      0.864 |
| Compile expanded nodes, 16257    | 33.895 (32.81 to 37.98) | 29.950 (29.30 to 30.54) | 29.890 (29.14 to 30.59) |      0.882 |
| Check unique strings, 256        |    0.470 (0.46 to 0.49) |    0.465 (0.44 to 0.49) |    0.470 (0.45 to 0.49) |      1.000 |
| Check unique strings, 1024       |    1.755 (1.71 to 1.79) |    1.725 (1.69 to 1.92) |    1.740 (1.71 to 1.79) |      0.991 |
| Check unique strings, 4096       |    6.745 (6.58 to 6.96) |    6.645 (6.56 to 6.83) |    6.650 (6.53 to 6.79) |      0.986 |

## Reproduce the comparison

Use the [SDK toolchain](BLOOD.md#run-an-invoice) from the repository root. For the historical Core comparison, alternate the two timing reports across five runs and keep each report. The startup command runs its own nine-process sample for each engine.

```sh
pnpm run benchmark:report
pnpm run benchmark:blood:report
pnpm run benchmark:blood:startup
pnpm run benchmark:blood:memory
```

For JSON Schema alone, build the TypeScript packages and the Blood SDK first. Run the driver in a fresh process for each build and round. The second command selects the Blood build in the current checkout. Repeat it in the baseline checkout for the third measurement.

```sh
node --expose-gc packages/json-schema/benchmarks/report.mjs
node --expose-gc --import ./conformance/benchmark-report.mjs packages/json-schema/benchmarks/report.mjs
```

To include the language bindings, use the [SDK prerequisites](BLOOD.md#other-checks) and a Python environment with the pinned Wasmtime dependency. The runner needs macOS or Linux with `ps` and tests each supported .NET SDK installed locally. It uses the same C toolchain and json-c installation as the SDK checks. It uses a temporary directory with isolated packages and a local NuGet feed.

```sh
export WT_WASMTIME_PYTHON="$PWD/build/wasmtime/bin/python"
pnpm run benchmark:blood:languages
```

After building the SDK and the TypeScript reference, run `python3 conformance/languages/run.py --json samples.json` to save every observation. Use `--only invoices` or `--only graphs` to select a workload group and `--samples 1` for a quick check.

The [Blood loader](../conformance/benchmark-report.mjs) redirects the engine imports in the [Core](../packages/core/benchmarks/run-benchmarks.mjs) and [JSON Schema](../packages/json-schema/benchmarks/report.mjs) drivers. Both use the same workloads and correctness checks. Run `pnpm run benchmark:blood` for the separate work and scaling checks, and `pnpm run test:blood` for native and WebAssembly conformance.
