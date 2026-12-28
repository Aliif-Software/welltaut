import assert from 'node:assert/strict';

import { runNativeCommands } from './native-host.mjs';

export async function checkLint({ runtime, nativeFile, example, directory }) {
  const session = runtime.createSession();
  const rows = (itemSchema) => ({ collection: { itemSchema } });
  const schema = {
    qty: { value: '1.1', precision: 'DECIMAL' },
    total: { rule: 'qty / 3' },
    rounded: { rule: 'ROUND(total / 2, 2)' },
    test: { rule: 'UNKNOWN_IF_CALLED(0)' },
  };
  const steps = [
    { lint: { schema, impure: ['UNKNOWN_IF_CALLED'] } },
    {
      compile: {
        schema: {
          lines: rows({ price: { value: 1 } }),
          'lines[3].price': { value: 4 },
          sum: { rule: 'SUM(lines[*].price)' },
        },
      },
    },
    { dependencies: 'sum' },
    { export: null },
    {
      lint: {
        schema: {
          groups: rows({ items: rows({ x: { rule: 'total' } }) }),
          total: { rule: 'SUM(groups[4].items[*].x)' },
        },
      },
    },
    {
      lint: {
        schema: {
          x: {
            visibility: { rule: '2 >', onHide: 'preserve' },
            rule: 'a + b',
            validations: [{ rule: ' ', message: 'empty' }],
          },
        },
      },
    },
    { export: null },
  ];
  try {
    const replies = steps.map((command) => session.execute(command));
    for (const reply of replies) assert.equal(reply.ok, true);
    const issues = (index, severity) =>
      replies[index].lint.issues.filter((issue) => issue.severity === severity).map((issue) => issue.code);
    assert.deepEqual(issues(0, 'warning'), ['IMPURE_FUNCTION_CALL', 'UNROUNDED_DECIMAL_DIVISION']);
    assert.deepEqual(replies[2].dependencies, ['lines[*].price', 'lines[3].price']);
    assert.deepEqual(issues(4, 'error'), ['CYCLE_DETECTED']);
    assert.deepEqual(issues(5, 'error'), ['UNDEFINED_DEPENDENCY', 'INVALID_VISIBILITY_SYNTAX', 'EMPTY_VALIDATION']);
    assert.deepEqual(replies[3], replies[6]);
    assert.deepEqual(await runNativeCommands(steps, example, nativeFile, directory, 'lint'), replies);
    console.log('Schema diagnostics and dependency queries matched on .NET and WASM without changing state.');
  } finally {
    session.dispose();
  }
}
