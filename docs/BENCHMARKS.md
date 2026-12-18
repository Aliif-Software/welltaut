# WellTaut Benchmarks

In the local `0.2.0` release build, a batch of 4,000 price edits with a
shared sum took 4.886 ms at the median. The engine can evaluate the sum
once at commit. Reading it after every edit adds a scan of the column
each time.

Run `pnpm run benchmark:report` to measure the current checkout. The
[Linux benchmark workflow](../.github/workflows/benchmarks.yml) also records
measurements on release tags and weekly runs. Hardware, runtime and system load
affect timings.

## Adapter subscription work

The [adapter benchmark](../packages/core/benchmarks/adapter-work.bench.spec.ts)
edits one row price or the shared multiplier in `price * factor`. Counts
cover the edit with one live registration, excluding row construction.
The changed fields include the edited input.

| Rows | Local fields | Local map / set steps | Multiplier fields | Multiplier map / set steps |
| ---: | ---: | ---: | ---: | ---: |
| 256 | 2 | 9 / 44 | 257 | 521 / 3,359 |
| 1,024 | 2 | 9 / 44 | 1,025 | 2,057 / 13,343 |
| 4,096 | 2 | 9 / 44 | 4,097 | 8,201 / 53,279 |

The same matrix runs with 32 and 1,024 registrations. Each additional
listener adds one callback and one set visit. All listeners for the pair
receive one shared frozen event and snapshot. No edit copies the
blackboard or scans the schema. Rollback produces zero events. A separate
50,000-field edit still affects two fields. The framework tests count
unrelated field and collection callbacks separately from renders.

Run `pnpm --filter @welltaut/core run benchmark adapter-work`. Set
`WT_ADAPTER_COUNTS` to an empty file path for the per-case JSON records.

## JSON Schema preview

`pnpm run benchmark` includes the [compiler work tests](../packages/json-schema/benchmarks/json-schema-work.bench.spec.ts).
They count operations separately from the production timing run. A
fourfold increase in input permits at most fivefold linear work for the
same shape. Key comparisons use `n * ceil(log2(n + 1))` as the sorting
baseline. Counts below use Node 24.22.1 and the seeded key order.

| Source nodes | JSON visits | Input UTF-16 units | Key comparisons | Graph visits | Emitted fields |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 256 | 515 | 3,873 | 1,974 | 256 | 255 |
| 1,024 | 2,051 | 15,393 | 9,910 | 1,024 | 1,023 |
| 4,096 | 8,195 | 61,473 | 47,801 | 4,096 | 4,095 |

Each use of the nested template declares two collections, a numeric
input and a calculation. Full paths include both wildcard scopes.

| Reference uses | Expanded nodes | Fields | Path units | Path and rule units | Dependency edges |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 64 | 385 | 256 | 4,096 | 4,544 | 64 |
| 256 | 1,537 | 1,024 | 16,384 | 18,176 | 256 |
| 1,024 | 6,145 | 4,096 | 65,536 | 72,704 | 1,024 |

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

## 0.2.0 release measurements

