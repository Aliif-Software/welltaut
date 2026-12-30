# Blood and TypeScript benchmarks

A 10,000-row decimal invoice took 0.573 ms per edit with Blood and 3.170 ms with TypeScript. For a batch of 1,000 independent commands, TypeScript took 1.634 ms and Blood took 5.514 ms. The choice depends on how much work each command triggers.

Across 61 Core measurements, Blood had the lower median in 26 and TypeScript in 35. Blood led all nine standard collection cases and both decimal cases. TypeScript led every command, history and visibility case. Of the 12 JSON Schema measurements, six favored Blood, five favored TypeScript and one tied at the reported precision.

## How to read the results

We measured the 0.0.1 SDK preview on December 30, 2026, with Node 24.22.1 on an Apple M3 Pro running macOS arm64. The TypeScript reference is the 0.3.1 workspace build. The Blood timings include the JavaScript binding, JSON transport and WebAssembly execution. Native hosts and browser runtimes need their own measurements.

- All workload times are milliseconds. Each cell gives the median and the lowest and highest results across five processes per engine. The ranges show variation between runs. Each run contributes its p50 for sampled operations, median for bulk work or single compile time.
- The first three Blood runs were repeated after the history optimization. We then ran two more comparisons, reversing engine order between them. All five final measurements per engine are included.
- A Blood / TS ratio below 1 means Blood took less time. Counts use the reported times before rounding the ratio. Small differences can reflect measurement noise. For the 5,000-level cascade, Blood had a lower median and a slower worst run.
- The earlier Blood column records one run of the staged build before these changes. Of the 61 Core results, 58 final medians were lower than that single run. Use the two five-run columns to compare engines.

## Startup and memory

The first invoice creates an engine, compiles three fields, checks the exported total and destroys the engine. The standard Blood entry compiles its embedded module on first use. Each loaded entry reuses the module for subsequent engines.

| Engine     | Import (ms) | First invoice (ms) | Combined (ms) | Repeat (ms) | RSS increase (MiB) |
| ---------- | ----------: | -----------------: | ------------: | ----------: | -----------------: |
| TypeScript |       8.491 |              3.556 |        12.295 |       0.084 |              6.000 |
| Blood      |      10.133 |             13.062 |        22.977 |       0.078 |             18.984 |

Each column is a separate median across nine fresh processes per engine with the Node compile cache disabled. Import excludes process startup. Combined measures import through the first invoice. Repeat averages the next 100 invoices in each process. RSS includes code pages and temporary allocations. The measured module was 1,018,932 bytes, or 391,326 bytes with gzip level 9.

For large schemas, the packaged JavaScript engine estimates space from top-level field and rule counts. It can grow linear memory in advance to a target of up to 160 MiB. Existing pages count toward that target. Normal allocation can grow beyond it. The instance retains pages for reuse after a document closes. V8 heap deltas omit this memory.

## Flat graph

Each input drives one calculated field. An edit evaluates one rule even at 50,000 fields.

| Operation             |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| --------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| Compile 1,000 fields  |    12.702 (12.198 to 13.815) |    17.245 (14.863 to 38.509) |      1.358 |        16.089 |
| Edit 1,000 fields     |       0.011 (0.011 to 0.012) |        0.02 (0.018 to 0.054) |      1.818 |         0.022 |
| Compile 10,000 fields |     67.66 (66.587 to 74.598) |    63.289 (51.965 to 97.305) |      0.935 |        55.929 |
| Edit 10,000 fields    |       0.012 (0.011 to 0.013) |       0.018 (0.015 to 0.021) |      1.500 |         0.018 |
| Compile 50,000 fields | 282.551 (269.834 to 335.137) | 228.572 (227.593 to 369.426) |      0.809 |       745.171 |
| Edit 50,000 fields    |       0.011 (0.011 to 0.012) |       0.016 (0.016 to 0.018) |      1.455 |         0.018 |

## Deep chain

Changing the first input recalculates every rule in the chain.

