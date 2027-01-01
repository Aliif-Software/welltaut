import { expect, it } from 'vitest';

import { CommandType, WtEngine } from '../src';

it('uses full case mappings including expansions and contextual final sigma', () => {
  const engine = new WtEngine();
  try {
    engine.compile({ input: {}, upper: { rule: 'UPPER(input)' }, lower: { rule: 'LOWER(input)' } });
    for (const payload of ['İSTANBUL', 'Straße ﬄ', 'ΟΣ ΟΣΑ ΣΣ Σ', 'Σ́Σ ΑΣ́Α Σ́Σ́', '𐐷𐐏', 'ǰίζω', 'ẞΩı']) {
      engine.dispatch({ type: CommandType.SetValue, path: 'input', payload });
      expect(engine.exportState().values).toEqual({
        input: payload,
        upper: payload.toUpperCase(),
        lower: payload.toLowerCase(),
      });
    }
  } finally {
    engine.destroy();
  }
});

it('uses ECMAScript whitespace in trimming and expression parsing', () => {
  const engine = new WtEngine();
  try {
    const spaces =
      '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
    const word = '\u0085\u200btest\u200b\u0085';
    engine.compile({
      input: { value: spaces + word + spaces },
      trimmed: { rule: spaces + 'TRIM(input)' + spaces },
      total: { rule: '2' + spaces + '+ 3' },
    });
    expect(engine.exportState().values).toMatchObject({ trimmed: word, total: 5 });
  } finally {
    engine.destroy();
  }
});

it('preserves all isolated UTF-16 units and corresponding private-use scalars without collisions', () => {
  const engine = new WtEngine();
  try {
    const units = Array.from({ length: 2048 }, (_, i) => String.fromCharCode(0xd800 + i)).join('|');
    const privateUse = Array.from({ length: 2048 }, (_, i) => String.fromCodePoint(0xf0000 + i)).join('|');
    const mixed = ['\\ud800', '\\\\', '🚀', '\ud800', '\udfff', '\ufffd', units, privateUse].join('|');
    engine.compile({
      input: { value: mixed },
      count: { rule: 'LEN(input)' },
      row: { value: [units, privateUse] },
    });
    const before = engine.exportState();
    expect(before.values).toEqual({ input: mixed, count: mixed.length, row: [units, privateUse] });
    engine.dispatch({ type: CommandType.SetValue, path: 'input', payload: '\u{f0000}' });
    expect(engine.exportState().values).toMatchObject({ input: '\u{f0000}', count: 2 });
    expect(engine.preview([{ type: CommandType.SetValue, path: 'input', payload: '\ud800' }]).changes).toEqual({
      input: '\ud800',
      count: 1,
    });
    engine.importState(before);
    expect(engine.exportState()).toEqual(before);
  } finally {
    engine.destroy();
  }
});

it('joins pairs across CONCAT boundaries and matches single units inside supplementary characters', () => {
  const engine = new WtEngine();
  try {
    const character = '𐐷';
    engine.compile({
      a: { value: character.charAt(0) },
      b: { value: character.charAt(1) },
      literal: { value: character },
      combined: { rule: "CONCAT(a, '', b)" },
      same: { rule: 'combined == literal' },
      upper: { rule: 'UPPER(combined)' },
      high: { rule: 'CONTAINS(literal, a)' },
      low: { rule: 'CONTAINS(literal, b)' },
      matched: { rule: 'MATCH(combined, a)' },
      both: { rule: "MATCH(combined, '^..$')" },
    });
    expect(engine.exportState().values).toMatchObject({
      combined: character,
      same: true,
      upper: character.toUpperCase(),
      high: true,
      low: true,
      matched: true,
      both: true,
    });
  } finally {
    engine.destroy();
  }
});
