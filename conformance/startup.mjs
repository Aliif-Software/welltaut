import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const targets = {
  TypeScript: '../packages/core/dist/index.mjs',
  Blood: '../build/blood/core/dist/index.mjs',
};
const samples = 9;
const iterations = 100;

async function measure(path) {
  const schema = { price: { value: 12 }, qty: { value: 3 }, total: { rule: 'price * qty' } };
  const before = process.memoryUsage.rss();
  const start = performance.now();
  const { WtEngine } = await import(path);
  const loaded = performance.now();
  function invoice() {
    const engine = new WtEngine();
    try {
      engine.compile(schema);
      assert.equal(engine.exportState().values.total, 36);
    } finally {
      engine.destroy();
    }
  }
  invoice();
  const first = performance.now();
  const rss = process.memoryUsage.rss() - before;
  for (let i = 0; i < iterations; i++) invoice();
  const warm = performance.now();
  return {
    load: loaded - start,
    first: first - loaded,
    total: first - start,
    repeat: (warm - first) / iterations,
    rss: rss / (1024 * 1024),
  };
}

function report() {
  const results = new Map(Object.keys(targets).map((name) => [name, []]));
  // Alternate the order so neither target consistently pays for the first run.
  for (let i = 0; i < samples; i++) {
    const names = [...results.keys()];
    if (i % 2) names.reverse();
    for (const name of names) {
      const output = execFileSync(process.execPath, [fileURLToPath(import.meta.url), name], {
        encoding: 'utf8',
        env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' },
      });
      results.get(name).push(JSON.parse(output));
    }
  }

  const module = readFileSync(new URL('../build/blood/welltaut.wasm', import.meta.url));
  console.log('\n## Fresh process startup\n');
  console.log('Node', process.version, process.platform, process.arch, cpus()[0]?.model ?? '');
  console.log('\nRun with `pnpm run benchmark:blood:startup`.');
  console.log('\n| Engine | Import (ms) | First invoice (ms) | Combined (ms) | Repeat (ms) | RSS change (MiB) |');
  console.log('| --- | ---: | ---: | ---: | ---: | ---: |');
  for (const [name, runs] of results) {
    const cells = ['load', 'first', 'total', 'repeat', 'rss'].map((field) => {
      const sorted = runs.map((run) => run[field]).sort((a, b) => a - b);
      return sorted[Math.floor(samples / 2)].toFixed(3);
    });
    console.log('|', name, '|', cells.join(' | '), '|');
  }
  console.log(
    '\nEach column shows the median of',
    samples,
    'fresh processes per engine with the Node compile cache disabled.',
  );
  console.log(
    'Import excludes process startup. First invoice includes creating an engine, compiling three fields, checking the exported total and destroying the engine.',
  );
  console.log(
    'Repeat averages the next',
    iterations,
    'invoices in each process. RSS change covers import through the first invoice, including code pages and temporary allocations.',
  );
  console.log(
    '\nWASM size in bytes is',
    module.length,
    'raw and',
    gzipSync(module, { level: 9 }).length,
    'with gzip level 9.',
  );
}

const [, , target] = process.argv;
if (target === undefined) report();
else {
  assert(Object.hasOwn(targets, target), 'Unknown startup target');
  console.log(JSON.stringify(await measure(targets[target])));
}
