# Blood and TypeScript benchmarks

For 1,000 individual commands, Blood took 2.228 ms and TypeScript took 2.655 ms. A callback batch with the same commands took 1.732 ms and 1.771 ms respectively. Editing a 10,000-row decimal invoice took 0.576 ms with Blood and 3.252 ms with TypeScript.

Across 61 Core measurements, Blood had the lower median in 50 and TypeScript in 11. Blood led nine of the 12 JSON Schema measurements. The unique string checks use shared JavaScript code, so small differences there say little about engine speed.

Blood led all nine standard collection cases and both decimal cases. TypeScript started faster and led on compiling 1,000 flat fields, smaller callback batches, recording history, undo at 1,000 checkpoints, bulk writes without a sum, batch appends with a sum and staged subtotal reads. The 1,000-command batch and the larger undo test had overlapping ranges.

## How to read the results

We measured the 0.0.1 SDK preview on December 30, 2026, with Node 24.22.1 on an Apple M3 Pro running macOS arm64. The TypeScript reference is the 0.3.1 workspace build. Blood timings include JavaScript binding work, command transport and WebAssembly execution. Native hosts and browser runtimes need their own measurements.

- All workload times are milliseconds. Each cell gives the median and the lowest and highest results across five processes per engine. The ranges show variation between runs. Each run contributes its p50 for sampled operations, median for bulk work or single compile time.
- We alternated which engine ran first in each pair. All five runs per engine are included. A Blood / TS ratio below 1 means Blood took less time. Counts use the reported times before rounding the ratio. Small differences can reflect measurement noise.
- Earlier Blood gives the five-run median from commit `4993dc9` on this machine. The new median was lower in 59 of 61 Core cases. The two exceptions were the 10,000-row standard edit and the decimal edit without history. Both changed by less than 1%. The binding now packs eligible numeric, boolean and staged collection edits. The engine reuses checked template information and can prepare independent numeric results before it publishes a change.

## Startup and memory

The first invoice creates an engine, compiles three fields, checks the exported total and destroys the engine. The standard Blood entry compiles its embedded module on first use. Each loaded entry reuses the module for subsequent engines.

| Engine     | Import (ms) | First invoice (ms) | Combined (ms) | Repeat (ms) | RSS increase (MiB) |
| ---------- | ----------: | -----------------: | ------------: | ----------: | -----------------: |
| TypeScript |       7.936 |              3.311 |        11.164 |       0.079 |              6.000 |
| Blood      |       9.974 |             12.894 |        22.707 |       0.074 |             19.063 |

Each column is a separate median across nine fresh processes per engine with the Node compile cache disabled. Import excludes process startup. Combined measures import through the first invoice. Repeat averages the next 100 invoices in each process. RSS includes code pages and temporary allocations. The measured module was 1,039,401 bytes, or 372,978 bytes with gzip level 9. The build groups similar functions together so more repeated instructions fit within the compression window.

For large schemas, the packaged JavaScript engine estimates space from top-level field and rule counts. It can grow linear memory in advance to a target of up to 160 MiB. Existing pages count toward that target. Normal allocation can grow beyond it. The instance retains pages for reuse after a document closes. V8 heap deltas omit this memory.

## Flat graph

Each input drives one calculated field. An edit evaluates one rule even at 50,000 fields.

| Operation             |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| --------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| Compile 1,000 fields  |    12.251 (12.052 to 12.653) |    14.026 (13.826 to 14.354) |      1.145 |        17.245 |
| Edit 1,000 fields     |       0.011 (0.011 to 0.012) |   0.00996 (0.00983 to 0.011) |      0.905 |          0.02 |
| Compile 10,000 fields |      69.37 (66.554 to 71.95) |    50.687 (49.346 to 75.332) |      0.731 |        63.289 |
| Edit 10,000 fields    |       0.012 (0.011 to 0.012) |   0.00883 (0.00858 to 0.009) |      0.736 |         0.018 |
| Compile 50,000 fields | 273.738 (271.134 to 275.493) | 206.413 (203.585 to 213.084) |      0.754 |       228.572 |
| Edit 50,000 fields    |        0.011 (0.01 to 0.011) | 0.00842 (0.00829 to 0.00867) |      0.765 |         0.016 |

## Deep chain

Changing the first input recalculates every rule in the chain.

