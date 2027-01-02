import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as blood from '../build/blood/core/dist/index.mjs';
import * as reference from './reference.mjs';

const set = (path, payload) => ({ type: 'SET_VALUE', path, payload });

// Run the original public API and the staged distribution independently.
// The other SDK consumers return these same observations in their own idioms.
async function exercise({ EngineTransitions, WtEngine, EngineHistory, WtValidation, AsyncValidationService }, schema) {
  const engine = new WtEngine();
  const history = new EngineHistory(engine);
  const validation = new WtValidation(engine);
  const remote = new AsyncValidationService(validation, { debounceMs: 0 });
  validation.setAsyncValidationSource(remote);
  const lifecycle = [];
  const order = [];
  const events = [];
  const checks = [];
  const result = { lifecycle, events, checks };
  try {
    engine.registerFunction('TWICE', { kind: 'exact', count: 1 }, ([n]) => n * 2);
    validation.registerValidator('underLimit', (value) => value <= 3);
    engine.registerPlugin({
      name: 'pricing',
      init() {
        lifecycle.push('init');
      },
      onCompile() {
        lifecycle.push('compile');
      },
      deriveCommands(command, view) {
        order.push(command.path);
        if (command.path === 'qty') {
          if (command.payload < 0) return [set('total', 0)];
          return [set('fee', view.getValue('line').value + 1), set('tax', 3)];
        }
        return command.path === 'fee' ? [set('discount', 1)] : [];
      },
      afterTransaction() {
        lifecycle.push('commit');
      },
      onDestroy() {
        lifecycle.push('destroy');
      },
    });
    engine.compile(schema);
    history.attach();
    remote.registerAsyncValidator('code', async ({ path, value }) => {
      checks.push(value);
      return { path, valid: value !== 'taken', message: 'In use' };
    });
    const total = () => engine.explain('total').value;
    result.initial = total();
    const stop = engine.subscribe((change) => events.push(change.changes.total));
    result.preview = engine.preview([set('qty', 5)]).changes.total;
    result.afterPreview = total();
    order.length = 0;
    result.committed = engine.dispatch(set('qty', 4)).changes.total;
    result.order = order.slice();
    try {
      engine.dispatch(set('qty', -1));
    } catch (error) {
      result.rejected = error.code;
    }
    result.afterFailure = total();
    stop();
    result.localValid = validation.validateField('qty').valid;
    history.undo();
    result.undo = total();
    history.redo();
    result.redo = total();
    await remote.validateAsync('code', 'taken');
    result.hiddenCalls = checks.length;
    engine.dispatch(set('show', true));
    result.remoteValid = (await remote.validateAsync('code', 'taken')).valid;
    const updates = { count: 'next' };
    const steps = new EngineTransitions(validation, {
      step: { updates, condition: 'can' },
      advance: { updates },
      reject: { updates: { qty: 'line' } },
    });
    result.trial = steps.previewTransition('step').changes.count;
    result.step = steps.transition('step').changes.count;
    result.stopped = steps.repeat('step', 4);
    try {
      steps.repeat('advance', 4);
    } catch (error) {
      result.completed = error.executedCount;
    }
    assert.throws(() => steps.transition('reject'), /validation/);
    result.count = engine.explain('count').value;
    result.quantity = engine.explain('qty').value;
    steps.destroy();
  } finally {
    history.detach();
    remote.destroy();
    validation.destroy();
    engine.destroy();
  }
  return result;
}

export async function extensionTrace(schemaFile) {
  const schema = JSON.parse(await readFile(schemaFile, 'utf8'));
  const expected = await exercise(reference, schema);
  assert.deepEqual(expected, {
    initial: 4,
    preview: 23,
    afterPreview: 4,
    committed: 19,
    order: ['qty', 'fee', 'discount', 'tax'],
    rejected: 'WT_READONLY_COMPUTED_FIELD',
    afterFailure: 19,
    localValid: false,
    undo: 4,
    redo: 19,
    hiddenCalls: 0,
    remoteValid: false,
    checks: ['taken'],
    events: [19],
    trial: 1,
    step: 1,
    stopped: 0,
    completed: 1,
    count: 2,
    quantity: 4,
    lifecycle: ['init', 'compile', 'commit', 'commit', 'commit', 'commit', 'commit', 'commit', 'destroy'],
  });
  assert.deepEqual(await exercise(blood, schema), expected);
  return expected;
}

export function checkPythonBindings({ python, sdk, dir, env, trace, version }) {
  const target = join(dir, 'site-packages');
  const wheel = join(sdk, 'python', 'welltaut-' + version + '-py3-none-any.whl');
  execFileSync(
    'uv',
    ['pip', 'install', '--python', python, '--no-cache', '--offline', '--no-deps', '--target', target, wheel],
    {
      env,
      cwd: dir,
      stdio: 'pipe',
    },
  );
  const binary = readFileSync(join(target, 'welltaut/welltaut.wasm'));
  assert.ok(binary.equals(readFileSync(join(sdk, 'welltaut.wasm'))), 'Wheel uses a different engine');
  const options = { env: { ...env, PYTHONPATH: target }, cwd: sdk, encoding: 'utf8' };
  const output = execFileSync(python, ['-B', 'examples/blood/extensions.py'], options);
  assert.deepEqual(JSON.parse(output), trace);
  execFileSync(python, ['-B', fileURLToPath(new URL('./extensions_python.py', import.meta.url))], options);
}

export function checkCBindings({ run, origin, trace }) {
  const prefix = process.env.JSON_C_PREFIX ?? ['/opt/homebrew/opt/json-c', '/usr/local/opt/json-c'].find(existsSync);
  const flags = prefix ? ['-I' + join(prefix, 'include'), '-L' + join(prefix, 'lib')] : [];
  const compiler = process.env.CC || 'cc';
  const checks = ['-std=c11', '-Wall', '-Wextra', '-Wpedantic', '-Werror', '-Ibindings/c'];
  if (process.env.WT_C_SANITIZERS === '1')
    checks.push('-O1', '-g', '-fno-omit-frame-pointer', '-fsanitize=address,undefined');
  const compile = (source, program) =>
    run(compiler, [
      ...checks,
      '-I.',
      ...flags,
      source,
      'bindings/c/async_validation.c',
      'bindings/c/commands.c',
      'bindings/c/engine.c',
      'bindings/c/json.c',
      'bindings/c/transactions.c',
      'bindings/c/transport.c',
      'bindings/c/validation.c',
      '-ljson-c',
      './welltaut.native',
      '-Wl,-rpath,' + origin,
      '-o',
      program,
    ]);
  compile('examples/blood/extensions.c', 'extensions');
  assert.deepEqual(JSON.parse(run('./extensions', ['examples/blood/extensions.json'])), trace);
  compile(fileURLToPath(new URL('./extensions-c.c', import.meta.url)), 'extension-guards');
  run('./extension-guards', []);
  // The opaque value API must compile with no json-c headers on the include path.
  run(compiler, [...checks, '-c', fileURLToPath(new URL('./opaque-c.c', import.meta.url)), '-o', 'opaque.o']);
  compile('opaque.o', 'opaque');
  run('./opaque', []);
}