| Operation            |              TypeScript |                     Blood | Blood / TS | Earlier Blood |
| -------------------- | ----------------------: | ------------------------: | ---------: | ------------: |
| Compile 100 levels   |   1.489 (1.46 to 1.644) |    0.776 (0.762 to 0.778) |      0.521 |         0.913 |
| Cascade 100 levels   |  0.131 (0.128 to 0.139) |    0.085 (0.083 to 0.093) |      0.649 |         0.143 |
| Compile 1,000 levels |   8.35 (7.722 to 8.817) |     5.84 (5.614 to 6.632) |      0.699 |         6.015 |
| Cascade 1,000 levels |  0.837 (0.831 to 0.898) |    0.823 (0.793 to 0.888) |      0.983 |         1.362 |
| Compile 5,000 levels | 40.17 (39.74 to 61.678) | 23.749 (22.181 to 30.016) |      0.591 |        24.682 |
| Cascade 5,000 levels |   5.147 (5.05 to 5.357) |    4.936 (4.247 to 7.925) |      0.959 |         7.434 |

## Standard collections

The total is `SUM(items[*].lineTotal)`. A row edit evaluates the line and the total. Removal evaluates the total. The scan still grows with the number of rows.

| Operation                      |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| ------------------------------ | ---------------------: | ---------------------: | ---------: | ------------: |
| Single row edit, 100 rows      | 0.032 (0.028 to 0.033) |  0.02 (0.019 to 0.022) |      0.625 |         0.031 |
| `appendItem`, 100 rows         | 0.078 (0.069 to 0.083) | 0.051 (0.048 to 0.055) |      0.654 |         0.058 |
| `removeItemByKey`, 100 rows    | 0.062 (0.055 to 0.063) | 0.034 (0.032 to 0.035) |      0.548 |          0.04 |
| Single row edit, 1,000 rows    | 0.143 (0.136 to 0.159) |  0.062 (0.06 to 0.084) |      0.434 |         0.138 |
| `appendItem`, 1,000 rows       | 0.198 (0.188 to 0.221) | 0.092 (0.087 to 0.114) |      0.465 |         0.165 |
| `removeItemByKey`, 1,000 rows  | 0.166 (0.157 to 0.172) | 0.075 (0.071 to 0.096) |      0.452 |         0.148 |
| Single row edit, 10,000 rows   | 1.301 (1.286 to 1.333) | 0.532 (0.526 to 0.583) |      0.409 |         1.321 |
| `appendItem`, 10,000 rows      | 1.627 (1.577 to 1.647) |  0.627 (0.58 to 0.772) |      0.385 |         1.458 |
| `removeItemByKey`, 10,000 rows |  1.359 (1.333 to 1.39) | 0.817 (0.572 to 1.399) |      0.601 |          1.57 |

## Nested collections

The invoice has 20 groups of 50 items. Changing a parent rate updates all 50 child lines and the shared total.

| Operation                                    |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| -------------------------------------------- | ---------------------: | ---------------------: | ---------: | ------------: |
| Leaf row edit                                | 0.157 (0.151 to 0.159) | 0.163 (0.161 to 0.165) |      1.038 |         0.169 |
| Parent rate edit (50 child rows + aggregate) | 0.267 (0.263 to 0.275) |    0.292 (0.29 to 0.3) |      1.094 |         0.311 |

## Commands

Each input drives its own formula. The individual case dispatches once per input. The batch case sends the same commands through one synchronous `batch()` callback.

| Operation                  |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| -------------------------- | ---------------------: | ---------------------: | ---------: | ------------: |
| Individual, 10 commands    | 0.044 (0.037 to 0.046) |   0.105 (0.1 to 0.113) |      2.386 |         0.129 |
| Batch, 10 commands         | 0.026 (0.025 to 0.027) | 0.078 (0.075 to 0.083) |      3.000 |         0.097 |
| Individual, 100 commands   | 0.285 (0.272 to 0.289) |  0.94 (0.931 to 0.955) |      3.298 |         1.194 |
| Batch, 100 commands        |  0.16 (0.157 to 0.167) | 0.575 (0.567 to 0.587) |      3.594 |         0.756 |
| Individual, 1,000 commands | 2.533 (2.477 to 2.606) | 8.478 (8.379 to 8.985) |      3.347 |        11.156 |
| Batch, 1,000 commands      | 1.634 (1.615 to 1.735) |  5.514 (5.38 to 5.898) |      3.375 |         7.433 |

## History

A 100-field engine records automatic `EngineHistory` checkpoints. Record measures a dispatch including the checkpoint. Undo measures one reversal.

