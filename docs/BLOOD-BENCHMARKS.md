# Blood and TypeScript benchmarks

Blood had the lower median in **56 of 61 Core cases** and **9 of 12 JSON Schema cases**. A 10,000-row decimal invoice edit took 0.173 ms with Blood and 2.94 ms with TypeScript. With automatic checkpoints enabled, the same edit took 0.178 ms and 3.029 ms respectively.

Blood led at all measured callback batch sizes. For 1,000 commands the batch took 1.339 ms with Blood and 1.577 ms with TypeScript. Appending 4,096 parents and their children while reading each new subtotal took 165.32 ms with Blood, down from 251.014 ms in the previous build. TypeScript took 184.912 ms.

TypeScript started faster. Its five Core leads were the 1,000-field compile, both checkpoint recording cases, undo at 1,000 checkpoints and dispatch with 1,000 visibility rules. The visibility medians differed by 0.12 microseconds and their ranges overlapped. For JSON Schema, TypeScript led on 1,024 source nodes, 16,257 expanded nodes and the 256-string uniqueness check.

## How to read the results

We measured the 0.0.1 SDK preview on December 30, 2026, with Node 24.22.1 on an Apple M3 Pro running macOS arm64. The TypeScript reference is the 0.3.1 workspace build. Blood timings include JavaScript binding work, command transport and WebAssembly execution. Native hosts and browser runtimes need their own measurements.

- All workload times are milliseconds. Each cell gives the median and the lowest and highest results across five processes per engine. The ranges show variation between runs. Each run contributes its p50 for sampled operations, median for bulk work or single compile time.
- We alternated which engine ran first in each pair. All five runs per engine are included. A Blood / TS ratio below 1 means Blood took less time. Counts use the reported times before rounding the ratio. Small differences can reflect measurement noise.
- Earlier Blood gives the five-run median from commit `283ecfc` on this machine. The new median was lower in 56 Core cases and unchanged in one. The two smallest flat graph edits and both 1,000-rule visibility operations took up to 0.54 microseconds longer.
- When scanning a regular column, Blood now checks the next expected field by name before doing a map lookup. It also reuses validated paths for appends and can evaluate a staged subtotal from one row’s inputs. The binding also uses compact replies for eligible numeric callback batches.

## Startup and memory

The first invoice creates an engine, compiles three fields, checks the exported total and destroys the engine. The standard Blood entry compiles its embedded module on first use. Each loaded entry reuses the module for subsequent engines.

| Engine     | Import (ms) | First invoice (ms) | Combined (ms) | Repeat (ms) | RSS increase (MiB) |
| ---------- | ----------: | -----------------: | ------------: | ----------: | -----------------: |
| TypeScript |       7.320 |              3.048 |        10.398 |       0.076 |              5.969 |
| Blood      |       9.185 |             12.493 |        21.968 |       0.070 |             19.125 |

Each column is a separate median across nine fresh processes per engine with the Node compile cache disabled. Import excludes process startup. Combined measures import through the first invoice. Repeat averages the next 100 invoices in each process. RSS includes code pages and temporary allocations. The measured module was 1,048,000 bytes, or 377,522 bytes with gzip level 9. The build groups similar functions together so more repeated instructions fit within the compression window.

The JavaScript binding reuses a 64 KiB reply buffer per WebAssembly instance for compact operations. A session that finishes eligible numeric batches can retain up to 64 KiB of additional scratch space until disposal.

For large schemas, the packaged JavaScript engine estimates space from top-level field and rule counts. It can grow linear memory in advance to a target of up to 160 MiB. Existing pages count toward that target. Normal allocation can grow beyond it. The instance retains pages for reuse after a document closes. V8 heap deltas omit this memory.

## Flat graph

Each input drives one calculated field. An edit evaluates one rule even at 50,000 fields.

| Operation             |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| --------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| Compile 1,000 fields  |    12.169 (12.064 to 12.836) |     13.73 (13.722 to 14.201) |      1.128 |        14.026 |
| Edit 1,000 fields     |       0.011 (0.011 to 0.011) |      0.01 (0.00992 to 0.011) |      0.909 |       0.00996 |
| Compile 10,000 fields |     65.619 (65.35 to 67.741) |    47.706 (47.301 to 50.816) |      0.727 |        50.687 |
| Edit 10,000 fields    |       0.011 (0.011 to 0.013) | 0.00921 (0.00883 to 0.00933) |      0.837 |       0.00883 |
| Compile 50,000 fields | 267.768 (254.727 to 270.487) |  198.758 (196.21 to 209.837) |      0.742 |       206.413 |
| Edit 50,000 fields    |        0.011 (0.01 to 0.011) | 0.00829 (0.00813 to 0.00833) |      0.754 |       0.00842 |

## Deep chain

