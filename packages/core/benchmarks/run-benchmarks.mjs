import os from 'node:os';
import process from 'node:process';

import { benchmarkBulkCollections, benchmarkCollectionPass } from './bulk-collections.mjs';
import {
  summarize,
  benchmarkFlatGraph,
  benchmarkDeepChain,
  benchmarkCollections,
  benchmarkDecimalCollectionHistory,
  benchmarkNestedCollections,
  benchmarkBatchVsIndividual,
  benchmarkHistory,
  benchmarkVisibilityAndPreview,
} from './engine-benchmarks.mjs';

const BENCHMARK_COMMAND = 'pnpm run benchmark:report';
const BYTES_PER_MIB = 1024 * 1024;
function fmtMs(value) {
  if (value < 0.01) return `${(value * 1000).toFixed(2)} us`;
  return `${value.toFixed(3)} ms`;
}

function fmtMb(bytes) {
  const sign = bytes < 0 ? '-' : '';
  return `${sign}${(Math.abs(bytes) / BYTES_PER_MIB).toFixed(2)} MB`;
}

function main() {
  const cpus = os.cpus();
  const cpuModel = cpus[0]?.model ?? 'unknown';

  const flatResults = [
    benchmarkFlatGraph(1_000, 200),
    benchmarkFlatGraph(10_000, 200),
    benchmarkFlatGraph(50_000, 100),
  ];

  const chainResults = [benchmarkDeepChain(100, 100), benchmarkDeepChain(1_000, 100), benchmarkDeepChain(5_000, 50)];

  const collectionResults = [
    benchmarkCollections(100, 100, 100),
    benchmarkCollections(1_000, 100, 100),
    benchmarkCollections(10_000, 50, 50),
  ];

  const nestedResult = benchmarkNestedCollections(20, 50, 100);

  const batchResults = [
    benchmarkBatchVsIndividual(10, 100),
    benchmarkBatchVsIndividual(100, 100),
    benchmarkBatchVsIndividual(1_000, 50),
  ];

  const historyResults = [benchmarkHistory(100, 100), benchmarkHistory(1_000, 100)];
  const decimalHistory = benchmarkDecimalCollectionHistory(10_000, 50);

  const visibilityResults = [benchmarkVisibilityAndPreview(1_000, 100), benchmarkVisibilityAndPreview(10_000, 100)];
  const bulkResults = benchmarkBulkCollections(7);
  const collectionPass = benchmarkCollectionPass();

  const lines = [
    '# WellTaut Core Benchmarks',
    '',
    'Measured results generated locally by running the reproducible benchmark suite.',
    '',
    '## Environment',
    '',
    `- Command: \`${BENCHMARK_COMMAND}\``,
    `- Node.js: \`${process.version}\``,
    `- OS: \`${os.platform()} ${os.release()} (${os.arch()})\``,
    `- CPU: \`${cpuModel}\` (${cpus.length} logical cores)`,
    '',
    '## Methodology',
    '',
    '- Each workload runs a warm-up before sampling. Setup and explicit garbage collection are outside the timed operations.',
    '- `Samples (n)` records the sample count used to compute `p50`, `p95`, and `p99` for each row.',
    '- `Setup Heap Delta` measures changes in V8 heap usage across schema compilation, collection materialization or history setup. It can include objects awaiting garbage collection.',
    '',
    '## 1. Flat Dependency Graph (Single-Field Update vs Compile)',
    '',
    '| Scale | Samples (n) | Compile | Single Edit p50 | Single Edit p95 | Single Edit p99 | Evaluated Nodes | Setup Heap Delta |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...flatResults.map(
      (r) =>
        `| ${r.label} | ${r.samples} | ${fmtMs(r.compileMs)} | ${fmtMs(r.p50)} | ${fmtMs(r.p95)} | ${fmtMs(r.p99)} | ${r.evaluatedNodes} | ${fmtMb(r.heapDelta)} |`,
    ),
    '',
    '## 2. Deep Dependency Chain',
    '',
    '| Depth | Samples (n) | Compile | Cascade p50 | Cascade p95 | Cascade p99 | Evaluated Nodes | Setup Heap Delta |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...chainResults.map(
      (r) =>
        `| ${r.label} | ${r.samples} | ${fmtMs(r.compileMs)} | ${fmtMs(r.p50)} | ${fmtMs(r.p95)} | ${fmtMs(r.p99)} | ${r.evaluatedNodes} | ${fmtMb(r.heapDelta)} |`,
    ),
    '',
    '## 3. Collections (`SUM(items[*].lineTotal)`)',
    '',
    '| Rows | Operation | Samples (n) | p50 | p95 | p99 | Evaluated Nodes | Setup Heap Delta |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...collectionResults.flatMap((r) => [
      `| ${r.rowCount.toLocaleString()} | Single row edit | ${r.edit.samples} | ${fmtMs(r.edit.p50)} | ${fmtMs(r.edit.p95)} | ${fmtMs(r.edit.p99)} | ${r.edit.evaluatedNodes} | ${fmtMb(r.heapDelta)} |`,
      `| ${r.rowCount.toLocaleString()} | \`appendItem\` | ${r.append.samples} | ${fmtMs(r.append.p50)} | ${fmtMs(r.append.p95)} | ${fmtMs(r.append.p99)} | 2 | n/a |`,
      `| ${r.rowCount.toLocaleString()} | \`removeItemByKey\` | ${r.removeByKey.samples} | ${fmtMs(r.removeByKey.p50)} | ${fmtMs(r.removeByKey.p95)} | ${fmtMs(r.removeByKey.p99)} | 1 | n/a |`,
    ]),
    '',
    '## 4. Nested Collections with Aggregates and `$parent` Scope (20 Groups x 50 Items = 1,000 Rows)',
    '',
    '| Operation | Samples (n) | p50 | p95 | p99 | Evaluated Nodes | Setup Heap Delta |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    `| Leaf row edit | ${nestedResult.leaf.samples} | ${fmtMs(nestedResult.leaf.p50)} | ${fmtMs(nestedResult.leaf.p95)} | ${fmtMs(nestedResult.leaf.p99)} | ${nestedResult.leaf.evaluatedNodes} | ${fmtMb(nestedResult.heapDelta)} |`,
    `| Parent rate edit (50 child rows + aggregate) | ${nestedResult.parent.samples} | ${fmtMs(nestedResult.parent.p50)} | ${fmtMs(nestedResult.parent.p95)} | ${fmtMs(nestedResult.parent.p99)} | ${nestedResult.parent.evaluatedNodes} | n/a |`,
    '',
    '## 5. Batch Updates vs Individual Dispatches',
    '',
    '| Commands | Samples (n) | Individual p50 | Individual p95 | Individual p99 | Batch p50 | Batch p95 | Batch p99 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...batchResults.map(
      (r) =>
        `| ${r.commandCount.toLocaleString()} | ${r.samples} | ${fmtMs(r.individual.p50)} | ${fmtMs(r.individual.p95)} | ${fmtMs(r.individual.p99)} | ${fmtMs(r.batch.p50)} | ${fmtMs(r.batch.p95)} | ${fmtMs(r.batch.p99)} |`,
    ),
    '',
    '## 6. `EngineHistory` Checkpoints (100-Field Engine)',
    '',
    '| Checkpoints | Operation | Samples (n) | p50 | p95 | p99 | Setup Heap Delta |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...historyResults.flatMap((r) => [
      `| ${r.checkpointCount.toLocaleString()} | Record | ${r.checkpoint.samples} | ${fmtMs(r.checkpoint.p50)} | ${fmtMs(r.checkpoint.p95)} | ${fmtMs(r.checkpoint.p99)} | ${fmtMb(r.heapDelta)} |`,
      `| ${r.checkpointCount.toLocaleString()} | Undo | ${r.undo.samples} | ${fmtMs(r.undo.p50)} | ${fmtMs(r.undo.p95)} | ${fmtMs(r.undo.p99)} | n/a |`,
    ]),
    '',
    `## 7. Decimal Collection Edits (${decimalHistory.rowCount.toLocaleString()} rows)`,
    '',
    '| Checkpoint mode | Samples (n) | p50 | p95 | p99 |',
    '| --- | --- | --- | --- | --- |',
    ...[
      ['No history', decimalHistory.withoutHistory],
      ['Automatic checkpoints', decimalHistory.withHistory],
    ].map(
      ([label, timing]) =>
        `| ${label} | ${timing.samples} | ${fmtMs(timing.p50)} | ${fmtMs(timing.p95)} | ${fmtMs(timing.p99)} |`,
    ),
    '',
    '## 8. Incremental Visibility and Transactional `preview()`',
    '',
    '| Visibility Rules | Operation | Samples (n) | p50 | p95 | p99 | Visibility Flips | Setup Heap Delta |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...visibilityResults.flatMap((r) => [
      `| ${r.ruleCount.toLocaleString()} | Single toggle \`dispatch\` | ${r.dispatch.samples} | ${fmtMs(r.dispatch.p50)} | ${fmtMs(r.dispatch.p95)} | ${fmtMs(r.dispatch.p99)} | ${r.flippedCount} | ${fmtMb(r.heapDelta)} |`,
      `| ${r.ruleCount.toLocaleString()} | Single toggle \`preview\` | ${r.preview.samples} | ${fmtMs(r.preview.p50)} | ${fmtMs(r.preview.p95)} | ${fmtMs(r.preview.p99)} | ${r.flippedCount} | n/a |`,
    ]),
    '',
    '## 9. Bulk collection operations',
    '',
    'Each sample starts with a fresh engine. `execute` sets every price from 1 to 2.',
    'Append and import start with an empty collection and populate it with prices of 2.',
    'The aggregate is `SUM(items[*].p)`. The harness checks the row count, final price',
    'and aggregate after timing. Schema compilation and snapshot creation are excluded.',
    '',
    '| Operation | Rows | SUM | Samples (n) | Median |',
    '| --- | ---: | --- | ---: | ---: |',
    ...bulkResults.map(
      ({ operation, rows, aggregate, times }) =>
        `| ${operation} | ${rows.toLocaleString()} | ${aggregate ? 'Yes' : 'No'} | ${times.length} | ${fmtMs(summarize(times).p50)} |`,
    ),
    '',
    '## 10. Collection formulas, removals and nested imports',
    '',
    'Except for staged subtotals, rows compute `line = p * 2` for a shared sum. Nested',
    'workloads use one child per parent. Replacement removes the highest row',
    'and appends another in the same batch, once per original row.',
    'The staged workload appends a parent and a Decimal child, then reads and',
    'checks only that parent’s subtotal inside the batch. There is no shared sum.',
    '',
    '| Operation | Rows | Samples (n) | Median |',
    '| --- | ---: | ---: | ---: |',
    ...collectionPass.map(
      ({ operation, rows, times }) =>
        `| ${operation} | ${rows.toLocaleString()} | ${times.length} | ${fmtMs(summarize(times).p50)} |`,
    ),
    '',
  ];

  process.stdout.write(`${lines.join('\n')}\n`);
}

main();
