import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

import { AsyncValidationService } from '../bindings/typescript/async-validation.mts';
import { runNativeCommands } from './native-host.mjs';
import { AsyncValidationService as OriginalService, WtValidation } from './reference.mjs';

const schema = {
  show: { value: false },
  name: { value: 'good', visibility: { rule: 'show == true', onHide: 'preserve' } },
};
const field = ['name'];
const scope = { scopes: [{ kind: 'field', path: 'name' }] };
const edit = (path, value) => ({ batch: [{ path, value }] });
const register = (path) => ({ asyncValidation: { type: 'register', path } });
const begin = (path, value) => ({ asyncValidation: { type: 'begin', path, value } });
const resolve = (path, ticket, ...errors) => ({ asyncValidation: { type: 'resolve', path, ticket, errors } });
const inspect = { asyncValidation: { type: 'inspect' } };
const valid = (path) => ({ path, valid: true, errors: [], warnings: [] });

function tracedSession(runtime) {
  const underlying = runtime.createSession();
  const inputs = [],
    outputs = [];
  const session = {
    ...underlying,
    execute(command) {
      // Revision observers may issue nested reads before this call returns.
      const slot = inputs.length;
      inputs.push(structuredClone(command));
      const result = underlying.execute(command);
      outputs[slot] = structuredClone(result);
      return result;
    },
  };
  function execute(command) {
    const result = session.execute(command);
    assert.equal(result.ok, true, JSON.stringify(command).slice(0, 90) + ' ' + result.code);
    return result;
  }
  return { session, inputs, outputs, execute };
}

async function hiddenRegression(session, execute, { compile, example, nativeFile }) {
  const native = JSON.parse(execFileSync('dotnet', [example, nativeFile, '--async'], { encoding: 'utf8' }));
  const { engine } = compile({ schema });
  const validation = new WtValidation(engine);
  const original = new OriginalService(validation, { debounceMs: 0 });
  validation.setAsyncValidationSource(original);
  const service = new AsyncValidationService(session, { debounceMs: 0 });
  const calls = [];
  const check = async ({ path, value }) => {
    calls.push(value);
    return { path, valid: value === 'good', message: 'bad' };
  };
  try {
    execute({ compile: { schema } });
    service.registerAsyncValidator('name', check);
    original.registerAsyncValidator('name', check);
    const hidden = await service.validateAsync('name', 'bad');
    assert.deepEqual(hidden, await original.validateAsync('name', 'bad'));
    assert.equal(hidden.valid, true);
    assert.equal(native.hidden, true);
    assert.equal(native.hiddenCalls, 0);
    assert.deepEqual(calls, []);
    assert.deepEqual(execute(inspect), native.initial);
    assert.deepEqual(service.getResolvedResults(), []);
    assert.deepEqual(service.getPendingPaths(), []);
    engine.dispatch({ type: 'SET_VALUE', path: 'show', payload: true });
    execute(edit('show', true));
    const status = (query) => execute({ validationStatus: query }).status;
    for (const [query, expected] of [
      [field, native.exact],
      [scope, native.scoped],
    ]) {
      assert.deepEqual(status(query), validation.getValidationStatus(query));
      assert.deepEqual(status(query), expected);
      assert.equal(expected.valid, true);
    }
    assert.deepEqual(status(null).results, []);
    const first = service.validateAsync('name', 'good');
    const reference = original.validateAsync('name', 'good');
    for (const query of [null, field, scope])
      assert.deepEqual(status(query), validation.getValidationStatus(query ?? undefined));
    assert.deepEqual(await first, await reference);
    assert.equal(native.calls, 1);
    assert.deepEqual(native.cleared.pending, {});
    assert.deepEqual(native.cleared.resolved, []);
    assert.equal(native.current, true);
    assert.equal(native.late, true);
    assert.deepEqual(status(scope), native.final);
    assert.deepEqual(status(scope), validation.getValidationStatus(scope));
    execute(edit('name', 'bad'));
    engine.dispatch({ type: 'SET_VALUE', path: 'name', payload: 'bad' });
    assert.deepEqual(await service.validateAsync('name', 'bad'), await original.validateAsync('name', 'bad'));
    assert.deepEqual(await service.waitForPending(), await original.waitForPending());
    for (const query of [null, field, scope])
      assert.deepEqual(status(query), validation.getValidationStatus(query ?? undefined));
    execute(edit('show', false));
    assert.deepEqual(service.getResolvedResults(), []);
  } finally {
    service.destroy();
    original.destroy();
    validation.destroy();
    engine.destroy();
  }
}

