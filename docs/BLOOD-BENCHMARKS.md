# Blood and TypeScript benchmarks

Blood had the lower median in **58 of 61 Core cases** and **10 of 12 JSON Schema cases**. Editing a 10,000-row decimal invoice took 0.232 ms with Blood and 4.309 ms with TypeScript. With automatic checkpoints enabled, the edit took 0.234 ms and 4.399 ms respectively.

For 1,000 commands, individual dispatches took 2.521 ms with Blood and 3.349 ms with TypeScript. A callback batch took 1.683 ms and 2.191 ms respectively. Blood led on all four visibility workloads. With 1,000 rules, a toggle took 6.46 microseconds with Blood and 9.87 with TypeScript.

TypeScript led on both checkpoint recording workloads. At 1,000 checkpoints, recording took 4.08 microseconds with TypeScript and 5.00 with Blood. Undo took 0.296 ms with TypeScript and 0.267 ms with Blood. TypeScript also started faster.

TypeScript led on the 1,000-field compile by 0.423 ms and the 4,096-string uniqueness check by 0.07 ms. The ranges overlapped for both workloads. Compiling 256 JSON Schema source nodes tied at the reported precision.

## How to read the results

We measured the 0.0.1 SDK preview on December 30, 2026, with Node 24.22.1 on an Apple M3 Pro running macOS arm64. The TypeScript reference is the 0.3.1 workspace build. Blood timings include JavaScript binding work, command transport and WebAssembly execution. Native hosts and browser runtimes need their own measurements.

