# WellTaut Benchmarks

This page records TypeScript measurements. See [Blood and TypeScript benchmarks](BLOOD-BENCHMARKS.md)
for the December 30 comparison of the SDK preview and the 0.3.1 reference,
including startup, memory and all 73 Core and JSON Schema timing results.

In the December 23 pre-release build, a batch of 4,000 price edits with a
shared sum took 5.451 ms at the median. The engine can evaluate the sum
once at commit. Reading it after every edit adds a scan of the column
each time.

Run `pnpm run benchmark:report` to measure the current checkout. The
[Linux benchmark workflow](../.github/workflows/benchmarks.yml) also records
measurements on release tags and weekly runs. Hardware, runtime and system load
affect timings.

## Consumer bundle checks

After building the workspace, run `pnpm run verify:pack`. CI installs the tarballs
in an isolated consumer and bundles each set of exports with esbuild. The
[budgets](../scripts/consumer-bundles.mjs) apply to minified ES2022 browser ESM
with gzip level 9. React, React DOM, Angular Core, Common, Platform Browser,
RxJS and Zone are external. Angular Forms is included when reachable. The
Angular measurement precedes application linking. CSS and source maps are excluded.

### 0.3.0-rc.4 packed consumers

These measurements use Node 24.22.1 and esbuild 0.28.2. Each row bundles
only the listed exports from the installed packages.

| Exports                                               | KiB gzip | Limit (KiB gzip) |
| ----------------------------------------------------- | -------: | ---------------: |
| Core `SchemaTransform`                                |     3.99 |                5 |
| Core `lintSchema`                                     |    21.98 |               22 |
| Core `WtEngine`                                       |    71.83 |               72 |
| Core `WtEngine` and `WtValidation`                    |    83.41 |               84 |
| JSON Schema `compileJsonSchema`                       |    32.09 |               34 |
| React `useWtEngine`                                   |    88.95 |               89 |
| React `WtField`                                       |    12.32 |             12.5 |
| React `WtForm` and `WtField`                          |    97.67 |               98 |
| Angular runtime `createWtNumericEditor`               |     5.94 |                6 |
| Angular runtime `WtEngineService`                     |    88.59 |               89 |
| Angular runtime `WtEngineService` and `WtFormService` |   121.47 |              122 |

### Beta.2 compared with beta.1

These measurements use Node 24.22.1, esbuild 0.28.2 and the same installed
framework peers for both builds. Each row bundles only the listed exports.
A standalone field or editor can reuse an engine
provided by its host. Use the form rows to estimate a form that creates
its own engine.

| Exports                                                               | Beta.1 (KiB gzip) | Beta.2 (KiB gzip) |
| --------------------------------------------------------------------- | ----------------: | ----------------: |
| Core `checkPattern`                                                   |             70.54 |              2.49 |
| Core `SchemaTransform`                                                |             70.55 |              3.38 |
| Core `parseNumericDraft`                                              |             70.83 |              4.28 |
| Core `lintSchema`                                                     |             71.90 |             19.68 |
| Core `WtEngine`                                                       |             70.54 |             67.24 |
| Core `WtEngine`, `importStructuredData`, `toStructuredData`           |             70.63 |             70.48 |
| Core `WtEngine`, `WtValidation`                                       |             81.60 |             78.43 |
| React `WtField`                                                       |             76.48 |             10.25 |
| React `WtForm`, `WtField`                                             |             93.25 |             90.04 |
| Angular `WtFocusController`                                           |            131.77 |              2.08 |
| Angular `createWtNumericEditor`                                       |            131.77 |              4.99 |
| Angular `WtEngineService`                                             |             86.12 |             83.23 |
| Angular `WtEngineService`, `WtFormService`                            |            131.77 |            115.29 |
| Both Angular services with `provideWtForm`                            |            131.83 |            119.77 |
| Both services, `provideWtForm`, `WtFormComponent`, `WtFieldComponent` |            131.83 |            128.70 |

