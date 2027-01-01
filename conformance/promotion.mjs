import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { build } from 'esbuild';

import * as blood from '../build/blood/core/dist/external.mjs';

// Build the independent reference from source even in a clean SDK checkout.
const bundle = await build({
  entryPoints: ['packages/core/src/index.ts'],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
});
const reference = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64')
);
const edit = (path, payload) => ({ type: 'SET_VALUE', origin: 'USER', path, payload });

function run(api, seed, probe) {
  let state = seed;
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  const engine = new api.WtEngine();
  const trace = [];
  const record = (result) => trace.push([result, engine.exportState(), engine.isDecimalResult('total')]);
  let history;
  try {
    engine.compile({
      price: { precision: 'DECIMAL', value: ['12.49', '-0.01', '0.000000000000001', '999999999999.99'][seed % 4] },
      qty: { value: 1 },
      total: { rule: 'price * qty' },
    });
    for (let i = 0; i < 12; i++) {
      const command = edit('qty', (next() % 19) - 9);
      const reply = i % 3 === 0 ? engine.preview([command]) : engine.dispatch(command);
      record(reply.changes);
    }
    if (probe) {
      assert.throws(() => engine.getSchema(), /installWasm/);
      return trace;
    }
    history = new api.EngineHistory(engine);
    history.attach();
    for (let i = 0; i < 24; i++) {
      const qty = (next() % 41) - 20;
      const price = ['1.234567890123456', '-0.09', '0', '9999999999999999.99'][next() >>> 30];
      switch (i === 0 ? seed % 4 : next() >>> 29) {
        case 0:
          record(engine.getSchema());
          break;
        case 1:
          record(engine.dispatch(edit('price', price)).changes);
          break;
        case 2:
          record(engine.preview([edit('qty', qty), edit('price', price)]).changes);
          break;
        case 3:
          assert.throws(
            () =>
              engine.batch((send) => {
                send(edit('qty', qty));
                throw new Error('rollback');
              }),
            /rollback/,
          );
          record(null);
          break;
        case 4:
          record(history.undo());
          break;
        case 5:
          record(history.redo());
          break;
        case 6:
          record(engine.dispatch({ type: 'RESET', path: 'qty' }).changes);
          break;
        default:
          record(engine.dispatch(edit('qty', qty)).changes);
      }
    }
  } finally {
    history?.detach();
    engine.destroy();
  }
  return trace;
}

// Without a full module, accidental early promotion fails immediately.
for (let seed = 4; seed <= 6; seed++)
  assert.deepEqual(run(blood, seed, true), run(reference, seed, false).slice(0, 12));
blood.installWasm(await WebAssembly.compile(await readFile(new URL('../build/blood/welltaut.wasm', import.meta.url))));
for (let seed = 1; seed <= 64; seed++) {
  const expected = run(reference, seed, false);
  const actual = run(blood, seed, false);
  for (const [step, value] of expected.entries())
    assert.deepEqual(actual[step], value, 'seed ' + seed + ' step ' + step);
}
console.log('64 seeded scalar/full sessions matched TypeScript across 2,304 steps.');