| Operation            |                TypeScript |                   Blood | Blood / TS | Earlier Blood |
| -------------------- | ------------------------: | ----------------------: | ---------: | ------------: |
| Compile 100 levels   |     1.51 (1.469 to 1.638) |     0.659 (0.6 to 0.69) |      0.436 |         0.776 |
| Cascade 100 levels   |    0.129 (0.126 to 0.136) |  0.073 (0.072 to 0.076) |      0.566 |         0.085 |
| Compile 1,000 levels |     7.934 (7.87 to 8.091) |  5.238 (5.145 to 5.426) |      0.660 |          5.84 |
| Cascade 1,000 levels |    0.863 (0.831 to 1.062) |     0.807 (0.8 to 0.83) |      0.935 |         0.823 |
| Compile 5,000 levels | 39.224 (38.353 to 43.172) | 20.711 (20.1 to 21.214) |      0.528 |        23.749 |
| Cascade 5,000 levels |    4.994 (4.974 to 5.663) |  4.306 (4.214 to 4.535) |      0.862 |         4.936 |

## Standard collections

The total is `SUM(items[*].lineTotal)`. A row edit evaluates the line and the total. Removal evaluates the total. The scan still grows with the number of rows.

| Operation                      |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| ------------------------------ | ---------------------: | ---------------------: | ---------: | ------------: |
| Single row edit, 100 rows      | 0.032 (0.027 to 0.033) | 0.015 (0.014 to 0.015) |      0.469 |          0.02 |
| `appendItem`, 100 rows         | 0.079 (0.069 to 0.079) |  0.048 (0.046 to 0.05) |      0.608 |         0.051 |
| `removeItemByKey`, 100 rows    | 0.062 (0.056 to 0.063) | 0.032 (0.031 to 0.033) |      0.516 |         0.034 |
| Single row edit, 1,000 rows    | 0.137 (0.132 to 0.158) | 0.055 (0.055 to 0.058) |      0.401 |         0.062 |
| `appendItem`, 1,000 rows       | 0.211 (0.205 to 0.249) | 0.086 (0.086 to 0.093) |      0.408 |         0.092 |
| `removeItemByKey`, 1,000 rows  | 0.162 (0.157 to 0.189) |  0.071 (0.07 to 0.076) |      0.438 |         0.075 |
| Single row edit, 10,000 rows   |  1.353 (1.29 to 1.453) | 0.537 (0.529 to 0.619) |      0.397 |         0.532 |
| `appendItem`, 10,000 rows      | 1.902 (1.728 to 2.032) |  0.601 (0.59 to 0.631) |      0.316 |         0.627 |
| `removeItemByKey`, 10,000 rows | 1.464 (1.342 to 1.697) |  0.623 (0.595 to 0.68) |      0.426 |         0.817 |

## Nested collections

The invoice has 20 groups of 50 items. Changing a parent rate updates all 50 child lines and the shared total.

| Operation                                    |            TypeScript |                  Blood | Blood / TS | Earlier Blood |
| -------------------------------------------- | --------------------: | ---------------------: | ---------: | ------------: |
| Leaf row edit                                | 0.16 (0.151 to 0.171) | 0.113 (0.112 to 0.116) |      0.706 |         0.163 |
| Parent rate edit (50 child rows + aggregate) | 0.272 (0.26 to 0.283) | 0.239 (0.238 to 0.243) |      0.879 |         0.292 |

## Commands

Each input drives its own formula. The individual case dispatches once per input. The batch case sends the same commands through one synchronous `batch()` callback.

| Operation                  |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| -------------------------- | ---------------------: | ---------------------: | ---------: | ------------: |
| Individual, 10 commands    |  0.042 (0.04 to 0.046) |  0.031 (0.03 to 0.033) |      0.738 |         0.105 |
| Batch, 10 commands         | 0.027 (0.026 to 0.027) | 0.031 (0.031 to 0.033) |      1.148 |         0.078 |
| Individual, 100 commands   |  0.291 (0.282 to 0.31) | 0.256 (0.248 to 0.269) |      0.880 |          0.94 |
| Batch, 100 commands        | 0.161 (0.158 to 0.163) | 0.197 (0.194 to 0.199) |      1.224 |         0.575 |
| Individual, 1,000 commands | 2.655 (2.491 to 2.992) | 2.228 (2.145 to 2.436) |      0.839 |         8.478 |
| Batch, 1,000 commands      | 1.771 (1.626 to 2.062) | 1.732 (1.671 to 1.903) |      0.978 |         5.514 |

## History

A 100-field engine records automatic `EngineHistory` checkpoints. Record measures a dispatch including the checkpoint. Undo measures one reversal.

