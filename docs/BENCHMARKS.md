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
| `@welltaut/core` (ESM, `dist/index.mjs`) | 234.84 kB | 60.37 kB |
| `@welltaut/core` (CJS, `dist/index.js`) | 235.01 kB | 60.68 kB |
| `@welltaut/core/adapter` (ESM, `dist/adapter.mjs`) | 0.56 kB | 0.32 kB |
| `@welltaut/core/adapter` (CJS, `dist/adapter.js`) | 0.60 kB | 0.31 kB |
| Core shared symbols (ESM, `dist/adapter-internal.mjs`) | 0.45 kB | 0.20 kB |
| Core shared symbols (CJS, `dist/adapter-internal.js`) | 0.99 kB | 0.26 kB |
| `@welltaut/angular/runtime` (ESM, `dist/runtime.mjs`) | 149.42 kB | 26.88 kB |
| `@welltaut/react` (ESM, `dist/index.mjs`) | 36.43 kB | 11.25 kB |

## 1. Flat Dependency Graph (Single-Field Update vs Compile)

| Scale | Samples (n) | Compile | Single Edit p50 | Single Edit p95 | Single Edit p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 fields | 200 | 13.746 ms | 0.013 ms | 0.019 ms | 0.029 ms | 1 | 3.70 MB |
| 10,000 fields | 200 | 78.962 ms | 0.012 ms | 0.016 ms | 0.022 ms | 1 | 12.60 MB |
| 50,000 fields | 100 | 349.573 ms | 0.014 ms | 0.034 ms | 0.072 ms | 1 | 64.83 MB |

## 2. Deep Dependency Chain

| Depth | Samples (n) | Compile | Cascade p50 | Cascade p95 | Cascade p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100 levels | 100 | 1.745 ms | 0.210 ms | 0.375 ms | 0.404 ms | 100 | 1.22 MB |
| 1,000 levels | 100 | 10.610 ms | 1.048 ms | 2.229 ms | 2.365 ms | 1000 | 11.36 MB |
| 5,000 levels | 50 | 51.575 ms | 6.251 ms | 9.458 ms | 13.936 ms | 5000 | 55.82 MB |

## 3. Collections (`SUM(items[*].lineTotal)`)

| Rows | Operation | Samples (n) | p50 | p95 | p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | Single row edit | 100 | 0.049 ms | 0.068 ms | 0.107 ms | 2 | 11.04 MB |
| 100 | `appendItem` | 100 | 0.098 ms | 0.121 ms | 0.142 ms | 2 | n/a |
| 100 | `removeItemByKey` | 100 | 0.076 ms | 0.095 ms | 0.098 ms | 1 | n/a |
| 1,000 | Single row edit | 100 | 0.201 ms | 0.213 ms | 0.222 ms | 2 | 10.07 MB |
| 1,000 | `appendItem` | 100 | 0.249 ms | 0.306 ms | 0.385 ms | 2 | n/a |
| 1,000 | `removeItemByKey` | 100 | 0.251 ms | 0.371 ms | 0.560 ms | 1 | n/a |
| 10,000 | Single row edit | 50 | 2.594 ms | 2.903 ms | 3.016 ms | 2 | 82.06 MB |
| 10,000 | `appendItem` | 50 | 2.878 ms | 3.076 ms | 3.837 ms | 2 | n/a |
| 10,000 | `removeItemByKey` | 50 | 2.984 ms | 3.262 ms | 4.348 ms | 1 | n/a |

## 4. Nested Collections with Aggregates and `$parent` Scope (20 Groups x 50 Items = 1,000 Rows)

| Operation | Samples (n) | p50 | p95 | p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- |
| Leaf row edit | 100 | 0.234 ms | 0.241 ms | 0.246 ms | 2 | 17.07 MB |
| Parent rate edit (50 child rows + aggregate) | 100 | 0.477 ms | 1.159 ms | 1.434 ms | 51 | n/a |

## 5. Batch Updates vs Individual Dispatches

| Commands | Samples (n) | Individual p50 | Individual p95 | Individual p99 | Batch p50 | Batch p95 | Batch p99 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 10 | 100 | 0.039 ms | 0.067 ms | 0.092 ms | 0.025 ms | 0.038 ms | 0.045 ms |
| 100 | 100 | 0.342 ms | 0.394 ms | 0.416 ms | 0.199 ms | 0.250 ms | 0.268 ms |
| 1,000 | 50 | 3.488 ms | 3.845 ms | 4.573 ms | 2.636 ms | 2.979 ms | 3.257 ms |

## 6. `EngineHistory` Checkpoints (100-Field Engine)

| Checkpoints | Operation | Samples (n) | p50 | p95 | p99 | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- |
| 100 | Record | 100 | 5.71 us | 0.027 ms | 0.052 ms | 1.17 MB |
| 100 | Undo | 100 | 0.141 ms | 0.177 ms | 0.234 ms | n/a |
| 1,000 | Record | 1000 | 3.62 us | 5.92 us | 0.011 ms | 9.74 MB |
| 1,000 | Undo | 100 | 0.274 ms | 0.302 ms | 0.540 ms | n/a |

## 7. Decimal Collection Edits (10,000 rows)

| Checkpoint mode | Samples (n) | p50 | p95 | p99 |
| --- | --- | --- | --- | --- |
| No history | 50 | 4.823 ms | 5.500 ms | 9.924 ms |
| Automatic checkpoints | 50 | 4.734 ms | 5.909 ms | 8.200 ms |

In a separate run of just this scenario on the same machine, automatic history recorded a p95 of
47.945 ms with full checkpoints and 10.405 ms with value deltas. Undo still restores the target
through `importState()`.

## 8. Incremental Visibility and Transactional `preview()`

| Visibility Rules | Operation | Samples (n) | p50 | p95 | p99 | Visibility Flips | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 | Single toggle `dispatch` | 100 | 9.33 us | 0.012 ms | 0.020 ms | 1 | 15.87 MB |
| 1,000 | Single toggle `preview` | 100 | 0.012 ms | 0.014 ms | 0.019 ms | 1 | n/a |
| 10,000 | Single toggle `dispatch` | 100 | 8.92 us | 0.019 ms | 0.025 ms | 1 | 26.88 MB |
| 10,000 | Single toggle `preview` | 100 | 0.012 ms | 0.021 ms | 0.037 ms | 1 | n/a |

## Notes

- Flat graph single-field updates measured 13, 12 and 14 microseconds p50 at 1,000, 10,000 and 50,000 fields respectively. Each edit evaluated one node.
- At 10,000 visibility rules a single toggle measured 8.92 microseconds p50 for dispatch and 12 microseconds for preview. Each operation flipped one field.
- Collection updates recompute only the edited row and its wildcard aggregate (`SUM(items[*].lineTotal)`), so time scales with aggregate row count while structural append and remove avoid cloning unrelated schema entries.
- Re-run `pnpm run benchmark:report` locally to reproduce on your hardware.
