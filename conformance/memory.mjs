import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpus } from 'node:os';
import { fileURLToPath } from 'node:url';

const targets = {
  TypeScript: '../packages/core/dist/index.mjs',
  Blood: '../build/blood/core/dist/index.mjs',
};
const sizes = [100, 1_000, 10_000, 50_000];
const samples = 5;
const edits = 100;

async function measure(target, size) {
  assert.ok(Object.hasOwn(targets, target) && sizes.includes(size));
  // Use the same pairs as benchmarkFlatGraph. Allocate the caller's schema
  // before the baseline and keep it live across both collections.
  const schema = {};
  const pairs = size / 2;
  for (let i = 0; i < pairs; i++) {
    schema['in_' + i] = { value: i };
    schema['out_' + i] = { rule: 'in_' + i + ' * 2 + 1' };
  }
  globalThis.gc();
  const start = process.memoryUsage.rss();
  const delta = () => (process.memoryUsage.rss() - start) / (1024 * 1024);
  const { WtEngine } = await import(targets[target]);
  const imported = delta();
  const engine = new WtEngine();
  try {
    engine.compile(schema);
    const compiled = delta();
    for (let i = 0; i < edits; i++) {
      const index = i % pairs;
      const change = engine.dispatch({ type: 'SET_VALUE', origin: 'USER', path: 'in_' + index, payload: 500 + i });
      assert.equal(change.changes['out_' + index], (500 + i) * 2 + 1);
    }
    const edited = delta();
    globalThis.gc();
    const live = delta();
    assert.equal(schema.in_0.value, 0);
    assert.equal(engine.getBlackboard().get('out_' + ((edits - 1) % pairs)).value, (499 + edits) * 2 + 1);
    return { imported, compiled, edited, live };
  } finally {
    engine.destroy();
  }
}

function report() {
  console.log('Node', process.version, process.platform, process.arch, cpus()[0]?.model ?? '');
  console.log('Median RSS increase in MiB from', samples, 'fresh processes per engine and size.');
  console.log(
    'Baseline follows schema creation and GC, before package import. Each engine stays live through the final GC.',
  );
  console.log('\n| Fields | Engine | After import | After compile | After', edits, 'edits | After GC |');
  console.log('| ---: | --- | ---: | ---: | ---: | ---: |');
  for (const size of sizes) {
    const results = new Map(Object.keys(targets).map((name) => [name, []]));
    for (let i = 0; i < samples; i++) {
      const order = [...results.keys()];
      if (i % 2) order.reverse();
      for (const name of order) {
        const stdout = execFileSync(
          process.execPath,
          ['--expose-gc', fileURLToPath(import.meta.url), name, String(size)],
          {
            encoding: 'utf8',
            env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' },
          },
        );
        results.get(name).push(JSON.parse(stdout));
      }
    }
    for (const [name, runs] of results) {
      const cells = ['imported', 'compiled', 'edited', 'live'].map((key) => {
        const values = runs.map((run) => run[key]).sort((a, b) => a - b);
        return values[Math.floor(samples / 2)].toFixed(3);
      });
      console.log('|', size.toLocaleString('en-US'), '|', name, '|', cells.join(' | '), '|');
    }
  }
}

const [, , target, size] = process.argv;
if (target === undefined) report();
else console.log(JSON.stringify(await measure(target, Number(size))));