Core separates language utilities and shared runtime code from the engine
class. The structured data helpers supply their implementations when called.
Angular separates editors, history and form services from components.
Direct ESM imports load two more Core files and three more Angular files.
Summing individually compressed chunks as in [published bundle sizes](#published-bundle-sizes),
Core grew from 94.54 to 96.51 KiB and Angular runtime from 32.94 to 34.97 KiB.
The separate `verify:pack` installation measured 115.40 KiB for both Angular
services and 128.84 KiB with the provider and components.

### Beta.1 packaging comparison

The local comparison uses Node 24.22.1 and esbuild 0.28.2. Both builds use
the same source. The second build groups Core features and separates Angular
engine services from form components. Each row is a separate consumer.

| Exports                                    | Before (KiB gzip) | After (KiB gzip) |
| ------------------------------------------ | ----------------: | ---------------: |
| Core `compareDecimal`                      |             85.74 |             4.07 |
| Core `WtEngine`                            |             85.72 |            70.54 |
| Core `WtEngine`, `WtValidation`            |             85.72 |            81.60 |
| React `useWtEngine`                        |             90.20 |            86.10 |
| React `WtForm`, `WtField`                  |             97.31 |            93.25 |
| Angular `WtEngineService`                  |            131.85 |            86.12 |
| Angular `WtEngineService`, `WtFormService` |            131.86 |           131.77 |

The release report separately sums the size of individually compressed package
files. Splitting modules can increase this total while reducing what an application
bundles. Direct Node ESM imports also load more files. In 15 fresh local Node
processes per build, median time for import, engine creation and a first calculation
went from 9.1 ms to 10.5 ms. This timing excludes process startup and varies by host.

## December 23 pre-release measurements

Selected medians from `pnpm run benchmark:report` on December 23, 2026.
The local build ran on Node 24.22.1, Darwin 27.2.0 arm64 and an Apple M3 Pro.
The bulk operations start with a fresh engine per sample and exclude
compilation and snapshot creation. JSON Schema compilation includes Core
analysis. The string check reuses a compiled plan.

| Operation                               |              Scale | Samples | Median (ms) |
| --------------------------------------- | -----------------: | ------: | ----------: |
| Single edit in a flat graph             |      50,000 fields |     100 |       0.012 |
| Decimal row edit with automatic history |        10,000 rows |      50 |       3.363 |
| `execute` price edits with a shared sum |         4,000 rows |       7 |       5.451 |
| Append in a batch with a shared sum     |        16,000 rows |       7 |     115.118 |
| `importState` with a shared sum         |        16,000 rows |       7 |     151.840 |
| Compile JSON Schema                     | 4,096 source nodes |       7 |       21.96 |
| Check unique strings                    |      4,096 strings |       7 |        7.70 |

## `0.3.0-beta.2` release measurements

The December 22 report ran on Node `v24.22.1` on an Apple M3 Pro
(`darwin 27.2.0 arm64`). The last two columns repeat the Core benchmarks
on the same machine, first with the published beta.1 package and then
with the local beta.2 build. Each column shows medians in milliseconds.

| Operation                                        |   Rows | Samples per run | Beta.2 report | Beta.1 repeat | Beta.2 repeat |
| ------------------------------------------------ | -----: | --------------: | ------------: | ------------: | ------------: |
| Edit all prices with a shared sum                |  4,000 |               7 |         5.887 |         5.221 |         6.006 |
| Append in one batch with a shared sum            | 16,000 |               7 |       122.811 |       115.955 |       123.570 |
| Import with a shared sum                         | 16,000 |               7 |       159.054 |       154.262 |       169.913 |
| Append Decimal rows with a calculated line total |  4,096 |               3 |        79.670 |        82.048 |        81.078 |
| Import nested rows                               |  4,096 |               3 |       228.566 |       248.806 |       227.900 |
| Read each staged parent subtotal                 |  4,096 |               3 |       226.037 |       201.067 |       227.292 |

In the repeat, beta.2 took longer for shared sums and staged subtotals
and less time for nested imports and Decimal appends. A single pair of
runs cannot isolate the effect of packaging from system load.

## `0.3.0-beta.1` release measurements

The December 20 candidate ran on Node `v24.22.1` on an Apple M3 Pro
(`darwin 27.2.0 arm64`). The table compares local medians with the final
alpha.3 run on the same machine. Sections 1 through 8 give the detailed
beta.1 results. These runs measure elapsed time, which varies with load.

| Operation                                        |   Rows | Samples | Alpha.3 Median | Beta.1 Median |
| ------------------------------------------------ | -----: | ------: | -------------: | ------------: |
| Edit all prices with a shared sum                |  4,000 |       7 |       5.076 ms |      4.583 ms |
| Append in one batch with a shared sum            | 16,000 |       7 |     107.024 ms |     96.601 ms |
| Import with a shared sum                         | 16,000 |       7 |     142.584 ms |    141.984 ms |
| Append Decimal rows with a calculated line total |  4,096 |       3 |      70.900 ms |     68.465 ms |
| Import nested rows                               |  4,096 |       3 |     180.297 ms |    194.256 ms |
| Read each staged parent subtotal                 |  4,096 |       3 |     171.007 ms |    181.445 ms |

### JSON Schema production entry (beta.1)

The compiler includes Core analysis. Each check reuses a compiled plan.
Each case ran one warmup at 256 units followed by seven fresh samples.
The three values in each timing and heap column give the median, minimum
and maximum. Garbage collection can produce negative heap deltas. Peak
RSS is the process high-water mark.

| Operation                  | Units |             Time (ms) |             Retained (KiB) | Peak RSS (KiB) |
| -------------------------- | ----: | --------------------: | -------------------------: | -------------: |
| Compile source nodes       |   256 |    1.61 / 1.36 / 1.70 |        0.80 / -1.40 / 8.48 |          63120 |
| Compile source nodes       |  1024 |    5.00 / 4.36 / 5.87 |     -0.53 / -30.22 / 94.95 |          78128 |
| Compile source nodes       |  4096 | 19.45 / 18.34 / 20.58 |    29.22 / -43.03 / 113.70 |         130544 |
| Compile nested collections |    64 |    1.59 / 1.57 / 1.69 |      5.76 / -76.96 / 34.78 |         130544 |
| Compile nested collections |   256 |    5.33 / 5.07 / 5.79 |     12.55 / -19.14 / 14.72 |         130544 |
| Compile nested collections |  1024 | 21.17 / 19.65 / 23.29 |       73.90 / 6.51 / 91.41 |         143440 |
| Compile expanded nodes     |  1025 |    2.80 / 2.74 / 3.09 |        8.05 / 2.95 / 39.42 |         143440 |
| Compile expanded nodes     |  4097 |    9.44 / 8.92 / 9.97 |      8.06 / -34.47 / 65.84 |         143744 |
| Compile expanded nodes     | 16257 | 30.67 / 28.18 / 37.73 |     55.26 / -43.38 / 93.09 |         204544 |
| Check unique strings       |   256 |    0.45 / 0.44 / 0.49 |     68.12 / 62.40 / 107.09 |         204544 |
| Check unique strings       |  1024 |    1.81 / 1.75 / 2.11 |   278.59 / 250.16 / 284.95 |         204544 |
| Check unique strings       |  4096 |    6.50 / 6.09 / 7.19 | 1027.84 / 994.16 / 1036.47 |         204544 |

## Adapter subscription work

The [adapter benchmark](../packages/core/benchmarks/adapter-work.bench.spec.ts)
edits one row price or the shared multiplier in `price * factor`. Counts
cover the edit with one live registration, excluding row construction.
The changed fields include the edited input.

|  Rows | Local fields | Local map / set steps | Multiplier fields | Multiplier map / set steps |
| ----: | -----------: | --------------------: | ----------------: | -------------------------: |
|   256 |            2 |                9 / 44 |               257 |                521 / 3,359 |
| 1,024 |            2 |                9 / 44 |             1,025 |             2,057 / 13,343 |
| 4,096 |            2 |                9 / 44 |             4,097 |             8,201 / 53,279 |

The same matrix runs with 32 and 1,024 registrations. Each additional
listener adds one callback and one set visit. All listeners for the pair
receive one shared frozen event and snapshot. No edit copies the
blackboard or scans the schema. Rollback produces zero events. A separate
50,000-field edit still affects two fields. The framework tests count
unrelated field and collection callbacks separately from renders.

A bare engine with 256, 1,024 or 4,096 field subscriptions routes a
single validation metadata patch with one path lookup, one callback and
zero unrelated callbacks at each size. The [React regression](../packages/react/tests/adapter-subscriptions.spec.tsx)
also exercises 4,096 actual subscriptions. These counts measure delivery.
The transaction still saves a structural backup for metadata rollback.

Run `pnpm --filter @welltaut/core run benchmark adapter-work`. Set
`WT_ADAPTER_COUNTS` to an empty file path for the per-case JSON records.

## JSON Schema compiler

`pnpm run benchmark` includes the [compiler work tests](../packages/json-schema/benchmarks/json-schema-work.bench.spec.ts).
They count operations separately from the production timing run. A
fourfold increase in input permits at most fivefold linear work for the
same shape. Key comparisons use `n * ceil(log2(n + 1))` as the sorting
baseline. Counts below use Node 24.22.1 and the seeded key order.

| Source nodes | JSON visits | Input UTF-16 units | Key comparisons | Graph visits | Emitted fields |
| -----------: | ----------: | -----------------: | --------------: | -----------: | -------------: |
|          256 |         515 |              3,873 |           1,974 |          256 |            255 |
|        1,024 |       2,051 |             15,393 |           9,910 |        1,024 |          1,023 |
|        4,096 |       8,195 |             61,473 |          47,801 |        4,096 |          4,095 |

Each use of the nested template declares two collections, a numeric
input and a calculation. Full paths include both wildcard scopes.

| Reference uses | Expanded nodes | Fields | Path units | Path and rule units | Dependency edges |
| -------------: | -------------: | -----: | ---------: | ------------------: | ---------------: |
|             64 |            385 |    256 |      4,096 |               4,544 |               64 |
|            256 |          1,537 |  1,024 |     16,384 |              18,176 |              256 |
|          1,024 |          6,145 |  4,096 |     65,536 |              72,704 |            1,024 |

The separate fan-out case emitted 16,256 fields from 256 schema nodes.
A doubling reference graph exceeded the budget after 63 graph visits
with zero emitted fields. For 4,096 strings sharing a long prefix, the
uniqueness check examined 4,096 keys and 1,048,576 encoded UTF-16 units
even when the final item duplicated the first.

Use `WT_JSON_COUNTS=/tmp/welltaut-counts.jsonl pnpm --filter @welltaut/json-schema run benchmark`
to append raw counters. `pnpm run benchmark:report` measures the production
ESM entry with seven samples after a 256-unit warmup. It prints median
and range for elapsed time and post-GC heap changes, plus process peak RSS.
Set `WT_JSON_SAMPLES` to a file path to keep individual samples. Treat
heap changes near zero as noisy. No timing threshold replaces a work test.

## `0.3.0-alpha.2` final release measurements

These measurements come from the final `0.3.0-alpha.2` candidate on Node
`v24.22.1` (`darwin 27.2.0 arm64`, Apple M3 Pro). Earlier `0.3.0-alpha.2`
and `0.3.0-alpha.1` rows are retained below for comparison.

### Nested savepoint deterministic work (sibling batches)

An outer batch opens `N` sequential nested batches, each editing one
independent field (`x0..x{N-1}`). Work counts include `Map`/`Set` operations,
iterator visits, `ValueNode`-shaped map writes (`valueNodeMapWrites`, not deep
clones), and provenance-array writes. Before the lazy first-write undo-journal
fix in `TransactionCoordinator` and `TransactionFrameManager`, every workload
scaled quadratically (~16x per 4x input growth). After the fix, every counter
scales linearly at 4.00x on 4x growth (with zero provenance-array writes on
healthy workloads). Post-batch verification runs outside the instrumented region.

| Workload                       |   N | Before `mapSet` | After `mapSet` | Before `valueNodeMapWrites` | After `valueNodeMapWrites` | After `mapOps` | After `setOps` | After `iterVisits` | After `provArrayWrites` |
| ------------------------------ | --: | --------------: | -------------: | --------------------------: | -------------------------: | -------------: | -------------: | -----------------: | ----------------------: |
| Healthy w/ staged `explain()`  |  64 |           4,800 |            704 |                       4,288 |                        256 |          2,432 |          1,534 |                320 |                       0 |
| Healthy w/ staged `explain()`  | 128 |          17,792 |          1,408 |                      16,768 |                        512 |          4,864 |          3,070 |                640 |                       0 |
| Healthy w/ staged `explain()`  | 256 |          68,352 |          2,816 |                      66,304 |                      1,024 |          9,728 |          6,142 |              1,280 |                       0 |
| Healthy w/ staged `explain()`  | 512 |         267,776 |          5,632 |                     263,680 |                      2,048 |         19,456 |         12,286 |              2,560 |                       0 |
| Failing w/ staged `explain()`  |  64 |           5,056 |            896 |                       4,288 |                        256 |          2,751 |          1,534 |                384 |                     128 |
| Failing w/ staged `explain()`  | 128 |          18,304 |          1,792 |                      16,768 |                        512 |          5,503 |          3,070 |                768 |                     256 |
| Failing w/ staged `explain()`  | 256 |          69,376 |          3,584 |                      66,304 |                      1,024 |         11,007 |          6,142 |              1,536 |                     512 |
| Failing w/ staged `explain()`  | 512 |         269,824 |          7,168 |                     263,680 |                      2,048 |         22,015 |         12,286 |              3,072 |                   1,024 |
| Healthy without staged reads   |  64 |           2,720 |            576 |                       2,272 |                        256 |          2,048 |          1,406 |                384 |                       0 |
| Healthy without staged reads   | 128 |           9,536 |          1,152 |                       8,640 |                        512 |          4,096 |          2,814 |                768 |                       0 |
| Healthy without staged reads   | 256 |          35,456 |          2,304 |                      33,664 |                      1,024 |          8,192 |          5,630 |              1,536 |                       0 |
| Healthy without staged reads   | 512 |         136,448 |          4,608 |                     132,864 |                      2,048 |         16,384 |         11,262 |              3,072 |                       0 |
| Failing without staged reads   |  64 |           2,912 |            704 |                       2,272 |                        256 |          2,239 |          1,406 |                448 |                     128 |
| Failing without staged reads   | 128 |           9,920 |          1,408 |                       8,640 |                        512 |          4,479 |          2,814 |                896 |                     256 |
| Failing without staged reads   | 256 |          36,224 |          2,816 |                      33,664 |                      1,024 |          8,959 |          5,630 |              1,792 |                     512 |
| Failing without staged reads   | 512 |         137,984 |          5,632 |                     132,864 |                      2,048 |         17,919 |         11,262 |              3,584 |                   1,024 |
| Caught rollbacks (50% failing) |  64 |           2,688 |            704 |                       2,240 |                        192 |          2,558 |          1,566 |                512 |                      32 |
| Caught rollbacks (50% failing) | 128 |           9,472 |          1,408 |                       8,576 |                        384 |          5,118 |          3,134 |              1,024 |                      64 |
| Caught rollbacks (50% failing) | 256 |          35,328 |          2,816 |                      33,536 |                        768 |         10,238 |          6,270 |              2,048 |                     128 |
| Caught rollbacks (50% failing) | 512 |         136,192 |          5,632 |                     132,608 |                      1,536 |         20,478 |         12,542 |              4,096 |                     256 |

Note: earlier provenance-only remediation reduced the original provenance map
writes from `4,224 / 16,640 / 66,048 / 263,168` to linear counts; the undo
journal fix above eliminates the remaining cumulative `snapshotFrame()` and
`pushFrame()` copying across all savepoint structures.

### Validation nested savepoint deterministic work (sibling batches)

With `WtValidation` attached before the outer batch, `captureNestedRollback()`
previously copied `stagedDrafts`, `pendingDirtyPaths`, `pendingCandidatePaths`,
and `pendingValidation` on every nested frame (`draftMapWrites`: `2,144 / 8,384 /
33,152 / 131,840`). Replacing it with lazy first-write undo journals managed by
the internal `beginNestedTransaction()` handle keeps every counter linear at
4.00x to 4.05x on 4x input growth, with zero `arrayCopies`.

| Workload                  |                    N |                 `draftMapWrites` | `mapSet` | `mapOps` | `setOps` | `iterVisits` | `arrayCopies` |
| ------------------------- | -------------------: | -------------------------------: | -------: | -------: | -------: | -----------: | ------------: |
| Draft siblings (baseline) | 64 / 128 / 256 / 512 | 2,144 / 8,384 / 33,152 / 131,840 |      n/a |      n/a |      n/a |          n/a |           n/a |
| Draft siblings (after)    |                   64 |                              128 |      192 |      510 |        0 |          259 |             0 |
| Draft siblings (after)    |                  128 |                              256 |      384 |    1,022 |        0 |          515 |             0 |
| Draft siblings (after)    |                  256 |                              512 |      768 |    2,046 |        0 |        1,027 |             0 |
| Draft siblings (after)    |                  512 |                            1,024 |    1,536 |    4,094 |        0 |        2,051 |             0 |
| Lifecycle siblings        |                   64 |                                0 |    1,927 |    6,439 |    2,113 |        1,797 |             0 |
| Lifecycle siblings        |                  128 |                                0 |    3,849 |   12,907 |    4,225 |        3,589 |             0 |
| Lifecycle siblings        |                  256 |                                0 |    7,693 |   25,843 |    8,449 |        7,173 |             0 |
| Lifecycle siblings        |                  512 |                                0 |   15,381 |   51,715 |   16,897 |       14,341 |             0 |
| Mixed commit/rollback     |                   64 |                              189 |      337 |      842 |      107 |          258 |             0 |
| Mixed commit/rollback     |                  128 |                              384 |      682 |    1,703 |      215 |          515 |             0 |
| Mixed commit/rollback     |                  256 |                              765 |    1,361 |    3,402 |      427 |        1,026 |             0 |
| Mixed commit/rollback     |                  512 |                            1,536 |    2,730 |    6,823 |      855 |        2,051 |             0 |
| Depth-3 control           |                   64 |                               96 |      223 |      572 |      160 |          323 |             0 |
| Depth-3 control           |                  128 |                              192 |      447 |    1,148 |      320 |          643 |             0 |
| Depth-3 control           |                  256 |                              384 |      895 |    2,300 |      640 |        1,283 |             0 |
| Depth-3 control           |                  512 |                              768 |    1,791 |    4,604 |    1,280 |        2,563 |             0 |

### Pending-focus unrelated edit work (`lookupAdapterField`)

With a pending focus request on `items[0].price`, editing `unrelated` performs
zero full-schema clones, 1 field lookup, 1 row-key lookup, 2 `Object.hasOwn`
calls, and 3 `Map` operations inside `lookupAdapterField` at 256, 1,024, and
4,096 rows. Both React and Angular focus-controller tests assert constant
declaration, row-identity, and map work across all three scales.

### Production timing medians (final `0.3.0-alpha.2` candidate)

| Operation                                        |   Rows | Samples | Alpha.1 Median | Prior Alpha.2 Median | Final Alpha.2 Median |
| ------------------------------------------------ | -----: | ------: | -------------: | -------------------: | -------------------: |
| Edit all prices with a shared sum                |  4,000 |       7 |       4.892 ms |             4.794 ms |             4.519 ms |
| Append in one batch with a shared sum            | 16,000 |       7 |      96.474 ms |            98.675 ms |            94.836 ms |
| Import with a shared sum                         | 16,000 |       7 |     139.392 ms |           140.765 ms |           137.690 ms |
| Append Decimal rows with a calculated line total |  4,096 |       3 |      68.097 ms |            68.631 ms |            66.519 ms |
| Import nested rows                               |  4,096 |       3 |     188.343 ms |           186.563 ms |           178.649 ms |
| Read each staged parent subtotal                 |  4,096 |       3 |     187.447 ms |           178.400 ms |           167.168 ms |

JSON Schema production entry (final `0.3.0-alpha.2`, 1 warmup + 7 samples):
compile 4,096 source nodes median `18.88 ms` (`17.32 / 19.44`), check 4,096
unique strings median `6.52 ms` (`6.09 / 6.76`).

## `0.3.0-alpha.2` release measurements

These medians come from the local `0.3.0-alpha.2` build on Node `v24.22.1`
(`darwin 27.2.0 arm64`, Apple M3 Pro). Deterministic `causePaths` work tests
in [cause-paths-work.bench.spec.ts](../packages/core/benchmarks/cause-paths-work.bench.spec.ts)
record zero `getFailureCauses` reads and zero `WeakMap.prototype.set` calls on
healthy edits at 256, 1,024, and 4,096 fields, and bound reads under wide and
overlapping error storms to `CausePathLimit.MaxVisitedNodesPerStatus` (`512`).

| Operation                                        |   Rows | Samples | Alpha.1 Median | Alpha.2 Median |
| ------------------------------------------------ | -----: | ------: | -------------: | -------------: |
| Edit all prices with a shared sum                |  4,000 |       7 |       4.892 ms |       4.794 ms |
| Append in one batch with a shared sum            | 16,000 |       7 |      96.474 ms |      98.675 ms |
| Import with a shared sum                         | 16,000 |       7 |     139.392 ms |     140.765 ms |
| Append Decimal rows with a calculated line total |  4,096 |       3 |      68.097 ms |      68.631 ms |
| Import nested rows                               |  4,096 |       3 |     188.343 ms |     186.563 ms |
| Read each staged parent subtotal                 |  4,096 |       3 |     187.447 ms |     178.400 ms |

## `0.3.0-alpha.1` release measurements

These medians come from the December 18, 2026 `0.3.0-alpha.1` build on the
machine listed under [Environment](#environment). Sections 9 through 11 retain
the `0.2.0` RC1 vs RC2 comparison, including the
[cost of extra indexes on flat collections](#9-bulk-collection-operations)
and [nested collection results](#10-collection-formulas-removals-and-nested-imports).

| Operation                                        |   Rows | Samples |     Median |
| ------------------------------------------------ | -----: | ------: | ---------: |
| Edit all prices with a shared sum                |  4,000 |       7 |   4.892 ms |
| Append in one batch with a shared sum            | 16,000 |       7 |  96.474 ms |
| Import with a shared sum                         | 16,000 |       7 | 139.392 ms |
| Append Decimal rows with a calculated line total |  4,096 |       3 |  68.097 ms |
| Import nested rows                               |  4,096 |       3 | 188.343 ms |
| Read each staged parent subtotal                 |  4,096 |       3 | 187.447 ms |

### JSON Schema production entry (`0.3.0-alpha.1`)

One 256-unit warmup and 7 fresh samples per case. Compile includes Core
analysis; check reuses a compiled plan. Times and post-GC heap changes show
median / min / max.

| Operation                  |  Units |             Time (ms) |               Retained (KiB) | Peak RSS (KiB) |
| -------------------------- | -----: | --------------------: | ---------------------------: | -------------: |
| Compile source nodes       |    256 |    1.24 / 1.20 / 1.56 |          1.59 / -2.04 / 8.96 |         64,608 |
| Compile source nodes       |  1,024 |    4.92 / 4.42 / 5.72 |      -19.77 / -31.17 / 88.15 |         79,552 |
| Compile source nodes       |  4,096 | 20.06 / 18.75 / 22.44 |        8.79 / -38.25 / 95.38 |        132,464 |
| Compile nested collections |     64 |    1.61 / 1.55 / 1.81 |       10.12 / -66.31 / 34.54 |        132,464 |
| Compile nested collections |    256 |    5.44 / 5.18 / 5.61 |          9.98 / 4.04 / 17.19 |        132,464 |
| Compile nested collections |  1,024 | 20.48 / 19.32 / 23.31 |         36.95 / 3.91 / 92.28 |        144,720 |
| Compile expanded nodes     |  1,025 |    2.70 / 2.55 / 2.91 |        1.65 / -52.08 / 36.12 |        145,728 |
| Compile expanded nodes     |  4,097 |    9.13 / 7.85 / 9.99 |       12.24 / -37.29 / 81.50 |        146,208 |
| Compile expanded nodes     | 16,257 | 31.47 / 27.67 / 38.62 |       66.59 / -37.83 / 91.34 |        206,592 |
| Check unique strings       |    256 |    0.47 / 0.45 / 0.50 |        68.12 / 62.40 / 97.12 |        206,592 |
| Check unique strings       |  1,024 |    1.73 / 1.69 / 1.84 |     277.95 / 250.16 / 284.09 |        206,592 |
| Check unique strings       |  4,096 |    6.54 / 6.26 / 6.78 | 1,027.05 / 994.10 / 1,036.20 |        206,592 |

## Environment

- Command: `pnpm run benchmark:report`
- Node.js: `v24.22.1`
- OS: `darwin 27.2.0 (arm64)`
- CPU: `Apple M3 Pro` (12 logical cores)

## Methodology

- Each workload runs a warm-up before sampling. Setup and explicit garbage collection are outside the timed operations.
- `Samples (n)` counts timed operations. `p50` is the median, and `p95` and `p99` are the 95th and 99th percentiles. Compile times are individual measurements.
- `Setup Heap Delta` measures changes in V8 heap usage across schema compilation, collection materialization or history setup. It can include objects awaiting garbage collection.

Sections 1 through 8 show `0.3.0-beta.1`. Sections 9 and 10 retain the `0.2.0`
RC1 vs RC2 comparison on the same machine with identical scripts and production builds. To reproduce
the RC1 column, use another checkout at `575b442` with its locked dependencies.
Copy `packages/core/benchmarks/{bulk-collections,run-benchmarks}.mjs` from RC2
into that checkout, then run `pnpm run benchmark:report` there as well. The
scripts import the build in the adjacent `dist` directory. Each bulk workload
warms up once at 256 rows. Each timed sample uses a fresh engine and includes
the entire command batch or import, through commit. The harness checks results
after timing. The staged subtotal workload also checks each read inside the batch.

## Published Bundle Sizes

Measured from production builds (`pnpm run build`) using `node scripts/verify-release.mjs`.
The table uses Node `v24.22.1`, 1,024 bytes per kB and gzip level 9. Compression
varies with the runtime. On the same alpha.3 files, the local Node `v26.15.0`
build reported 89.84 kB gzipped for Core ESM and 31.11 kB for Angular runtime.
The Core root and adapter each load the
shared symbols file once per module format. Add that file once when estimating total size.

Beta.1 sums the Core and Angular runtime ESM chunks after compressing each
file separately. Shared symbols and schema transform files are excluded from
those totals. See [consumer bundle checks](#consumer-bundle-checks) for the
size of individual imports after tree shaking.

| Package Entrypoint                                     | Alpha.1 Min / Gz     | Prior Alpha.2 Min / Gz | Final Alpha.2 Min / Gz | Alpha.3 Min / Gz     | Beta.1 Raw / Gz      |
| ------------------------------------------------------ | -------------------- | ---------------------- | ---------------------- | -------------------- | -------------------- |
| `@welltaut/core` (ESM, `dist/index.mjs`)               | 311.26 kB / 84.69 kB | 320.42 kB / 86.63 kB   | 327.05 kB / 87.70 kB   | 336.46 kB / 89.94 kB | 339.67 kB / 94.54 kB |
| `@welltaut/core` (CJS, `dist/index.js`)                | 311.42 kB / 84.95 kB | 320.58 kB / 87.02 kB   | 327.21 kB / 88.13 kB   | 336.62 kB / 90.33 kB | 337.07 kB / 90.46 kB |
| `@welltaut/json-schema` (ESM, `dist/index.mjs`)        | 23.38 kB / 8.51 kB   | 23.38 kB / 8.51 kB     | 23.38 kB / 8.51 kB     | 23.38 kB / 8.51 kB   | 23.38 kB / 8.51 kB   |
| `@welltaut/json-schema` (CJS, `dist/index.js`)         | 24.08 kB / 8.58 kB   | 24.08 kB / 8.58 kB     | 24.08 kB / 8.58 kB     | 24.08 kB / 8.58 kB   | 24.08 kB / 8.58 kB   |
| `@welltaut/core/adapter` (ESM, `dist/adapter.mjs`)     | 0.71 kB / 0.37 kB    | 0.71 kB / 0.37 kB      | 0.78 kB / 0.39 kB      | 0.78 kB / 0.39 kB    | 0.78 kB / 0.39 kB    |
| `@welltaut/core/adapter` (CJS, `dist/adapter.js`)      | 0.75 kB / 0.35 kB    | 0.75 kB / 0.35 kB      | 0.82 kB / 0.37 kB      | 0.82 kB / 0.37 kB    | 0.82 kB / 0.37 kB    |
| Core shared symbols (ESM, `dist/adapter-internal.mjs`) | 0.50 kB / 0.21 kB    | 0.50 kB / 0.21 kB      | 0.50 kB / 0.21 kB      | 0.50 kB / 0.21 kB    | 0.50 kB / 0.21 kB    |
| Core shared symbols (CJS, `dist/adapter-internal.js`)  | 1.10 kB / 0.27 kB    | 1.10 kB / 0.27 kB      | 1.10 kB / 0.27 kB      | 1.10 kB / 0.27 kB    | 1.10 kB / 0.27 kB    |
| `@welltaut/angular/runtime` (ESM, `dist/runtime.mjs`)  | 154.57 kB / 28.03 kB | 160.31 kB / 30.64 kB   | 161.00 kB / 30.67 kB   | 162.76 kB / 31.17 kB | 165.45 kB / 32.94 kB |
| `@welltaut/react` (ESM, `dist/index.mjs`)              | 36.00 kB / 11.18 kB  | 41.48 kB / 12.66 kB    | 42.45 kB / 12.80 kB    | 42.65 kB / 12.91 kB  | 42.66 kB / 12.93 kB  |

From final alpha.2 to alpha.3, the gzipped ESM bundles grew by 2.24 kB for
Core, 0.50 kB for Angular runtime and 0.11 kB for React. JSON Schema, the
Core adapter and shared symbols stayed the same size.

From the prior to the final alpha.2 build, `@welltaut/core` grew by 1.07 kB gzipped
(ESM) for lazy first-write savepoint undo journals and the committed-only
`lookupField` host seam. `@welltaut/core/adapter` grew by 0.02 kB gzipped for
`lookupAdapterField`. `@welltaut/angular/runtime` grew by 0.03 kB gzipped and
`@welltaut/react` grew by 0.14 kB gzipped for `registerFieldMount`,
committed-only lookup adoption, cross-engine isolation, detached unavailability,
and per-engine-generation focus controllers. `@welltaut/json-schema` and Core
shared symbols were unchanged.

From `0.2.0` to alpha.1, `@welltaut/core` (ESM) grew from 65.00 kB to 84.69 kB
gzipped across row ordering, V2 snapshots, structured data, the Thompson NFA
matcher, indexed/staged validation, and unified adapter publication. `@welltaut/react`
(ESM) fell from 11.52 kB to 11.18 kB gzipped after moving snapshot tracking into Core.
The full-scan test oracle lives under `packages/core/tests` and is absent from the
production build.

## 1. Flat Dependency Graph (Single-Field Update vs Compile)

| Scale         | Samples (n) | Compile    | Single Edit p50 | Single Edit p95 | Single Edit p99 | Evaluated Nodes | Setup Heap Delta |
| ------------- | ----------- | ---------- | --------------- | --------------- | --------------- | --------------- | ---------------- |
| 1,000 fields  | 200         | 11.308 ms  | 9.00 us         | 0.016 ms        | 0.025 ms        | 1               | 4.24 MB          |
| 10,000 fields | 200         | 62.681 ms  | 9.54 us         | 0.013 ms        | 0.022 ms        | 1               | 11.83 MB         |
| 50,000 fields | 100         | 268.635 ms | 9.75 us         | 0.013 ms        | 0.014 ms        | 1               | 117.29 MB        |

## 2. Deep Dependency Chain

| Depth        | Samples (n) | Compile   | Cascade p50 | Cascade p95 | Cascade p99 | Evaluated Nodes | Setup Heap Delta |
| ------------ | ----------- | --------- | ----------- | ----------- | ----------- | --------------- | ---------------- |
| 100 levels   | 100         | 1.226 ms  | 0.129 ms    | 0.157 ms    | 0.186 ms    | 100             | 1.32 MB          |
| 1,000 levels | 100         | 8.765 ms  | 0.863 ms    | 1.394 ms    | 2.072 ms    | 1000            | 11.44 MB         |
| 5,000 levels | 50          | 42.842 ms | 5.559 ms    | 6.589 ms    | 7.508 ms    | 5000            | 55.21 MB         |

## 3. Collections (`SUM(items[*].lineTotal)`)

| Rows   | Operation         | Samples (n) | p50      | p95      | p99      | Evaluated Nodes | Setup Heap Delta |
| ------ | ----------------- | ----------- | -------- | -------- | -------- | --------------- | ---------------- |
| 100    | Single row edit   | 100         | 0.026 ms | 0.034 ms | 0.035 ms | 2               | 4.74 MB          |
| 100    | `appendItem`      | 100         | 0.064 ms | 0.090 ms | 0.093 ms | 2               | n/a              |
| 100    | `removeItemByKey` | 100         | 0.052 ms | 0.070 ms | 0.079 ms | 1               | n/a              |
| 1,000  | Single row edit   | 100         | 0.132 ms | 0.161 ms | 0.178 ms | 2               | 42.12 MB         |
| 1,000  | `appendItem`      | 100         | 0.180 ms | 0.208 ms | 0.243 ms | 2               | n/a              |
| 1,000  | `removeItemByKey` | 100         | 0.153 ms | 0.169 ms | 0.196 ms | 1               | n/a              |
| 10,000 | Single row edit   | 50          | 1.211 ms | 1.354 ms | 3.293 ms | 2               | 85.14 MB         |
| 10,000 | `appendItem`      | 50          | 1.489 ms | 1.611 ms | 3.050 ms | 2               | n/a              |
| 10,000 | `removeItemByKey` | 50          | 1.266 ms | 1.483 ms | 2.345 ms | 1               | n/a              |

## 4. Nested Collections with Aggregates and `$parent` Scope (20 Groups x 50 Items = 1,000 Rows)

| Operation                                    | Samples (n) | p50      | p95      | p99      | Evaluated Nodes | Setup Heap Delta |
| -------------------------------------------- | ----------- | -------- | -------- | -------- | --------------- | ---------------- |
| Leaf row edit                                | 100         | 0.144 ms | 0.173 ms | 0.179 ms | 2               | 21.43 MB         |
| Parent rate edit (50 child rows + aggregate) | 100         | 0.249 ms | 0.285 ms | 0.314 ms | 51              | n/a              |

## 5. Batch Updates vs Individual Dispatches

| Commands | Samples (n) | Individual p50 | Individual p95 | Individual p99 | Batch p50 | Batch p95 | Batch p99 |
| -------- | ----------- | -------------- | -------------- | -------------- | --------- | --------- | --------- |
| 10       | 100         | 0.037 ms       | 0.063 ms       | 0.088 ms       | 0.024 ms  | 0.033 ms  | 0.063 ms  |
| 100      | 100         | 0.241 ms       | 0.293 ms       | 0.556 ms       | 0.136 ms  | 0.166 ms  | 0.178 ms  |
| 1,000    | 50          | 2.179 ms       | 2.487 ms       | 2.847 ms       | 1.354 ms  | 1.748 ms  | 1.969 ms  |

## 6. `EngineHistory` Checkpoints (100-Field Engine)

| Checkpoints | Operation | Samples (n) | p50      | p95      | p99      | Setup Heap Delta |
| ----------- | --------- | ----------- | -------- | -------- | -------- | ---------------- |
| 100         | Record    | 100         | 3.75 us  | 5.37 us  | 0.013 ms | 0.83 MB          |
| 100         | Undo      | 100         | 0.133 ms | 0.188 ms | 0.269 ms | n/a              |
| 1,000       | Record    | 1000        | 3.08 us  | 5.04 us  | 0.013 ms | 7.86 MB          |
| 1,000       | Undo      | 100         | 0.210 ms | 0.258 ms | 0.333 ms | n/a              |

## 7. Decimal Collection Edits (10,000 rows)

| Checkpoint mode       | Samples (n) | p50      | p95      | p99      |
| --------------------- | ----------- | -------- | -------- | -------- |
| No history            | 50          | 2.469 ms | 3.027 ms | 4.879 ms |
| Automatic checkpoints | 50          | 2.523 ms | 3.675 ms | 4.905 ms |

## 8. Incremental Visibility and Transactional `preview()`

| Visibility Rules | Operation                | Samples (n) | p50     | p95      | p99      | Visibility Flips | Setup Heap Delta |
| ---------------- | ------------------------ | ----------- | ------- | -------- | -------- | ---------------- | ---------------- |
| 1,000            | Single toggle `dispatch` | 100         | 6.71 us | 8.75 us  | 0.013 ms | 1                | 17.27 MB         |
| 1,000            | Single toggle `preview`  | 100         | 7.42 us | 9.04 us  | 0.014 ms | 1                | n/a              |
| 10,000           | Single toggle `dispatch` | 100         | 7.13 us | 0.010 ms | 0.014 ms | 1                | 41.62 MB         |
| 10,000           | Single toggle `preview`  | 100         | 7.96 us | 9.67 us  | 0.012 ms | 1                | n/a              |

## 9. Bulk collection operations

Each sample starts with a fresh engine. `execute` sets every price from 1 to 2.
Append and import start with an empty collection and populate it with prices of 2.
The aggregate is `SUM(items[*].p)`. The harness checks the row count, final price
and aggregate after timing. Schema compilation and snapshot creation are excluded.

Both columns show seven-sample medians. Lower times are better.

| Operation           |   Rows | SUM |        RC1 |        RC2 |
| ------------------- | -----: | --- | ---------: | ---------: |
| execute             |  4,000 | No  |   3.126 ms |   3.226 ms |
| execute             |  4,000 | Yes |   4.282 ms |   5.152 ms |
| AppendItem in batch |  4,000 | Yes |  19.191 ms |  24.743 ms |
| AppendItem in batch | 16,000 | Yes |  82.133 ms |  99.144 ms |
| importState         |  4,000 | Yes |  40.464 ms |  42.609 ms |
| importState         | 16,000 | Yes | 159.068 ms | 169.842 ms |

The added indexes carry a cost for flat inputs. At 16,000 rows, append
took 20.7% longer and import took 6.8% longer. In the single-edit workload
at 10,000 rows, the Standard median moved from 1.726 to 1.791 ms and the
Decimal median without history moved from 3.181 to 3.829 ms. Each edit
still evaluates the sum over the column.

## 10. Collection formulas, removals and nested imports

Except for staged subtotals, rows compute `line = p * 2` for a shared sum. Nested
workloads use one child per parent. Replacement removes the highest row
and appends another in the same batch, once per original row.
The staged workload appends a parent and a Decimal child, then reads and
checks only that parent’s subtotal inside the batch. There is no shared sum.

The one-override workload starts with a single Decimal row and appends
Standard rows to the stated size. Reverse removal deletes all rows from
highest to lowest. Both columns show three-sample medians. Speedup is
RC1 time divided by RC2 time.

| Operation           |  Rows |          RC1 |        RC2 | Speedup |
| ------------------- | ----: | -----------: | ---------: | ------: |
| Standard append     | 1,024 |    14.093 ms |  15.024 ms |   0.94× |
| Standard append     | 4,096 |    57.039 ms |  58.592 ms |   0.97× |
| Decimal append      | 1,024 |    26.216 ms |  17.552 ms |   1.49× |
| Decimal append      | 4,096 |   182.824 ms |  68.075 ms |   2.69× |
| One override append | 1,024 |    21.981 ms |  13.973 ms |   1.57× |
| One override append | 4,096 |   168.838 ms |  53.901 ms |   3.13× |
| Reverse remove      | 1,024 |     9.785 ms |   9.731 ms |   1.01× |
| Reverse remove      | 4,096 |    50.089 ms |  39.775 ms |   1.26× |
| Replace highest     | 1,024 |    54.001 ms |  23.843 ms |   2.26× |
| Replace highest     | 4,096 |   592.768 ms |  91.667 ms |   6.47× |
| Nested import       | 1,024 |   142.361 ms |  46.711 ms |   3.05× |
| Nested import       | 4,096 |  3617.574 ms | 182.037 ms |  19.87× |
| Nested remove       | 1,024 |    37.408 ms |  18.883 ms |   1.98× |
| Nested remove       | 4,096 |   440.525 ms |  78.484 ms |   5.61× |
| Staged subtotal     | 1,024 |  2200.021 ms |  46.251 ms |  47.57× |
| Staged subtotal     | 4,096 | 44156.854 ms | 169.889 ms | 259.92× |

With four times the rows, RC2 medians increased by 3.67× to 4.16× across
these workloads. Elapsed times are observations. CI checks the amount of
work directly.

### Staged reads of independent subtotals

In one batch, append a parent and one child with a Decimal price of
`"0.1"`, then read that parent's `SUM(items[*].p)` with `explain()`.
Each subtotal reads a single price. There is no shared aggregate.

Before the fix, each local read discarded the precision snapshot. The next
append captured every earlier parent's wildcard again. The following counts
compare the original RC2 implementation with the fix. The counter adds
`evaluateEffectiveDecimalPath` and `resolveWildcardEffectiveDecimal` entries
across the entire workload, including commit. The deferred case omits the
read inside the loop.

| Parents | Deferred, both builds | Staged, before fix | Staged, after fix |
| ------: | --------------------: | -----------------: | ----------------: |
|     256 |                 1,024 |             98,944 |             2,045 |
|   1,024 |                 4,096 |          1,575,424 |             8,189 |

Quadrupling parents now increases staged precision work by 4.00×. The
scaling tests also cover pre-existing parents with partial wildcard
validation rules. In the uninstrumented benchmark, the 4,096-parent median
fell from 5,166.860 ms on the original RC2 build to 169.889 ms with the fix.
This comparison uses three timed samples after a 256-parent warm-up.
The RC1 column above includes the cost of the older graph and row indexes.
These were separate local runs with varying background load.

## 11. Collection implementation report

### Work and storage

Let `n` be rows, `f` schema fields, `c` collections, `d` nesting depth,
`e` indexed dependency edges and `u` distinct unresolved concrete paths
plus exact wildcard patterns. Let `r` count nodes and edges reachable from
the requested field through its inputs. Costs below exclude expression evaluation,
ordering and the dependencies that actually have to be visited.

| Operation                                                   | RC1                                         | RC2                                                                                                            | Additional storage in RC2                                                        |
| ----------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Find paths for precision checks                             | Up to O(e) per change                       | O(1) expected per edge update, O(u) for initial capture, O(r) per staged read                                  | O(e) distinct reader counts, O(u) pending paths and O(r) temporary visited paths |
| Resolve a common wildcard column                            | Up to O(n) per change                       | For bounded rule depth, one representative plus the divergent rows in reachable sibling columns. O(n) fallback | O(f d) column memberships, with a subset for exceptions                          |
| Remove highest and allocate next index                      | O(n) to find the next maximum after removal | At most 11 sparse bitmap levels per operation                                                                  | O(n) nonempty words for safe integer indices                                     |
| Locate nested or ad-hoc paths                               | Up to O(c + f) per parent                   | Visit only the indexed paths under that row, maintaining their ancestor links in O(d) per path                 | O(d) links per collection or extra field                                         |
| Group schema indices on import                              | Up to O(c f)                                | O(f d) for each of a fixed number of phases                                                                    | O(f d) temporary index memberships                                               |
| Declare one field per child in a single explicit collection | Up to O(n²) row visits                      | O(n) for fixed depth, row width and bounded reader counts                                                      | Temporary targets for the affected scopes                                        |

- Calculation and validation indexes count readers of the original spelling.
  Materializing a concrete path removes it from the pending set. Removing it
  makes it pending again if readers remain. A transaction records previous
  precision once, including removed paths as needed. A local read follows
  the input graph through clean intermediates and concrete wildcard members.
  It compares and updates just the relevant entries, recording any newly
  observed dependencies. A full read or commit checks the accumulated
  snapshot, including validation-only dependencies. Nested rollback restores
  the parent's baseline.
- Concrete column membership includes fixed ancestor prefixes. A row can
  represent peers only when its rule, precision and bindings agree with the
  column template and its transitive local inputs are equivalent. A sparse
  binding to a Decimal root therefore remains visible even if the template
  declares a Standard sibling. Calculation and validation reverse lookups
  group partial patterns by the positions of their concrete indices.
- Each occupied bit identifies a row or a nonempty word below it. Allocation
  still uses one past the highest live index. Descendant and extra-field
  indexes remove empty buckets. Full restoration reconstructs derived indexes
  from the restored schema, bindings and row keys. No index is serialized.
- Repeated deletion and insertion of the same key also slowed V8 hash
  lookups, even with linear iteration counts. Tables with frequent index
  reuse keep native insertion order for initial entries and use reusable
  lookup slots for later insertions. The suffix compacts when half its
  entries are dead, giving amortized constant updates and O(live entries)
  space. During a batch that reuses indices, a temporary schema view holds
  new declarations until the outer frame finishes.
- In a separate memory check, 4,096 Standard rows with the section 10 formula
  retained about 10.19 MiB on RC1 and 10.38 MiB on RC2. These are median
  changes in `process.memoryUsage().heapUsed` over five fresh engines after
  one warm-up, with two explicit GCs before engine creation and after batch
  commit, keeping the engine alive. Heap measurements vary with V8.

### Verification and limits

The [collection work tests](../packages/core/benchmarks/collection-work.bench.spec.ts)
instrument Map and Set iterator advances, row table operations, keys returned
by object enumeration and precision resolution calls. Each counter must stay
within 5× when increasing from 256 to 1,024 rows, including setup, compilation,
staged reads, validation, commits and teardown. These tests complement the
[relative binding tests](../packages/core/benchmarks/collection-scaling.bench.spec.ts).
They cover Standard, Decimal, mixed and single-override inputs, edits, imports,
replacements, reverse removals, partial wildcard validations and rebinding.

The [differential tests](../packages/core/tests/differential-oracle.fast-check.spec.ts)
run 100 seeded sequences of 25-40 operations against fresh engines with a
[test-only precision resolver](../packages/core/tests/reference-precision.ts).
Checks include values, errors, effective precision, visibility, validation and
row identities after successful and failed commands, nested rollback, both
preview forms, import, undo and redo. The
[precision regressions](../packages/core/tests/indexed-precision.spec.ts)
include another 50 generated sparse schemas and the exact `"0.1"` root
rebinding case.

Many divergent bindings, incomplete resolution and patterns with fixed
indices after a wildcard can require full column resolution. The pending
set can itself be large. Each separate transaction that needs precision
capture still samples that set. Reading a field with a large input graph
visits that graph, and rereading a changed aggregate requires reevaluation.
Sorting sparse rows and collection paths, rebuilding a schema, making a
full rollback backup and visiting a large dependency fan-out also retain
their own costs.
