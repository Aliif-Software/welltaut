import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const edit = (path, value) => ({ path, value });
const commands = (edits) => edits.map(({ path, value }) => ({ type: 'SET_VALUE', path, payload: value }));

function changed(before, after, path) {
  return (
    before.errors[path] !== after.errors[path] ||
    !isDeepStrictEqual(before.values[path], after.values[path]) ||
    before.decimals.includes(path) !== after.decimals.includes(path)
  );
}

function operations(invoice) {
  const sequence = [
    { read: null },
    {
      compile: {
        schema: {
          zero: { value: 0 },
          absent: {},
          nil: { value: null },
          text: { value: 'bad' },
          arr: { value: [1] },
          ratio: { rule: '1/zero' },
          downstream: { rule: 'ratio * 2' },
          last: { rule: 'downstream+ratio' },
          missing: { rule: 'absent+1' },
          invalid: { rule: 'text / 2' },
          nullValue: { rule: 'nil+1' },
          bounds: { rule: 'arr[7]' },
          unknown: { rule: 'UNKNOWN(1)' },
          arity: { rule: 'ABS(1,2)' },
          pattern: { rule: 'MATCH(text,CONCAT("("))' },
        },
      },
    },
    { export: null },
    { compile: invoice },
    { read: ['total', 'quantity', 'total'] },
    { preview: [edit('quantity', 9)] },
    { read: null },
    { batch: [edit('quantity', 1), edit('quantity', 3)] },
    { batch: [edit('quantity', 7), edit('subtotal', 0)] },
    { compile: { rules: { x: 'z*2', z: 'x' } } },
    { read: null },
    { undo: null },
    { preview: [edit('price', '0.01')] },
    { redo: null },
    { batch: [edit('quantity', 3)] },
    { undo: null },
    { batch: [edit('quantity', 7)] },
    { redo: null },
    { read: null },
    {
      compile: {
        inputs: { n: 1, name: 'A', items: [1, 2, 3] },
        rules: { fraction: '30/n', first: 'items[0]', plus: 'fraction+1', title: 'CONCAT(name,name)' },
      },
    },
    { batch: [edit('n', 0), edit('items', [])] },
    { preview: [edit('n', 3)] },
    { read: null },
    { batch: [edit('name', '€🚲'.repeat(1000))] },
    { undo: null },
    { undo: null },
    { redo: null },
    { read: null },
  ];
  for (let i = 1; i <= 55; i++) sequence.push({ batch: [edit('n', i)] });
  for (let i = 0; i < 51; i++) sequence.push({ undo: null });
  sequence.push({ read: null }, { redo: null }, { read: ['fraction'] });
  return sequence;
}

export async function checkSessions({
  runtime,
  nativeFile,
  example,
  directory,
  compile,
  snapshot,
  EngineHistory,
  invoice,
}) {
  const sequence = operations(invoice);
  const paths = await Promise.all(
    sequence.map(async (op, i) => {
      const path = join(directory, 'session-' + i + '.json');
      await writeFile(path, JSON.stringify(op));
      return path;
    }),
  );
  const results = execFileSync('dotnet', [example, nativeFile, '--session', ...paths], {
    encoding: 'utf8',
    maxBuffer: 4_194_304,
  })
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.equal(results.length, sequence.length);
  const session = runtime.createSession();
  const independent = runtime.createSession();
  let active, history;
  let revision = 0;
  try {
    const other = independent.execute({ compile: { rules: { x: '1' } } });
    assert.equal(other.values.x, 1);
    for (const [step, op] of sequence.entries()) {
      const actual = session.execute(op);
      const label = 'live command ' + step + ' ' + Object.keys(op)[0];
      assert.deepEqual(actual, results[step], label + ' .NET vs WASM');
      if (!active && !op.compile) {
        assert.equal(actual.code, 'WT_ENGINE_NOT_COMPILED');
        continue;
      }
      let expected;
      try {
        if (op.compile) {
          const candidate = compile(op.compile);
          history?.detach();
          active?.engine.destroy();
          active = candidate;
          history = new EngineHistory(active.engine);
          history.attach();
          revision++;
          expected = snapshot(active.engine, active.paths);
        } else if ('export' in op) {
          assert.deepEqual(actual.state, active.engine.exportState(), label + ' snapshot');
        } else if ('read' in op) {
          expected = snapshot(active.engine, new Set(op.read ?? active.paths));
        } else if (op.preview) {
          const preview = active.engine.preview(commands(op.preview));
          assert.deepEqual(actual.values, preview.changes, label + ' preview values');
          assert.deepEqual(
            actual.errors,
            Object.fromEntries(Object.entries(preview.errors).map(([k, v]) => [k, v.code])),
            label + ' preview errors',
          );
        } else {
          const before = snapshot(active.engine, active.paths);
          if (op.batch) active.engine.batch((dispatch) => commands(op.batch).forEach(dispatch));
          else if ('undo' in op) history.undo();
          else history.redo();
          const after = snapshot(active.engine, active.paths);
          const changedPaths = active.paths.filter((path) => changed(before, after, path));
          expected = snapshot(active.engine, changedPaths);
          if (changedPaths.length) revision++;
        }
      } catch (error) {
        if (!error.code || error instanceof assert.AssertionError) throw error;
        assert.equal(actual.ok, false, label);
        assert.equal(actual.code, error.code, label);
        continue;
      }
      assert.equal(actual.ok, true, label);
      if (expected) {
        assert.deepEqual(actual.values, expected.values, label + ' values');
        assert.deepEqual(actual.errors, expected.errors, label + ' errors');
        assert.deepEqual(actual.decimals, expected.decimals, label + ' decimal tags');
      }
      assert.equal(actual.revision, revision, label + ' revision');
      assert.equal(actual.canUndo, history.canUndo(), label + ' undo');
      assert.equal(actual.canRedo, history.canRedo(), label + ' redo');
    }
    assert.deepEqual(independent.execute({ read: null }), other);
    assert.throws(() => session.execute({ batch: [edit('n', NaN)] }), TypeError);
  } finally {
    session.dispose();
    session.dispose();
    independent.dispose();
    history?.detach();
    active?.engine.destroy();
  }
  assert.throws(() => session.execute({ read: null }), /disposed/);
  console.log(sequence.length + ' live commands matched in .NET and WASM with reference state and history checks.');
}
