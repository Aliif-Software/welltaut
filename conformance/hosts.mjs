import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createCalculator } from '../bindings/typescript/calculate.mts';
import { WtEngine } from './reference.mjs';
import { scenarios } from './scenarios.mjs';

const [wasmFile, nativeFile, example] = process.argv.slice(2);
const module = await WebAssembly.compile(await readFile(wasmFile));
assert.deepEqual(WebAssembly.Module.imports(module), []);
assert.deepEqual(
  WebAssembly.Module.exports(module)
    .map(({ name }) => name)
    .filter((name) => name.startsWith('wt_')),
  ['wt_calculate_v1'],
);
const calculate = createCalculator(module);
const invoice = JSON.parse(await readFile(new URL('../examples/blood/invoice.json', import.meta.url), 'utf8'));
const requests = [
  invoice,
  ...scenarios.map(({ inputs, rules, decimal = [], standard = [], edits }) => ({
    inputs,
    rules,
    precision: Object.fromEntries([
      ...decimal.map((path) => [path, 'DECIMAL']),
      ...standard.map((path) => [path, 'STANDARD']),
    ]),
    edits: edits.map(([path, value]) => ({ path, value })),
  })),
  { inputs: { message: '€🚲'.repeat(900) }, rules: { copy: 'message', twice: 'CONCAT(message,message)' } },
  { inputs: { lines: [1, null, 3] }, rules: { count: 'COUNT(lines)', total: 'SUM(lines)', mean: 'AVG(lines)' } },
  { inputs: { v: 0 }, rules: { bad: '1/v', alsoBad: 'bad * 5', ok: 'IF(v == 0,0,1/v)' } },
];
function reference(request) {
  const engine = new WtEngine();
  try {
    const schema = Object.fromEntries([
      ...Object.entries(request.inputs).map(([path, value]) => [path, { value }]),
      ...Object.entries(request.rules).map(([path, rule]) => [path, { rule }]),
    ]);
    for (const [path, precision] of Object.entries(request.precision ?? {})) schema[path].precision = precision;
    engine.compile(schema);
    engine.batch((dispatch) => {
      for (const { path, value } of request.edits ?? []) dispatch({ type: 'SET_VALUE', path, payload: value });
    });
    const values = {},
      errors = {},
      decimals = [];
    for (const path of Object.keys(schema)) {
      const cell = engine.getBlackboard().get(path);
      if (cell.kind === 'error') errors[path] = cell.error.code;
      else {
        values[path] = cell.value;
        if (cell.decimal === true) decimals.push(path);
      }
    }
    return { ok: true, values, errors, decimals };
  } catch (error) {
    if (!error.code) throw error;
    return { ok: false, code: error.code };
  } finally {
    engine.destroy();
  }
}
const malformed = [
  { rules: {}, inputs: { 'a[01].x': 3 } },
  { rules: {}, inputs: { 'x.__proto__.y': 1 } },
  { rules: {}, inputs: { x: 1 }, edits: [{ path: 'x', value: { bad: 1 } }] },
  { rules: { out: '3' }, edits: [{ path: 'out', value: 2 }] },
  { rules: {}, extra: 'unknown' },
];
const all = [...requests, ...malformed];
const directory = await mkdtemp(join(tmpdir(), 'welltaut-host-check-'));
try {
  const paths = await Promise.all(
    all.map(async (request, i) => {
      const path = join(directory, i + '.json');
      await writeFile(path, JSON.stringify(request));
      return path;
    }),
  );
  const results = execFileSync('dotnet', [example, nativeFile, ...paths], { encoding: 'utf8' })
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.equal(results.length, all.length);
  for (const [i, request] of all.entries()) {
    const actual = calculate(request);
    assert.deepEqual(actual, results[i], `WASM vs .NET response ${i}`);
    if (i >= requests.length) {
      assert.equal(actual.ok, false, `malformed request ${i}`);
      continue;
    }
    const expected = reference(request);
    if (!expected.ok) {
      assert.equal(actual.ok, false);
      assert.equal(actual.code, expected.code);
      continue;
    }
    assert.deepEqual(actual, expected, `TypeScript reference response ${i}`);
  }
  assert.equal(results[0].values.total, '89.96');
  for (let i = 0; i < 200; i++) assert.deepEqual(calculate(invoice), results[0]);
  assert.throws(() => calculate({ rules: {}, inputs: { x: Infinity } }), TypeError);
  assert.throws(() => calculate({ rules: {}, inputs: { x: 'x'.repeat(1048576) } }), RangeError);
  console.log(
    `${requests.length} calculation requests and ${malformed.length} rejections matched on .NET and WASM. Repeated 200 invoice calls.`,
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}
