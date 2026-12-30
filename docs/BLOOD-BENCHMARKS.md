# Blood and TypeScript benchmarks

Blood had the lower median in **61 of 61 Core cases** and **10 of 12 JSON Schema cases**. Editing a 10,000-row decimal invoice took 0.175 ms with Blood and 3.437 ms with TypeScript. With automatic checkpoints enabled, the edit took 0.187 ms and 3.772 ms respectively.

For 1,000 commands, individual dispatches took 1.428 ms with Blood and 2.739 ms with TypeScript. A callback batch took 1.139 ms and 1.881 ms respectively. Blood led on all four visibility workloads. With 1,000 rules, a toggle took 3.79 microseconds with Blood and 7.71 with TypeScript.

At 100 checkpoints, recording took 4.29 microseconds with Blood and 4.67 with TypeScript. At 1,000 checkpoints, recording took 2.75 and 3.17 microseconds respectively. Undo at that depth took 0.209 ms with Blood and 0.233 ms with TypeScript.

Blood led in every pair on 55 of the 61 Core workloads. On 21, its median time was at most half the TypeScript median. The closest result was `execute()` on 4,000 rows with a shared sum. Blood took 5.535 ms and TypeScript took 5.563 ms. The ranges overlapped, and Blood led in three of the five pairs.

Blood led on all nine JSON Schema compilation medians. The remaining three cases time a shared JavaScript uniqueness check. At 256 strings the results tied, at 1,024 TypeScript led by 0.01 ms, and at 4,096 Blood led by 0.03 ms. TypeScript had the lower cold startup time and memory increase.

## How to read the results

We measured the 0.0.1 SDK preview on December 30, 2026, with Node 24.22.1 on an Apple M3 Pro running macOS arm64. The TypeScript reference is the 0.3.1 workspace build. Blood timings include JavaScript binding work, command transport and WebAssembly execution. Native hosts and browser runtimes need their own measurements.

