import assert from 'node:assert/strict';

import { WtEngine } from '../build/blood/core/dist/index.mjs';

const edits = 1_000_000;
const documents = 2_000;
const cycles = 20;
const mib = (bytes) => (bytes / 1048576).toFixed(2);
function sample(label) {
  globalThis.gc();
  const { rss, heapUsed, arrayBuffers } = process.memoryUsage();
  console.log(label, 'RSS', mib(rss), 'heap', mib(heapUsed), 'array buffers', mib(arrayBuffers), 'MiB');
}
const small = { qty: { value: 0 }, price: { precision: 'DECIMAL', value: '12.49' }, total: { rule: 'price * qty' } };
function churn() {
  const engines = [];
  try {
    for (let i = 1; i <= documents; i++) {
      const engine = new WtEngine();
      engines.push(engine);
      engine.compile(small);
      engine.dispatch({ type: 'SET_VALUE', origin: 'USER', path: 'qty', payload: i });
    }
    sample('Live documents: ' + documents);
    for (const [i, engine] of engines.entries()) {
      assert.equal(engine.getSchema().qty.value, 0);
      assert.equal(engine.exportState().values.qty, i + 1);
    }
    sample('After promotion');
  } finally {
    for (const engine of engines) engine.destroy();
  }
}

function sustained() {
  const engine = new WtEngine();
  const times = new Float64Array(edits);
  try {
    engine.compile(small);
    for (let i = 1; i <= edits; i++) {
      const command = { type: 'SET_VALUE', origin: 'USER', path: 'qty', payload: i };
      const start = performance.now();
      const result = engine.dispatch(command);
      times[i - 1] = (performance.now() - start) * 1000;
      assert.equal(result.changes.total, (i * 12.49).toFixed(2).replace(/\.?0+$/, ''));
    }
    times.sort();
    console.log(edits, 'scalar edits (µs) p50', times[edits / 2].toFixed(2), 'p99', times[edits * 0.99 - 1].toFixed(2));
    assert.equal(engine.getSchema().qty.value, 0);
    assert.equal(engine.exportState().values.total, '12490000');
  } finally {
    engine.destroy();
  }
}

function resize() {
  const schema = Object.fromEntries(Array.from({ length: 10000 }, (_, i) => ['field_' + i, { value: i }]));
  for (let i = 1; i <= cycles; i++) {
    const engine = new WtEngine();
    try {
      engine.compile(small);
      engine.compile(schema);
      assert.equal(engine.getSchema().field_9999.value, 9999);
      engine.compile(small);
      assert.deepEqual(engine.exportState().values, { qty: 0, price: '12.49', total: '0' });
    } finally {
      engine.destroy();
    }
    if (i === 1 || i % 5 === 0) sample('After 10k-field cycle ' + i);
  }
}

sample('After import');
sustained();
sample('After sustained edits');
churn();
sample('After destruction');
resize();
sample('After cycles');
console.log('Process peak RSS', mib(process.resourceUsage().maxRSS * 1024), 'MiB');
