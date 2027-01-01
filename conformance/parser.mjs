import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

import { Parser, extractDependencies } from './reference.mjs';
import { compareTargets } from './targets.mjs';

const ts = createRequire(new URL('../packages/core/package.json', import.meta.url))('typescript');
const cases = new Set([
  '',
  '1e',
  '1e+',
  '1e-',
  '0e1.5',
  'a.b[01]',
  'items[ -2 ]',
  'items[9007199254740992]',
  'items[foo]',
  '"a\\n💜"',
  '"a\\q"',
  '"a\\\\"',
  'groups[*].items[0].prices[*][1][2]',
  'x ? a ? b : c : d',
  'false && bad.value || true',
  '(-x + -1.25e-2) / .5',
  '2 < x < 3',
  '(2 < x) == true',
  'IF(active, SUM(items[*].price), 0)',
  'A + B * C == D && !E',
  'a[0][2].x',
  '数量 * ürün.fiyat + Δ',
  'SUM_IF(matrix, $item[0] > 1, $item[1])',
  'ANY(rows, ALL($item, $item > threshold))',
  '$item.index + COUNT_IF(nums, $item > 0)',
  'TODAY()',
  'null',
  'COALESCE(null, null, true)',
  'x != y ? a.b : c.d',
  'ABS(x).name',
  't ? x',
  'a b',
  'foo()',
  'x + @',
]);
for (const n of [23, 24, 25, 26, 95, 96, 97, 98, 99, 100, 101]) {
  cases.add('('.repeat(n) + 'a' + ')'.repeat(n));
  cases.add('a' + '.b'.repeat(n));
  cases.add('!'.repeat(n) + 'a');
  cases.add('a' + '+a'.repeat(n));
}
function visit(node) {
  if (
    ts.isCallExpression(node) &&
    node.expression.getText() === 'parser.parse' &&
    node.arguments.length === 1 &&
    ts.isStringLiteralLike(node.arguments[0])
  )
    cases.add(node.arguments[0].text);
  ts.forEachChild(node, visit);
}
for (const name of [
  'parser',
  'parser-expressions',
  'dependency-graph',
  'evaluator',
  'evaluator-functions',
  'expression-semantics',
]) {
  const text = await readFile(new URL(`../packages/core/tests/${name}.spec.ts`, import.meta.url), 'utf8');
  visit(ts.createSourceFile(name + '.ts', text, ts.ScriptTarget.Latest, true));
}
const parser = new Parser();
function postfix(n) {
  switch (n.type) {
    case 'Identifier':
      return ['id:' + n.name];
    case 'Literal':
      if (n.raw === undefined && typeof n.value === 'number') return ['keyword:' + n.value];
      return [
        n.raw !== undefined
          ? 'number:' + n.raw
          : n.value === null
            ? 'null'
            : typeof n.value === 'boolean'
              ? 'bool:' + n.value
              : 'text:' + n.value,
      ];
    case 'BinaryExpression':
      return [...postfix(n.left), ...postfix(n.right), 'binary:' + n.operator];
    case 'UnaryExpression':
      return [...postfix(n.argument), 'unary:' + n.operator];
    case 'ConditionalExpression':
      return [...postfix(n.test), ...postfix(n.consequent), ...postfix(n.alternate), 'conditional'];
    case 'CallExpression':
      return [...n.args.flatMap(postfix), `call:${n.callee}:${n.args.length}`];
    case 'MemberExpression':
      return [...postfix(n.object), 'member:' + n.property];
    case 'IndexExpression':
      return [...postfix(n.object), 'index:' + n.index];
    case 'WildcardExpression':
      return [...postfix(n.object), 'wildcard'];
    default:
      throw new Error(n.type);
  }
}
const inputs = [...cases];
const expected = inputs.map((source) => {
  const r = parser.parse(source);
  return r.ok
    ? [...postfix(r.node), 'dependencies', ...extractDependencies(r.node)]
    : ['error:' + r.error.position, r.error.message, r.error.code ?? ''];
});
compareTargets(
  'parser',
  Buffer.from(JSON.stringify({ sources: inputs, keywords: [], operators: [], escapes: [], depth: 100 })),
  Buffer.byteLength(JSON.stringify(expected)) + 65536,
  (platform, raw) => {
    const actual = JSON.parse(raw);
    assert.equal(actual.length, expected.length);
    for (const [i, result] of actual.entries())
      assert.deepEqual(result, expected[i], platform + ' ' + JSON.stringify(inputs[i]));
    console.log(platform + ' matched ' + inputs.length + ' parser cases');
  },
);

const custom = new Parser({
  keywordLiterals: { dozen: 12.5 },
  operators: { '*': { precedence: 0.5, associativity: 'left' } },
});
const source = 'x + dozen * z';
const parsed = custom.parse(source);
assert.ok(parsed.ok);
compareTargets(
  'parser',
  Buffer.from(
    JSON.stringify({
      sources: [source],
      keywords: [['dozen', 'number', '12.5']],
      operators: [['*', '0.5', 'left']],
      escapes: [],
      depth: 100,
    }),
  ),
  4096,
  (platform, raw) =>
    assert.deepEqual(
      JSON.parse(raw),
      [[...postfix(parsed.node), 'dependencies', ...extractDependencies(parsed.node)]],
      platform,
    ),
);
