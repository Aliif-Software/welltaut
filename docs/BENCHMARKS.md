# WellTaut Core Benchmarks

Measured results generated locally by running the reproducible benchmark suite. A Linux CI runner
baseline is published on release tags and weekly schedules by `.github/workflows/benchmarks.yml`.

## Environment

- Command: `pnpm run benchmark:report`
- Node.js: `v24.22.1`
- OS: `darwin 27.2.0 (arm64)`
- CPU: `Apple M3 Pro` (12 logical cores)

## Methodology

- Every suite runs an explicit untimed warm-up phase before recording samples so JIT compilation does not skew percentiles.
- `Samples (n)` records the sample count used to compute `p50`, `p95`, and `p99` for each row.
- `Setup Heap Delta` measures retained V8 heap delta (with `globalThis.gc()` via `node --expose-gc`) across schema compilation, initial collection materialization, or history stack population rather than isolated per-dispatch allocations.

## Published Bundle Sizes

Measured from production builds (`pnpm run build`) using `node scripts/verify-release.mjs`.
Sizes use 1,024 bytes per kB and gzip level 9. The Core root and adapter each load the
shared symbols file once per module format. Add that file once when estimating total size.

| Package Entrypoint | Minified | Gzipped |
| --- | --- | --- |
| `@welltaut/core` (ESM, `dist/index.mjs`) | 233.89 kB | 60.06 kB |
| `@welltaut/core` (CJS, `dist/index.js`) | 234.06 kB | 60.34 kB |
| `@welltaut/core/adapter` (ESM, `dist/adapter.mjs`) | 0.56 kB | 0.32 kB |
| `@welltaut/core/adapter` (CJS, `dist/adapter.js`) | 0.60 kB | 0.31 kB |
| Core shared symbols (ESM, `dist/adapter-internal.mjs`) | 0.45 kB | 0.20 kB |
| Core shared symbols (CJS, `dist/adapter-internal.js`) | 0.99 kB | 0.26 kB |
| `@welltaut/angular/runtime` (ESM, `dist/runtime.mjs`) | 149.24 kB | 26.78 kB |
| `@welltaut/react` (ESM, `dist/index.mjs`) | 36.43 kB | 11.25 kB |

## 1. Flat Dependency Graph (Single-Field Update vs Compile)

| Scale | Samples (n) | Compile | Single Edit p50 | Single Edit p95 | Single Edit p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 fields | 200 | 14.153 ms | 0.013 ms | 0.020 ms | 0.037 ms | 1 | 3.73 MB |
| 10,000 fields | 200 | 82.342 ms | 0.013 ms | 0.018 ms | 0.022 ms | 1 | 12.44 MB |
| 50,000 fields | 100 | 366.914 ms | 0.014 ms | 0.027 ms | 0.088 ms | 1 | 64.97 MB |

## 2. Deep Dependency Chain

| Depth | Samples (n) | Compile | Cascade p50 | Cascade p95 | Cascade p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100 levels | 100 | 3.286 ms | 0.217 ms | 0.479 ms | 0.761 ms | 100 | 1.06 MB |
| 1,000 levels | 100 | 11.461 ms | 1.483 ms | 5.805 ms | 11.895 ms | 1000 | 11.36 MB |
| 5,000 levels | 50 | 60.088 ms | 8.233 ms | 11.450 ms | 12.688 ms | 5000 | 55.86 MB |

## 3. Collections (`SUM(items[*].lineTotal)`)

| Rows | Operation | Samples (n) | p50 | p95 | p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | Single row edit | 100 | 0.047 ms | 0.061 ms | 0.065 ms | 2 | 11.04 MB |
| 100 | `appendItem` | 100 | 0.094 ms | 0.118 ms | 0.147 ms | 2 | n/a |
| 100 | `removeItemByKey` | 100 | 0.073 ms | 0.091 ms | 0.109 ms | 1 | n/a |
| 1,000 | Single row edit | 100 | 0.204 ms | 0.276 ms | 0.384 ms | 2 | 9.82 MB |
| 1,000 | `appendItem` | 100 | 0.264 ms | 0.411 ms | 0.474 ms | 2 | n/a |
| 1,000 | `removeItemByKey` | 100 | 0.267 ms | 0.422 ms | 0.614 ms | 1 | n/a |
| 10,000 | Single row edit | 50 | 2.697 ms | 3.077 ms | 3.277 ms | 2 | 82.06 MB |
| 10,000 | `appendItem` | 50 | 3.127 ms | 3.670 ms | 4.574 ms | 2 | n/a |
| 10,000 | `removeItemByKey` | 50 | 3.111 ms | 4.448 ms | 5.728 ms | 1 | n/a |

