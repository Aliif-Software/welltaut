import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

import { buildSync } from 'esbuild';

// Count all statically reachable chunks, including shared dependencies.
// Run the packaged entry with the deferred files absent before adding them.
export function verifyLazyBundle(consumerDir) {
  const dir = realpathSync(consumerDir);
  const { outputFiles, metafile } = buildSync({
    absWorkingDir: dir,
    stdin: { contents: "export { WtEngine, preloadEngine } from '@welltaut/core/lazy';", resolveDir: dir },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    splitting: true,
    outdir: 'lazy',
    outExtension: { '.js': '.mjs' },
    minify: true,
    write: false,
    metafile: true,
  });
  const entry = Object.keys(metafile.outputs).find((key) => metafile.outputs[key].entryPoint === '<stdin>');
  assert.ok(entry);
  const initial = new Set();
  function visit(key) {
    if (initial.has(key)) return;
    initial.add(key);
    for (const edge of metafile.outputs[key].imports) if (edge.kind !== 'dynamic-import') visit(edge.path);
  }
  visit(entry);
  mkdirSync(resolve(dir, 'lazy'), { recursive: true });
  const deferred = [];
  let upfront = 0,
    later = 0;
  for (const file of outputFiles) {
    const key = relative(dir, file.path).replaceAll('\\', '/');
    assert.ok(Object.hasOwn(metafile.outputs, key), key);
    const size = gzipSync(file.contents, { level: 9 }).length;
    if (initial.has(key)) {
      upfront += size;
      assert.ok(!file.text.includes('KLUv/'), 'Full engine in initial bundle');
      writeFileSync(file.path, file.contents);
    } else {
      later += size;
      deferred.push(file);
    }
  }
  assert.equal(deferred.filter((file) => file.text.includes('KLUv/')).length, 1);
  console.log(
    '[consumer-bundles] lazy initial',
    (upfront / 1024).toFixed(2),
    'KiB gzip, deferred',
    (later / 1024).toFixed(2),
    'KiB gzip',
  );
  assert.ok(upfront <= 52 * 1024 && upfront + later <= 384 * 1024, 'Lazy bundle budget exceeded');
  const probe = `
    import assert from 'node:assert/strict';
    import { WtEngine, preloadEngine } from './${entry}';
    const engine = new WtEngine();
    try {
      engine.compile({price:{precision:'DECIMAL',value:'12.49'},qty:{value:2},total:{rule:'price * qty'}});
      engine.dispatch({type:'SET_VALUE',origin:'USER',path:'qty',payload:3});
      assert.equal(engine.exportState().values.total,'37.47');
      assert.throws(()=>engine.getSchema(),/installWasm/);
      if(process.argv[1]==='missing'){
        await assert.rejects(preloadEngine(),{code:'ERR_MODULE_NOT_FOUND'});
      }else{
        const pending=preloadEngine();
        assert.equal(preloadEngine(),pending);
        await pending;
        assert.equal(preloadEngine(),pending);
        assert.equal(engine.getSchema().qty.value,2);
        engine.dispatch({type:'SET_VALUE',origin:'USER',path:'price',payload:'1.25'});
        assert.equal(engine.exportState().values.total,'3.75');
      }
    }finally{engine.destroy();}
  `;
  const run = (mode) =>
    execFileSync(process.execPath, ['--input-type=module', '-e', probe, mode], { cwd: dir, stdio: 'inherit' });
  run('missing');
  for (const file of deferred) writeFileSync(file.path, file.contents);
  run('complete');
  // CommonJS keeps the same dynamic import and installs into its own runtime.
  execFileSync(
    process.execPath,
    [
      '--input-type=commonjs',
      '-e',
      `
    const assert = require('node:assert/strict');
    const { WtEngine, preloadEngine } = require('@welltaut/core/lazy');
    assert.equal(WtEngine, require('@welltaut/core/external').WtEngine);
    preloadEngine().then(() => {
      const engine = new WtEngine();
      try {
        engine.compile({ x: { value: 7 } });
        assert.equal(engine.getSchema().x.value, 7);
      } finally { engine.destroy(); }
    });
  `,
    ],
    { cwd: dir, stdio: 'inherit' },
  );
}