| Operation                 |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| ------------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| Record, 100 checkpoints   | 0.00446 (0.00425 to 0.00471) | 0.00629 (0.00588 to 0.00688) |      1.410 |         0.012 |
| Undo, 100 checkpoints     |       0.143 (0.141 to 0.155) |       0.136 (0.135 to 0.147) |      0.951 |         0.338 |
| Record, 1,000 checkpoints | 0.00317 (0.00308 to 0.00329) | 0.00471 (0.00458 to 0.00504) |      1.486 |          0.01 |
| Undo, 1,000 checkpoints   |       0.231 (0.226 to 0.238) |        0.232 (0.23 to 0.252) |      1.004 |         0.428 |

## Decimal collections

A quantity edit changes one line and the shared sum across 10,000 rows. Prices are decimal strings with whole-number values. The engine can sum these exact coefficients directly. Different scales or larger coefficients may require the general decimal evaluator.

| Operation             |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| --------------------- | ---------------------: | ---------------------: | ---------: | ------------: |
| No history            | 3.252 (3.082 to 3.389) | 0.576 (0.567 to 0.616) |      0.177 |         0.573 |
| Automatic checkpoints |  3.151 (3.117 to 3.46) | 0.579 (0.559 to 0.653) |      0.184 |         0.586 |

## Visibility

Each edit flips one visibility rule. Preview calculates the proposed change and rolls it back.

| Operation                              |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| -------------------------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| Single toggle `dispatch`, 1,000 rules  | 0.00754 (0.00746 to 0.00763) | 0.00742 (0.00733 to 0.00796) |      0.984 |         0.013 |
| Single toggle `preview`, 1,000 rules   | 0.00854 (0.00808 to 0.00892) | 0.00721 (0.00696 to 0.00808) |      0.844 |         0.012 |
| Single toggle `dispatch`, 10,000 rules |   0.008 (0.00788 to 0.00808) | 0.00738 (0.00717 to 0.00763) |      0.922 |         0.013 |
| Single toggle `preview`, 10,000 rules  | 0.00871 (0.00854 to 0.00883) | 0.00792 (0.00763 to 0.00833) |      0.909 |         0.013 |

## Bulk operations

Each sample starts with a fresh engine. `execute()` changes all prices from 1 to 2. Batch append and `importState()` populate an empty collection with prices of 2. Timings exclude compilation and snapshot creation.

| Operation                                 |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| ----------------------------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| execute, 4,000 rows without SUM           |       4.423 (4.223 to 5.012) |        4.859 (4.76 to 5.163) |      1.099 |         6.515 |
| execute, 4,000 rows with SUM              |       5.804 (5.318 to 6.212) |       5.231 (5.127 to 5.418) |      0.901 |         7.524 |
| AppendItem in batch, 4,000 rows with SUM  |    26.426 (26.056 to 30.529) |    28.912 (28.373 to 29.782) |      1.094 |        47.646 |
| AppendItem in batch, 16,000 rows with SUM | 105.152 (104.381 to 117.626) | 120.108 (119.069 to 130.795) |      1.142 |        196.46 |
| importState, 4,000 rows with SUM          |    40.929 (38.195 to 42.516) |    29.789 (29.227 to 30.567) |      0.728 |        31.099 |
| importState, 16,000 rows with SUM         |   155.541 (149.6 to 159.191) | 124.958 (124.289 to 127.284) |      0.803 |       131.319 |

## Formulas, removals and imports

Rows compute `line = p * 2` for a shared sum. Replacement removes the highest slot and appends a row once per original row. Nested cases have one child per parent. The staged subtotal case reads each new parent’s decimal subtotal inside the batch and has no shared sum.

