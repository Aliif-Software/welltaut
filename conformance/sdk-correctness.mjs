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