- Times are in milliseconds. In the workload tables from Flat graph through JSON Schema, each engine column gives the median and the lowest and highest results across five processes. The ranges show variation between runs. Each run contributes its p50 for sampled operations, median for bulk work or single compile time.
- We alternated which engine ran first in each pair. All five runs per engine are included. A Blood / TS ratio below 1 means Blood took less time. Counts use the reported times before rounding the ratio. Small differences can reflect measurement noise.
- Earlier Blood gives the five-run median from commit `c74697e` on this machine. These historical numbers come from a different run. Comparing absolute times from different runs can confound engine changes with machine load. The separate [paired comparison](#changes-since-the-previous-build) measures the two Blood builds under the same conditions.

## Startup and memory

The first invoice creates an engine, compiles three fields, checks the exported total and destroys the engine. The standard Blood entry decodes and compiles its embedded module on first use. It can use Node’s native base64 decoder when the standard typed array decoder is unavailable. Each loaded entry reuses the module for subsequent engines.

| Engine     | Import (ms) | First invoice (ms) | Combined (ms) | Repeat (ms) | RSS increase (MiB) |
| ---------- | ----------: | -----------------: | ------------: | ----------: | -----------------: |
| TypeScript |       7.799 |              3.340 |        11.350 |       0.080 |              5.969 |
| Blood      |      10.008 |              7.576 |        17.794 |       0.070 |             15.453 |

Each column is a separate median across nine fresh processes per engine with the Node compile cache disabled. Import excludes process startup. Combined measures import through the first invoice. Repeat averages the next 100 invoices in each process. RSS includes code pages and temporary allocations. The measured module was 1,056,840 bytes, or 379,527 bytes with gzip level 9. The build groups similar functions together so more repeated instructions fit within the compression window.

The JavaScript binding reuses a 64 KiB reply buffer per WebAssembly instance for compact operations. A session that finishes eligible numeric batches can retain up to 64 KiB of additional scratch space until disposal.

For large schemas, the packaged JavaScript engine estimates space from top-level field and rule counts. It can grow linear memory in advance to a target of up to 160 MiB. Existing pages count toward that target. Normal allocation can grow beyond it. The instance retains pages for reuse after a document closes. V8 heap deltas omit this memory.

## Changes since the previous build

We rebuilt `c74697e` and compared it directly with the current Blood package in nine fresh process pairs, alternating which build ran first. These medians are separate from the five-run TypeScript comparison. The focused run exercises fewer operations before measuring history and visibility, which can affect warm-up. Negative percentages indicate less time spent.

| Operation                         | Earlier Blood (ms) | Current Blood (ms) | Time change |
| --------------------------------- | -----------------: | -----------------: | ----------: |
| Import                            |            9.39171 |            9.72358 |       +3.5% |
| First invoice                     |           10.10233 |            7.35279 |      -27.2% |
| Import through first invoice      |           19.44875 |           17.25646 |      -11.3% |
| Repeat invoice                    |            0.06778 |            0.06890 |       +1.6% |
| Compile 1,000 fields              |           12.44600 |           10.63583 |      -14.5% |
| Edit among 1,000 fields           |            0.00704 |            0.00508 |      -27.8% |
| Compile 10,000 fields             |           43.76550 |           39.76813 |       -9.1% |
| Edit among 10,000 fields          |            0.00667 |            0.00508 |      -23.7% |
| Record, 100 checkpoints           |            0.00638 |            0.00550 |      -13.7% |
| Undo, 100 checkpoints             |            0.11512 |            0.11675 |       +1.4% |
| Record, 1,000 checkpoints         |            0.00367 |            0.00292 |      -20.5% |
| Undo, 1,000 checkpoints           |            0.18425 |            0.19142 |       +3.9% |
| Dispatch, 1,000 visibility rules  |            0.00442 |            0.00400 |       -9.4% |
| Preview, 1,000 visibility rules   |            0.00425 |            0.00483 |      +13.7% |
| Dispatch, 10,000 visibility rules |            0.00433 |            0.00371 |      -14.4% |
| Preview, 10,000 visibility rules  |            0.00475 |            0.00504 |       +6.1% |

The binding builds the field dictionary directly. Blood scans operators with one byte of lookahead and can locate an input and its terminal formula at compile time. Each edit reads current operands and uses the same arithmetic and comparison functions as the evaluator. The compact reply lets the binding skip row and schema checks while preserving the order of history and listener callbacks.

Compiling 1,000 fields took 14.5% less time and editing one took 27.8% less. Recording at 1,000 checkpoints took 20.5% less. Both undo operations and both visibility previews took longer. The largest absolute increase was 0.00717 ms for undo at 1,000 checkpoints.

Moving the embedded string outside the loader function lets Node avoid scanning the literal again on first use. Import through the first invoice took 11.3% less time. The import alone took 3.5% longer, and repeat invoices took 1.6% longer. The median increase in resident memory through the first invoice went from 13.91 to 15.34 MiB.

To repeat the focused run, build both revisions with the same SDK toolchain. For each build, run `node conformance/startup.mjs Blood` in one process. In another, use `node --expose-gc --import ./conformance/benchmark-report.mjs` with the [Core benchmark functions](../packages/core/benchmarks/engine-benchmarks.mjs). Call `benchmarkFlatGraph` at 1,000 and 10,000 fields with 200 samples, then `benchmarkHistory` at 100 and 1,000 checkpoints and `benchmarkVisibilityAndPreview` at 1,000 and 10,000 rules with 100 samples each. Set `NODE_DISABLE_COMPILE_CACHE=1` for both processes.

## Flat graph

Each input drives one calculated field. An edit evaluates one rule even at 50,000 fields.

| Operation             |                  TypeScript |                        Blood | Blood / TS | Earlier Blood |
| --------------------- | --------------------------: | ---------------------------: | ---------: | ------------: |
| Compile 1,000 fields  |   12.911 (12.346 to 15.441) |    10.987 (10.777 to 11.362) |      0.851 |        16.689 |
| Edit 1,000 fields     |       0.011 (0.01 to 0.012) | 0.00558 (0.00525 to 0.00575) |      0.507 |       0.00975 |
| Compile 10,000 fields |   70.646 (66.703 to 73.079) |    40.956 (40.296 to 41.217) |      0.580 |        57.572 |
| Edit 10,000 fields    |      0.012 (0.011 to 0.013) | 0.00517 (0.00508 to 0.00596) |      0.431 |       0.00888 |
| Compile 50,000 fields | 281.95 (270.128 to 329.096) |  193.327 (181.211 to 197.06) |      0.686 |       257.515 |
| Edit 50,000 fields    |       0.011 (0.01 to 0.011) | 0.00421 (0.00421 to 0.00437) |      0.383 |       0.00796 |

## Deep chain

Changing the first input recalculates every rule in the chain.

| Operation            |                TypeScript |                     Blood | Blood / TS | Earlier Blood |
| -------------------- | ------------------------: | ------------------------: | ---------: | ------------: |
| Compile 100 levels   |    1.524 (1.472 to 1.861) |    0.607 (0.586 to 0.693) |      0.398 |         0.768 |
| Cascade 100 levels   |    0.133 (0.126 to 0.135) |     0.071 (0.07 to 0.073) |      0.534 |         0.094 |
| Compile 1,000 levels |    8.274 (7.616 to 8.522) |    3.116 (2.979 to 3.378) |      0.377 |         6.318 |
| Cascade 1,000 levels |    0.834 (0.824 to 0.939) |    0.743 (0.739 to 0.757) |      0.891 |         0.981 |
| Compile 5,000 levels | 38.708 (37.743 to 44.289) | 14.824 (14.558 to 23.522) |      0.383 |        23.243 |
| Cascade 5,000 levels |    5.444 (4.936 to 5.883) |    4.125 (3.899 to 4.806) |      0.758 |         5.257 |

## Standard collections

The total is `SUM(items[*].lineTotal)`. A row edit evaluates the line and the total. Removal evaluates the total. The scan still grows with the number of rows.

| Operation                      |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| ------------------------------ | ---------------------: | ---------------------: | ---------: | ------------: |
| Single row edit, 100 rows      | 0.032 (0.027 to 0.033) |   0.01 (0.01 to 0.011) |      0.312 |         0.015 |
| `appendItem`, 100 rows         | 0.078 (0.076 to 0.081) | 0.045 (0.044 to 0.048) |      0.577 |         0.059 |
| `removeItemByKey`, 100 rows    |  0.063 (0.06 to 0.065) | 0.029 (0.028 to 0.032) |      0.460 |         0.037 |
| Single row edit, 1,000 rows    | 0.145 (0.138 to 0.152) | 0.022 (0.021 to 0.022) |      0.152 |         0.029 |
| `appendItem`, 1,000 rows       | 0.211 (0.204 to 0.224) | 0.054 (0.053 to 0.056) |      0.256 |         0.072 |
| `removeItemByKey`, 1,000 rows  | 0.162 (0.156 to 0.174) |  0.04 (0.038 to 0.041) |      0.247 |         0.053 |
| Single row edit, 10,000 rows   | 1.303 (1.296 to 1.337) | 0.125 (0.122 to 0.431) |      0.096 |         0.166 |
| `appendItem`, 10,000 rows      | 1.793 (1.716 to 1.807) | 0.199 (0.192 to 0.254) |      0.111 |          0.25 |
| `removeItemByKey`, 10,000 rows | 1.377 (1.336 to 1.404) | 0.333 (0.274 to 0.606) |      0.242 |         0.343 |

## Nested collections

The invoice has 20 groups of 50 items. Changing a parent rate updates all 50 child lines and the shared total.

| Operation                                    |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| -------------------------------------------- | ---------------------: | ---------------------: | ---------: | ------------: |
| Leaf row edit                                |  0.154 (0.153 to 0.17) | 0.065 (0.062 to 0.065) |      0.422 |         0.083 |
| Parent rate edit (50 child rows + aggregate) | 0.264 (0.261 to 0.282) | 0.176 (0.171 to 0.181) |      0.667 |          0.23 |

## Commands

Each input drives its own formula. The individual case dispatches once per input. The batch case sends the same commands through one synchronous `batch()` callback.

| Operation                  |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| -------------------------- | ---------------------: | ---------------------: | ---------: | ------------: |
| Individual, 10 commands    |  0.04 (0.039 to 0.041) |   0.02 (0.019 to 0.02) |      0.500 |         0.033 |
| Batch, 10 commands         | 0.026 (0.026 to 0.026) | 0.023 (0.023 to 0.024) |      0.885 |         0.029 |
| Individual, 100 commands   | 0.285 (0.266 to 0.301) | 0.164 (0.159 to 0.175) |      0.575 |         0.281 |
| Batch, 100 commands        | 0.159 (0.155 to 0.181) |  0.137 (0.135 to 0.15) |      0.862 |         0.181 |
| Individual, 1,000 commands | 2.739 (2.529 to 2.747) | 1.428 (1.378 to 1.556) |      0.521 |         2.521 |
| Batch, 1,000 commands      | 1.881 (1.626 to 1.933) |  1.139 (1.11 to 1.358) |      0.606 |         1.683 |

## History

A 100-field engine records automatic `EngineHistory` checkpoints. Record measures a dispatch including the checkpoint. Undo measures one reversal.

| Operation                 |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| ------------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| Record, 100 checkpoints   |   0.00467 (0.00442 to 0.005) | 0.00429 (0.00413 to 0.00483) |      0.919 |       0.00662 |
| Undo, 100 checkpoints     |       0.147 (0.142 to 0.155) |       0.109 (0.107 to 0.111) |      0.741 |         0.139 |
| Record, 1,000 checkpoints | 0.00317 (0.00312 to 0.00325) | 0.00275 (0.00271 to 0.00288) |      0.868 |         0.005 |
| Undo, 1,000 checkpoints   |       0.233 (0.228 to 0.245) |       0.209 (0.198 to 0.212) |      0.897 |         0.267 |

## Decimal collections

A quantity edit changes one line and the shared sum across 10,000 rows. Prices are decimal strings with whole-number values. The engine can sum these exact coefficients directly. Different scales or larger coefficients may require the general decimal evaluator.

| Operation             |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| --------------------- | ---------------------: | ---------------------: | ---------: | ------------: |
| No history            | 3.437 (3.018 to 4.057) | 0.175 (0.169 to 0.187) |      0.051 |         0.232 |
| Automatic checkpoints | 3.772 (3.068 to 4.196) | 0.187 (0.173 to 0.199) |      0.050 |         0.234 |

## Visibility

Each edit flips one visibility rule. Preview calculates the proposed change and rolls it back.

| Operation                              |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| -------------------------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| Single toggle `dispatch`, 1,000 rules  | 0.00771 (0.00763 to 0.00783) | 0.00379 (0.00367 to 0.00417) |      0.492 |       0.00646 |
| Single toggle `preview`, 1,000 rules   | 0.00858 (0.00846 to 0.00938) |  0.0045 (0.00429 to 0.00517) |      0.524 |       0.00625 |
| Single toggle `dispatch`, 10,000 rules | 0.00792 (0.00783 to 0.00829) | 0.00367 (0.00362 to 0.00383) |      0.463 |       0.00617 |
| Single toggle `preview`, 10,000 rules  | 0.00896 (0.00858 to 0.00946) | 0.00492 (0.00479 to 0.00521) |      0.549 |       0.00688 |

## Bulk operations

Each sample starts with a fresh engine. `execute()` changes all prices from 1 to 2. Batch append and `importState()` populate an empty collection with prices of 2. Timings exclude compilation and snapshot creation.

| Operation                                 |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| ----------------------------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| execute, 4,000 rows without SUM           |         4.759 (4.46 to 5.33) |       4.096 (3.933 to 4.199) |      0.861 |         5.051 |
| execute, 4,000 rows with SUM              |       5.563 (5.406 to 7.207) |       5.535 (5.056 to 5.599) |      0.995 |         6.791 |
| AppendItem in batch, 4,000 rows with SUM  |    27.656 (26.046 to 30.903) |    23.235 (22.237 to 25.058) |      0.840 |        29.771 |
| AppendItem in batch, 16,000 rows with SUM |  116.067 (104.976 to 131.72) |      92.092 (88.04 to 92.92) |      0.793 |       116.858 |
| importState, 4,000 rows with SUM          |     37.867 (37.32 to 41.893) |     24.719 (24.03 to 25.588) |      0.653 |        32.253 |
| importState, 16,000 rows with SUM         | 153.173 (145.748 to 177.276) | 102.167 (100.796 to 103.579) |      0.667 |       131.985 |

## Formulas, removals and imports

Rows compute `line = p * 2` for a shared sum. Replacement removes the highest slot and appends a row once per original row. Nested cases have one child per parent. The staged subtotal case reads each new parent’s decimal subtotal inside the batch and has no shared sum.

| Operation                       |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| ------------------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| Standard append, 1,024 rows     |    15.848 (15.715 to 19.953) |       9.584 (9.348 to 9.984) |      0.605 |        12.413 |
| Standard append, 4,096 rows     |     62.49 (61.099 to 75.443) |     38.638 (37.121 to 40.28) |      0.618 |        51.194 |
| Decimal append, 1,024 rows      |     18.912 (17.88 to 20.038) |    12.425 (12.337 to 13.266) |      0.657 |        16.628 |
| Decimal append, 4,096 rows      |    73.146 (70.063 to 82.104) |     55.047 (51.36 to 56.198) |      0.753 |        69.496 |
| One override append, 1,024 rows |    14.682 (13.695 to 17.405) |    11.023 (10.693 to 11.556) |      0.751 |        14.457 |
| One override append, 4,096 rows |    57.947 (54.756 to 59.808) |     45.065 (44.13 to 48.404) |      0.778 |        59.906 |
| Reverse remove, 1,024 rows      |       9.694 (9.272 to 9.889) |       7.018 (6.649 to 7.349) |      0.724 |          8.97 |
| Reverse remove, 4,096 rows      |    40.139 (37.457 to 74.805) |    27.971 (27.673 to 46.545) |      0.697 |        38.646 |
| Replace highest, 1,024 rows     |    25.048 (23.685 to 29.215) |    18.315 (17.159 to 34.577) |      0.731 |        23.839 |
| Replace highest, 4,096 rows     |    93.728 (91.938 to 135.37) |    74.652 (73.518 to 82.932) |      0.796 |        98.902 |
| Nested import, 1,024 rows       |    50.913 (48.452 to 79.666) |    19.631 (18.174 to 21.361) |      0.386 |        25.259 |
| Nested import, 4,096 rows       |  198.55 (193.273 to 283.802) |   85.823 (80.502 to 103.144) |      0.432 |       110.223 |
| Nested remove, 1,024 rows       |    22.095 (20.413 to 26.312) |    14.445 (13.288 to 18.593) |      0.654 |        17.586 |
| Nested remove, 4,096 rows       |   82.592 (82.371 to 108.952) |    61.993 (56.996 to 76.614) |      0.751 |        91.155 |
| Staged subtotal, 1,024 rows     |    50.469 (48.957 to 79.089) |    43.767 (40.766 to 55.316) |      0.867 |        55.531 |
| Staged subtotal, 4,096 rows     | 192.129 (181.759 to 208.778) | 165.914 (162.786 to 191.342) |      0.864 |         221.4 |

## JSON Schema

The same JavaScript compiler calls each Core build for analysis. Blood skips building the dependency graph when there are no rules anywhere in the schema. For declarations without templates, rules or decimal defaults, it can also skip the symbol and precision tables. Declaration and row checks still run.

The [unique string check](../packages/json-schema/src/check.ts) reuses a compiled plan. For these string arrays, both packages run the same JavaScript loop and `Set` lookup. A separate trace of the [benchmark](../packages/json-schema/benchmarks/report.mjs) recorded calls to Core during compilation and none during the timed string checks at any of the three sizes. Timing differences in these three rows cannot be attributed to Core execution. Sizes count source nodes, collections, expanded nodes or strings as indicated. Each run takes the median of seven samples after warmup.

| Operation                        |             TypeScript |                  Blood | Blood / TS |
| -------------------------------- | ---------------------: | ---------------------: | ---------: |
| Compile source nodes, 256        |     1.55 (1.5 to 1.59) |    1.46 (1.37 to 1.61) |      0.942 |
| Compile source nodes, 1024       |    5.66 (5.42 to 6.55) |     5.3 (5.13 to 5.93) |      0.936 |
| Compile source nodes, 4096       |    21.75 (21.58 to 25) |  20.75 (19.4 to 22.28) |      0.954 |
| Compile nested collections, 64   |    1.81 (1.73 to 1.92) |    1.79 (1.72 to 1.94) |      0.989 |
| Compile nested collections, 256  |     6.01 (5.88 to 6.5) |    5.58 (5.48 to 5.86) |      0.928 |
| Compile nested collections, 1024 | 21.74 (21.55 to 24.45) | 20.42 (19.94 to 25.66) |      0.939 |
| Compile expanded nodes, 1025     |     3.01 (2.98 to 3.4) |    2.52 (2.41 to 4.78) |      0.837 |
| Compile expanded nodes, 4097     |  10.94 (9.93 to 11.49) |    8.07 (7.84 to 9.03) |      0.738 |
| Compile expanded nodes, 16257    | 33.62 (31.66 to 39.67) | 28.47 (28.08 to 30.65) |      0.847 |
| Check unique strings, 256        |    0.47 (0.45 to 0.51) |    0.47 (0.46 to 0.49) |      1.000 |
| Check unique strings, 1024       |    1.75 (1.73 to 2.01) |    1.76 (1.74 to 3.21) |      1.006 |
| Check unique strings, 4096       |    6.78 (6.62 to 7.27) |    6.75 (6.68 to 7.26) |      0.996 |

## Reproduce the comparison

Use the [SDK toolchain](BLOOD.md#run-an-invoice) from the repository root. Run the two timing reports in separate processes. Alternate their order across five runs and keep each report. The startup command runs its own nine-process sample for each engine.

```sh
pnpm run benchmark:report
pnpm run benchmark:blood:report
pnpm run benchmark:blood:startup
```

The [Blood loader](../conformance/benchmark-report.mjs) redirects the engine imports in the [Core](../packages/core/benchmarks/run-benchmarks.mjs) and [JSON Schema](../packages/json-schema/benchmarks/report.mjs) drivers. Both use the same workloads and correctness checks. Run `pnpm run benchmark:blood` for the separate work and scaling checks, and `pnpm run test:blood` for native and WebAssembly conformance.
