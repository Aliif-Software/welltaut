import fc from 'fast-check';

// This oracle builds a relation on substring boundaries. There are no states,
// parser, search loop, or implementation tables shared with the matcher.
const units: Readonly<Record<string, (c: string) => boolean>> = {
  a: (c) => c === 'a',
  b: (c) => c === 'b',
  é: (c) => c === 'é',
  '.': (c) => !'\n\r\u2028\u2029'.includes(c),
  '[c-f]': (c) => 'cdef'.includes(c),
  '[a-c1]': (c) => 'abc1'.includes(c),
  '[^ab]': (c) => !'ab'.includes(c),
  '\\d': (c) => '0123456789'.includes(c),
  '\\s': (c) => c.trim() === '',
  '\\W': (c) => !'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_'.includes(c),
  '\\uD800': (c) => c === '\ud800',
  '\\x2E': (c) => c === '.',
  '\\/': (c) => c === '/',
  '\\|': (c) => c === '|',
};

type Expression =
  | { kind: 'leaf'; source: string }
  | { kind: 'seq' | 'alt'; left: Expression; right: Expression }
  | { kind: 'times'; body: Expression; repeat: readonly [string, number, number] };

const counts = [
  ['?', 0, 1],
  ['*', 0, Infinity],
  ['+', 1, Infinity],
  ['{0}', 0, 0],
  ['{2}', 2, 2],
  ['{1,3}', 1, 3],
  ['{2,}', 2, Infinity],
  ['{0,}', 0, Infinity],
  ['{0,2}', 0, 2],
] as const;

export function expression(depth: number): fc.Arbitrary<Expression> {
  const leaf = fc
    .constantFrom('', '^', '$', 'a', 'b', ...Object.keys(units))
    .map((source) => ({ kind: 'leaf' as const, source }));
  if (!depth) return leaf;
  const child = expression(depth - 1);
  return fc.oneof(
    leaf,
    fc.record({ kind: fc.constantFrom('seq' as const, 'alt' as const), left: child, right: child }),
    fc.record({
      kind: fc.constant('times' as const),
      body: child,
      repeat: fc.constantFrom(...counts),
    }),
  );
}

export function render(value: Expression): string {
  switch (value.kind) {
    case 'leaf':
      return value.source;
    case 'seq':
      return render(value.left) + render(value.right);
    case 'alt':
      return '(?:' + render(value.left) + '|' + render(value.right) + ')';
    case 'times':
      return '(' + render(value.body) + ')' + value.repeat[0];
  }
}

export const subject = fc
  .array(
    fc.constantFrom(
      'a',
      'a',
      'b',
      'c',
      '1',
      '_',
      '/',
      '.',
      '|',
      'é',
      ' ',
      '\r',
      '\n',
      '\u2028',
      '\u2029',
      '\ud800',
      '\udc00',
    ),
    { maxLength: 8 },
  )
  .map((parts) => parts.join(''));

// One bit per possible end, e.g. relation[2] contains bit 5 iff [2,5) matches.
type Relation = number[];
export function recognize(tree: Expression, text: string): boolean {
  const identity = Array.from({ length: text.length + 1 }, (_, i) => 1 << i);
  function compose(a: Relation, b: Relation): Relation {
    return a.map((row) => b.reduce((mask, ends, i) => (row & (1 << i) ? mask | ends : mask), 0));
  }
  function union(a: Relation, b: Relation): Relation {
    return a.map((row, i) => row | (b[i] ?? 0));
  }
  function solve(node: Expression): Relation {
    switch (node.kind) {
      case 'leaf': {
        if (!node.source) return identity;
        if (node.source === '^' || node.source === '$') {
          const at = node.source === '^' ? 0 : text.length;
          return identity.map((bit, i) => (i === at ? bit : 0));
        }
        const accepts = units[node.source];
        if (!accepts) throw new Error(node.source);
        return identity.map((bit, i) =>
          i < text.length && accepts(text.charAt(i)) ? bit << 1 : 0,
        );
      }
      case 'seq':
        return compose(solve(node.left), solve(node.right));
      case 'alt':
        return union(solve(node.left), solve(node.right));
      case 'times': {
        const child = solve(node.body);
        const [, min, max] = node.repeat;
        let result = identity;
        for (let i = 0; i < min; i++) result = compose(result, child);
        // Each additional nonempty copy consumes at least one unit.
        // Nullable copies cannot add a new end after the fixed point.
        for (let i = 0; i < Math.min(text.length, max - min); i++) {
          const next = union(result, compose(result, child));
          if (next.every((row, j) => row === result[j])) break;
          result = next;
        }
        return result;
      }
    }
  }
  return solve(tree).some((row) => row !== 0);
}

// Native comparisons are restricted to disjoint, single-unit atoms, at
// most one run of each, with one optional quantifier and no nested repeats.
export const common = fc
  .tuple(
    fc.boolean(),
    fc.boolean(),
    fc.shuffledSubarray(
      ['a', 'b', '[c-f]', '\\d', '\\s', '\\|', '\\/', '\\uD800', '\\x2E'] as const,
      { maxLength: 5 },
    ),
    fc.array(fc.constantFrom('', '?', '+', '*', '{2,3}'), { minLength: 5, maxLength: 5 }),
  )
  .map(([first, last, atoms, quantifiers]) => {
    let tree: Expression = { kind: 'leaf', source: first ? '^' : '' };
    for (const [index, source] of atoms.entries()) {
      const leaf = { kind: 'leaf' as const, source };
      const repeat = quantifiers[index];
      const range =
        repeat === '{2,3}' ? ([repeat, 2, 3] as const) : counts.find(([token]) => token === repeat);
      tree = {
        kind: 'seq',
        left: tree,
        right: range ? { kind: 'times', body: leaf, repeat: range } : leaf,
      };
    }
    return {
      kind: 'seq' as const,
      left: tree,
      right: { kind: 'leaf' as const, source: last ? '$' : '' },
    };
  });
