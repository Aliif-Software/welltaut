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
  ['@welltaut/react', 'useWtEngine', 89.5],
  ['@welltaut/react', 'WtField', 12.75],
  ['@welltaut/react', 'WtForm, WtField', 98.5],
  ['@welltaut/react', 'WtForm, WtField, WtCollection, useWtHistory', 103],
  ['@welltaut/angular/runtime', 'WtFocusController', 3],
  ['@welltaut/angular/runtime', 'createWtNumericEditor', 6],
  ['@welltaut/angular/runtime', 'WtEngineService', 89.25],
  ['@welltaut/angular/runtime', 'WtEngineService, WtFormService', 122.5],
  ['@welltaut/angular/runtime', 'WtEngineService, WtFormService, provideWtForm', 127],
  [
    '@welltaut/angular/runtime',
    'WtEngineService, WtFormService, provideWtForm, WtFormComponent, WtFieldComponent',
    136.75,
  ],
];

// Gzip allowances for the compressed engine, standalone matcher, and the
// optional scalar entry. Host-only helpers keep the original JS limits.
const embeddedModuleKiB = 330;
function loadsModule(pkg, names) {
  if (pkg === '@welltaut/json-schema') return true;
  if (pkg === '@welltaut/react') return names !== 'WtField';
  if (pkg === '@welltaut/angular/runtime') return names.startsWith('WtEngineService');
  return /^(?:WtEngine|lintSchema|checkPattern|testPattern)\b/.test(names);
}

export function verifyConsumerBundles(consumerDir, { blood = false } = {}) {
  const failures = [];
  for (const external of blood ? [false, true] : [false]) {
    const entries = external ? [...budgets, ['@welltaut/core/external', 'WtEngine, preloadWasm', 52]] : budgets;
    for (const [pkg, names, jsLimit] of entries) {
      const wasm = blood && loadsModule(pkg, names);
      const pattern = names === 'checkPattern' || names === 'testPattern';
      const includesMatcher = pkg === '@welltaut/json-schema';
      let limit = jsLimit;
      if (wasm) {
        if (pattern) limit = 18;
        else if (external) limit = Math.max(includesMatcher ? 54 : 24.5, jsLimit);
        else if (names === 'WtEngine') limit = 384;
        else limit += embeddedModuleKiB + (includesMatcher ? 18 : 0);
      }
      const label = external ? pkg + ' [external]' : pkg;
      const result = buildSync({
        absWorkingDir: consumerDir,
        stdin: { contents: `export { ${names} } from '${pkg}';`, resolveDir: consumerDir },
        bundle: true,
        write: false,
        platform: 'browser',
        conditions: external ? ['welltaut-external'] : undefined,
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
      if (blood) {
        const source = result.outputFiles[0].text;
        // The scalar WASM uses hex and the pattern WASM uses base64.
        const modules = source.match(/0061736d01000000|AGFzbQEAAAA/g)?.length ?? 0;
        const full = /KLUv\/[A-Za-z0-9+/]{32}/.test(source);
        const expectFull = wasm && !pattern && !external;
        const expectSmall = wasm && names !== 'lintSchema';
        if (modules !== Number(expectSmall) || full !== expectFull)
          failures.push(label + ' (' + names + ') unexpected WASM inclusion or omission');
      }
      const bytes = gzipSync(result.outputFiles[0].contents, { level: 9 }).length;
      const measurement = `${label} (${names}) ${(bytes / 1024).toFixed(2)} KiB gzip, limit ${limit} KiB`;
      console.log(`[consumer-bundles] ${measurement}`);
      if (bytes > limit * 1024) failures.push(measurement);
    }
  }
  if (failures.length) throw new Error(`Consumer bundle budgets exceeded\n${failures.join('\n')}`);
}
