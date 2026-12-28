import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

import { Engine } from '../bindings/typescript/engine.mts';
import { WtValidation } from '../bindings/typescript/validation.mts';

export function checkFunctions({ runtime, nativeFile, example }) {
  const engine = new Engine(runtime);
  const inputs = [];
  const revisions = [];
  engine.session.onRevision((revision) => revisions.push(revision));
  engine.registerFunction('TWICE', { kind: 'exact', count: 1 }, ([n]) => {
    inputs.push(n);
    if (n === -1) throw new Error('Rejected input');
    if (n < 0) return { ok: false, error: { code: 'EVAL_INVALID_ARGUMENTS', message: 'Expected nonnegative input' } };
    return n * 2;
  });
  const session = engine.session;
  const edit = (value) => [{ path: 'n', value }];
  try {
    const initial = session.execute({
      compile: { schema: { n: { value: 3 }, total: { rule: 'TWICE(TWICE(n)) + IF(false,TWICE(9),0)' } } },
    });
    const preview = session.execute({ preview: edit(5) });
    assert.throws(() => session.execute({ batch: edit(-1) }), /Rejected input/);
    const unchanged = session.execute({ read: null });
    const diagnostic = session.execute({ batch: edit(-2) });
    const changed = session.execute({ batch: edit(7) });
    assert.deepEqual(unchanged, initial);
    assert.equal(initial.values.total, 12);
    assert.equal(preview.values.total, 20);
    assert.equal(changed.values.total, 28);
    assert.equal(diagnostic.errors.total, 'EVAL_INVALID_ARGUMENTS');
    assert.deepEqual(inputs, [3, 6, 5, 10, -1, -2, 7, 14]);
    assert.deepEqual(revisions, [1, 2, 3]);
    const native = JSON.parse(execFileSync('dotnet', [example, nativeFile, '--functions'], { encoding: 'utf8' }));
    assert.deepEqual(native, { inputs, initial, preview, rejected: true, unchanged, diagnostic, changed });

    const validation = new WtValidation(engine);
    engine.compile({
      n: { value: 2, validations: [{ rule: 'TWICE(n) == 4', message: 'Expected two' }] },
      total: { rule: 'TWICE(n)' },
      arity: { rule: 'TWICE(TWICE(123),0)' },
      note: { value: 'kept', visibility: { rule: 'TWICE(n) > 1', onHide: 'preserve' } },
      items: { collection: { itemSchema: { x: { value: 1 }, y: { rule: 'TWICE(x)' } } } },
    });
    assert.equal(engine.getBlackboard().get('arity').error.code, 'EVAL_INVALID_ARGUMENTS');
    assert.ok(!inputs.includes(123));
    assert.ok(validation.validateField('n').valid);
    assert.ok(!validation.validateFieldValue('n', 4).valid);
    const before = engine.exportState();
    assert.throws(() => engine.execute([{ type: 'APPEND_ITEM', path: 'items', payload: { x: -1 } }]), /Rejected input/);
    assert.deepEqual(engine.exportState(), before);
    assert.throws(() => engine.dispatch({ type: 'SET_VALUE', path: 'n', payload: -1 }), /Rejected input/);
    assert.deepEqual(engine.exportState(), before);
    assert.ok(engine.isFieldVisible('note'));
    engine.appendItem('items', { x: 5 });
    assert.equal(engine.explain('items[0].y').value, 10);
    assert.ok(session.execute({ undo: null }).ok);
    assert.deepEqual(engine.exportState(), before);
    assert.ok(session.execute({ redo: null }).ok);
    assert.equal(engine.explain('items[0].y').value, 10);
    validation.destroy();
  } finally {
    engine.destroy();
  }
  console.log('Host functions passed nested, lazy, exception, diagnostic and recovery checks in .NET and WASM.');
}
