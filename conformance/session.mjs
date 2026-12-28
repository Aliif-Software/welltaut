import assert from 'node:assert/strict';

import { WtEngine } from './reference.mjs';
import { scenarios } from './scenarios.mjs';
import { compareTargets } from './targets.mjs';

function encode(value) {
  if (Array.isArray(value)) return 'array:' + JSON.stringify(value.map(encode));
  return value === null ? 'null' : typeof value + ':' + String(value);
}
function normalize(encoded) {
  if (encoded.startsWith('number:')) return encode(Number(encoded.slice(7)));
  if (encoded.startsWith('array:')) return 'array:' + JSON.stringify(JSON.parse(encoded.slice(6)).map(normalize));
  return encoded;
}
function field([key, value]) {
  if (Array.isArray(value)) return [key, 'array', JSON.stringify(value.map((child) => field(['', child])))];
  return [key, value === null ? 'null' : typeof value, String(value)];
}
function observe({ inputs, rules, edits, decimal = [], standard = [] }) {
  const engine = new WtEngine();
  const schema = Object.fromEntries([
    ...Object.entries(inputs).map(([key, value]) => [key, { value }]),
    ...Object.entries(rules).map(([key, rule]) => [key, { rule }]),
  ]);
  for (const key of decimal) schema[key].precision = 'DECIMAL';
  for (const key of standard) schema[key].precision = 'STANDARD';
  const snapshot = () =>
    Object.keys(schema).map((path) => {
      const node = engine.getBlackboard().get(path);
      return node.kind === 'error'
        ? 'error:' + node.error.code
        : node.decimal
          ? 'decimal:' + node.value
          : encode(node.value);
    });
  try {
    engine.compile(schema);
    const results = [snapshot()];
    for (const [path, payload] of edits) {
      engine.dispatch({ type: 'SET_VALUE', path, payload });
      results.push(snapshot());
    }
    return results;
  } catch (error) {
    if (!error.code) throw error;
    return [['error:' + error.code]];
  } finally {
    engine.destroy();
  }
}
const expected = scenarios.map(observe);
const cases = scenarios.map(({ inputs, rules, edits, decimal = [], standard = [] }) => ({
  decimal,
  standard,
  inputs: Object.entries(inputs).map(field),
  rules: Object.entries(rules),
  edits: edits.map(field),
  reads: [...Object.keys(inputs), ...Object.keys(rules)],
}));
compareTargets('session', Buffer.from(JSON.stringify(cases)), 65536, (platform, output) => {
  const actual = JSON.parse(output);
  assert.equal(actual.length, expected.length);
  for (const [i, rows] of actual.entries()) {
    assert.equal(rows.length, expected[i].length, JSON.stringify([i, rows[0], expected[i][0]]));
    for (const [step, row] of rows.entries()) {
      assert.deepEqual(row.map(normalize), expected[i][step], platform + ' scenario ' + i + ' step ' + step);
    }
  }
  console.log(platform + ' matched ' + cases.length + ' session scenarios');
});