| Operation                 |                   TypeScript |                  Blood | Blood / TS | Earlier Blood |
| ------------------------- | ---------------------------: | ---------------------: | ---------: | ------------: |
| Record, 100 checkpoints   | 0.00458 (0.00433 to 0.00483) | 0.012 (0.012 to 0.013) |      2.620 |         0.027 |
| Undo, 100 checkpoints     |       0.143 (0.142 to 0.149) | 0.338 (0.328 to 0.343) |      2.364 |         0.381 |
| Record, 1,000 checkpoints | 0.00325 (0.00313 to 0.00333) |   0.01 (0.01 to 0.011) |      3.077 |         0.023 |
| Undo, 1,000 checkpoints   |       0.229 (0.224 to 0.231) | 0.428 (0.421 to 0.445) |      1.869 |         0.479 |

## Decimal collections

A quantity edit changes one line and the shared sum across 10,000 rows. Prices are decimal strings with whole-number values. The engine can sum these exact coefficients directly. Different scales or larger coefficients may require the general decimal evaluator.

| Operation             |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| --------------------- | ---------------------: | ---------------------: | ---------: | ------------: |
| No history            |  3.17 (3.074 to 3.213) |   0.573 (0.56 to 0.63) |      0.181 |         9.911 |
| Automatic checkpoints | 3.211 (3.125 to 3.565) | 0.586 (0.567 to 0.649) |      0.182 |         10.18 |

## Visibility

Each edit flips one visibility rule. Preview calculates the proposed change and rolls it back.

| Operation                              |                   TypeScript |                  Blood | Blood / TS | Earlier Blood |
| -------------------------------------- | ---------------------------: | ---------------------: | ---------: | ------------: |
| Single toggle `dispatch`, 1,000 rules  | 0.00758 (0.00754 to 0.00787) | 0.013 (0.013 to 0.013) |      1.715 |         0.015 |
| Single toggle `preview`, 1,000 rules   |  0.00808 (0.00796 to 0.0095) | 0.012 (0.012 to 0.013) |      1.485 |         0.014 |
| Single toggle `dispatch`, 10,000 rules | 0.00817 (0.00804 to 0.00817) | 0.013 (0.012 to 0.013) |      1.591 |         0.015 |
| Single toggle `preview`, 10,000 rules  | 0.00925 (0.00908 to 0.00963) | 0.013 (0.012 to 0.013) |      1.405 |         0.014 |

## Bulk operations

Each sample starts with a fresh engine. `execute()` changes all prices from 1 to 2. Batch append and `importState()` populate an empty collection with prices of 2. Timings exclude compilation and snapshot creation.

| Operation                                 |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| ----------------------------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| execute, 4,000 rows without SUM           |        4.87 (4.405 to 5.217) |       6.515 (6.494 to 7.303) |      1.338 |         10.47 |
| execute, 4,000 rows with SUM              |        5.952 (5.78 to 6.178) |       7.524 (7.431 to 8.227) |      1.264 |        11.627 |
| AppendItem in batch, 4,000 rows with SUM  |    27.745 (26.258 to 29.532) |    47.646 (47.374 to 52.405) |      1.717 |        50.496 |
| AppendItem in batch, 16,000 rows with SUM | 108.882 (105.198 to 113.026) |  196.46 (193.543 to 208.887) |      1.804 |       212.676 |
| importState, 4,000 rows with SUM          |    38.555 (38.326 to 39.622) |    31.099 (30.744 to 32.404) |      0.807 |        33.147 |
| importState, 16,000 rows with SUM         |  151.138 (149.054 to 155.09) | 131.319 (130.249 to 134.519) |      0.869 |       148.261 |

## Formulas, removals and imports

Rows compute `line = p * 2` for a shared sum. Replacement removes the highest slot and appends a row once per original row. Nested cases have one child per parent. The staged subtotal case reads each new parent’s decimal subtotal inside the batch and has no shared sum.

