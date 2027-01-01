// Exercise the public SDK with explicit expectations independent of the reference implementation.
import assert from 'node:assert/strict';

const m = process.argv.includes('--browser')
  ? await import('../build/blood/core/dist/browser.mjs')
  : await import('../build/blood/core/dist/index.mjs');
const one = { kind: 'exact', count: 1 };
const set = (path, payload) => ({ type: 'SET_VALUE', path, payload });
function run(options, test) {
  const engine = new m.WtEngine({ clock: () => 0, logger: {}, ...options });
  try {
    test(engine);
  } finally {
    engine.destroy();
  }
}

run({}, (engine) => {
  engine.compile({ a: { value: 1 }, b: { rule: 'a + 1' }, c: { rule: 'b + 1' } });
  const patch = (path, rule) => ({ type: 'PATCH_METADATA', path, payload: { rule } });
  assert.throws(() => engine.batch((send) => send(patch('a', 'c'))), { code: 'COMPILE_CYCLE_DETECTED' });
  assert.equal(engine.getBlackboard().get('a').value, 1);
});

for (const rule of ['rows', 'rows[0]', 'rows[0][1]', 'meta']) {
  run({}, (engine) => {
    assert.throws(
      () =>
        engine.compile({
          rows: { collection: { itemSchema: { x: { value: 1 } } } },
          meta: { group: true },
          bad: { rule },
        }),
      { code: 'COMPILE_UNDEFINED_IDENTIFIER' },
    );
  });
}
run({}, (engine) => {
  engine.compile({
    lines: { collection: { itemSchema: { price: { precision: 'DECIMAL', value: '1.50' } } } },
    copy: { rule: 'lines[*].price' },
  });
  engine.appendItem('lines');
  engine.dispatch({ type: 'PATCH_METADATA', path: 'copy', payload: { rule: undefined, precision: 'STANDARD' } });
  assert.deepEqual(engine.explain('copy').value, ['1.5']);
  assert.deepEqual(engine.dispatch(set('copy', ['1.5'])).changes, {});
});

run({}, (engine) => {
  engine.compile({ bad: { value: 1 } });
  engine.dispatch({ type: 'DELETE', path: 'bad' });
  assert.throws(() => engine.dispatch({ type: 'PATCH_METADATA', path: 'bad', payload: { precision: 'DECIMAL' } }), {
    code: 'COMPILE_INVALID_METADATA',
  });
});
const queuedErrors = [];
run({ onQueuedDispatchError: (_, error) => queuedErrors.push(error.code) }, (engine) => {
  class Row {
    x = 2;
  }
  engine.compile({ x: { value: 1 }, rows: { collection: { itemSchema: { x: { value: 1 } } } } });
  const stop = engine.subscribe(() => {
    stop();
    engine.dispatch({ type: 'APPEND_ITEM', path: 'rows', payload: new Row() });
    engine.dispatch(set('x', () => 0));
    engine.dispatch(set('x', Symbol()));
  });
  engine.dispatch(set('x', 2));
  assert.deepEqual(queuedErrors, Array(3).fill('WT_INVALID_COMMAND'));
});

run({}, (engine) => {
  engine.compile({
    matrix: {
      value: [
        [1, 2],
        [3, 4],
      ],
    },
    total: { rule: 'SUM_IF(matrix, $item[0] > 1, $item[1])' },
  });
  assert.equal(engine.exportState().values.total, 4);
  assert.throws(() => engine.compile({ x: { rule: '$item + 1' } }), { code: 'COMPILE_UNDEFINED_IDENTIFIER' });
});

run({}, (engine) => {
  engine.compile({ x: { value: 1 } });
  let reads = 0;
  const preview = engine.preview([
    {
      type: 'SET_VALUE',
      path: 'x',
      get payload() {
        reads++;
        engine.getSchema();
        return 2;
      },
    },
  ]);
  assert.equal(preview.changes.x, 2);
  assert.equal(reads, 1);
  assert.equal(engine.exportState().values.x, 1);
});

run({}, (engine) => {
  const validation = new m.WtValidation(engine);
  engine.compile({ x: { value: 1, validations: [{ rule: 'x > 5', message: 'gt5' }] } });
  engine.batch((send) => {
    send(set('x', 10));
    const slice = validation.getFieldSlice('x');
    assert.equal(slice.value, 10);
    assert.equal(slice.validation.valid, true);
  });
});

const historyBoard = new m.InMemoryBlackboard();
run({ blackboard: historyBoard }, (engine) => {
  engine.compile({ x: { value: 1 }, double: { rule: 'x*2' } });
  const history = new m.EngineHistory(engine, { autoCheckpoint: true });
  history.attach();
  try {
    engine.dispatch(set('x', 2));
    const write = historyBoard.set.bind(historyBoard);
    const before = historyBoard.snapshot();
    historyBoard.set = (path, node) => {
      write(path, node);
      if (path === 'double' && node.value === 2) throw new Error('history write failed');
    };
    assert.throws(() => history.undo(), /history write failed/);
    assert.deepEqual(historyBoard.snapshot(), before);
    assert.equal(engine.exportState().values.x, 2);
    historyBoard.set = write;
    assert.equal(history.undo(), true);
    assert.equal(historyBoard.get('double').value, 2);
    assert.equal(history.redo(), true);
    assert.equal(historyBoard.get('double').value, 4);
  } finally {
    history.detach();
  }
});

