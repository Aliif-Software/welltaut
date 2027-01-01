import assert from 'node:assert/strict';

import { build } from 'esbuild';

// History and adapters are host policy. Guard the actual bytes emitted, as
// shared type barrels can also reference the original engine during resolution.
const { metafile } = await build({
  entryPoints: ['bindings/typescript/client.ts'],
  bundle: true,
  write: false,
  format: 'esm',
  metafile: true,
});
const [{ inputs, bytes }] = Object.values(metafile.outputs);
const excluded =
  /^packages\/core\/src\/(?:graph\/|parser\/|evaluator\/|core\/(?:engine|builtins|compiler|pattern-engine)\.ts)/;
for (const [path, { bytesInOutput }] of Object.entries(inputs)) {
  if (excluded.test(path)) assert.equal(bytesInOutput, 0, path);
}
assert.ok(inputs['bindings/typescript/engine.mts']?.bytesInOutput);
console.log('Client bundle excludes the TypeScript engine, evaluator, parser and graph (' + bytes + ' bytes).');