async function hostScheduling(session, execute) {
  execute({ compile: { schema: { x: { value: 1 }, y: { value: 2 }, z: { value: [1] } } } });
  const service = new AsyncValidationService(session, { debounceMs: 0, timeoutMs: 2000 });
  const started = Promise.withResolvers();
  const held = Promise.withResolvers();
  let calls = 0;
  service.registerAsyncValidator('x', async ({ path, signal }) => {
    calls++;
    if (calls === 1) {
      started.resolve(signal);
      return held.promise;
    }
    return { path, valid: false, message: 'newer' };
  });
  const stale = service.validateAsync('x', 1);
  const signal = await started.promise;
  execute({ preview: [{ path: 'x', value: 42 }] });
  execute(edit('y', 3));
  assert.equal(signal.aborted, false);
  const latest = service.validateAsync('x', 1);
  assert.equal(signal.aborted, true);
  assert.deepEqual(await stale, valid('x'));
  assert.equal((await latest).errors[0].message, 'newer');
  held.resolve({ path: 'x', valid: true });
  await Promise.resolve();
  assert.equal(service.getResolvedResults()[0].valid, false);
  const pending = service.validateAsync('x', 1);
  execute(edit('x', 3));
  assert.deepEqual(await pending, valid('x'));
  assert.deepEqual(service.getResolvedResults(), []);
  const original = [1];
  service.registerAsyncValidator('z', async ({ path, value }) => {
    value.push(2);
    return { path, valid: false };
  });
  service.registerAsyncValidator('z', async ({ value }) => {
    assert.deepEqual(value, [1]);
    throw new Error('offline');
  });
  const copy = service.validateAsync('z', original);
  original[0] = 4;
  assert.deepEqual(
    (await copy).errors.map((e) => e.message),
    ['Async validation failed', 'Async validation error: Error: offline'],
  );
  service.destroy();
  const timers = new AsyncValidationService(session, { debounceMs: 0, timeoutMs: 10 });
  let removedCalls = 0;
  let blocked;
  timers.registerAsyncValidator('x', ({ signal }) => {
    blocked = signal;
    const removed = () => {
      removedCalls++;
    };
    signal.addEventListener('abort', removed);
    signal.removeEventListener('abort', removed);
    signal.addEventListener('abort', () => {
      throw new Error('throwing abort listener');
    });
    signal.onabort = () => {
      throw new Error('throwing abort property');
    };
    return new Promise(() => {});
  });
  const logged = [];
  const originalError = console.error;
  try {
    console.error = (message, error) => logged.push([message, error.message]);
    assert.equal((await timers.validateAsync('x', 3)).errors[0].message, 'Async validation timed out');
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(logged.map(([, detail]) => detail).sort(), ['throwing abort listener', 'throwing abort property']);
  assert.equal(blocked.aborted, true);
  assert.equal(removedCalls, 0);
  timers.destroy();
}

function tickets(execute) {
  const pending = (path, ticket) => {
    const result = execute({ asyncValidation: { type: 'pending', path, ticket } });
    assert.ok(!Object.hasOwn(result, 'resolved'));
    return result.pending;
  };
  const request = { schema: { x: { value: 1 }, rows: { collection: { itemSchema: { y: { value: 2 } } } } } };
  const append = { type: 'APPEND_ITEM', path: 'rows' };
  execute({ compile: request });
  execute(register('x'));
  const x = execute(begin('x', 1)).ticket;
  execute({ batch: [append] });
  assert.equal(execute(inspect).pending.x, x);
  const path = 'rows[0].y';
  execute(register(path));
  const y = execute(begin(path, 2)).ticket;
  assert.equal(pending(path, y), true);
  assert.equal(pending('x', y), false);
  execute({ batch: [{ type: 'REMOVE_ITEM', path: 'rows', index: 0 }, append] });
  assert.equal(pending(path, y), false);
  assert.equal(execute(resolve(path, y, 'retired')).accepted, false);
  execute({ undo: null });
  assert.equal(execute(resolve(path, y, 'restored')).accepted, false);
  assert.equal(execute(resolve('x', x)).accepted, true);
  const old = execute(begin('x', 1)).ticket;
  execute({ compile: request });
  const current = execute(begin('x', 1)).ticket;
  assert.ok(current > old);
  assert.equal(pending('x', old), false);
  assert.equal(pending('x', current), true);
  assert.equal(execute(resolve('x', old, 'late')).accepted, false);
  execute({ asyncValidation: { type: 'cancel', path: 'x', ticket: old } });
  assert.equal(execute(inspect).pending.x, current);
  assert.equal(execute(resolve('x', current)).accepted, true);
  assert.equal(pending('x', current), false);
  assert.equal(execute(resolve('x', current, 'duplicate')).accepted, false);
  assert.deepEqual(execute(inspect).resolved, [valid('x')]);
}

export async function checkAsync(options) {
  const { runtime, example, nativeFile, directory } = options;
  const { session, inputs, outputs, execute } = tracedSession(runtime);
  try {
    await hiddenRegression(session, execute, options);
    await hostScheduling(session, execute);
    tickets(execute);
    const native = await runNativeCommands(inputs, example, nativeFile, directory, 'validation-async-');
    for (const [i, out] of outputs.entries()) assert.deepEqual(native[i], out, 'async replay ' + i);
    const late = new AsyncValidationService(session);
    const abandoned = late.validateAsync('x', 1);
    session.dispose();
    assert.deepEqual(await abandoned, valid('x'));
    assert.deepEqual(late.getPendingPaths(), []);
    console.log(
      native.length + ' async commands matched on both hosts, with zero hidden callbacks and stale ticket rejection.',
    );
  } finally {
    session.dispose();
  }
}