run({}, (engine) => {
  engine.compile(
    {
      items: {
        collection: {
          itemSchema: {
            v: { rule: '$position == 0 ? 10 : 20', visibility: { rule: 'false', onHide: 'omit' } },
            guard: { value: 'secret', visibility: { rule: 'v > 15', onHide: 'preserve' } },
          },
        },
      },
    },
    { positionBindings: true },
  );
  engine.appendItem('items');
  engine.appendItem('items');
  engine.moveItemByKey('items', engine.getCollectionRowKey('items', 0), 1);
  assert.equal(engine.isFieldVisible('items[0].guard'), true);
  assert.equal(engine.isFieldVisible('items[1].guard'), false);
});

run({}, (engine) => {
  engine.compile({ '😀.x': { value: 1 }, '\uf900.x': { value: 2 } });
  const state = engine.exportState();
  assert.deepEqual(state.presentContainers, ['😀', '\uf900']);
  engine.importState(state);
  assert.deepEqual(engine.exportState(), state);
});

const registry = m.FunctionRegistry.createWithBuiltins();
registry.register({ name: 'LAZY', arity: one, mode: 'lazy', evaluate: ([node], ctx) => ctx.evaluate(node) });
run({ registry, decimal: { divisionScale: 2 } }, (engine) => {
  engine.compile({
    lines: { collection: { itemSchema: { price: { value: '1.20', precision: 'DECIMAL' } } } },
    fraction: { rule: 'LAZY(SUM(lines[*].price)/7)', precision: 'DECIMAL' },
  });
  engine.appendItem('lines');
  engine.appendItem('lines', { price: '1.11' });
  assert.equal(engine.explain('fraction').value, '0.33');
  engine.removeItem('lines', 0);
  assert.equal(engine.explain('fraction').value, '0.16');
});

const blackboard = new m.InMemoryBlackboard();
run({ blackboard }, (engine) => {
  engine.compile({ a: { value: 1 }, b: { value: 2 }, total: { rule: 'a+b' } });
  const before = engine.exportState();
  const snapshot = blackboard.snapshot.bind(blackboard);
  const initial = snapshot();
  let copies = 0;
  blackboard.snapshot = () => {
    copies++;
    return snapshot();
  };
  let published = 0;
  engine.subscribe(() => published++);
  const write = blackboard.set.bind(blackboard);
  blackboard.set = (path, node) => {
    if (path === 'b' && node.value === 8) throw new Error('write rejected');
    write(path, node);
  };
  assert.throws(() => engine.execute([set('a', 7), set('b', 8)]), /write rejected/);
  assert.deepEqual(engine.exportState(), before);
  assert.deepEqual(snapshot(), initial);
  assert.equal(published, 0);
  engine.dispatch(set('a', 3));
  assert.equal(engine.exportState().values.total, 5);
  assert.equal(blackboard.get('total').value, 5);
  assert.equal(published, 1);
  assert.equal(copies, 0);

  // Custom sinks may expose snapshots without individual reads.
  const committed = snapshot();
  blackboard.get = undefined;
  assert.throws(() => engine.execute([set('a', 7), set('b', 8)]), /write rejected/);
  assert.deepEqual(snapshot(), committed);
  assert.equal(published, 1);

  let reads = 0;
  blackboard.snapshot = () => {
    if (++reads === 2) throw new Error('rollback snapshot failed');
    return snapshot();
  };
  assert.throws(
    () => engine.execute([set('a', 7), set('b', 8)]),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.match(error.errors[0].message, /write rejected/);
      assert.match(error.errors[1].errors[0].message, /rollback snapshot failed/);
      return true;
    },
  );
  assert.deepEqual(snapshot(), committed);
});

