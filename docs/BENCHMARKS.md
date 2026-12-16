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
| `@welltaut/core` (ESM, `dist/index.mjs`) | 224.82 kB | 56.98 kB |
| `@welltaut/core` (CJS, `dist/index.js`) | 225.03 kB | 57.23 kB |
| `@welltaut/core/adapter` (ESM, `dist/adapter.mjs`) | 0.38 kB | 0.25 kB |
| `@welltaut/core/adapter` (CJS, `dist/adapter.js`) | 0.44 kB | 0.26 kB |
| Core shared symbols (ESM, `dist/adapter-internal.mjs`) | 0.30 kB | 0.16 kB |
| Core shared symbols (CJS, `dist/adapter-internal.js`) | 0.63 kB | 0.22 kB |
| `@welltaut/angular/runtime` (ESM, `dist/runtime.mjs`) | 145.98 kB | 26.32 kB |
| `@welltaut/react` (ESM, `dist/index.mjs`) | 34.62 kB | 10.54 kB |

## 1. Flat Dependency Graph (Single-Field Update vs Compile)

| Scale | Samples (n) | Compile | Single Edit p50 | Single Edit p95 | Single Edit p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 fields | 200 | 13.402 ms | 0.011 ms | 0.015 ms | 0.032 ms | 1 | 2.51 MB |
| 10,000 fields | 200 | 90.927 ms | 0.012 ms | 0.017 ms | 0.021 ms | 1 | 11.87 MB |
| 50,000 fields | 100 | 345.548 ms | 0.014 ms | 0.019 ms | 0.028 ms | 1 | 103.78 MB |

## 2. Deep Dependency Chain

| Depth | Samples (n) | Compile | Cascade p50 | Cascade p95 | Cascade p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100 levels | 100 | 1.988 ms | 0.180 ms | 0.214 ms | 0.243 ms | 100 | 1.50 MB |
| 1,000 levels | 100 | 11.923 ms | 1.005 ms | 1.209 ms | 1.553 ms | 1000 | 14.04 MB |
| 5,000 levels | 50 | 48.324 ms | 9.059 ms | 11.744 ms | 12.363 ms | 5000 | 62.02 MB |

## 3. Collections (`SUM(items[*].lineTotal)`)

| Rows | Operation | Samples (n) | p50 | p95 | p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | Single row edit | 100 | 0.040 ms | 0.048 ms | 0.052 ms | 2 | 6.61 MB |
| 100 | `appendItem` | 100 | 0.065 ms | 0.088 ms | 0.115 ms | 2 | n/a |
| 100 | `removeItemByKey` | 100 | 0.057 ms | 0.081 ms | 0.113 ms | 1 | n/a |
| 1,000 | Single row edit | 100 | 0.255 ms | 0.262 ms | 0.292 ms | 2 | 66.79 MB |
| 1,000 | `appendItem` | 100 | 0.336 ms | 0.358 ms | 0.426 ms | 2 | n/a |
| 1,000 | `removeItemByKey` | 100 | 0.335 ms | 0.378 ms | 0.673 ms | 1 | n/a |
| 10,000 | Single row edit | 50 | 4.610 ms | 4.824 ms | 5.919 ms | 2 | 138.18 MB |
| 10,000 | `appendItem` | 50 | 4.835 ms | 5.073 ms | 6.150 ms | 2 | n/a |
| 10,000 | `removeItemByKey` | 50 | 4.979 ms | 6.409 ms | 6.664 ms | 1 | n/a |

## 4. Nested Collections with Aggregates and `$parent` Scope (20 Groups x 50 Items = 1,000 Rows)

| Operation | Samples (n) | p50 | p95 | p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- |
| Leaf row edit | 100 | 0.255 ms | 0.261 ms | 0.308 ms | 2 | 33.89 MB |
| Parent rate edit (50 child rows + aggregate) | 100 | 0.457 ms | 0.479 ms | 0.507 ms | 51 | n/a |

## 5. Batch Updates vs Individual Dispatches

| Commands | Samples (n) | Individual p50 | Individual p95 | Individual p99 | Batch p50 | Batch p95 | Batch p99 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 10 | 100 | 0.032 ms | 0.058 ms | 0.078 ms | 0.024 ms | 0.041 ms | 0.066 ms |
| 100 | 100 | 0.267 ms | 0.305 ms | 0.310 ms | 0.185 ms | 0.214 ms | 0.265 ms |
| 1,000 | 50 | 3.172 ms | 3.441 ms | 3.783 ms | 2.164 ms | 2.406 ms | 2.651 ms |

## 6. `EngineHistory` Checkpoints (100-Field Engine)

| Checkpoints | Operation | Samples (n) | p50 | p95 | p99 | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- |
| 100 | Record | 100 | 4.83 us | 6.62 us | 0.027 ms | 1.05 MB |
| 100 | Undo | 100 | 1.696 ms | 1.932 ms | 2.001 ms | n/a |
| 1,000 | Record | 1000 | 3.63 us | 6.46 us | 0.019 ms | 10.08 MB |
| 1,000 | Undo | 100 | 1.777 ms | 2.060 ms | 2.321 ms | n/a |

## 7. Decimal Collection Edits (10,000 rows)

| Checkpoint mode | Samples (n) | p50 | p95 | p99 |
| --- | --- | --- | --- | --- |
| No history | 50 | 6.379 ms | 8.660 ms | 10.089 ms |
| Automatic checkpoints | 50 | 6.693 ms | 8.142 ms | 10.983 ms |

In a separate run of just this scenario on the same machine, automatic history recorded a p95 of
47.945 ms with full checkpoints and 10.405 ms with value deltas. Undo still restores the target
through `importState()`.

## 8. Incremental Visibility and Transactional `preview()`

| Visibility Rules | Operation | Samples (n) | p50 | p95 | p99 | Visibility Flips | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 | Single toggle `dispatch` | 100 | 7.92 us | 10.00 us | 0.016 ms | 1 | 12.18 MB |
| 1,000 | Single toggle `preview` | 100 | 0.011 ms | 0.013 ms | 0.014 ms | 1 | n/a |
| 10,000 | Single toggle `dispatch` | 100 | 7.67 us | 8.46 us | 0.014 ms | 1 | 52.72 MB |
| 10,000 | Single toggle `preview` | 100 | 9.79 us | 0.011 ms | 0.014 ms | 1 | n/a |

## Notes

- Flat graph single-field updates stay near 10 to 14 microseconds p50 from 1,000 to 50,000 fields because execution planning, scoped dependency reads, and value-only transaction savepoints scale with affected nodes rather than total schema size.
- Incremental `visibilityChanges` and transactional `preview()` stay under 10 microseconds p50 at 10,000 visibility rules because only affected visibility paths are evaluated and rolled back.
- Collection updates recompute only the edited row and its wildcard aggregate (`SUM(items[*].lineTotal)`), so time scales with aggregate row count while structural append and remove avoid cloning unrelated schema entries.
- Re-run `pnpm run benchmark:report` locally to reproduce on your hardware.