| Operation                       |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| ------------------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| Standard append, 1,024 rows     |     17.068 (16.66 to 19.811) |     11.56 (11.247 to 13.122) |      0.677 |        16.638 |
| Standard append, 4,096 rows     |    66.422 (63.093 to 69.613) |        46.852 (46.287 to 50) |      0.705 |        70.806 |
| Decimal append, 1,024 rows      |     19.471 (18.53 to 21.576) |    14.567 (14.505 to 16.705) |      0.748 |        19.988 |
| Decimal append, 4,096 rows      |    75.344 (73.024 to 79.166) |    60.533 (59.379 to 61.472) |      0.803 |        83.763 |
| One override append, 1,024 rows |     14.999 (14.12 to 16.059) |     13.02 (12.857 to 13.722) |      0.868 |        18.195 |
| One override append, 4,096 rows |     60.397 (56.165 to 63.26) |    54.162 (52.392 to 59.924) |      0.897 |        73.687 |
| Reverse remove, 1,024 rows      |      10.152 (9.677 to 11.35) |        6.96 (6.711 to 8.746) |      0.686 |        11.232 |
| Reverse remove, 4,096 rows      |    39.895 (39.636 to 41.591) |    31.465 (30.315 to 33.335) |      0.789 |        45.288 |
| Replace highest, 1,024 rows     |    24.552 (23.989 to 25.853) |    19.357 (19.163 to 21.125) |      0.788 |        28.159 |
| Replace highest, 4,096 rows     |      94.711 (91.1 to 95.814) |    78.948 (78.033 to 81.831) |      0.834 |        113.16 |
| Nested import, 1,024 rows       |    49.584 (48.996 to 51.621) |     20.693 (20.368 to 22.07) |      0.417 |        23.045 |
| Nested import, 4,096 rows       | 195.628 (193.495 to 203.263) |    91.345 (89.691 to 92.618) |      0.467 |       104.289 |
| Nested remove, 1,024 rows       |    21.228 (20.502 to 22.417) |    14.145 (13.144 to 14.551) |      0.666 |        18.115 |
| Nested remove, 4,096 rows       |    83.235 (81.591 to 86.274) |    61.177 (59.588 to 61.274) |      0.735 |        78.122 |
| Staged subtotal, 1,024 rows     |    52.057 (49.749 to 53.557) |    62.575 (61.798 to 63.987) |      1.202 |        76.228 |
| Staged subtotal, 4,096 rows     | 190.524 (182.005 to 195.367) | 251.014 (242.727 to 252.962) |      1.317 |       303.173 |

## JSON Schema

The same JavaScript compiler calls each Core build for analysis. The unique string check reuses a compiled plan. Sizes count source nodes, collections, expanded nodes or strings as indicated. Each run takes the median of seven samples after warmup.

| Operation                        |             TypeScript |                  Blood | Blood / TS |
| -------------------------------- | ---------------------: | ---------------------: | ---------: |
| Compile source nodes, 256        |    1.58 (1.58 to 1.64) |     1.67 (1.53 to 2.1) |      1.057 |
| Compile source nodes, 1024       |    5.76 (5.64 to 5.91) |    6.01 (5.52 to 6.51) |      1.043 |
| Compile source nodes, 4096       |  21.98 (21.7 to 24.29) | 20.51 (20.03 to 22.27) |      0.933 |
| Compile nested collections, 64   |    1.76 (1.73 to 1.85) |    1.74 (1.65 to 1.79) |      0.989 |
| Compile nested collections, 256  |    5.99 (5.92 to 6.26) |     5.4 (5.32 to 5.68) |      0.902 |
| Compile nested collections, 1024 | 21.24 (20.77 to 22.26) |  20.18 (19.6 to 20.95) |      0.950 |
| Compile expanded nodes, 1025     |    3.04 (2.77 to 3.11) |    2.85 (2.78 to 2.97) |      0.938 |
| Compile expanded nodes, 4097     |  10.25 (8.87 to 10.48) |    9.53 (9.37 to 9.98) |      0.930 |
| Compile expanded nodes, 16257    | 32.99 (32.87 to 36.85) | 33.77 (33.68 to 36.13) |      1.024 |
| Check unique strings, 256        |    0.47 (0.45 to 0.47) |    0.46 (0.45 to 0.47) |      0.979 |
| Check unique strings, 1024       |    1.75 (1.74 to 3.24) |     1.72 (1.7 to 1.79) |      0.983 |
| Check unique strings, 4096       |    6.75 (6.67 to 6.82) |    6.63 (6.59 to 6.89) |      0.982 |

## Reproduce the comparison

Use the [SDK toolchain](BLOOD.md#run-an-invoice) from the repository root. Run the two timing reports in separate processes. Alternate their order across five runs and keep each report. The startup command runs its own nine-process sample for each engine.

```sh
pnpm run benchmark:report
pnpm run benchmark:blood:report
pnpm run benchmark:blood:startup
```

The [Blood loader](../conformance/benchmark-report.mjs) redirects the engine imports in the [Core](../packages/core/benchmarks/run-benchmarks.mjs) and [JSON Schema](../packages/json-schema/benchmarks/report.mjs) drivers. Both use the same workloads and correctness checks. Run `pnpm run benchmark:blood` for the separate work and scaling checks, and `pnpm run test:blood` for native and WebAssembly conformance.