for (const onTrace of [undefined, () => {}]) {
  run({ onTrace }, (engine) => {
    let calls = 0;
    engine.registerFunction(
      'COUNT_CALLS',
      one,
      ([x]) => {
        calls++;
        return x * 2;
      },
      { pure: false },
    );
    engine.compile({ x: { value: 1 }, z: { rule: 'COUNT_CALLS(x)' } });
    const original = engine.exportState();
    engine.importState(original);
    assert.equal(calls, 1);
    engine.importState({ ...original, values: { ...original.values, x: 7 } });
    assert.equal(engine.exportState().values.z, 14);
    assert.equal(calls, 2);
  });
}
run({}, (engine) => {
  const validation = new m.WtValidation(engine);
  let calls = 0;
  engine.registerFunction(
    'POSITIVE',
    one,
    ([x]) => {
      calls++;
      return x > 0;
    },
    { pure: true },
  );
  engine.compile({ x: { value: 1, validations: [{ rule: 'POSITIVE(x)', message: 'must be positive' }] } });
  assert.equal(validation.validateField('x').valid, true);
  assert.equal(validation.getValidationStatus().valid, true);
  assert.equal(calls, 1);
  assert.equal(
    engine.withPreview([set('x', -1)], () => validation.validateField('x').valid),
    false,
  );
  assert.equal(validation.getValidationStatus().valid, true);
  engine.dispatch(set('x', -1));
  assert.equal(validation.getValidationStatus().valid, false);
  assert.equal(validation.validateAll()[0].valid, false);
});
run({}, (engine) => {
  const validation = new m.WtValidation(engine);
  engine.compile({
    x: { value: 1, validations: [{ rule: 'x > 0', message: 'positive' }] },
    lines: {
      collection: { itemSchema: { price: { value: 2, validations: [{ rule: 'price > 0', message: 'positive' }] } } },
    },
  });
  const paths = () =>
    validation
      .validateAll()
      .map(({ path }) => path)
      .sort();
  assert.deepEqual(paths(), ['x']);
  assert.throws(
    () =>
      engine.batch(() => {
        engine.appendItem('lines');
        assert.deepEqual(paths(), ['lines[0].price', 'x']);
        throw new Error('discard append');
      }),
    /discard append/,
  );
  assert.deepEqual(paths(), ['x']);
  engine.appendItem('lines');
  assert.deepEqual(paths(), ['lines[0].price', 'x']);
  engine.removeItem('lines', 0);
  assert.deepEqual(paths(), ['x']);
});
run({ maxDerivedCommands: 1 }, (engine) => {
  engine.registerPlugin({
    name: 'nested',
    init() {},
    onDestroy() {},
    deriveCommands(command) {
      if (command.path === 'x') engine.execute([set('a', 2), set('b', 3)]);
      return [];
    },
  });
  engine.compile({ x: { value: 0 }, a: { value: 0 }, b: { value: 0 } });
  const initial = engine.exportState();
  assert.throws(() => engine.dispatch(set('x', 1)), { code: 'WT_MAX_DERIVED_COMMANDS_EXCEEDED' });
  assert.deepEqual(engine.exportState(), initial);
});
run({}, (engine) => {
  engine.compile({
    tiny: { rule: 'TO_NUMBER(TEXT(-1e-7))' },
    huge: { rule: 'TO_NUMBER(TEXT(1e21))' },
    big: { value: [1e20] },
    hit: { rule: 'CONTAINS(big,1e20)', precision: 'DECIMAL' },
    text: { value: 'x'.repeat(4001) },
    number: { rule: 'TO_NUMBER(text)' },
    a: { value: [[1, 2]] },
    b: { value: [[1, 2]] },
    same: { rule: 'a == b' },
    different: { rule: 'a != b' },
  });
  const board = engine.getBlackboard();
  assert.equal(board.get('tiny').value, -1e-7);
  assert.equal(board.get('huge').value, 1e21);
  assert.equal(board.get('hit').error.code, 'EVAL_NUMERIC_OVERFLOW');
  assert.equal(board.get('number').error.code, 'EVAL_TYPE_MISMATCH');
  assert.equal(board.get('same').value, true);
  assert.equal(board.get('different').value, false);
  assert.throws(() => engine.compile({ x: { rule: '$item.foo' } }), { code: 'COMPILE_UNDEFINED_IDENTIFIER' });
});
for (const maxDepth of [1, 2, 3]) assert.throws(() => new m.Parser({ maxDepth }));
assert.equal(new m.Parser({ maxDepth: 4 }).parse('1').ok, true);
assert.deepEqual(m.extractDependencies(new m.Parser().parse('SUM_IF(matrix, $item[0] > 1, $item[1])').node), [
  'matrix',
]);
const templateIssues = m.lintSchema({
  broken: { rule: '(' },
  items: { collection: { itemSchema: { a: { rule: 'b' }, b: { rule: 'a' } } } },
  fraction: { rule: 'POWER(-0.1,37)', precision: 'DECIMAL' },
}).issues;
for (const code of ['INVALID_RULE_SYNTAX', 'CYCLE_DETECTED', 'UNROUNDED_DECIMAL_DIVISION'])
  assert.ok(
    templateIssues.some((i) => i.code === code),
    code,
  );
const issues = m.lintSchema({
  a: { rule: 'a' },
  b: { rule: 'b' },
  c: { rule: '(' },
  d: { rule: 'a+missing+missing' },
}).issues;
assert.deepEqual(
  issues
    .filter((i) => i.code === 'CYCLE_DETECTED')
    .map((i) => i.path)
    .sort(),
  ['a', 'b'],
);
assert.equal(issues.filter((i) => i.code === 'UNDEFINED_DEPENDENCY').length, 1);
assert.equal(issues.filter((i) => i.code === 'INVALID_RULE_SYNTAX').length, 1);
console.log('SDK calculation, rollback, import, validation, derivation and lint assertions passed.');