Changing the first input recalculates every rule in the chain.

| Operation            |                TypeScript |                     Blood | Blood / TS | Earlier Blood |
| -------------------- | ------------------------: | ------------------------: | ---------: | ------------: |
| Compile 100 levels   |     1.49 (1.439 to 1.526) |    0.587 (0.577 to 0.659) |      0.394 |         0.659 |
| Cascade 100 levels   |     0.131 (0.13 to 0.133) |    0.073 (0.073 to 0.075) |      0.557 |         0.073 |
| Compile 1,000 levels |    8.211 (7.597 to 8.642) |     4.892 (4.671 to 5.26) |      0.596 |         5.238 |
| Cascade 1,000 levels |    0.825 (0.803 to 0.829) |    0.747 (0.734 to 0.757) |      0.905 |         0.807 |
| Compile 5,000 levels | 37.421 (36.596 to 38.956) | 18.744 (18.337 to 35.107) |      0.501 |        20.711 |
| Cascade 5,000 levels |     4.956 (4.68 to 5.265) |    3.838 (3.828 to 4.071) |      0.774 |         4.306 |

## Standard collections

The total is `SUM(items[*].lineTotal)`. A row edit evaluates the line and the total. Removal evaluates the total. The scan still grows with the number of rows. A regular layout lets Blood check the expected path directly. Irregular rows use the map when that check fails.

| Operation                      |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| ------------------------------ | ---------------------: | ---------------------: | ---------: | ------------: |
| Single row edit, 100 rows      | 0.031 (0.028 to 0.033) | 0.012 (0.012 to 0.012) |      0.387 |         0.015 |
| `appendItem`, 100 rows         |  0.074 (0.068 to 0.08) | 0.042 (0.041 to 0.043) |      0.568 |         0.048 |
| `removeItemByKey`, 100 rows    | 0.059 (0.054 to 0.064) | 0.028 (0.028 to 0.029) |      0.475 |         0.032 |
| Single row edit, 1,000 rows    | 0.135 (0.126 to 0.138) | 0.022 (0.021 to 0.023) |      0.163 |         0.055 |
| `appendItem`, 1,000 rows       | 0.211 (0.199 to 0.241) |   0.05 (0.05 to 0.054) |      0.237 |         0.086 |
| `removeItemByKey`, 1,000 rows  | 0.158 (0.155 to 0.183) | 0.037 (0.037 to 0.041) |      0.234 |         0.071 |
| Single row edit, 10,000 rows   | 1.288 (1.253 to 1.319) |  0.126 (0.126 to 0.13) |      0.098 |         0.537 |
| `appendItem`, 10,000 rows      | 1.776 (1.697 to 1.812) | 0.176 (0.174 to 0.184) |      0.099 |         0.601 |
| `removeItemByKey`, 10,000 rows | 1.333 (1.304 to 1.363) |  0.176 (0.17 to 0.207) |      0.132 |         0.623 |

## Nested collections

The invoice has 20 groups of 50 items. Changing a parent rate updates all 50 child lines and the shared total.

| Operation                                    |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| -------------------------------------------- | ---------------------: | ---------------------: | ---------: | ------------: |
| Leaf row edit                                |  0.152 (0.15 to 0.157) |   0.096 (0.095 to 0.1) |      0.632 |         0.113 |
| Parent rate edit (50 child rows + aggregate) | 0.263 (0.258 to 0.267) | 0.229 (0.225 to 0.239) |      0.871 |         0.239 |

## Commands

Each input drives its own formula. The individual case dispatches once per input. The batch case sends the same commands through one synchronous `batch()` callback.

| Operation                  |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| -------------------------- | ---------------------: | ---------------------: | ---------: | ------------: |
| Individual, 10 commands    | 0.041 (0.038 to 0.044) |  0.03 (0.027 to 0.036) |      0.732 |         0.031 |
| Batch, 10 commands         | 0.026 (0.025 to 0.027) | 0.023 (0.023 to 0.025) |      0.885 |         0.031 |
| Individual, 100 commands   |  0.284 (0.261 to 0.29) | 0.241 (0.235 to 0.252) |      0.849 |         0.256 |
| Batch, 100 commands        | 0.158 (0.154 to 0.161) | 0.145 (0.142 to 0.158) |      0.918 |         0.197 |
| Individual, 1,000 commands | 2.455 (2.408 to 2.465) | 2.123 (2.105 to 2.438) |      0.865 |         2.228 |
| Batch, 1,000 commands      |  1.577 (1.56 to 1.637) |  1.339 (1.33 to 1.594) |      0.849 |         1.732 |

## History

A 100-field engine records automatic `EngineHistory` checkpoints. Record measures a dispatch including the checkpoint. Undo measures one reversal.

