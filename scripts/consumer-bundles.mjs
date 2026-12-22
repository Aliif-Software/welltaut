import { gzipSync } from 'node:zlib';

import { buildSync } from 'esbuild';

// Maximum gzip KiB after bundling a consumer of the installed tarballs.
// Keep framework peers external, but include Angular Forms and all WellTaut code.
const budgets = [
  ['@welltaut/core', 'compareDecimal', 5],
  ['welltaut', 'compareDecimal', 5],
  ['@welltaut/core/adapter', 'subscribeAdapter', 1],
  ['@welltaut/core', 'parseNumericDraft', 5],
  ['@welltaut/core', 'checkPattern', 3],
  ['@welltaut/core', 'testPattern', 5],
  ['@welltaut/core', 'SchemaTransform', 4],
  ['@welltaut/core', 'lintSchema', 22],
  ['@welltaut/core', 'importStructuredData, toStructuredData', 16],
  ['@welltaut/core', 'WtEngine', 72],
  ['@welltaut/core', 'WtEngine, importStructuredData, toStructuredData', 75],
  ['@welltaut/core', 'WtEngine, WtValidation', 83],
  ['@welltaut/core', 'WtEngine, WtValidation, EngineHistory, AsyncValidationService', 89],
  ['@welltaut/json-schema', 'compileJsonSchema', 34],
  ['@welltaut/react', 'useWtEngine', 88],
  ['@welltaut/react', 'WtField', 12],
  ['@welltaut/react', 'WtForm, WtField', 95],
  ['@welltaut/react', 'WtForm, WtField, WtCollection, useWtHistory', 100],
  ['@welltaut/angular/runtime', 'WtFocusController', 3],
  ['@welltaut/angular/runtime', 'createWtNumericEditor', 6],
  ['@welltaut/angular/runtime', 'WtEngineService', 88],
  ['@welltaut/angular/runtime', 'WtEngineService, WtFormService', 119],
  ['@welltaut/angular/runtime', 'WtEngineService, WtFormService, provideWtForm', 124],
  [
    '@welltaut/angular/runtime',
    'WtEngineService, WtFormService, provideWtForm, WtFormComponent, WtFieldComponent',
    133,
  ],
];

export function verifyConsumerBundles(consumerDir) {
  const failures = [];
  for (const [pkg, names, limit] of budgets) {
    const result = buildSync({
      absWorkingDir: consumerDir,
      stdin: { contents: `export { ${names} } from '${pkg}';`, resolveDir: consumerDir },
      bundle: true,
      write: false,
      platform: 'browser',
      format: 'esm',
      target: 'es2022',
      treeShaking: true,
      minify: true,
      legalComments: 'none',
      define: { 'process.env.NODE_ENV': '"production"', ngDevMode: 'false' },
      external: [
        'react',
        'react-dom',
        '@angular/core',
        '@angular/common',
        '@angular/platform-browser',
        'rxjs',
        'zone.js',
      ],
    });
    const bytes = gzipSync(result.outputFiles[0].contents, { level: 9 }).length;
    const measurement = `${pkg} (${names}) ${(bytes / 1024).toFixed(2)} KiB gzip, limit ${limit} KiB`;
    console.log(`[consumer-bundles] ${measurement}`);
    if (bytes > limit * 1024) failures.push(measurement);
  }
  if (failures.length) throw new Error(`Consumer bundle budgets exceeded\n${failures.join('\n')}`);
}
