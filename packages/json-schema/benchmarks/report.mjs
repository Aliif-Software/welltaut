import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import process from 'node:process';

import { compileJsonSchema } from '../dist/index.mjs';

const sampleCount = 7;
const warmup = 256;
const record = (properties) => ({ type: 'object', additionalProperties: false, properties });
const fields = (size, make) =>
  Object.fromEntries(
    Array.from({ length: size }, (_, i) => ['p' + String(i).padStart(4, '0'), make()]),
  );
const number = () => ({ type: 'number' });
const compile = (schema) => {
  const result = compileJsonSchema(schema);
  assert.equal(result.ok, true);
  return result.value;
};
const expanded = (size) => ({
  ...record(fields(size, () => ({ $ref: '#/$defs/Group' }))),
  $defs: { Group: record(fields(127, number)) },
});

function flat(size) {
  const schema = record(fields(size - 1, number));
  return () => compile(schema);
}
function nested(size) {
  const schema = {
    ...record(fields(size, () => ({ $ref: '#/$defs/Section' }))),
    $defs: {
      Section: {
        type: 'array',
        items: record({
          items: {
            type: 'array',
            items: record({
              qty: number(),
              double: { type: 'number', 'x-welltaut': { rule: 'qty * 2' } },
            }),
          },
        }),
      },
    },
  };
  return () => compile(schema);
}
function fan(size) {
  const schema = expanded(Math.max(1, Math.floor(size / 128)));
  return () => compile(schema);
}
function unique(size) {
  const { check } = compile(
    record({ items: { type: 'array', items: { type: 'string' }, uniqueItems: true } }),
  );
  const prefix = 'x'.repeat(250);
  const input = {
    items: Array.from({ length: size }, (_, i) => prefix + String(i).padStart(5, '0')),
  };
  return () => {
    const issues = check(input);
    assert.equal(issues.length, 0);
    return issues;
  };
}

function stats(values) {
  const sorted = values.toSorted((a, b) => a - b);
  return [sorted[Math.floor(sorted.length / 2)], sorted[0], sorted.at(-1)]
    .map((value) => value.toFixed(2))
    .join(' / ');
}
function report(label, make, sizes) {
  make(warmup)();
  for (const n of sizes) {
    const samples = [];
    for (let i = 0; i < sampleCount; i++) {
      const run = make(n);
      globalThis.gc();
      const before = process.memoryUsage().heapUsed;
      const start = performance.now();
      run();
      const elapsed = performance.now() - start;
      globalThis.gc();
      const retained = process.memoryUsage().heapUsed - before;
      samples.push({ elapsed, retained, peakKiB: process.resourceUsage().maxRSS });
    }
    if (process.env.WT_JSON_SAMPLES)
      appendFileSync(process.env.WT_JSON_SAMPLES, JSON.stringify({ label, n, samples }) + '\n');
    const times = stats(samples.map((s) => s.elapsed));
    const retained = stats(samples.map((s) => s.retained / 1024));
    const rss = Math.max(...samples.map((s) => s.peakKiB));
    process.stdout.write(`| ${label} | ${n} | ${times} | ${retained} | ${rss} |\n`);
  }
}

assert.equal(typeof globalThis.gc, 'function', 'Run with node --expose-gc');
process.stdout.write(`
## JSON Schema production entry

Node ${process.version}. One ${warmup}-unit warmup and ${sampleCount} fresh samples per case.
Compile includes Core analysis. Check reuses a compiled plan.
Times and post-GC heap changes show median, minimum and maximum in order.
Heap deltas include negative GC noise. Peak RSS is the process high-water mark.

| Operation | Units | Time (ms) | Retained (KiB) | Peak RSS (KiB) |
| --- | ---: | ---: | ---: | ---: |
`);
report('Compile source nodes', flat, [256, 1024, 4096]);
report('Compile nested collections', nested, [64, 256, 1024]);
report('Compile expanded nodes', fan, [1025, 4097, 16257]);
report('Check unique strings', unique, [256, 1024, 4096]);
