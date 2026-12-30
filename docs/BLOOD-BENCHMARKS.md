# Blood and TypeScript benchmarks

In Node, importing Blood and finishing the first invoice took **10.630 ms** against **11.153 ms** for TypeScript. Blood imported faster but spent more time on the first calculation, which includes WebAssembly compilation. Blood used more resident memory for small documents. With 10,000 and 50,000 fields open, the median increase after garbage collection was 21% and 12% lower respectively.

Blood had the lower median in **61 of 61 Core cases** and **11 of 12 JSON Schema cases**. The median of the 61 TypeScript-to-Blood time ratios was 1.61. Blood led in all five pairs on 59 Core workloads. On 18, its median time was at most half the TypeScript median. Editing a 10,000-row decimal invoice took 0.170 ms with Blood and 3.264 ms with TypeScript. With automatic checkpoints enabled, the edit took 0.180 ms and 3.300 ms respectively.

Blood led on eight of nine JSON Schema compilation medians. At 64 nested collections, TypeScript took 1.77 ms and Blood took 1.78 ms. Their ranges overlapped and Blood led in three of the five pairs. The three string uniqueness checks had lower medians in the Blood run but execute the same JavaScript checker in both packages.

## How to read the results

We measured the 0.0.1 SDK preview on December 30, 2026, with Node 24.22.1 on an Apple M3 Pro running macOS arm64. The TypeScript reference is the 0.3.1 workspace build. Blood timings include JavaScript binding work, command transport and WebAssembly execution. Native hosts and browser runtimes need their own measurements.

- Times are in milliseconds. In the workload tables from Flat graph through JSON Schema, each engine column gives the median and the lowest and highest results across five processes. The ranges show variation between runs. Each run contributes its p50 for sampled operations, median for bulk work or single compile time.
- We alternated which engine ran first in each pair. All five runs per engine are included. A Blood / TS ratio below 1 means Blood took less time. Counts use the reported times before rounding the ratio. Small differences can reflect measurement noise.
- Earlier Blood gives the five-run median from commit `db81b4e` on this machine. These historical numbers come from a different run. Comparing absolute times from different runs can confound engine changes with machine load. The separate [startup comparison](#changes-since-the-previous-build) measures the two Blood builds under the same conditions.

## Startup and memory

The first invoice creates an engine, compiles three fields, checks the exported total and destroys the engine. Node imports a single JavaScript entry. On first use it reads and compiles the adjacent WebAssembly file. Subsequent engines reuse that module. Browser bundles still embed the bytes.

| Engine     | Import (ms) | First invoice (ms) | Combined (ms) | Repeat (ms) | RSS change (MiB) |
| ---------- | ----------: | -----------------: | ------------: | ----------: | ---------------: |
| TypeScript |       7.783 |              3.427 |        11.153 |       0.079 |            5.984 |
| Blood      |       3.720 |              6.832 |        10.630 |       0.069 |            9.188 |

Each column is a separate median across nine fresh processes per engine with the Node compile cache disabled. Import excludes process startup. Combined measures import through the first invoice. Repeat averages the next 100 invoices in each process. Resident set size (RSS) includes code pages and temporary allocations. The module was 1,058,200 bytes, or 381,806 bytes with gzip level 9. Shipping separate Node and browser entries increased the Core npm archive from 1,697,444 bytes at `db81b4e` to 1,818,215 bytes in this build.

## Memory with live documents

The [memory benchmark](../conformance/memory.mjs) creates equal numbers of input fields and calculated outputs, then runs garbage collection before measuring the baseline. It records another sample immediately after package import, compiles the document and checks the result of each of 100 edits. Both the input schema and the engine stay live across the final forced collection. Each cell is the median RSS increase in MiB across five fresh processes per engine and size, alternating which engine runs first.

| Fields | Engine     | After import | After compile | After 100 edits | After GC |
| -----: | ---------- | -----------: | ------------: | --------------: | -------: |
|    100 | TypeScript |        3.594 |         5.938 |           7.156 |    7.250 |
|    100 | Blood      |        4.063 |         9.141 |           9.688 |   10.141 |
|  1,000 | TypeScript |        3.547 |        14.906 |          16.125 |   16.266 |
|  1,000 | Blood      |        4.109 |        14.797 |          15.328 |   15.547 |
| 10,000 | TypeScript |        3.234 |        58.594 |          59.063 |   57.031 |
| 10,000 | Blood      |        3.906 |        45.750 |          45.125 |   44.922 |
| 50,000 | TypeScript |        1.859 |       176.188 |         176.703 |  166.531 |
| 50,000 | Blood      |        2.547 |       157.141 |         157.266 |  146.219 |

RSS includes allocator and runtime overhead. These samples measure memory at four points, so they cannot establish peak usage or an exact break-even size. At 100 fields TypeScript used 2.89 MiB less after collection. The difference at 1,000 fields was just 0.72 MiB in Blood’s favor. Blood used 12.11 MiB less at 10,000 fields and 20.31 MiB less at 50,000.

The JavaScript binding reuses a 64 KiB reply buffer per WebAssembly instance for compact operations. A session that finishes eligible numeric batches can retain up to 64 KiB of additional scratch space until disposal.

For large schemas, the packaged JavaScript engine estimates space from top-level field and rule counts. It can grow linear memory in advance to a target of up to 160 MiB. Existing pages count toward that target. Normal allocation can grow beyond it. The instance retains pages for reuse after a document closes. V8 heap deltas omit this memory.

## Changes since the previous build

A separate run compared the TypeScript reference, Blood at `db81b4e` and this build. Each of 31 rounds ran all three in shuffled order in fresh Node processes with the compile cache disabled. The invoice and measurements match the [startup benchmark](../conformance/startup.mjs). The table shows independent medians.

| Engine             | Import (ms) | First invoice (ms) | Combined (ms) | Repeat (ms) | RSS change (MiB) |
| ------------------ | ----------: | -----------------: | ------------: | ----------: | ---------------: |
| TypeScript         |       8.029 |              3.393 |        11.460 |       0.081 |            6.297 |
| Blood at `db81b4e` |      10.168 |              7.747 |        18.152 |       0.070 |           15.641 |
| Blood              |       3.882 |              7.085 |        10.915 |       0.071 |            8.297 |

Compared with the previous Blood build, time through the first invoice fell 40% and the RSS increase fell 47%. Blood completed the invoice including import faster than TypeScript in 22 of 31 rounds. Its median advantage was 0.545 ms. TypeScript had the lower RSS increase in all 31 rounds.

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

The [Blood loader](../conformance/benchmark-report.mjs) redirects the engine imports in the [Core](../packages/core/benchmarks/run-benchmarks.mjs) and [JSON Schema](../packages/json-schema/benchmarks/report.mjs) drivers. Both use the same workloads and correctness checks. Run `pnpm run benchmark:blood` for the separate work and scaling checks, and `pnpm run test:blood` for native and WebAssembly conformance.
