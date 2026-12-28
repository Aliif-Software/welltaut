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
  ['@welltaut/core', 'SchemaTransform', 5],
  ['@welltaut/core', 'lintSchema', 22],
  ['@welltaut/core', 'importStructuredData, toStructuredData', 16],
  ['@welltaut/core', 'WtEngine', 72],
  ['@welltaut/core', 'WtEngine, importStructuredData, toStructuredData', 76],
  ['@welltaut/core', 'WtEngine, WtValidation', 84],
  ['@welltaut/core', 'WtEngine, WtValidation, EngineHistory, AsyncValidationService', 90],
  ['@welltaut/json-schema', 'compileJsonSchema', 34],
  ['@welltaut/react', 'useWtEngine', 89],
  ['@welltaut/react', 'WtField', 12.5],
  ['@welltaut/react', 'WtForm, WtField', 98],
  ['@welltaut/react', 'WtForm, WtField, WtCollection, useWtHistory', 102.25],
  ['@welltaut/angular/runtime', 'WtFocusController', 3],
  ['@welltaut/angular/runtime', 'createWtNumericEditor', 6],
  ['@welltaut/angular/runtime', 'WtEngineService', 89],
  ['@welltaut/angular/runtime', 'WtEngineService, WtFormService', 122],
  ['@welltaut/angular/runtime', 'WtEngineService, WtFormService, provideWtForm', 127],
  [
    '@welltaut/angular/runtime',
    'WtEngineService, WtFormService, provideWtForm, WtFormComponent, WtFieldComponent',
    136,
  ],
];

// A Blood consumer pays the embedded module cost once. Pure host helpers
// keep the same budgets and must never pull the module into their bundles.
const embeddedModuleKiB = 544;
function loadsModule(pkg, names) {
  if (pkg === '@welltaut/json-schema') return true;
  if (pkg === '@welltaut/react') return names !== 'WtField';
  if (pkg === '@welltaut/angular/runtime') return names.startsWith('WtEngineService');
  return /^(?:WtEngine|lintSchema|checkPattern|testPattern)\b/.test(names);
}

export function verifyConsumerBundles(consumerDir, { blood = false } = {}) {
  const failures = [];
  for (const [pkg, names, jsLimit] of budgets) {
    const wasm = blood && loadsModule(pkg, names);
    const limit = jsLimit + (wasm ? embeddedModuleKiB : 0);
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
    if (blood && result.outputFiles[0].text.includes('AGFzbQEAAAA') !== wasm) {
      failures.push(pkg + ' (' + names + ') unexpected WASM inclusion or omission');
    }
    const bytes = gzipSync(result.outputFiles[0].contents, { level: 9 }).length;
    const measurement = `${pkg} (${names}) ${(bytes / 1024).toFixed(2)} KiB gzip, limit ${limit} KiB`;
    console.log(`[consumer-bundles] ${measurement}`);
    if (bytes > limit * 1024) failures.push(measurement);
  }
  if (failures.length) throw new Error(`Consumer bundle budgets exceeded\n${failures.join('\n')}`);
}
