# Blood and TypeScript benchmarks

In Node, importing Blood and finishing the first invoice took **6.368 ms** against **10.996 ms** for TypeScript. The median resident memory increase was **5.781 MiB** for Blood and **5.984 MiB** for TypeScript. This invoice uses the scalar WebAssembly module. Workloads that need the full module have a different memory profile.

The [SDK language comparison](#sdk-language-comparison) covers Node, Python, C and C# with [`wt_session_edit_v2`](BLOOD-ABI.md). The startup and live memory tests use the same build. The workload tables from Flat graph through JSON Schema record the earlier five-run comparison at `34a6c34`.

Blood had the lower median in **61 of 61 Core cases** and **11 of 12 JSON Schema cases**. The median of the 61 TypeScript-to-Blood time ratios was 1.61. Blood led in all five pairs on 59 Core workloads. On 18, its median time was at most half the TypeScript median. Editing a 10,000-row decimal invoice took 0.170 ms with Blood and 3.264 ms with TypeScript. With automatic checkpoints enabled, the edit took 0.180 ms and 3.300 ms respectively.

Blood led on eight of nine JSON Schema compilation medians. At 64 nested collections, TypeScript took 1.77 ms and Blood took 1.78 ms. Their ranges overlapped and Blood led in three of the five pairs. The three string uniqueness checks had lower medians in the Blood run but execute the same JavaScript checker in both packages.

## How to read the results

We measured the 0.0.1 SDK preview on December 30, 2026, with Node 24.22.1 on an Apple M3 Pro running macOS arm64. The TypeScript reference is the 0.3.1 workspace build. Blood timings include JavaScript binding work, command transport and WebAssembly execution. The SDK comparison measures native hosts separately. Browser timings are outside this report.

- Times are in milliseconds unless a column specifies microseconds. In the workload tables from Flat graph through JSON Schema, each engine column gives the median and the lowest and highest results across five processes. The ranges show variation between runs. Each run contributes its p50 for sampled operations, median for bulk work or single compile time.
- We alternated which engine ran first in each pair. All five runs per engine are included. A Blood / TS ratio below 1 means Blood took less time. Counts use the reported times before rounding the ratio. Small differences can reflect measurement noise.
- Earlier Blood gives the five-run median from commit `db81b4e` on this machine. These historical numbers come from a different run. Comparing absolute times from different runs can confound engine changes with machine load. The [startup comparison](#changes-since-the-previous-build) isolates the effect of escaping Unicode literals in the Node entry.

## Startup and memory

The first invoice creates an engine, compiles three fields, checks the exported total and destroys the engine. The Node entry loads the 31,145-byte scalar module for this workload. It loads the 1,078,308-byte full module on demand, for example when a document uses collections. Browser bundles embed the full module.

| Engine     | Import (ms) | First invoice (ms) | Combined (ms) | Repeat (ms) | RSS change (MiB) |
| ---------- | ----------: | -----------------: | ------------: | ----------: | ---------------: |
| TypeScript |       7.629 |              3.261 |        10.996 |       0.078 |            5.984 |
| Blood      |       4.010 |              2.283 |         6.368 |       0.026 |            5.781 |

Each column is a separate median across nine fresh processes per engine with the Node compile cache disabled. Import excludes process startup. Combined measures import through the first invoice. Repeat averages the next 100 invoices per process. Resident set size (RSS) includes code pages and temporary allocations. An earlier 31-round check before the addition of `wt_session_edit_v2` alternated which engine ran first. Blood had the lower RSS increase and combined time in all 31 pairs. The respective median RSS increases were 5.750 MiB and 5.969 MiB. This small difference can vary with the runtime and installation path.

## Memory with live documents

The [memory benchmark](../conformance/memory.mjs) creates equal numbers of input fields and calculated outputs. It runs garbage collection before the baseline, imports the package, compiles the document and checks each of 100 edits. The input schema and engine stay live across the final forced collection. Each cell shows the median RSS increase in MiB across five fresh processes per engine and size. These samples do not measure peak memory.

| Fields | Engine     | After import | After compile | After 100 edits | After GC |
| -----: | ---------- | -----------: | ------------: | --------------: | -------: |
|    100 | TypeScript |        3.656 |         5.953 |           7.141 |    7.234 |
|    100 | Blood      |        2.797 |         4.438 |           4.828 |    5.156 |
|  1,000 | TypeScript |        3.563 |        14.016 |          15.281 |   15.344 |
|  1,000 | Blood      |        2.703 |         5.531 |           6.000 |    6.250 |
| 10,000 | TypeScript |        3.234 |        58.906 |          59.359 |   57.234 |
| 10,000 | Blood      |        2.500 |        16.234 |          16.469 |   16.609 |
| 50,000 | TypeScript |        1.844 |       175.266 |         175.719 |  165.219 |
| 50,000 | Blood      |        1.578 |        27.828 |          28.328 |   27.234 |

All four sizes used the scalar module. In a five-run probe on the earlier build, calling `engine.getFunctionRegistry()` after the edits loaded the full module. After another garbage collection, Blood used 7.719 MiB against 7.609 MiB for TypeScript at 100 fields and 107.797 MiB against 170.094 MiB at 50,000 fields.

The JavaScript binding reuses a 64 KiB reply buffer per WebAssembly instance for compact operations. A session that finishes eligible numeric batches can retain up to 64 KiB of additional scratch space until disposal.

For large schemas, the packaged JavaScript engine estimates space from top-level field and rule counts. It can grow linear memory in advance to a target of up to 160 MiB. Existing pages count toward that target. Normal allocation can grow beyond it. The instance retains pages for reuse after a document closes. V8 heap deltas omit this memory.

## Changes since the previous build

The Node ESM and CommonJS builds now escape non-ASCII literals. This lets V8 keep the source in a one-byte string while preserving the Unicode values at runtime. In a comparison before the addition of `wt_session_edit_v2`, both builds used identical scalar and full WebAssembly binaries. In that test, the median RSS increase through the first invoice fell from 6.438 MiB to 5.766 MiB in two consecutive nine-process runs. The TypeScript medians were 6.000 MiB and 5.953 MiB. The [distribution tests](../conformance/distribution.mjs) check both the source encoding and the behavior of Unicode case folding and migration labels.

## SDK language comparison

C had lower medians than TypeScript for every metric in all six workloads. Blood on Node had the fastest numeric invoice edits at 2.671 µs against 6.602 µs for TypeScript. For exact decimal edits, TypeScript led Blood on Node in all nine rounds, with medians of 7.802 µs and 8.706 µs respectively.

The graph results depend on how long the document stays open. At all four sizes, both .NET versions took longer than TypeScript for the first 100 edits and less time per edit for the next 1,000. Python showed the opposite pattern. At 50,000 fields, Python stayed near 14 µs per edit while TypeScript fell from 32.392 µs to 9.824 µs. Blood on Node and C beat TypeScript in both intervals at every size.

The [cross-language benchmark](../conformance/languages/run.py) runs the public SDK bindings on macOS arm64 with an Apple M3 Pro. Each cell is the median of nine fresh processes. These results include the work done by each binding, including conversion of input and output values. The runner rotates host order and reverses workload order between rounds. It checks every invoice total and edited output. All 324 runs are included.

The TypeScript row uses the original 0.3.1 workspace engine. Both JavaScript implementations run on Node 24.22.1 with the compile cache disabled. Blood on Node reads the 0.0.1 npm package. Python 3.15.2 uses the wheel and Wasmtime 51.0.0. C uses Apple Clang 21 with `-O3` and json-c 0.19. The C# clients use Release builds and the local NuGet package on .NET 9.0.22 and 11.0.0. C and C# use the native library. Python uses the full WebAssembly module. Node can use the scalar module for ordinary numbers and loads the full module for exact decimals.

Each host uses its public defaults. C, Python and C# retain undo history in Blood. The [Node adapter](../bindings/typescript/client.ts) delegates checkpoints to JavaScript and disables history in Blood. The compact `wt_session_edit_v2` reply can carry exact decimals and undo and redo flags. This lets hosts keep those features on eligible edits without decoding a full JSON reply.

**RSS is total process memory** in this section. The parent reads the child's resident set with `ps` while the child waits. It includes the language runtime and any memory awaiting collection. The earlier Node-only test measures the increase from a baseline inside an already running process. Neither measure gives peak memory.

For each invoice, launch time starts before spawning the process and ends when the parent receives the success signal after the first engine closes. This includes runtime startup, loading the binding, compiling the three fields, exporting state and checking the total. RSS is sampled at that point. Repeat time is the mean cost per invoice for 100 new engines sharing a loaded runtime. Edit time is the mean of 1,000 verified writes to one open engine after 100 warm-up writes. Quantity alternates between two and three. The numeric unit price is 12 and the decimal unit price is the exact string `12.49`.

### Numeric invoice

| Host              | Launch to invoice (ms) | RSS (MiB) | Repeat (µs) | Edit (µs) |
| ----------------- | ---------------------: | --------: | ----------: | --------: |
| TypeScript        |                 36.480 |    51.844 |      73.585 |     6.602 |
| Blood / Node      |                 33.102 |    51.094 |      30.279 |     2.671 |
| Python / Wasmtime |                133.214 |    87.719 |     270.551 |    12.763 |
| C / json-c        |                  3.624 |     3.234 |      11.480 |     4.132 |
| C# / .NET 9       |                 43.914 |    46.797 |      15.003 |     6.496 |
| C# / .NET 11      |                 37.910 |    49.281 |      13.499 |     6.484 |

### Exact decimal invoice

| Host              | Launch to invoice (ms) | RSS (MiB) | Repeat (µs) | Edit (µs) |
| ----------------- | ---------------------: | --------: | ----------: | --------: |
| TypeScript        |                 37.483 |    52.391 |      91.350 |     7.802 |
| Blood / Node      |                 39.257 |    54.812 |      80.343 |     8.706 |
| Python / Wasmtime |                127.823 |    88.391 |     274.453 |    15.250 |
| C / json-c        |                  3.678 |     3.328 |      12.480 |     4.655 |
| C# / .NET 9       |                 40.344 |    46.812 |      15.273 |     7.425 |
| C# / .NET 11      |                 36.177 |    49.328 |      15.527 |     7.322 |

### Live documents

Each pair of fields contains one input and one rule, `out_i = in_i * 2 + 1`. Compile time covers the public compile call after parsing the schema and constructing the engine. Each edit writes the next input in order, wrapping at the end of the document, and checks its calculated output.

The first 100 edits include any first-use costs such as just-in-time compilation. The parent then samples RSS with the original schema and engine live, without forcing garbage collection. The same process resumes for 1,000 more edits on the same document. Each edit column reports the median of the per-process mean times per write. Both intervals exclude the pause for RSS sampling.

#### 100 fields

| Host              | Compile (ms) | RSS (MiB) | First 100 (µs/edit) | Next 1,000 (µs/edit) |
| ----------------- | -----------: | --------: | ------------------: | -------------------: |
| TypeScript        |        4.275 |    55.000 |              32.383 |                7.566 |
| Blood / Node      |        1.237 |    52.625 |              13.200 |                3.304 |
| Python / Wasmtime |        0.644 |    89.422 |              12.821 |               12.691 |
| C / json-c        |        0.208 |     4.672 |               3.250 |                4.053 |
| C# / .NET 9       |        3.227 |    50.484 |              74.397 |                6.487 |
| C# / .NET 11      |        2.920 |    53.469 |              56.604 |                6.430 |

#### 1,000 fields

| Host              | Compile (ms) | RSS (MiB) | First 100 (µs/edit) | Next 1,000 (µs/edit) |
| ----------------- | -----------: | --------: | ------------------: | -------------------: |
| TypeScript        |       11.952 |    64.422 |              30.896 |                7.999 |
| Blood / Node      |        2.646 |    54.844 |              14.230 |                3.729 |
| Python / Wasmtime |        2.203 |    90.531 |              12.191 |               12.858 |
| C / json-c        |        0.979 |     7.922 |               3.430 |                4.235 |
| C# / .NET 9       |        4.154 |    52.766 |              75.461 |                6.661 |
| C# / .NET 11      |        3.841 |    55.719 |              56.104 |                6.547 |

#### 10,000 fields

| Host              | Compile (ms) | RSS (MiB) | First 100 (µs/edit) | Next 1,000 (µs/edit) |
| ----------------- | -----------: | --------: | ------------------: | -------------------: |
| TypeScript        |       58.460 |   108.547 |              38.451 |                8.294 |
| Blood / Node      |        8.917 |    69.109 |              12.197 |                4.848 |
| Python / Wasmtime |       19.161 |   112.422 |              12.959 |               13.437 |
| C / json-c        |        9.477 |    37.562 |               3.730 |                4.411 |
| C# / .NET 9       |       13.463 |    74.828 |              74.827 |                7.200 |
| C# / .NET 11      |       13.133 |    77.234 |              55.675 |                7.022 |

#### 50,000 fields

| Host              | Compile (ms) | RSS (MiB) | First 100 (µs/edit) | Next 1,000 (µs/edit) |
| ----------------- | -----------: | --------: | ------------------: | -------------------: |
| TypeScript        |      252.468 |   258.188 |              32.392 |                9.824 |
| Blood / Node      |       29.330 |    95.953 |              12.284 |                4.525 |
| Python / Wasmtime |      101.558 |   212.172 |              13.949 |               13.736 |
| C / json-c        |       54.019 |   171.094 |               4.570 |                4.790 |
| C# / .NET 9       |       58.995 |   172.031 |              78.006 |                7.529 |
| C# / .NET 11      |       57.445 |   174.188 |              57.372 |                7.470 |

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

The same JavaScript compiler calls each Core build for analysis. Blood skips building the dependency graph when there are no rules anywhere in the schema. For declarations without templates, rules or decimal defaults, it can also skip the symbol and precision tables. Declaration and row checks still run.

The [unique string check](../packages/json-schema/src/check.ts) reuses a compiled plan. For these string arrays, both packages run the same JavaScript loop and `Set` lookup. A separate trace of the [benchmark](../packages/json-schema/benchmarks/report.mjs) recorded calls to Core during compilation and none during the timed string checks at any of the three sizes. Timing differences in these three rows cannot be attributed to Core execution. Sizes count source nodes, collections, expanded nodes or strings as indicated. Each run takes the median of seven samples after warmup.

| Operation                        |             TypeScript |                  Blood | Blood / TS |
| -------------------------------- | ---------------------: | ---------------------: | ---------: |
| Compile source nodes, 256        |     1.6 (1.52 to 3.29) |     1.48 (1.44 to 1.5) |      0.925 |
| Compile source nodes, 1024       |    5.92 (5.71 to 6.67) |      5.34 (5.3 to 6.6) |      0.902 |
| Compile source nodes, 4096       | 23.36 (21.61 to 26.29) | 19.39 (18.99 to 20.14) |      0.830 |
| Compile nested collections, 64   |    1.77 (1.73 to 1.91) |     1.78 (1.72 to 1.8) |      1.006 |
| Compile nested collections, 256  |     6.34 (5.89 to 6.7) |    5.55 (5.39 to 6.18) |      0.875 |
| Compile nested collections, 1024 |  23.81 (21.57 to 26.3) | 19.93 (19.62 to 25.54) |      0.837 |
| Compile expanded nodes, 1025     |     3.1 (3.04 to 3.21) |    2.44 (2.39 to 2.65) |      0.787 |
| Compile expanded nodes, 4097     |  10.57 (9.67 to 12.69) |    8.01 (7.88 to 8.41) |      0.758 |
| Compile expanded nodes, 16257    |  36.6 (33.91 to 42.99) | 27.66 (27.41 to 35.48) |      0.756 |
| Check unique strings, 256        |    0.49 (0.46 to 0.52) |    0.47 (0.45 to 0.49) |      0.959 |
| Check unique strings, 1024       |    1.85 (1.79 to 1.92) |     1.76 (1.7 to 1.82) |      0.951 |
| Check unique strings, 4096       |     7.12 (6.7 to 7.84) |    6.78 (6.66 to 7.03) |      0.952 |

## Reproduce the comparison

Use the [SDK toolchain](BLOOD.md#run-an-invoice) from the repository root. Run the two timing reports in separate processes. Alternate their order across five runs and keep each report. The startup command runs its own nine-process sample for each engine.

```sh
pnpm run benchmark:report
pnpm run benchmark:blood:report
pnpm run benchmark:blood:startup
pnpm run benchmark:blood:memory
```

To include the language bindings, use the [SDK prerequisites](BLOOD.md#other-checks) and a Python environment with the pinned Wasmtime dependency. The runner needs macOS or Linux with `ps` and tests each supported .NET SDK installed locally. It uses the same C toolchain and json-c installation as the SDK checks. It uses a temporary directory with isolated packages and a local NuGet feed.

```sh
export WT_WASMTIME_PYTHON="$PWD/build/wasmtime/bin/python"
pnpm run benchmark:blood:languages
```

After building the SDK and the TypeScript reference, run `python3 conformance/languages/run.py --json samples.json` to save every observation. Use `--only invoices` or `--only graphs` to select a workload group and `--samples 1` for a quick check.

The [Blood loader](../conformance/benchmark-report.mjs) redirects the engine imports in the [Core](../packages/core/benchmarks/run-benchmarks.mjs) and [JSON Schema](../packages/json-schema/benchmarks/report.mjs) drivers. Both use the same workloads and correctness checks. Run `pnpm run benchmark:blood` for the separate work and scaling checks, and `pnpm run test:blood` for native and WebAssembly conformance.