| Operation                 |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| ------------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| Record, 100 checkpoints   | 0.00446 (0.00429 to 0.00454) | 0.00587 (0.00575 to 0.00633) |      1.316 |       0.00629 |
| Undo, 100 checkpoints     |       0.141 (0.141 to 0.147) |       0.135 (0.134 to 0.143) |      0.957 |         0.136 |
| Record, 1,000 checkpoints | 0.00313 (0.00292 to 0.00321) | 0.00417 (0.00408 to 0.00442) |      1.332 |       0.00471 |
| Undo, 1,000 checkpoints   |       0.225 (0.222 to 0.227) |       0.231 (0.229 to 0.234) |      1.027 |         0.232 |

## Decimal collections

A quantity edit changes one line and the shared sum across 10,000 rows. Prices are decimal strings with whole-number values. The engine can sum these exact coefficients directly. Different scales or larger coefficients may require the general decimal evaluator.

| Operation             |             TypeScript |                  Blood | Blood / TS | Earlier Blood |
| --------------------- | ---------------------: | ---------------------: | ---------: | ------------: |
| No history            |  2.94 (2.925 to 3.028) | 0.173 (0.171 to 0.178) |      0.059 |         0.576 |
| Automatic checkpoints | 3.029 (2.951 to 3.119) |  0.178 (0.175 to 0.18) |      0.059 |         0.579 |

## Visibility

Each edit flips one visibility rule. Preview calculates the proposed change and rolls it back.

| Operation                              |                   TypeScript |                        Blood | Blood / TS | Earlier Blood |
| -------------------------------------- | ---------------------------: | ---------------------------: | ---------: | ------------: |
| Single toggle `dispatch`, 1,000 rules  | 0.00742 (0.00742 to 0.00771) | 0.00754 (0.00742 to 0.00779) |      1.016 |       0.00742 |
| Single toggle `preview`, 1,000 rules   | 0.00804 (0.00788 to 0.00846) | 0.00775 (0.00729 to 0.00783) |      0.964 |       0.00721 |
| Single toggle `dispatch`, 10,000 rules |   0.00787 (0.00779 to 0.008) | 0.00725 (0.00717 to 0.00742) |      0.921 |       0.00738 |
| Single toggle `preview`, 10,000 rules  | 0.00858 (0.00854 to 0.00925) | 0.00783 (0.00758 to 0.00812) |      0.913 |       0.00792 |

## Bulk operations

Each sample starts with a fresh engine. `execute()` changes all prices from 1 to 2. Batch append and `importState()` populate an empty collection with prices of 2. Timings exclude compilation and snapshot creation.

| Operation                                 |                   TypeScript |                       Blood | Blood / TS | Earlier Blood |
| ----------------------------------------- | ---------------------------: | --------------------------: | ---------: | ------------: |
| execute, 4,000 rows without SUM           |        4.486 (4.18 to 4.902) |      3.828 (3.718 to 3.915) |      0.853 |         4.859 |
| execute, 4,000 rows with SUM              |       5.163 (5.135 to 6.207) |      5.121 (4.841 to 5.139) |      0.992 |         5.231 |
| AppendItem in batch, 4,000 rows with SUM  |    25.745 (25.247 to 26.128) |    23.008 (22.301 to 24.92) |      0.894 |        28.912 |
| AppendItem in batch, 16,000 rows with SUM | 102.893 (101.713 to 107.501) |   88.928 (87.426 to 92.152) |      0.864 |       120.108 |
| importState, 4,000 rows with SUM          |     37.323 (36.902 to 38.41) |   24.619 (24.318 to 25.678) |      0.660 |        29.789 |
| importState, 16,000 rows with SUM         | 146.017 (144.058 to 151.361) | 100.307 (99.744 to 102.925) |      0.687 |       124.958 |

## Formulas, removals and imports

Rows compute `line = p * 2` for a shared sum. Replacement removes the highest slot and appends a row once per original row. Nested cases have one child per parent. The staged subtotal case reads each new parent’s decimal subtotal inside the batch and has no shared sum.

