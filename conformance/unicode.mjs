import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { createCalculator } from '../bindings/typescript/calculate.mts';

// Run on the Unicode version used by the TypeScript reference. A separator
// isolates each scalar so final sigma does not depend on chunk boundaries.
assert.equal(process.versions.unicode, '17.0');
const calculate = createCalculator(await WebAssembly.compile(await readFile(process.argv[2])));
const rules = { upper: 'UPPER(text)', lower: 'LOWER(text)', length: 'LEN(text)' };
const count = 8192;
let total = 0;
for (let start = 0; start < 0x110000; start += count) {
  const characters = [];
  for (let point = start; point < start + count; point++) {
    if (point < 0xd800 || point > 0xdfff) characters.push(String.fromCodePoint(point));
  }
  const text = characters.join('|');
  const result = calculate({ inputs: { text }, rules });
  assert.equal(result.ok, true);
  const { values } = result;
  assert.equal(values.text, text);
  assert.equal(values.length, text.length);
  assert.equal(values.upper, text.toUpperCase());
  assert.equal(values.lower, text.toLowerCase());
  total += characters.length;
}
assert.equal(total, 1_112_064);
console.log(total, 'Unicode scalars matched Node for round trips, length and case conversion.');