- Times are in milliseconds. In the workload tables from Flat graph through JSON Schema, each engine column gives the median and the lowest and highest results across five processes. The ranges show variation between runs. Each run contributes its p50 for sampled operations, median for bulk work or single compile time.
- We alternated which engine ran first in each pair. All five runs per engine are included. A Blood / TS ratio below 1 means Blood took less time. Counts use the reported times before rounding the ratio. Small differences can reflect measurement noise.
- Earlier Blood gives the five-run median from commit `330dd49` on this machine. These historical numbers come from a different run. Both engines took longer on many workloads in the latest run. The separate [paired comparison](#changes-since-the-previous-build) measures the two Blood builds under the same conditions.

## Startup and memory

The first invoice creates an engine, compiles three fields, checks the exported total and destroys the engine. The standard Blood entry decodes and compiles its embedded module on first use. It can use Node’s native base64 decoder when the standard typed array decoder is unavailable. Each loaded entry reuses the module for subsequent engines.

| Engine     | Import (ms) | First invoice (ms) | Combined (ms) | Repeat (ms) | RSS increase (MiB) |
| ---------- | ----------: | -----------------: | ------------: | ----------: | -----------------: |
| TypeScript |      10.356 |              4.455 |        14.819 |       0.104 |              5.984 |
| Blood      |      13.116 |             13.961 |        27.157 |       0.090 |             14.063 |

Each column is a separate median across nine fresh processes per engine with the Node compile cache disabled. Import excludes process startup. Combined measures import through the first invoice. Repeat averages the next 100 invoices in each process. RSS includes code pages and temporary allocations. The measured module was 1,050,532 bytes, or 378,453 bytes with gzip level 9. The build groups similar functions together so more repeated instructions fit within the compression window.

The JavaScript binding reuses a 64 KiB reply buffer per WebAssembly instance for compact operations. A session that finishes eligible numeric batches can retain up to 64 KiB of additional scratch space until disposal.

For large schemas, the packaged JavaScript engine estimates space from top-level field and rule counts. It can grow linear memory in advance to a target of up to 160 MiB. Existing pages count toward that target. Normal allocation can grow beyond it. The instance retains pages for reuse after a document closes. V8 heap deltas omit this memory.

## Changes since the previous build

We rebuilt `330dd49` and compared it directly with the current Blood package in nine fresh process pairs, alternating which build ran first. These medians are separate from the five-run TypeScript comparison. The focused run exercises fewer operations before measuring history and visibility, which can affect warm-up. Negative percentages indicate less time spent.

| Operation                         | Earlier Blood (ms) | Current Blood (ms) | Time change |
| --------------------------------- | -----------------: | -----------------: | ----------: |
| Import                            |           12.65725 |           12.81938 |       +1.3% |
| First invoice                     |           16.62650 |           13.52213 |      -18.7% |
| Import through first invoice      |           29.88254 |           26.08892 |      -12.7% |
| Repeat invoice                    |            0.09505 |            0.08941 |       -5.9% |
| Compile 1,000 fields              |           18.81154 |           16.86508 |      -10.3% |
| Edit among 1,000 fields           |            0.01383 |            0.00975 |      -29.5% |
| Compile 10,000 fields             |           64.28638 |           59.16904 |       -8.0% |
| Edit among 10,000 fields          |            0.01238 |            0.00917 |      -25.9% |
| Record, 100 checkpoints           |            0.00921 |            0.00862 |       -6.3% |
| Undo, 100 checkpoints             |            0.19900 |            0.15308 |      -23.1% |
| Record, 1,000 checkpoints         |            0.00479 |            0.00479 |        0.0% |
| Undo, 1,000 checkpoints           |            0.29221 |            0.24312 |      -16.8% |
| Dispatch, 1,000 visibility rules  |            0.01013 |            0.00596 |      -41.1% |
| Preview, 1,000 visibility rules   |            0.01013 |            0.00579 |      -42.8% |
| Dispatch, 10,000 visibility rules |            0.00971 |            0.00579 |      -40.3% |
| Preview, 10,000 visibility rules  |            0.01067 |            0.00671 |      -37.1% |

The biggest reductions were in visibility updates. When an input controls one terminal predicate, Blood can evaluate it and check the reply size before updating either field. A reset, a diagnostic or a downstream dependency still requires the transaction planner. Undo avoids copying declarations when a checkpoint has no rows. Recording at 1,000 checkpoints was unchanged at the displayed precision.

To repeat the focused run, build both revisions with the same SDK toolchain. For each build, run `node conformance/startup.mjs Blood` in one process. In another, use `node --expose-gc --import ./conformance/benchmark-report.mjs` with the [Core benchmark functions](../packages/core/benchmarks/engine-benchmarks.mjs). Call `benchmarkFlatGraph` at 1,000 and 10,000 fields with 200 samples, then `benchmarkHistory` at 100 and 1,000 checkpoints and `benchmarkVisibilityAndPreview` at 1,000 and 10,000 rules with 100 samples each. Set `NODE_DISABLE_COMPILE_CACHE=1` for both processes.

## Flat graph

Each input drives one calculated field. An edit evaluates one rule even at 50,000 fields.

| Operation             |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| --------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| Compile 1,000 fields  |     16.266 (15.817 to 16.77) |    16.689 (16.317 to 16.866) |      1.026 |         13.73 |
| Edit 1,000 fields     |       0.015 (0.014 to 0.015) |   0.00975 (0.00912 to 0.011) |      0.650 |          0.01 |
| Compile 10,000 fields |    88.955 (88.439 to 91.476) |    57.572 (56.684 to 60.159) |      0.647 |        47.706 |
| Edit 10,000 fields    |       0.016 (0.016 to 0.017) |  0.00888 (0.00858 to 0.0095) |      0.555 |       0.00921 |
| Compile 50,000 fields | 388.575 (351.232 to 406.558) | 257.515 (250.205 to 261.653) |      0.663 |       198.758 |
| Edit 50,000 fields    |       0.014 (0.014 to 0.016) | 0.00796 (0.00746 to 0.00804) |      0.569 |       0.00829 |

## Deep chain

Changing the first input recalculates every rule in the chain.

| Operation            |                TypeScript |                     Blood | Blood / TS | Earlier Blood |
| -------------------- | ------------------------: | ------------------------: | ---------: | ------------: |
| Compile 100 levels   |     1.994 (1.894 to 2.07) |    0.768 (0.753 to 0.776) |      0.385 |         0.587 |
| Cascade 100 levels   |     0.173 (0.17 to 0.189) |    0.094 (0.094 to 0.095) |      0.543 |         0.073 |
| Compile 1,000 levels |  10.323 (9.801 to 11.113) |     6.318 (6.08 to 6.462) |      0.612 |         4.892 |
| Cascade 1,000 levels |    1.098 (1.088 to 1.143) |    0.981 (0.975 to 0.983) |      0.893 |         0.747 |
| Compile 5,000 levels | 51.983 (50.834 to 52.852) | 23.243 (22.837 to 23.463) |      0.447 |        18.744 |
| Cascade 5,000 levels |    6.924 (6.793 to 7.204) |    5.257 (5.215 to 5.668) |      0.759 |         3.838 |

## Standard collections

The total is `SUM(items[*].lineTotal)`. A row edit evaluates the line and the total. Removal evaluates the total. The scan still grows with the number of rows.

| Operation                      |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| ------------------------------ | ---------------------: | ---------------------: | ---------: | ------------: |
| Single row edit, 100 rows      | 0.037 (0.036 to 0.043) | 0.015 (0.015 to 0.015) |      0.405 |         0.012 |
| `appendItem`, 100 rows         |  0.09 (0.087 to 0.103) |  0.059 (0.059 to 0.06) |      0.656 |         0.042 |
| `removeItemByKey`, 100 rows    | 0.072 (0.072 to 0.081) | 0.037 (0.037 to 0.039) |      0.514 |         0.028 |
| Single row edit, 1,000 rows    | 0.174 (0.169 to 0.215) | 0.029 (0.029 to 0.029) |      0.167 |         0.022 |
| `appendItem`, 1,000 rows       | 0.256 (0.252 to 0.261) | 0.072 (0.072 to 0.074) |      0.281 |          0.05 |
| `removeItemByKey`, 1,000 rows  |  0.21 (0.208 to 0.215) | 0.053 (0.052 to 0.055) |      0.252 |         0.037 |
| Single row edit, 10,000 rows   | 1.729 (1.708 to 1.802) | 0.166 (0.164 to 0.172) |      0.096 |         0.126 |
| `appendItem`, 10,000 rows      | 2.145 (2.116 to 2.224) |   0.25 (0.232 to 0.31) |      0.117 |         0.176 |
| `removeItemByKey`, 10,000 rows | 1.835 (1.798 to 1.861) |  0.343 (0.225 to 0.78) |      0.187 |         0.176 |

## Nested collections

The invoice has 20 groups of 50 items. Changing a parent rate updates all 50 child lines and the shared total.

| Operation                                    |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| -------------------------------------------- | ---------------------: | ---------------------: | ---------: | ------------: |
| Leaf row edit                                | 0.205 (0.202 to 0.227) | 0.083 (0.082 to 0.084) |      0.405 |         0.096 |
| Parent rate edit (50 child rows + aggregate) |  0.35 (0.347 to 0.355) |   0.23 (0.23 to 0.234) |      0.657 |         0.229 |

## Commands

Each input drives its own formula. The individual case dispatches once per input. The batch case sends the same commands through one synchronous `batch()` callback.

| Operation                  |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| -------------------------- | ---------------------: | ---------------------: | ---------: | ------------: |
| Individual, 10 commands    | 0.051 (0.049 to 0.053) | 0.033 (0.032 to 0.041) |      0.647 |          0.03 |
| Batch, 10 commands         | 0.033 (0.032 to 0.034) |  0.029 (0.028 to 0.03) |      0.879 |         0.023 |
| Individual, 100 commands   | 0.343 (0.342 to 0.374) | 0.281 (0.271 to 0.284) |      0.819 |         0.241 |
| Batch, 100 commands        | 0.203 (0.202 to 0.206) | 0.181 (0.181 to 0.184) |      0.892 |         0.145 |
| Individual, 1,000 commands | 3.349 (3.304 to 3.387) | 2.521 (2.507 to 2.538) |      0.753 |         2.123 |
| Batch, 1,000 commands      | 2.191 (2.133 to 2.284) | 1.683 (1.669 to 1.684) |      0.768 |         1.339 |

## History

A 100-field engine records automatic `EngineHistory` checkpoints. Record measures a dispatch including the checkpoint. Undo measures one reversal.

| Operation                 |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| ------------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| Record, 100 checkpoints   | 0.00608 (0.00588 to 0.00625) | 0.00662 (0.00658 to 0.00679) |      1.089 |       0.00587 |
| Undo, 100 checkpoints     |       0.188 (0.182 to 0.193) |       0.139 (0.138 to 0.141) |      0.739 |         0.135 |
| Record, 1,000 checkpoints |   0.00408 (0.004 to 0.00417) |   0.005 (0.00496 to 0.00521) |      1.225 |       0.00417 |
| Undo, 1,000 checkpoints   |       0.296 (0.295 to 0.305) |       0.267 (0.265 to 0.271) |      0.902 |         0.231 |

## Decimal collections

A quantity edit changes one line and the shared sum across 10,000 rows. Prices are decimal strings with whole-number values. The engine can sum these exact coefficients directly. Different scales or larger coefficients may require the general decimal evaluator.

| Operation             |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| --------------------- | ---------------------: | ---------------------: | ---------: | ------------: |
| No history            | 4.309 (4.183 to 4.494) | 0.232 (0.228 to 0.234) |      0.054 |         0.173 |
| Automatic checkpoints | 4.399 (4.052 to 4.577) | 0.234 (0.232 to 0.237) |      0.053 |         0.178 |

## Visibility

Each edit flips one visibility rule. Preview calculates the proposed change and rolls it back.

| Operation                              |                TypeScript |                        Blood | Blood / TS | Earlier Blood |
| -------------------------------------- | ------------------------: | ---------------------------: | ---------: | ------------: |
| Single toggle `dispatch`, 1,000 rules  | 0.00987 (0.00971 to 0.01) | 0.00646 (0.00642 to 0.00658) |      0.655 |       0.00754 |
| Single toggle `preview`, 1,000 rules   |    0.011 (0.011 to 0.012) |   0.00625 (0.006 to 0.00633) |      0.568 |       0.00775 |
| Single toggle `dispatch`, 10,000 rules |       0.01 (0.01 to 0.01) | 0.00617 (0.00612 to 0.00633) |      0.617 |       0.00725 |
| Single toggle `preview`, 10,000 rules  |    0.011 (0.011 to 0.012) | 0.00688 (0.00683 to 0.00696) |      0.625 |       0.00783 |

## Bulk operations

Each sample starts with a fresh engine. `execute()` changes all prices from 1 to 2. Batch append and `importState()` populate an empty collection with prices of 2. Timings exclude compilation and snapshot creation.

| Operation                                 |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| ----------------------------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| execute, 4,000 rows without SUM           |       5.703 (5.589 to 6.308) |       5.051 (5.006 to 5.066) |      0.886 |         3.828 |
| execute, 4,000 rows with SUM              |       7.633 (7.378 to 7.886) |       6.791 (6.673 to 7.181) |      0.890 |         5.121 |
| AppendItem in batch, 4,000 rows with SUM  |    35.731 (34.445 to 36.265) |    29.771 (29.533 to 30.689) |      0.833 |        23.008 |
| AppendItem in batch, 16,000 rows with SUM |   142.559 (140.64 to 148.67) | 116.858 (115.025 to 120.057) |      0.820 |        88.928 |
| importState, 4,000 rows with SUM          |    52.118 (51.152 to 54.085) |    32.253 (31.939 to 33.054) |      0.619 |        24.619 |
| importState, 16,000 rows with SUM         | 203.993 (200.361 to 206.178) | 131.985 (130.623 to 132.783) |      0.647 |       100.307 |

## Formulas, removals and imports

Rows compute `line = p * 2` for a shared sum. Replacement removes the highest slot and appends a row once per original row. Nested cases have one child per parent. The staged subtotal case reads each new parent’s decimal subtotal inside the batch and has no shared sum.

| Operation                       |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| ------------------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| Standard append, 1,024 rows     |    21.682 (21.261 to 22.753) |    12.413 (12.255 to 12.651) |      0.573 |         9.512 |
| Standard append, 4,096 rows     |    88.717 (86.753 to 93.331) |    51.194 (50.313 to 57.607) |      0.577 |        38.022 |
| Decimal append, 1,024 rows      |    25.213 (24.604 to 26.203) |    16.628 (16.261 to 16.899) |      0.660 |        12.392 |
| Decimal append, 4,096 rows      |   97.465 (96.041 to 100.889) |    69.496 (67.655 to 71.374) |      0.713 |        49.969 |
| One override append, 1,024 rows |    19.424 (18.829 to 20.854) |    14.457 (14.217 to 15.173) |      0.744 |        10.672 |
| One override append, 4,096 rows |    77.734 (75.768 to 78.584) |     59.906 (58.96 to 60.002) |      0.771 |        43.487 |
| Reverse remove, 1,024 rows      |    12.983 (12.883 to 13.222) |        8.97 (8.815 to 9.259) |      0.691 |         6.667 |
| Reverse remove, 4,096 rows      |    54.335 (53.227 to 58.579) |    38.646 (37.576 to 40.468) |      0.711 |        29.998 |
| Replace highest, 1,024 rows     |    32.396 (32.079 to 33.553) |    23.839 (23.562 to 24.491) |      0.736 |        17.693 |
| Replace highest, 4,096 rows     | 125.573 (123.114 to 127.331) |    98.902 (96.052 to 99.516) |      0.788 |        74.047 |
| Nested import, 1,024 rows       |    66.354 (64.866 to 68.836) |    25.259 (25.079 to 27.159) |      0.381 |        18.569 |
| Nested import, 4,096 rows       |  279.755 (265.74 to 295.978) | 110.223 (109.128 to 113.003) |      0.394 |        79.522 |
| Nested remove, 1,024 rows       |     28.148 (28.038 to 29.29) |    17.586 (17.259 to 19.207) |      0.625 |        13.207 |
| Nested remove, 4,096 rows       |  119.12 (112.064 to 141.885) |    91.155 (83.636 to 95.282) |      0.765 |        57.394 |
| Staged subtotal, 1,024 rows     |    70.723 (67.652 to 78.953) |     55.531 (54.95 to 56.548) |      0.785 |        41.277 |
| Staged subtotal, 4,096 rows     | 262.694 (255.043 to 270.672) |   221.4 (219.163 to 234.611) |      0.843 |        165.32 |

## JSON Schema

The same JavaScript compiler calls each Core build for analysis. The unique string check reuses a compiled plan. Sizes count source nodes, collections, expanded nodes or strings as indicated. Each run takes the median of seven samples after warmup.

| Operation                        |             TypeScript |                  Blood | Blood / TS |
| -------------------------------- | ---------------------: | ---------------------: | ---------: |
| Compile source nodes, 256        |    2.12 (2.04 to 2.24) |    2.12 (2.02 to 2.36) |      1.000 |
| Compile source nodes, 1024       |    7.61 (7.26 to 7.65) |     7.36 (7.14 to 7.5) |      0.967 |
| Compile source nodes, 4096       | 29.95 (28.81 to 31.04) | 26.34 (25.23 to 26.67) |      0.879 |
| Compile nested collections, 64   |    2.36 (2.27 to 3.57) |     2.14 (2.1 to 2.22) |      0.907 |
| Compile nested collections, 256  |    8.07 (7.87 to 8.63) |    6.94 (6.78 to 7.15) |      0.860 |
| Compile nested collections, 1024 | 30.53 (27.53 to 53.68) | 25.43 (25.14 to 25.94) |      0.833 |
| Compile expanded nodes, 1025     |    4.06 (3.82 to 7.72) |    3.68 (3.65 to 3.87) |      0.906 |
| Compile expanded nodes, 4097     | 13.68 (11.74 to 22.22) |  12.4 (12.21 to 12.62) |      0.906 |
| Compile expanded nodes, 16257    | 45.24 (42.79 to 49.91) |  44.67 (44.2 to 46.48) |      0.987 |
| Check unique strings, 256        |    0.61 (0.59 to 0.65) |     0.6 (0.59 to 0.64) |      0.984 |
| Check unique strings, 1024       |    2.31 (2.29 to 2.33) |    2.28 (2.27 to 2.29) |      0.987 |
| Check unique strings, 4096       |    8.91 (8.76 to 8.92) |     8.98 (8.8 to 9.36) |      1.008 |

## Reproduce the comparison

Use the [SDK toolchain](BLOOD.md#run-an-invoice) from the repository root. Run the two timing reports in separate processes. Alternate their order across five runs and keep each report. The startup command runs its own nine-process sample for each engine.

```sh
pnpm run benchmark:report
pnpm run benchmark:blood:report
pnpm run benchmark:blood:startup
```

The [Blood loader](../conformance/benchmark-report.mjs) redirects the engine imports in the [Core](../packages/core/benchmarks/run-benchmarks.mjs) and [JSON Schema](../packages/json-schema/benchmarks/report.mjs) drivers. Both use the same workloads and correctness checks. Run `pnpm run benchmark:blood` for the separate work and scaling checks, and `pnpm run test:blood` for native and WebAssembly conformance.