| Operation                       |                   TypeScript |                       Blood | Blood / TS | Earlier Blood |
| ------------------------------- | ---------------------------: | --------------------------: | ---------: | ------------: |
| Standard append, 1,024 rows     |    15.645 (15.416 to 17.994) |      9.512 (9.355 to 9.629) |      0.608 |         11.56 |
| Standard append, 4,096 rows     |    61.041 (60.655 to 66.729) |   38.022 (37.729 to 39.225) |      0.623 |        46.852 |
| Decimal append, 1,024 rows      |     18.197 (17.897 to 18.46) |    12.392 (12.11 to 12.523) |      0.681 |        14.567 |
| Decimal append, 4,096 rows      |    69.813 (68.991 to 71.983) |   49.969 (49.826 to 51.225) |      0.716 |        60.533 |
| One override append, 1,024 rows |    14.071 (13.806 to 14.486) |   10.672 (10.621 to 10.818) |      0.758 |         13.02 |
| One override append, 4,096 rows |    55.382 (54.728 to 56.033) |   43.487 (43.084 to 43.822) |      0.785 |        54.162 |
| Reverse remove, 1,024 rows      |       9.568 (9.398 to 9.823) |      6.667 (6.493 to 6.912) |      0.697 |          6.96 |
| Reverse remove, 4,096 rows      |    38.598 (38.057 to 41.201) |   29.998 (28.181 to 30.136) |      0.777 |        31.465 |
| Replace highest, 1,024 rows     |    24.723 (23.974 to 25.716) |   17.693 (17.552 to 17.996) |      0.716 |        19.357 |
| Replace highest, 4,096 rows     |    95.174 (90.408 to 96.361) |   74.047 (73.645 to 74.483) |      0.778 |        78.948 |
| Nested import, 1,024 rows       |    49.382 (48.007 to 53.198) |   18.569 (18.429 to 18.823) |      0.376 |        20.693 |
| Nested import, 4,096 rows       | 191.191 (188.854 to 208.196) |   79.522 (78.622 to 82.452) |      0.416 |        91.345 |
| Nested remove, 1,024 rows       |     20.463 (20.146 to 21.24) |    13.207 (12.556 to 20.78) |      0.645 |        14.145 |
| Nested remove, 4,096 rows       |    82.846 (77.942 to 87.776) |   57.394 (56.525 to 59.171) |      0.693 |        61.177 |
| Staged subtotal, 1,024 rows     |    49.223 (48.496 to 50.196) |   41.277 (41.061 to 43.843) |      0.839 |        62.575 |
| Staged subtotal, 4,096 rows     | 184.912 (176.156 to 187.659) | 165.32 (162.012 to 168.947) |      0.894 |       251.014 |

## JSON Schema

The same JavaScript compiler calls each Core build for analysis. The unique string check reuses a compiled plan. Sizes count source nodes, collections, expanded nodes or strings as indicated. Each run takes the median of seven samples after warmup.

| Operation                        |             TypeScript |                  Blood | Blood / TS |
| -------------------------------- | ---------------------: | ---------------------: | ---------: |
| Compile source nodes, 256        |     1.56 (1.48 to 1.6) |    1.53 (1.49 to 1.63) |      0.981 |
| Compile source nodes, 1024       |    5.45 (5.31 to 5.77) |     5.5 (5.46 to 5.55) |      1.009 |
| Compile source nodes, 4096       | 21.49 (20.72 to 22.86) | 19.58 (19.27 to 20.92) |      0.911 |
| Compile nested collections, 64   |     1.73 (1.7 to 1.76) |    1.63 (1.59 to 1.66) |      0.942 |
| Compile nested collections, 256  |    5.78 (5.69 to 6.08) |    5.38 (5.14 to 5.41) |      0.931 |
| Compile nested collections, 1024 | 21.17 (20.51 to 22.36) |    19.28 (18.66 to 21) |      0.911 |
| Compile expanded nodes, 1025     |    2.97 (2.88 to 3.12) |    2.79 (2.74 to 2.95) |      0.939 |
| Compile expanded nodes, 4097     |   9.67 (9.61 to 10.36) |     9.54 (9.26 to 9.9) |      0.987 |
| Compile expanded nodes, 16257    |  31.68 (30.9 to 32.51) | 33.79 (32.78 to 35.69) |      1.067 |
| Check unique strings, 256        |    0.46 (0.45 to 0.47) |    0.47 (0.45 to 0.48) |      1.022 |
| Check unique strings, 1024       |    1.72 (1.69 to 1.76) |     1.7 (1.65 to 1.75) |      0.988 |
| Check unique strings, 4096       |    6.55 (6.48 to 6.61) |     6.5 (6.43 to 6.78) |      0.992 |

## Reproduce the comparison

Use the [SDK toolchain](BLOOD.md#run-an-invoice) from the repository root. Run the two timing reports in separate processes. Alternate their order across five runs and keep each report. The startup command runs its own nine-process sample for each engine.

```sh
pnpm run benchmark:report
pnpm run benchmark:blood:report
pnpm run benchmark:blood:startup
```

The [Blood loader](../conformance/benchmark-report.mjs) redirects the engine imports in the [Core](../packages/core/benchmarks/run-benchmarks.mjs) and [JSON Schema](../packages/json-schema/benchmarks/report.mjs) drivers. Both use the same workloads and correctness checks. Run `pnpm run benchmark:blood` for the separate work and scaling checks, and `pnpm run test:blood` for native and WebAssembly conformance.
