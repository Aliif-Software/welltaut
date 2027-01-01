import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntime } from '../bindings/typescript/calculate.mts';
import { checkAsync } from './async-validation.mjs';
import { checkCollections } from './collections.mjs';
import { checkDocuments } from './documents.mjs';
import { checkFunctions } from './functions.mjs';
import { checkHandles, checkLimits } from './lifetime.mjs';
import { checkLint } from './lint.mjs';
import { checkSessions } from './live.mjs';
import { checkMigrations } from './migrations.mjs';
import { WtEngine, EngineHistory } from './reference.mjs';
import { checkEditHandles, checkScalar } from './scalar.mjs';
import { scenarios } from './scenarios.mjs';
import { schemas } from './schemas.mjs';
import { checkStages } from './stages.mjs';
import { checkStates } from './states.mjs';
import { checkValidations } from './validation.mjs';
import { checkVisibility } from './visibility.mjs';

const [wasmFile, nativeFile, example] = process.argv.slice(2);
const module = await WebAssembly.compile(await readFile(wasmFile));
assert.deepEqual(WebAssembly.Module.imports(module), []);
assert.deepEqual(
  WebAssembly.Module.exports(module)
    .map(({ name }) => name)
    .filter((name) => name.startsWith('wt_'))
    .sort(),
  [
    'wt_calculate_v1',
    'wt_session_compile_v1',
    'wt_session_create_v1',
    'wt_session_dispose_v1',
    'wt_session_edit_v1',
    'wt_session_edit_v2',
    'wt_session_export_v1',
    'wt_session_numbers_v1',
    'wt_session_numbers_v2',
    'wt_session_stage_v1',
    'wt_session_submit_v1',
    'wt_session_take_v1',
  ],
);
const runtime = createRuntime(module);
const { calculate } = runtime;
const invoice = JSON.parse(await readFile(new URL('../examples/blood/invoice.json', import.meta.url), 'utf8'));
const requests = [
  invoice,
  ...schemas,
  { inputs: { deep: Array.from({ length: 64 }).reduce((value) => [value], 1) }, rules: { count: 'COUNT(deep)' } },
  {
    today: '2024-02-29',
    inputs: {},
    rules: { today: 'TODAY()', tomorrow: 'DATE_ADD(TODAY(),1)', elapsed: 'DATE_DIFF(TODAY(),"2024-03-02")' },
  },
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
function compile(request) {
  const engine = new WtEngine(request.today ? { clock: () => Date.parse(request.today + 'T00:00:00Z') } : {});
  const schema =
    request.schema ??
    Object.fromEntries([
      ...Object.entries(request.inputs ?? {}).map(([path, value]) => [path, { value }]),
      ...Object.entries(request.rules).map(([path, rule]) => [path, { rule }]),
    ]);
  try {
    for (const [path, precision] of Object.entries(request.precision ?? {})) schema[path].precision = precision;
    engine.compile(schema, request.options);
    engine.batch((dispatch) => {
      for (const { path, value } of request.edits ?? []) dispatch({ type: 'SET_VALUE', path, payload: value });
    });
    return { engine, paths: Object.keys(schema) };
  } catch (error) {
    engine.destroy();
    throw error;
  }
}

function snapshot(engine, paths) {
  const values = {},
    errors = {},
    decimals = [];
  for (const path of paths) {
    const cell = engine.getBlackboard().get(path);
    if (!cell) continue;
    if (cell.kind === 'error') errors[path] = cell.error.code;
    else {
      values[path] = cell.value;
      if (cell.decimal === true) decimals.push(path);
    }
  }
  return { ok: true, values, errors, decimals };
}

function reference(request) {
  let compiled;
  try {
    compiled = compile(request);
    return snapshot(compiled.engine, compiled.paths);
  } catch (error) {
    if (!error.code) throw error;
    return { ok: false, code: error.code };
  } finally {
    compiled?.engine.destroy();
  }
}

const malformed = [
  { rules: {}, inputs: { 'a[01].x': 3 } },
  { rules: {}, inputs: { 'x.__proto__.y': 1 } },
  { rules: {}, inputs: { x: 1 }, edits: [{ path: 'x', value: { bad: 1 } }] },
  { rules: { out: '3' }, edits: [{ path: 'out', value: 2 }] },
  { rules: {}, extra: 'unknown' },
  { rules: {}, today: '2023-02-29' },
  { rules: {}, precision: { missing: 'DECIMAL' } },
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
  await checkSessions({ runtime, nativeFile, example, directory, compile, snapshot, EngineHistory, invoice });
  await checkCollections({ runtime, example, nativeFile, directory, compile, snapshot });
  await checkMigrations({ runtime, example, nativeFile, directory });
  await checkStates({ runtime, example, nativeFile, directory, compile });
  await checkVisibility({ runtime, example, nativeFile, directory, compile });
  await checkValidations({ runtime, example, nativeFile, directory, compile });
  await checkAsync({ runtime, example, nativeFile, directory, compile });
  await checkLint({ runtime, nativeFile, example, directory });
  await checkStages({ runtime, nativeFile, example, directory });
  await checkDocuments({ runtime, nativeFile, example, directory });
  checkFunctions({ runtime, example, nativeFile });
  checkHandles(module);
  checkScalar(runtime);
  checkEditHandles(module);
  await checkLimits(runtime, example, nativeFile, directory);
  for (let i = 0; i < 200; i++) assert.deepEqual(calculate(invoice), results[0]);
  assert.throws(() => calculate({ rules: {}, inputs: { x: Infinity } }), TypeError);
  assert.throws(() => calculate({ rules: {}, inputs: { x: 'x'.repeat(1048576) } }), RangeError);
  console.log(
    `${requests.length} calculation requests and ${malformed.length} rejections matched on .NET and WASM. Repeated 200 invoice calls.`,
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}
