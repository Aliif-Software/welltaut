import { readFile } from 'node:fs/promises';

import { createCalculator } from '../../bindings/typescript/calculate.mts';

const calculate = createCalculator(await WebAssembly.compile(await readFile(process.argv[2])));
for (const file of process.argv.slice(3))
  console.log(JSON.stringify(calculate(JSON.parse(await readFile(file, 'utf8')))));
