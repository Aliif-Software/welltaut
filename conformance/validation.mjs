import assert from 'node:assert/strict';

import { runNativeCommands } from './native-host.mjs';
import { WtValidation } from './reference.mjs';
import { rows } from './schemas.mjs';

const rule = (rule, message = rule, severity = 'error') => ({ rule, message, severity });
const field = (value, ...validations) => ({ value, validations });
const validate = (path, value) => ({ validate: { path, ...(value === undefined ? {} : { value }) } });
const status = (query = null) => ({ validationStatus: query });
const scope = (kind, path, rowKey) => ({ kind, path, ...(rowKey === undefined ? {} : { rowKey }) });
const scopes = (...scopes) => status({ scopes });
const set = (path, payload) => ({ type: 'SET_VALUE', path, payload });
const batch = (...batch) => ({ batch });
const append = (path, payload = {}) => ({ type: 'APPEND_ITEM', path, payload });

function operations() {
  const base = {
    show: { value: false },
    price: field(1, rule('value > limit', 'minimum'), rule('price != 0', 'low', 'warning')),
    limit: { value: 3 },
    empty: field(null, rule('value == 1', 'expected 1'), rule(' required ', 'needed')),
    agree: field(false, rule('requiredTrue')),
    email: field('', rule('email')),
    hidden: { ...field(null, rule('required')), visibility: { rule: 'show', onHide: 'preserve' } },
    exact: { precision: 'DECIMAL', ...field('0.1', rule('value+0.2 == 0.3')) },
    list: field([1, 0], rule('value[1] > 0')),
    unknown: field(1, rule('customName')),
    noValue: { validations: [rule('required'), rule('email')] },
    cross: field(2, rule('price > value')),
    pattern: field('x', rule('MATCH(value, patternText)', 'wrong', 'warning')),
    patternText: { value: 'x' },
  };
  const ops = [
    { compile: { schema: base } },
    status(),
    status({}),
    status([]),
    scopes(),
    status(['price', 'price', 'empty', 'other', 'noValue', 'hidden']),
    scopes(scope('field', 'empty'), scope('field', 'hidden'), scope('field', 'other')),
    ...Object.keys(base).map((path) => validate(path)),
    ...[null, '', true, false, 0, 1, 12, [], [null]].map((value) => validate('empty', value)),
    ...[true, 'true', false, null, 1].map((value) => validate('agree', value)),
    ...[
      null,
      '',
      true,
      1,
      'a@b.co',
      'x@y',
      '.e@co.ru',
      'te..st@x.net',
      'x@y.',
      'x@.y',
      'x@y..z',
      'x@y@z.v',
      'x@e\u00a0.com',
      '🐱'.repeat(32) + '@x.t',
      '🐱'.repeat(33) + '@x.t',
      'x@' + 'q'.repeat(250) + '.z',
      'x@' + 'q'.repeat(251) + '.z',
    ].map((value) => validate('email', value)),
    ...[null, 1, 'abc', '01.0', '0.10', '1e500'].map((value) => validate('exact', value)),
    validate('noValue', 'here'),
    validate('price', 7),
    validate('list', [0, 1]),
    validate('hidden', null),
    status({}),
    { export: null },
    batch(set('show', true), set('price', 0), set('patternText', '[')),
    status(),
    status({}),
    batch(set('limit', -1), set('patternText', 'x')),
    status(),
    { compile: { schema: { value: { value: 1 }, x: field(3, rule('value == 1')) } } },
    validate('x'),
    validate('x', 5),
    {
      compile: {
        schema: {
          a: {},
          b: { rule: 'a*2' },
          c: { rule: 'b+1' },
          d: { value: 'x', visibility: { rule: '1/0', onHide: 'reset' } },
        },
      },
    },
    status(),
    status({}),
    status(['c', 'd', 'b']),
    batch(set('a', 1)),
    status({}),
    {
      compile: {
        schema: {
          'details.zip': field('', rule('required')),
          'details.city': field('X', rule('value == "Y"')),
          group: { group: true },
          rows: rows({
            qty: field(0, rule('value > 0'), rule('$position == 0', 'first', 'warning')),
            net: field(2, rule('qty>0')),
            nested: rows({ n: field(0, rule('$parent.qty < value')) }),
          }),
          total: { value: 3, validations: [rule('value <= SUM(rows[*].qty)')] },
        },
        options: { positionBindings: true },
      },
    },
    batch(append('rows'), append('rows', { qty: 3 }), append('rows[1].nested')),
    status(),
    status({}),
    scopes(scope('collection', 'rows'), scope('row', 'rows', 'rows#1'), scope('field', 'rows[0].qty')),
    scopes(scope('object', 'details'), scope('field', 'details.city'), scope('object', 'group')),
    scopes(scope('row', 'rows', 'rows#2'), scope('row', 'rows', 'rows#1')),
    scopes(scope('row', 'rows', 'missing'), scope('row', 'rows', 'missing2'), scope('row', 'rows', 'missing')),
    batch({ type: 'MOVE_ITEM', path: 'rows', rowKey: 'rows#2', toPosition: 0 }),
    status({}),
    batch({ type: 'REMOVE_ITEM', path: 'rows', index: 1 }, append('rows')),
    status({}),
    scopes(scope('row', 'rows', 'rows#2'), scope('row', 'rows', 'rows#4')),
    ...[
      scope('field', 'details'),
      scope('field', 'rows[0]'),
      scope('field', 'rows[*].qty'),
      scope('row', 'rows', ' '),
      scope('collection', 'details'),
      scope('wrong', 'x'),
      scope('object', 'rows'),
      scope('row', 'total', 'key'),
      { kind: 'field', path: 'total', extra: 0 },
      null,
    ].map((q) => scopes(q)),
    status({ unknown: [] }),
    status(['total', 1]),
    status({ scopes: {} }),
    ...['bad > 0', 'value +', 'MATCH("x","[")', ''].map((source) => ({
      compile: { schema: { rows: rows({ p: field(0, rule(source)) }) } },
    })),
    status({}),
    { export: null },
    {
      compile: {
        schema: {
          xs: { value: [1] },
          total: {
            rule: 'IF(1/0 > 0, xs, xs)',
            validations: [rule('value[0] > 0'), rule('total[0] > 0'), rule('false')],
          },
        },
      },
    },
    validate('total'),
    validate('total', [-1]),
  ];
  return ops;
}

