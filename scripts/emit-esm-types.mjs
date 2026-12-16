import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const entries = process.argv.slice(2);
if (entries.length === 0) {
  throw new Error('Pass one or more entrypoint basenames, for example: index adapter');
}

for (const entry of entries) {
  const cjsDeclaration = path.resolve('dist', `${entry}.d.ts`);
  if (!existsSync(cjsDeclaration)) {
    throw new Error(`Missing CJS declaration file: ${cjsDeclaration}`);
  }
  const esmDeclaration = path.resolve('dist', `${entry}.d.mts`);
  writeFileSync(esmDeclaration, `export * from './${entry}.js';\n`, 'utf8');
}