## 4. Nested Collections with Aggregates and `$parent` Scope (20 Groups x 50 Items = 1,000 Rows)

| Operation | Samples (n) | p50 | p95 | p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- |
| Leaf row edit | 100 | 0.234 ms | 0.247 ms | 0.249 ms | 2 | 17.12 MB |
| Parent rate edit (50 child rows + aggregate) | 100 | 0.448 ms | 0.569 ms | 0.661 ms | 51 | n/a |

## 5. Batch Updates vs Individual Dispatches

| Commands | Samples (n) | Individual p50 | Individual p95 | Individual p99 | Batch p50 | Batch p95 | Batch p99 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 10 | 100 | 0.037 ms | 0.062 ms | 0.091 ms | 0.025 ms | 0.042 ms | 0.049 ms |
| 100 | 100 | 0.326 ms | 0.373 ms | 0.514 ms | 0.197 ms | 0.251 ms | 0.262 ms |
| 1,000 | 50 | 3.501 ms | 4.318 ms | 4.471 ms | 2.555 ms | 3.308 ms | 4.103 ms |

## 6. `EngineHistory` Checkpoints (100-Field Engine)

| Checkpoints | Operation | Samples (n) | p50 | p95 | p99 | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- |
| 100 | Record | 100 | 5.50 us | 0.010 ms | 0.026 ms | 1.03 MB |
| 100 | Undo | 100 | 0.153 ms | 0.202 ms | 0.273 ms | n/a |
| 1,000 | Record | 1000 | 3.46 us | 5.71 us | 0.013 ms | 9.80 MB |
| 1,000 | Undo | 100 | 0.274 ms | 0.318 ms | 0.444 ms | n/a |

## 7. Decimal Collection Edits (10,000 rows)

| Checkpoint mode | Samples (n) | p50 | p95 | p99 |
| --- | --- | --- | --- | --- |
| No history | 50 | 5.070 ms | 6.810 ms | 8.480 ms |
| Automatic checkpoints | 50 | 5.133 ms | 9.033 ms | 14.332 ms |

In a separate run of just this scenario on the same machine, automatic history recorded a p95 of
47.945 ms with full checkpoints and 10.405 ms with value deltas. Undo still restores the target
through `importState()`.

## 8. Incremental Visibility and Transactional `preview()`

| Visibility Rules | Operation | Samples (n) | p50 | p95 | p99 | Visibility Flips | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 | Single toggle `dispatch` | 100 | 8.92 us | 0.016 ms | 0.019 ms | 1 | 15.84 MB |
| 1,000 | Single toggle `preview` | 100 | 0.010 ms | 0.011 ms | 0.012 ms | 1 | n/a |
| 10,000 | Single toggle `dispatch` | 100 | 8.33 us | 0.019 ms | 0.067 ms | 1 | 27.29 MB |
| 10,000 | Single toggle `preview` | 100 | 0.012 ms | 0.019 ms | 0.042 ms | 1 | n/a |

## Notes

- Flat graph single-field updates measured 13 microseconds p50 at 1,000 and 10,000 fields and 14 microseconds at 50,000 fields. Each edit evaluated one node.
- At 10,000 visibility rules a single toggle measured 8.33 microseconds p50 for dispatch and 12 microseconds for preview. Each operation flipped one field.
- Collection updates recompute only the edited row and its wildcard aggregate (`SUM(items[*].lineTotal)`), so time scales with aggregate row count while structural append and remove avoid cloning unrelated schema entries.
- Re-run `pnpm run benchmark:report` locally to reproduce on your hardware.
