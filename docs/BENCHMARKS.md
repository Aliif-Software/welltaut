# WellTaut Core Benchmarks

These local results cover `0.2.0-beta.4` on 2026-12-16. For the
[bulk collection comparison](#9-bulk-collection-operations), increasing the
row count from 4,000 to 16,000 took 4.56 times as long for batched appends
and 3.86 times as long for state imports. Both met the target of at most
five times the elapsed time for four times the rows.

Run `pnpm run benchmark:report` to measure the current checkout. The
[Linux benchmark workflow](../.github/workflows/benchmarks.yml) also records
measurements on release tags and weekly runs. Hardware, runtime and system load
affect timings.

## Environment

- Command: `pnpm run benchmark:report`
- Node.js: `v24.22.1`
- OS: `darwin 27.2.0 (arm64)`
- CPU: `Apple M3 Pro` (12 logical cores)

## Methodology

- Each workload runs a warm-up before sampling. Setup and explicit garbage collection are outside the timed operations.
- `Samples (n)` counts timed operations. `p50` is the median, and `p95` and `p99` are the 95th and 99th percentiles. Compile times are individual measurements.
- `Setup Heap Delta` measures changes in V8 heap usage across schema compilation, collection materialization or history setup. It can include objects awaiting garbage collection.

## Published Bundle Sizes

Measured from production builds (`pnpm run build`) using `node scripts/verify-release.mjs`.
Sizes use 1,024 bytes per kB and gzip level 9. The Core root and adapter each load the
shared symbols file once per module format. Add that file once when estimating total size.

| Package Entrypoint | Minified | Gzipped |
| --- | --- | --- |
| `@welltaut/core` (ESM, `dist/index.mjs`) | 240.89 kB | 62.08 kB |
| `@welltaut/core` (CJS, `dist/index.js`) | 241.05 kB | 62.30 kB |
| `@welltaut/core/adapter` (ESM, `dist/adapter.mjs`) | 0.56 kB | 0.32 kB |
| `@welltaut/core/adapter` (CJS, `dist/adapter.js`) | 0.60 kB | 0.31 kB |
| Core shared symbols (ESM, `dist/adapter-internal.mjs`) | 0.45 kB | 0.20 kB |
| Core shared symbols (CJS, `dist/adapter-internal.js`) | 0.99 kB | 0.26 kB |
| `@welltaut/angular/runtime` (ESM, `dist/runtime.mjs`) | 152.51 kB | 27.24 kB |
| `@welltaut/react` (ESM, `dist/index.mjs`) | 37.78 kB | 11.52 kB |

## 1. Flat Dependency Graph (Single-Field Update vs Compile)

| Scale | Samples (n) | Compile | Single Edit p50 | Single Edit p95 | Single Edit p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 fields | 200 | 14.665 ms | 0.012 ms | 0.019 ms | 0.028 ms | 1 | 3.71 MB |
| 10,000 fields | 200 | 77.872 ms | 0.012 ms | 0.014 ms | 0.019 ms | 1 | 12.66 MB |
| 50,000 fields | 100 | 306.701 ms | 0.011 ms | 0.017 ms | 0.028 ms | 1 | 64.13 MB |

## 2. Deep Dependency Chain

| Depth | Samples (n) | Compile | Cascade p50 | Cascade p95 | Cascade p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100 levels | 100 | 1.425 ms | 0.204 ms | 0.235 ms | 0.250 ms | 100 | 1.08 MB |
| 1,000 levels | 100 | 9.112 ms | 1.256 ms | 2.623 ms | 2.755 ms | 1000 | 11.33 MB |
| 5,000 levels | 50 | 46.256 ms | 9.250 ms | 10.415 ms | 10.912 ms | 5000 | 54.63 MB |

## 3. Collections (`SUM(items[*].lineTotal)`)

| Rows | Operation | Samples (n) | p50 | p95 | p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | Single row edit | 100 | 0.053 ms | 0.059 ms | 0.064 ms | 2 | 7.61 MB |
| 100 | `appendItem` | 100 | 0.092 ms | 0.122 ms | 0.170 ms | 2 | n/a |
| 100 | `removeItemByKey` | 100 | 0.066 ms | 0.085 ms | 0.109 ms | 1 | n/a |
| 1,000 | Single row edit | 100 | 0.230 ms | 0.261 ms | 0.298 ms | 2 | 57.33 MB |
| 1,000 | `appendItem` | 100 | 0.238 ms | 0.274 ms | 0.354 ms | 2 | n/a |
| 1,000 | `removeItemByKey` | 100 | 0.233 ms | 0.289 ms | 0.408 ms | 1 | n/a |
| 10,000 | Single row edit | 50 | 2.417 ms | 2.598 ms | 3.711 ms | 2 | 105.26 MB |
| 10,000 | `appendItem` | 50 | 2.448 ms | 2.811 ms | 3.750 ms | 2 | n/a |
| 10,000 | `removeItemByKey` | 50 | 2.418 ms | 2.901 ms | 3.366 ms | 1 | n/a |

## 4. Nested Collections with Aggregates and `$parent` Scope (20 Groups x 50 Items = 1,000 Rows)

| Operation | Samples (n) | p50 | p95 | p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- |
| Leaf row edit | 100 | 0.288 ms | 0.357 ms | 0.368 ms | 2 | 23.08 MB |
| Parent rate edit (50 child rows + aggregate) | 100 | 0.532 ms | 0.612 ms | 0.760 ms | 51 | n/a |

## 5. Batch Updates vs Individual Dispatches

| Commands | Samples (n) | Individual p50 | Individual p95 | Individual p99 | Batch p50 | Batch p95 | Batch p99 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 10 | 100 | 0.042 ms | 0.076 ms | 0.107 ms | 0.029 ms | 0.040 ms | 0.048 ms |
| 100 | 100 | 0.332 ms | 0.380 ms | 0.501 ms | 0.199 ms | 0.266 ms | 0.413 ms |
| 1,000 | 50 | 3.339 ms | 4.655 ms | 6.765 ms | 2.405 ms | 5.484 ms | 7.950 ms |

## 6. `EngineHistory` Checkpoints (100-Field Engine)

| Checkpoints | Operation | Samples (n) | p50 | p95 | p99 | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- |
| 100 | Record | 100 | 5.67 us | 9.75 us | 0.032 ms | 0.99 MB |
| 100 | Undo | 100 | 0.141 ms | 0.187 ms | 0.267 ms | n/a |
| 1,000 | Record | 1000 | 3.54 us | 5.83 us | 0.011 ms | 9.33 MB |
| 1,000 | Undo | 100 | 0.265 ms | 0.290 ms | 0.305 ms | n/a |

## 7. Decimal Collection Edits (10,000 rows)

| Checkpoint mode | Samples (n) | p50 | p95 | p99 |
| --- | --- | --- | --- | --- |
| No history | 50 | 4.502 ms | 6.721 ms | 8.713 ms |
| Automatic checkpoints | 50 | 5.092 ms | 6.831 ms | 9.036 ms |

The checkpoints use value deltas for these edits. Undo still restores the target
through `importState()`.

## 8. Incremental Visibility and Transactional `preview()`

| Visibility Rules | Operation | Samples (n) | p50 | p95 | p99 | Visibility Flips | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 | Single toggle `dispatch` | 100 | 8.83 us | 0.018 ms | 0.049 ms | 1 | 15.91 MB |
| 1,000 | Single toggle `preview` | 100 | 0.011 ms | 0.015 ms | 0.029 ms | 1 | n/a |
| 10,000 | Single toggle `dispatch` | 100 | 8.50 us | 0.014 ms | 0.016 ms | 1 | 28.14 MB |
| 10,000 | Single toggle `preview` | 100 | 0.011 ms | 0.016 ms | 0.027 ms | 1 | n/a |

## 9. Bulk collection operations

Each sample starts with a fresh engine. `execute` sets every price from 1 to 2.
Append and import start with an empty collection and populate it with prices of 2.
The aggregate is `SUM(items[*].p)`. The harness checks the row count, final price
and aggregate after timing. Schema compilation and snapshot creation are excluded.

The same harness ran against a build of [beta.3](./changelog/0.2.0-beta.3.md)
from `9cf053e` and the beta.4 release build. Both used the default precision and
a 256-row warm-up for each operation. The beta.3 column contains one timed
sample per case. Use it as an approximate baseline. The beta.4 column reports
the median of seven samples per case.

| Operation | Rows | SUM | Beta.3 (one sample) | Beta.4 (median) |
| --- | ---: | --- | ---: | ---: |
| execute | 4,000 | No | 13.280 ms | 10.125 ms |
| execute | 4,000 | Yes | 3,439.857 ms | 12.782 ms |
| AppendItem in batch | 4,000 | Yes | 2,052.256 ms | 34.480 ms |
| AppendItem in batch | 16,000 | Yes | 35,801.918 ms | 157.200 ms |
| importState | 4,000 | Yes | 3,171.666 ms | 71.694 ms |
| importState | 16,000 | Yes | 69,087.264 ms | 276.590 ms |

With no intermediate reads, `execute()` evaluated the sum once for all 4,000
writes. Reading the sum after every write still scans the collection each time.
The [trace tests](../packages/core/tests/transaction-evaluation.spec.ts) check
evaluation counts and staged reads.

The [scaling tests](../packages/core/benchmarks/collection-scaling.bench.spec.ts)
count map iterator steps at 256 and 1,024 rows. This detects repeated row scans
without relying on wall-clock timing in CI. The elapsed times above come from
the [bulk benchmark](../packages/core/benchmarks/bulk-collections.mjs).
