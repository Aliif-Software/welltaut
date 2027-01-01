import { readFile } from 'node:fs/promises';

import { createRuntime } from '../../bindings/typescript/calculate.mts';

const runtime = createRuntime(await WebAssembly.compile(await readFile(process.argv[2])));
const session = runtime.createSession();
try {
  for (const file of process.argv.slice(3)) {
    const command = JSON.parse(await readFile(file, 'utf8'));
    console.log(JSON.stringify(session.execute(command)));
  }
} finally {
  session.dispose();
}
