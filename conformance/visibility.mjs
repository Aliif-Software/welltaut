import assert from 'node:assert/strict';

import { runNativeCommands } from './native-host.mjs';
import { EngineHistory } from './reference.mjs';
import { rows } from './schemas.mjs';

const visible = (rule, onHide = 'preserve') => ({ rule, onHide });
const set = (path, payload) => ({ type: 'SET_VALUE', path, payload });
const batch = (...ops) => ({ batch: ops });
const compileSchema = (schema, options = {}) => ({ compile: { schema, options } });

function cascade(count, hidden) {
  const schema = { trigger: { value: hidden ? 0 : 1 } };
  const changes = [];
  for (let i = count; i > 0; i--) {
    const path = 'f' + i;
    const rule = i === 1 ? 'trigger == 1' : 'COALESCE(f' + (i - 1) + ', 0) >= 2';
    schema[path] = { value: 2, visibility: visible(rule, 'reset') };
    changes.push(set(path, 3));
  }
  changes.push(set('trigger', 0));
  return [compileSchema(schema), batch(...changes)];
}

function operations() {
  const sequence = [];
  for (const mode of ['preserve', 'omit', 'reset']) {
    sequence.push(
      compileSchema({
        show: { value: false },
        x: { value: 5, visibility: visible('show', mode) },
        y: { rule: 'COALESCE(x,0)+1' },
        other: { value: 1, visibility: visible('x == 5') },
        err: { value: 40, visibility: visible('x', mode) },
        bad: { value: 2, visibility: visible('show ? true : 2/0', mode) },
        calc: { rule: 'y*2', visibility: visible('show', mode) },
        grandchild: { value: 3, visibility: visible('y>1', mode) },
      }),
      { visibility: ['show', 'bad', 'calc'] },
      { preview: [set('show', true)] },
      batch(set('show', true), set('show', false)),
      batch(set('show', true)),
      batch(set('x', 7)),
      batch(set('show', false)),
      { undo: null },
      { redo: null },
      batch(set('show', true), set('y', 1)),
      batch(set('x', 8)),
      batch(set('show', true)),
    );
  }
  sequence.push(
    compileSchema({ x: { value: 1, visibility: visible('x > 0') } }),
    compileSchema({ x: { value: 1, visibility: visible('y > 0') }, y: { rule: 'x+1' } }),
    compileSchema({ items: rows({ x: { visibility: visible('y > 0') }, y: { rule: 'x+1' } }) }),
    compileSchema({ x: { visibility: visible('MATCH("x","[")') } }),
    compileSchema({ x: { visibility: visible('missing') } }),
    compileSchema(
      {
        trigger: { value: 1 },
        items: rows({
          x: { value: 10, visibility: visible('$position == 0 && trigger == 1', 'omit') },
          y: { rule: 'COALESCE(x,0)*2', visibility: visible('x > 1') },
        }),
        sum: { rule: 'SUM(items[*].x)' },
        top: { value: 'yes', visibility: visible('SUM(items[*].x) > 15') },
      },
      { positionBindings: true },
    ),
    batch({ type: 'APPEND_ITEM', path: 'items' }, { type: 'APPEND_ITEM', path: 'items', payload: { x: 20 } }),
    batch({ type: 'MOVE_ITEM', path: 'items', rowKey: 'items#2', toPosition: 0 }),
    batch(set('trigger', 0)),
    { preview: [set('trigger', 1)] },
    batch(set('items[0].x', 1)),
    batch({ type: 'REMOVE_ITEM', path: 'items', index: 0 }),
    { undo: null },
    { redo: null },
    ...cascade(10, false),
    ...cascade(11, false),
    cascade(11, true)[0],
    compileSchema({
      price: { value: '0.1', precision: 'DECIMAL' },
      tax: { value: 0.2, visibility: visible('price+0.2 == 0.3') },
      total: { rule: 'tax + 1', visibility: visible('price > 0') },
    }),
  );
  return sequence.flatMap((op) => [op, { visibility: null }, { export: null }]);
}

function compareVisibility(actual, engine, selection, label) {
  const paths = selection ?? Object.keys(engine.getSchema());
  const states = {},
    errors = {};
  for (const path of paths) {
    states[path] = engine.isFieldVisible(path);
    const issue = engine.getVisibilityError(path);
    if (issue) errors[path] = issue;
  }
  assert.deepEqual(actual.visibility, states, label + ' visible');
  assert.deepEqual(actual.visibilityErrors, errors, label + ' diagnostics');
}

export async function checkVisibility({ runtime, example, nativeFile, directory, compile }) {
  const sequence = operations();
  const native = await runNativeCommands(sequence, example, nativeFile, directory, 'visibility-');
  const session = runtime.createSession();
  let engine, history, event;
  let rejected = 0;
  try {
    for (const [i, op] of sequence.entries()) {
      const actual = session.execute(op);
      const label = 'visibility step ' + i + ' ' + JSON.stringify(op).slice(0, 100);
      assert.deepEqual(actual, native[i], label + ' hosts');
      event = undefined;
      try {
        if (op.compile) {
          const next = compile(op.compile);
          history?.detach();
          engine?.destroy();
          engine = next.engine;
          history = new EngineHistory(engine);
          history.attach();
          engine.subscribe((cs) => {
            event = cs;
          });
        } else if (op.preview) event = engine.preview(op.preview);
        else if (op.batch) event = engine.batch((send) => op.batch.forEach(send));
        else if ('undo' in op) history.undo();
        else if ('redo' in op) history.redo();
        else if ('visibility' in op) compareVisibility(actual, engine, op.visibility, label);
        else assert.deepEqual(actual.state, engine.exportState(), label + ' state');
      } catch (error) {
        if (!error.code || error.code === 'ERR_ASSERTION') throw error;
        assert.equal(actual.ok, false, label + ' ' + error.message);
        assert.equal(actual.code, error.code, label);
        rejected++;
        continue;
      }
      assert.equal(actual.ok, true, label + ' ' + actual.code + ' ' + actual.path);
      if (event) {
        assert.deepEqual(actual.values, event.changes, label + ' changes');
        assert.deepEqual(actual.visibilityChanges ?? {}, event.visibilityChanges ?? {}, label + ' changes');
        assert.deepEqual(actual.visibilityErrorChanges ?? {}, event.visibilityErrorChanges ?? {}, label + ' errors');
      }
      assert.equal(actual.canUndo, history.canUndo(), label + ' undo');
      assert.equal(actual.canRedo, history.canRedo(), label + ' redo');
    }
  } finally {
    history?.detach();
    engine?.destroy();
    session.dispose();
  }
  console.log(
    sequence.length + ' visibility commands and snapshots matched with ' + rejected + ' expected rejections.',
  );
}