export async function checkValidations({ runtime, compile, example, nativeFile, directory }) {
  const sequence = operations();
  const native = await runNativeCommands(sequence, example, nativeFile, directory, 'validation-');
  const session = runtime.createSession();
  let engine,
    validation,
    rejected = 0;
  try {
    for (const [index, op] of sequence.entries()) {
      const actual = session.execute(op);
      const label = 'validation step ' + index + ' ' + JSON.stringify(op).slice(0, 120);
      assert.deepEqual(actual, native[index], label + ' hosts');
      try {
        if (op.compile) {
          const next = compile(op.compile);
          validation?.destroy();
          engine?.destroy();
          engine = next.engine;
          validation = new WtValidation(engine);
        } else if (op.batch) engine.batch((send) => op.batch.forEach(send));
        else if (op.validate) {
          const { path, value } = op.validate;
          const expected =
            value === undefined ? validation.validateField(path) : validation.validateFieldValue(path, value);
          assert.deepEqual(actual.result, expected, label);
        } else if ('validationStatus' in op) {
          const expected = validation.getValidationStatus(op.validationStatus ?? undefined);
          assert.deepEqual(actual.status, expected, label);
        } else assert.deepEqual(actual.state, engine.exportState(), label);
      } catch (error) {
        if (!error.code || error.code === 'ERR_ASSERTION') throw error;
        assert.equal(actual.ok, false, label + ' ' + error.message);
        assert.equal(actual.code, error.code, label);
        rejected++;
        continue;
      }
      assert.equal(actual.ok, true, label + ' ' + actual.code + ' ' + actual.path);
    }
  } finally {
    validation?.destroy();
    engine?.destroy();
    session.dispose();
  }
  console.log(sequence.length + ' validation and scope checks matched, including ' + rejected + ' rejections.');
}
