import assert from 'node:assert/strict';

import { runNativeCommands } from './native-host.mjs';

export async function checkDocuments({ runtime, nativeFile, example, directory }) {
  const session = runtime.createSession();
  const commands = [],
    replies = [];
  const send = (command, code) => {
    commands.push(command);
    const reply = session.execute(command);
    replies.push(reply);
    assert.equal(reply.ok, code === undefined, JSON.stringify(reply));
    if (code) assert.equal(reply.code, code);
    return reply;
  };
  const read = (includeComputed = true) => send({ structuredExport: { includeComputed } }).data;
  const patch = (data, code) => send({ structuredImport: { mode: 'patch', data } }, code);
  const stage = (step, code) => send({ stage: step }, code);
  const invalid = 'WT_INVALID_COMMAND';
  try {
    const decimal = (source, options = {}) => send({ evaluate: { source, decimal: {}, ...options } }).result;
    assert.equal(decimal('DATE_ADD("2025-01-01", 1)').value, '2025-01-02');
    assert.equal(decimal('DATE_ADD("2025-01-01", 1.5)').error.code, 'EVAL_INVALID_ARGUMENT');
    assert.equal(decimal('CONTAINS(arr, 1)', { values: { arr: [1, 2] } }).value, true);
    assert.equal(
      decimal('a == b', { values: { a: null, b: 1 }, precision: { paths: { a: 'DECIMAL', b: 'STANDARD' } } }).value,
      false,
    );
    assert.equal(decimal('BIG + 1', { syntax: { keywordLiterals: { BIG: 1e20 } } }).value, '100000000000000000001');
    assert.equal(decimal('FLOOR(SQRT(3.99))', { decimal: { divisionScale: 0 } }).value, '1');
    assert.equal(decimal('CEIL(SQRT(4.01))', { decimal: { divisionScale: 0 } }).value, '3');
    assert.equal(send({ parse: { source: '   1 + @' } }).error.position, 7);
    assert.equal(send({ evaluate: { source: 'POWER(0,-1)' } }).result.error.code, 'EVAL_DIVISION_BY_ZERO');
    const syntax = send({ parse: { source: 'IF(flag, cost * 1.2300, 0)' } });
    assert.deepEqual(syntax.dependencies, ['flag', 'cost']);
    assert.equal(syntax.nodes[2].raw, '1.2300');
    assert.equal(send({ parse: { source: '1 +' } }).error.position, 3);
    assert.deepEqual(send({ evaluate: { source: 'SUM(a, 0.2)', values: { a: 0.1 }, decimal: {} } }).result, {
      ok: true,
      value: '0.3',
      decimal: true,
    });
    assert.equal(send({ evaluate: { source: '1/0' } }).result.error.code, 'EVAL_DIVISION_BY_ZERO');

    const mixed = send({
      evaluate: {
        source: 'qty + fee',
        values: { qty: 3, fee: '0.25' },
        decimals: { fee: true },
        decimal: {},
        precision: { paths: { qty: 'STANDARD', fee: 'DECIMAL' } },
      },
    });
    assert.equal(mixed.result.error.code, 'EVAL_TYPE_MISMATCH');
    assert.equal(
      send({ evaluate: { source: 'ROUND(SQRT(1.552),1)', decimal: { divisionScale: 2 } } }).result.value,
      '1.2',
    );
    assert.equal(send({ evaluate: { source: '1/3', decimal: { divisionScale: 2 } } }).result.value, '0.33');
    assert.equal(send({ evaluate: { source: '1/8', decimal: { divisionScale: 0 } } }).result.value, '0.125');
    assert.equal(
      send({ evaluate: { source: '9999 + 1', decimal: { maxInputDigits: 4, maxIntermediateDigits: 4 } } }).result.error
        .code,
      'EVAL_NUMERIC_OVERFLOW',
    );
    send({
      compile: {
        schema: { a: { value: null }, b: { value: null }, total: { rule: 'b+a' }, next: { rule: 'total * 2' } },
      },
    });
    assert.deepEqual(send({ validationStatus: {} }).status.issues.find((x) => x.path === 'next').causePaths, [
      'a',
      'b',
    ]);
    const field = { precision: 'DECIMAL' };
    const rows = (itemSchema) => ({ collection: { itemSchema } });
    const schema = {
      active: { value: true },
      left: rows({ cost: field, rank: { rule: '$position' }, lines: rows({ n: { value: 4 } }) }),
      right: rows({}),
      summary: { rule: 'SUM(left[*].cost)' },
    };
    send({
      compile: { schema, options: { positionBindings: true, maxTotalCollectionRows: 4, decimal: { maxScale: 3 } } },
    });
    assert.deepEqual(send({ precision: ['left[*].cost', 'summary'] }).exact, ['left[*].cost', 'summary']);
    const first = { left: [{ cost: '1.20', lines: [{}] }, { cost: '2.3' }], right: [{}] };
    send({ structuredImport: { mode: 'replace', applyDefaults: true, data: first } });
    assert.deepEqual(read(false), {
      active: true,
      left: [{ cost: '1.2', lines: [{ n: 4 }] }, { cost: '2.3' }],
      right: [{}],
    });
    assert.equal(
      send({ fieldExpression: { path: 'left[0].cost', source: 'value + 0.1', value: '1.25' } }).result.value,
      '1.35',
    );
    const before = send({ export: null }).state;
    send({ batch: [{ type: 'MOVE_ITEM', path: 'left', rowKey: before.order.left[1], toPosition: 0 }] });
    assert.deepEqual(read().left[0], { cost: '2.3', rank: 0 });
    assert.equal(patch({ left: [{ cost: '0.0001' }] }, invalid).details.pointer, '/left/0/cost');
    assert.equal(patch({ 'bad/~key': 1 }, invalid).details.pointer, '/bad~1~0key');
    assert.equal(patch({ summary: 0 }, 'WT_READONLY_COMPUTED_FIELD').details.reason, 'computed');
    assert.equal(patch({ right: [{}, {}] }, 'WT_COLLECTION_LIMIT_EXCEEDED').details.actual, 5);
    patch({ right: [], left: [{ cost: '9' }, {}, {}, {}] });
    const replaced = send({ export: null }).state;
    assert.equal(replaced.order.left.length, 4);
    assert(!replaced.order.left.some((key) => before.order.left.includes(key)));
    send({ undo: null });
    assert.deepEqual(read().left[0], { cost: '2.3', rank: 0 });
    send({ redo: null });
    assert.deepEqual(send({ export: null }).state, replaced);
    stage({ begin: true });
    stage({ structuredBegin: { mode: 'patch', data: { left: [{ cost: '1' }] } } });
    stage({ begin: null });
    assert.equal(stage({ apply: { path: 'left[0].cost', value: '3' } }, invalid).details.reason, 'targetChanged');
    stage({ begin: null });
    const conflict = stage({ derive: [{ path: 'left[0].cost', value: '3' }] }, invalid);
    assert.equal(conflict.details.reason, 'targetChanged');
    stage({ discard: null });
    stage({ discard: null });
    stage({ begin: null });
    stage({ commit: null });
    assert.deepEqual(stage({ structuredNext: null }).action, { type: 'REMOVE_ITEM', path: 'left', index: 3 });
    assert.equal(stage({ apply: { path: 'left[0].cost', value: '3' } }, invalid).details.reason, 'targetChanged');
    stage({ seal: null }, invalid);
    stage({ discard: null });
    assert.deepEqual(send({ export: null }).state, replaced);
    send({ compile: { schema: { x: {}, 'x.y': {} } } });
    assert.equal(send({ structuredExport: {} }, invalid).details.reason, 'shape');
    assert.equal(patch({}, invalid).details.reason, 'shape');
    send({ compile: { schema: { x: { value: 1 }, date: { rule: 'IF(x > 0,TODAY(),null)' } }, today: '2001-01-01' } });
    const updated = send({
      withFunctions: { today: '2001-01-02', functions: {}, answers: {}, command: { batch: [{ path: 'x', value: 2 }] } },
    });
    assert.equal(updated.values.date, '2001-01-02');
    assert.deepEqual(await runNativeCommands(commands, example, nativeFile, directory, 'documents'), replies);
    console.log(commands.length + ' standalone expression, document and clock commands matched on .NET and WASM.');
  } finally {
    session.dispose();
  }
}
