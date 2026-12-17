# WellTaut Core Benchmarks

These local results cover `0.2.0-rc.1` on 2026-12-17. For the
[bulk collection comparison](#9-bulk-collection-operations), increasing the
row count from 4,000 to 16,000 took 4.75 times as long for batched appends
and 3.73 times as long for state imports. Both met the target of at most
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
| `@welltaut/core` (ESM, `dist/index.mjs`) | 245.89 kB | 63.44 kB |
| `@welltaut/core` (CJS, `dist/index.js`) | 246.05 kB | 63.67 kB |
| `@welltaut/core/adapter` (ESM, `dist/adapter.mjs`) | 0.56 kB | 0.32 kB |
| `@welltaut/core/adapter` (CJS, `dist/adapter.js`) | 0.60 kB | 0.31 kB |
| Core shared symbols (ESM, `dist/adapter-internal.mjs`) | 0.45 kB | 0.20 kB |
| Core shared symbols (CJS, `dist/adapter-internal.js`) | 0.99 kB | 0.26 kB |
| `@welltaut/angular/runtime` (ESM, `dist/runtime.mjs`) | 152.61 kB | 27.27 kB |
| `@welltaut/react` (ESM, `dist/index.mjs`) | 37.78 kB | 11.52 kB |

## 1. Flat Dependency Graph (Single-Field Update vs Compile)

| Scale | Samples (n) | Compile | Single Edit p50 | Single Edit p95 | Single Edit p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 fields | 200 | 10.972 ms | 8.00 us | 0.013 ms | 0.021 ms | 1 | 3.34 MB |
| 10,000 fields | 200 | 58.361 ms | 9.54 us | 0.014 ms | 0.036 ms | 1 | 14.47 MB |
| 50,000 fields | 100 | 228.727 ms | 8.79 us | 0.012 ms | 0.025 ms | 1 | 54.42 MB |

## 2. Deep Dependency Chain

| Depth | Samples (n) | Compile | Cascade p50 | Cascade p95 | Cascade p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100 levels | 100 | 1.280 ms | 0.114 ms | 0.144 ms | 0.150 ms | 100 | 1.26 MB |
| 1,000 levels | 100 | 7.544 ms | 0.765 ms | 1.238 ms | 1.472 ms | 1000 | 10.92 MB |
| 5,000 levels | 50 | 36.613 ms | 5.819 ms | 6.863 ms | 7.448 ms | 5000 | 51.13 MB |

## 3. Collections (`SUM(items[*].lineTotal)`)

| Rows | Operation | Samples (n) | p50 | p95 | p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | Single row edit | 100 | 0.030 ms | 0.039 ms | 0.040 ms | 2 | 5.96 MB |
| 100 | `appendItem` | 100 | 0.060 ms | 0.081 ms | 0.127 ms | 2 | n/a |
| 100 | `removeItemByKey` | 100 | 0.047 ms | 0.068 ms | 0.083 ms | 1 | n/a |
| 1,000 | Single row edit | 100 | 0.158 ms | 0.217 ms | 0.338 ms | 2 | 45.09 MB |
| 1,000 | `appendItem` | 100 | 0.165 ms | 0.209 ms | 0.302 ms | 2 | n/a |
| 1,000 | `removeItemByKey` | 100 | 0.173 ms | 0.227 ms | 0.269 ms | 1 | n/a |
| 10,000 | Single row edit | 50 | 1.803 ms | 2.269 ms | 3.014 ms | 2 | 60.85 MB |
| 10,000 | `appendItem` | 50 | 1.894 ms | 4.103 ms | 7.028 ms | 2 | n/a |
| 10,000 | `removeItemByKey` | 50 | 1.925 ms | 3.080 ms | 6.864 ms | 1 | n/a |

The table shows the first run. Across that run and two repeats, the median
for a single edit at 10,000 rows ranged from 1.707 to 1.803 ms. The p95
varied more, from 1.982 to 5.214 ms for edits, 2.000 to 4.103 ms for appends
and 2.157 to 3.080 ms for removals. Each run had 50 samples per operation.

## 4. Nested Collections with Aggregates and `$parent` Scope (20 Groups x 50 Items = 1,000 Rows)

| Operation | Samples (n) | p50 | p95 | p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- |
| Leaf row edit | 100 | 0.176 ms | 0.222 ms | 0.231 ms | 2 | 6.36 MB |
| Parent rate edit (50 child rows + aggregate) | 100 | 0.246 ms | 0.308 ms | 0.422 ms | 51 | n/a |

## 5. Batch Updates vs Individual Dispatches

| Commands | Samples (n) | Individual p50 | Individual p95 | Individual p99 | Batch p50 | Batch p95 | Batch p99 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 10 | 100 | 0.031 ms | 0.059 ms | 0.083 ms | 0.021 ms | 0.031 ms | 0.038 ms |
| 100 | 100 | 0.230 ms | 0.275 ms | 0.465 ms | 0.131 ms | 0.171 ms | 0.194 ms |
| 1,000 | 50 | 2.263 ms | 2.466 ms | 2.774 ms | 1.403 ms | 1.710 ms | 1.807 ms |

## 6. `EngineHistory` Checkpoints (100-Field Engine)

| Checkpoints | Operation | Samples (n) | p50 | p95 | p99 | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- |
| 100 | Record | 100 | 4.21 us | 7.08 us | 0.025 ms | 1.09 MB |
| 100 | Undo | 100 | 0.104 ms | 0.137 ms | 0.196 ms | n/a |
| 1,000 | Record | 1000 | 2.58 us | 4.46 us | 9.79 us | 8.93 MB |
| 1,000 | Undo | 100 | 0.201 ms | 0.256 ms | 0.312 ms | n/a |

## 7. Decimal Collection Edits (10,000 rows)

| Checkpoint mode | Samples (n) | p50 | p95 | p99 |
| --- | --- | --- | --- | --- |
| No history | 50 | 3.336 ms | 4.052 ms | 4.327 ms |
| Automatic checkpoints | 50 | 3.904 ms | 5.216 ms | 7.372 ms |

The checkpoints use value deltas for these edits. Undo still restores the target
through `importState()`.

## 8. Incremental Visibility and Transactional `preview()`

| Visibility Rules | Operation | Samples (n) | p50 | p95 | p99 | Visibility Flips | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 | Single toggle `dispatch` | 100 | 6.58 us | 0.011 ms | 0.014 ms | 1 | 15.69 MB |
| 1,000 | Single toggle `preview` | 100 | 7.71 us | 0.011 ms | 0.014 ms | 1 | n/a |
| 10,000 | Single toggle `dispatch` | 100 | 6.17 us | 8.63 us | 0.012 ms | 1 | 24.16 MB |
| 10,000 | Single toggle `preview` | 100 | 8.17 us | 0.010 ms | 0.014 ms | 1 | n/a |

## 9. Bulk collection operations

Each sample starts with a fresh engine. `execute` sets every price from 1 to 2.
Append and import start with an empty collection and populate it with prices of 2.
The aggregate is `SUM(items[*].p)`. The harness checks the row count, final price
and aggregate after timing. Schema compilation and snapshot creation are excluded.

Both columns report the median of seven samples after a 256-row warm-up.
The [beta.4 baseline](https://github.com/Aliif-Software/welltaut/blob/v0.2.0-beta.4/docs/BENCHMARKS.md)
was recorded on 2026-12-16 with the same hardware, Node version, benchmark
harness and default precision. The measurements come from separate runs.

| Operation | Rows | SUM | Beta.4 median | RC.1 median |
| --- | ---: | --- | ---: | ---: |
| execute | 4,000 | No | 10.125 ms | 3.187 ms |
| execute | 4,000 | Yes | 12.782 ms | 4.438 ms |
| AppendItem in batch | 4,000 | Yes | 34.480 ms | 19.110 ms |
| AppendItem in batch | 16,000 | Yes | 157.200 ms | 90.717 ms |
| importState | 4,000 | Yes | 71.694 ms | 42.688 ms |
| importState | 16,000 | Yes | 276.590 ms | 159.132 ms |

With no intermediate reads, `execute()` evaluated the sum once for all 4,000
writes. Reading the sum after every write still scans the collection each time.
The [trace tests](../packages/core/tests/transaction-evaluation.spec.ts) check
evaluation counts and staged reads.

The [scaling tests](../packages/core/benchmarks/collection-scaling.bench.spec.ts)
count map and set iterator steps at 256 and 1,024 rows. They include batches
where each append changes a different relative reference in one order or
across many orders, including orders that share a total. CI limits the work
to five times as many steps at four times the rows. The elapsed times above
come from the [bulk benchmark](../packages/core/benchmarks/bulk-collections.mjs).