| Operation                       |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| ------------------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| Standard append, 1,024 rows     |     16.672 (16.215 to 17.54) |    16.638 (16.399 to 17.993) |      0.998 |        18.332 |
| Standard append, 4,096 rows     |    63.623 (62.042 to 64.478) |    70.806 (67.215 to 76.891) |      1.113 |        77.323 |
| Decimal append, 1,024 rows      |     18.793 (18.24 to 19.354) |    19.988 (19.509 to 20.342) |      1.064 |        23.256 |
| Decimal append, 4,096 rows      |     71.963 (68.087 to 74.64) |     83.763 (80.9 to 167.948) |      1.164 |        96.553 |
| One override append, 1,024 rows |    14.727 (13.917 to 22.721) |    18.195 (17.736 to 42.427) |      1.235 |        23.325 |
| One override append, 4,096 rows |    59.428 (55.399 to 61.511) |   73.687 (72.578 to 123.115) |      1.240 |        82.695 |
| Reverse remove, 1,024 rows      |      10.094 (9.667 to 11.21) |    11.232 (11.106 to 15.864) |      1.113 |        12.878 |
| Reverse remove, 4,096 rows      |    39.536 (38.797 to 40.644) |    45.288 (44.757 to 70.352) |      1.145 |        52.912 |
| Replace highest, 1,024 rows     |      24.6 (23.653 to 24.688) |    28.159 (27.754 to 32.712) |      1.145 |        39.974 |
| Replace highest, 4,096 rows     |     94.036 (89.233 to 96.51) |  113.16 (112.297 to 144.299) |      1.203 |       147.324 |
| Nested import, 1,024 rows       |    50.609 (49.476 to 52.419) |    23.045 (22.723 to 38.205) |      0.455 |        26.465 |
| Nested import, 4,096 rows       | 195.379 (194.226 to 212.049) |  104.289 (98.557 to 126.548) |      0.534 |        160.61 |
| Nested remove, 1,024 rows       |    21.314 (20.965 to 21.484) |     18.115 (17.545 to 21.33) |      0.850 |        23.805 |
| Nested remove, 4,096 rows       |    83.754 (80.924 to 86.096) |   78.122 (76.629 to 102.562) |      0.933 |       110.175 |
| Staged subtotal, 1,024 rows     |     51.293 (49.414 to 54.33) |    76.228 (73.11 to 101.243) |      1.486 |        94.809 |
| Staged subtotal, 4,096 rows     | 187.609 (185.054 to 200.626) | 303.173 (288.851 to 489.178) |      1.616 |       407.298 |

## JSON Schema

The same JavaScript compiler calls each Core build for analysis. The unique string check reuses a compiled plan. Sizes count source nodes, collections, expanded nodes or strings as indicated. Each run takes the median of seven samples after warmup.

| Operation                        |             TypeScript |                  Blood | Blood / TS |
| -------------------------------- | ---------------------: | ---------------------: | ---------: |
| Compile source nodes, 256        |    1.45 (1.36 to 1.57) |     1.65 (1.6 to 2.06) |      1.138 |
| Compile source nodes, 1024       |    5.59 (5.44 to 5.68) |    5.66 (5.46 to 8.78) |      1.013 |
| Compile source nodes, 4096       | 21.98 (21.46 to 22.91) | 20.72 (20.08 to 32.66) |      0.943 |
| Compile nested collections, 64   |     1.78 (1.73 to 1.8) |     1.75 (1.68 to 2.9) |      0.983 |
| Compile nested collections, 256  |    6.01 (5.87 to 6.28) |    5.75 (5.37 to 9.35) |      0.957 |
| Compile nested collections, 1024 | 21.45 (20.88 to 23.13) | 21.76 (20.72 to 31.04) |      1.014 |
| Compile expanded nodes, 1025     |     3.08 (2.97 to 3.2) |        3 (2.86 to 4.1) |      0.974 |
| Compile expanded nodes, 4097     |   9.97 (9.59 to 11.12) |   9.98 (9.63 to 15.36) |      1.001 |
| Compile expanded nodes, 16257    |  35.07 (32.71 to 42.4) |    36 (33.79 to 60.76) |      1.027 |
| Check unique strings, 256        |    0.48 (0.47 to 0.53) |    0.48 (0.45 to 0.64) |      1.000 |
| Check unique strings, 1024       |    1.79 (1.73 to 1.81) |      1.78 (1.7 to 3.7) |      0.994 |
| Check unique strings, 4096       |     6.89 (6.6 to 7.23) |    6.76 (6.67 to 9.17) |      0.981 |

## Reproduce the comparison

Use the [SDK toolchain](BLOOD.md#run-an-invoice) from the repository root. Run the two timing reports in separate processes. Alternate their order across five runs and keep each report. The startup command runs its own nine-process sample for each engine.

```sh
pnpm run benchmark:report
pnpm run benchmark:blood:report
pnpm run benchmark:blood:startup
```

The [Blood loader](../conformance/benchmark-report.mjs) redirects the engine imports in the [Core](../packages/core/benchmarks/run-benchmarks.mjs) and [JSON Schema](../packages/json-schema/benchmarks/report.mjs) drivers. Both use the same workloads and correctness checks. Run `pnpm run benchmark:blood` for the separate work and scaling checks, and `pnpm run test:blood` for native and WebAssembly conformance.