These medians come from the December 17, 2026 release build. The runtime
source matches `v0.2.0-rc.2` (`6d2abb4`). Sections 1 through 11 retain the
original candidate measurements, including the
[cost of extra indexes on flat collections](#9-bulk-collection-operations)
and [nested collection results](#10-collection-formulas-removals-and-nested-imports).

| Operation | Rows | Samples | Median |
| --- | ---: | ---: | ---: |
| Edit all prices with a shared sum | 4,000 | 7 | 4.886 ms |
| Append in one batch with a shared sum | 16,000 | 7 | 89.523 ms |
| Import with a shared sum | 16,000 | 7 | 159.410 ms |
| Append Decimal rows with a calculated line total | 4,096 | 3 | 65.117 ms |
| Import nested rows | 4,096 | 3 | 179.558 ms |
| Read each staged parent subtotal | 4,096 | 3 | 167.398 ms |

## Environment

- Command: `pnpm run benchmark:report`
- Node.js: `v24.22.1`
- OS: `darwin 27.2.0 (arm64)`
- CPU: `Apple M3 Pro` (12 logical cores)

## Methodology

- Each workload runs a warm-up before sampling. Setup and explicit garbage collection are outside the timed operations.
- `Samples (n)` counts timed operations. `p50` is the median, and `p95` and `p99` are the 95th and 99th percentiles. Compile times are individual measurements.
- `Setup Heap Delta` measures changes in V8 heap usage across schema compilation, collection materialization or history setup. It can include objects awaiting garbage collection.

Sections 1 through 8 show RC2. Sections 9 and 10 compare separate runs on
the same machine with identical scripts and production builds. To reproduce
the RC1 column, use another checkout at `575b442` with its locked dependencies.
Copy `packages/core/benchmarks/{bulk-collections,run-benchmarks}.mjs` from RC2
into that checkout, then run `pnpm run benchmark:report` there as well. The
scripts import the build in the adjacent `dist` directory. Each bulk workload
warms up once at 256 rows. Each timed sample uses a fresh engine and includes
the entire command batch or import, through commit. The harness checks results
after timing. The staged subtotal workload also checks each read inside the batch.

## Published Bundle Sizes

Measured from production builds (`pnpm run build`) using `node scripts/verify-release.mjs`.
Sizes use 1,024 bytes per kB and gzip level 9. The Core root and adapter each load the
shared symbols file once per module format. Add that file once when estimating total size.

| Package Entrypoint | Minified | Gzipped |
| --- | --- | --- |
| `@welltaut/core` (ESM, `dist/index.mjs`) | 249.54 kB | 65.00 kB |
| `@welltaut/core` (CJS, `dist/index.js`) | 249.70 kB | 65.17 kB |
| `@welltaut/core/adapter` (ESM, `dist/adapter.mjs`) | 0.56 kB | 0.32 kB |
| `@welltaut/core/adapter` (CJS, `dist/adapter.js`) | 0.60 kB | 0.31 kB |
| Core shared symbols (ESM, `dist/adapter-internal.mjs`) | 0.45 kB | 0.20 kB |
| Core shared symbols (CJS, `dist/adapter-internal.js`) | 0.99 kB | 0.26 kB |
| `@welltaut/angular/runtime` (ESM, `dist/runtime.mjs`) | 152.61 kB | 27.27 kB |
| `@welltaut/react` (ESM, `dist/index.mjs`) | 37.78 kB | 11.52 kB |

The Core ESM entry grew from 64,959 to 66,560 bytes gzipped, an increase of
1,601 bytes (2.46%). The full-scan test oracle lives under `packages/core/tests`
and is absent from the production build.

## 1. Flat Dependency Graph (Single-Field Update vs Compile)

| Scale | Samples (n) | Compile | Single Edit p50 | Single Edit p95 | Single Edit p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 fields | 200 | 12.718 ms | 8.54 us | 0.015 ms | 0.018 ms | 1 | 3.94 MB |
| 10,000 fields | 200 | 61.255 ms | 9.25 us | 0.014 ms | 0.021 ms | 1 | 15.01 MB |
| 50,000 fields | 100 | 259.738 ms | 0.010 ms | 0.021 ms | 0.075 ms | 1 | 123.54 MB |

## 2. Deep Dependency Chain

| Depth | Samples (n) | Compile | Cascade p50 | Cascade p95 | Cascade p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100 levels | 100 | 1.403 ms | 0.122 ms | 0.153 ms | 0.167 ms | 100 | 1.30 MB |
| 1,000 levels | 100 | 8.934 ms | 0.849 ms | 2.223 ms | 2.487 ms | 1000 | 11.19 MB |
| 5,000 levels | 50 | 38.601 ms | 4.936 ms | 5.810 ms | 5.931 ms | 5000 | 54.17 MB |

## 3. Collections (`SUM(items[*].lineTotal)`)

| Rows | Operation | Samples (n) | p50 | p95 | p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | Single row edit | 100 | 0.028 ms | 0.053 ms | 0.097 ms | 2 | 5.20 MB |
| 100 | `appendItem` | 100 | 0.065 ms | 0.102 ms | 0.159 ms | 2 | n/a |
| 100 | `removeItemByKey` | 100 | 0.052 ms | 0.074 ms | 0.100 ms | 1 | n/a |
| 1,000 | Single row edit | 100 | 0.163 ms | 0.202 ms | 0.227 ms | 2 | 44.99 MB |
| 1,000 | `appendItem` | 100 | 0.202 ms | 0.254 ms | 0.335 ms | 2 | n/a |
| 1,000 | `removeItemByKey` | 100 | 0.172 ms | 0.193 ms | 0.322 ms | 1 | n/a |
| 10,000 | Single row edit | 50 | 1.791 ms | 1.947 ms | 2.736 ms | 2 | 106.65 MB |
| 10,000 | `appendItem` | 50 | 2.365 ms | 2.741 ms | 3.034 ms | 2 | n/a |
| 10,000 | `removeItemByKey` | 50 | 2.131 ms | 2.400 ms | 2.744 ms | 1 | n/a |

## 4. Nested Collections with Aggregates and `$parent` Scope (20 Groups x 50 Items = 1,000 Rows)

| Operation | Samples (n) | p50 | p95 | p99 | Evaluated Nodes | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- |
| Leaf row edit | 100 | 0.189 ms | 0.243 ms | 0.270 ms | 2 | 22.54 MB |
| Parent rate edit (50 child rows + aggregate) | 100 | 0.276 ms | 0.330 ms | 0.404 ms | 51 | n/a |

## 5. Batch Updates vs Individual Dispatches

| Commands | Samples (n) | Individual p50 | Individual p95 | Individual p99 | Batch p50 | Batch p95 | Batch p99 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 10 | 100 | 0.033 ms | 0.056 ms | 0.083 ms | 0.022 ms | 0.032 ms | 0.036 ms |
| 100 | 100 | 0.263 ms | 0.317 ms | 0.347 ms | 0.143 ms | 0.182 ms | 0.234 ms |
| 1,000 | 50 | 2.475 ms | 2.913 ms | 2.998 ms | 1.604 ms | 2.067 ms | 2.437 ms |

## 6. `EngineHistory` Checkpoints (100-Field Engine)

| Checkpoints | Operation | Samples (n) | p50 | p95 | p99 | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- |
| 100 | Record | 100 | 4.33 us | 9.25 us | 0.015 ms | 1.14 MB |
| 100 | Undo | 100 | 0.118 ms | 0.150 ms | 0.204 ms | n/a |
| 1,000 | Record | 1000 | 2.88 us | 4.67 us | 8.87 us | 8.92 MB |
| 1,000 | Undo | 100 | 0.208 ms | 0.237 ms | 0.251 ms | n/a |

## 7. Decimal Collection Edits (10,000 rows)

| Checkpoint mode | Samples (n) | p50 | p95 | p99 |
| --- | --- | --- | --- | --- |
| No history | 50 | 3.829 ms | 4.968 ms | 5.998 ms |
| Automatic checkpoints | 50 | 3.530 ms | 4.618 ms | 6.370 ms |

## 8. Incremental Visibility and Transactional `preview()`

| Visibility Rules | Operation | Samples (n) | p50 | p95 | p99 | Visibility Flips | Setup Heap Delta |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 | Single toggle `dispatch` | 100 | 7.04 us | 0.012 ms | 0.016 ms | 1 | 16.73 MB |
| 1,000 | Single toggle `preview` | 100 | 8.46 us | 0.011 ms | 0.017 ms | 1 | n/a |
| 10,000 | Single toggle `dispatch` | 100 | 6.42 us | 9.13 us | 0.014 ms | 1 | 33.62 MB |
| 10,000 | Single toggle `preview` | 100 | 8.17 us | 9.50 us | 0.013 ms | 1 | n/a |

## 9. Bulk collection operations

Each sample starts with a fresh engine. `execute` sets every price from 1 to 2.
Append and import start with an empty collection and populate it with prices of 2.
The aggregate is `SUM(items[*].p)`. The harness checks the row count, final price
and aggregate after timing. Schema compilation and snapshot creation are excluded.

Both columns show seven-sample medians. Lower times are better.

| Operation | Rows | SUM | RC1 | RC2 |
| --- | ---: | --- | ---: | ---: |
| execute | 4,000 | No | 3.126 ms | 3.226 ms |
| execute | 4,000 | Yes | 4.282 ms | 5.152 ms |
| AppendItem in batch | 4,000 | Yes | 19.191 ms | 24.743 ms |
| AppendItem in batch | 16,000 | Yes | 82.133 ms | 99.144 ms |
| importState | 4,000 | Yes | 40.464 ms | 42.609 ms |
| importState | 16,000 | Yes | 159.068 ms | 169.842 ms |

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

| Operation | Rows | RC1 | RC2 | Speedup |
| --- | ---: | ---: | ---: | ---: |
| Standard append | 1,024 | 14.093 ms | 15.024 ms | 0.94× |
| Standard append | 4,096 | 57.039 ms | 58.592 ms | 0.97× |
| Decimal append | 1,024 | 26.216 ms | 17.552 ms | 1.49× |
| Decimal append | 4,096 | 182.824 ms | 68.075 ms | 2.69× |
| One override append | 1,024 | 21.981 ms | 13.973 ms | 1.57× |
| One override append | 4,096 | 168.838 ms | 53.901 ms | 3.13× |
| Reverse remove | 1,024 | 9.785 ms | 9.731 ms | 1.01× |
| Reverse remove | 4,096 | 50.089 ms | 39.775 ms | 1.26× |
| Replace highest | 1,024 | 54.001 ms | 23.843 ms | 2.26× |
| Replace highest | 4,096 | 592.768 ms | 91.667 ms | 6.47× |
| Nested import | 1,024 | 142.361 ms | 46.711 ms | 3.05× |
| Nested import | 4,096 | 3617.574 ms | 182.037 ms | 19.87× |
| Nested remove | 1,024 | 37.408 ms | 18.883 ms | 1.98× |
| Nested remove | 4,096 | 440.525 ms | 78.484 ms | 5.61× |
| Staged subtotal | 1,024 | 2200.021 ms | 46.251 ms | 47.57× |
| Staged subtotal | 4,096 | 44156.854 ms | 169.889 ms | 259.92× |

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
| ---: | ---: | ---: | ---: |
| 256 | 1,024 | 98,944 | 2,045 |
| 1,024 | 4,096 | 1,575,424 | 8,189 |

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

| Operation | RC1 | RC2 | Additional storage in RC2 |
| --- | --- | --- | --- |
| Find paths for precision checks | Up to O(e) per change | O(1) expected per edge update, O(u) for initial capture, O(r) per staged read | O(e) distinct reader counts, O(u) pending paths and O(r) temporary visited paths |
| Resolve a common wildcard column | Up to O(n) per change | For bounded rule depth, one representative plus the divergent rows in reachable sibling columns. O(n) fallback | O(f d) column memberships, with a subset for exceptions |
| Remove highest and allocate next index | O(n) to find the next maximum after removal | At most 11 sparse bitmap levels per operation | O(n) nonempty words for safe integer indices |
| Locate nested or ad-hoc paths | Up to O(c + f) per parent | Visit only the indexed paths under that row, maintaining their ancestor links in O(d) per path | O(d) links per collection or extra field |
| Group schema indices on import | Up to O(c f) | O(f d) for each of a fixed number of phases | O(f d) temporary index memberships |
| Declare one field per child in a single explicit collection | Up to O(n²) row visits | O(n) for fixed depth, row width and bounded reader counts | Temporary targets for the affected scopes |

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
run 100 seeded sequences of 25–40 operations against fresh engines with a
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
