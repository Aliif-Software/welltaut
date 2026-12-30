import { readFileSync, readSync } from 'node:fs';

const [, , source, expected, modulePath] = process.argv;
const { WtEngine } = await import(modulePath);
function sampleMemory() {
  console.log('ready');
  if (readSync(0, Buffer.alloc(1)) !== 1) throw new Error('Missing benchmark acknowledgement');
}

function graph(path) {
  const fields = JSON.parse(readFileSync(path, 'utf8'));
  const pairs = Object.keys(fields).length / 2;
  const engine = new WtEngine();
  try {
    function edits(from, to) {
      for (let i = from; i < to; i++) {
        const index = i % pairs;
        const change = engine.dispatch({ type: 'SET_VALUE', origin: 'USER', path: 'in_' + index, payload: 500 + i });
        if (change.changes['out_' + index] !== 1001 + 2 * i) throw new Error('Bad graph edit');
      }
    }
    const start = performance.now();
    engine.compile(fields);
    const compiled = performance.now();
    edits(0, 100);
    const edited = performance.now();
    sampleMemory();
    const resumed = performance.now();
    edits(100, 1100);
    const warm = performance.now() - resumed;
    if (fields.in_0.value !== 0 || engine.getBlackboard().get('out_' + (1099 % pairs)).value !== 3199)
      throw new Error('Bad final value');
    console.log(compiled - start, edited - compiled, warm);
  } finally {
    engine.destroy();
  }
}

function invoices() {
  const schema = JSON.parse(source);
  const totals = JSON.parse(expected);
  function check(value, qty) {
    if (value !== totals[qty - 2]) throw new Error('Unexpected total ' + value);
  }

  function invoice() {
    const engine = new WtEngine();
    try {
      engine.compile(schema);
      check(engine.exportState().values.total, 3);
    } finally {
      engine.destroy();
    }
  }

  invoice();
  sampleMemory();
  const start = performance.now();
  for (let i = 0; i < 100; i++) invoice();
  const repeat = performance.now() - start;

  const engine = new WtEngine();
  try {
    engine.compile(schema);
    function edit(i) {
      const qty = 2 + (i % 2);
      const result = engine.dispatch({ type: 'SET_VALUE', path: 'qty', origin: 'USER', payload: qty });
      check(result.changes.total, qty);
    }
    for (let i = 0; i < 100; i++) edit(i);
    const before = performance.now();
    for (let i = 0; i < 1000; i++) edit(i);
    console.log(repeat, performance.now() - before);
  } finally {
    engine.destroy();
  }
}

if (source === 'graph') graph(expected);
else invoices();
