import { gzipSync } from 'node:zlib';

import { buildSync } from 'esbuild';

// Maximum gzip KiB after bundling a consumer of the installed tarballs.
// Keep framework peers external, but include Angular Forms and all WellTaut code.
const budgets = [
  ['@welltaut/core', 'compareDecimal', 5],
  ['welltaut', 'compareDecimal', 5],
  ['@welltaut/core/adapter', 'subscribeAdapter', 1],
  ['@welltaut/core', 'WtEngine', 73],
  ['@welltaut/core', 'WtEngine, WtValidation', 84],
  ['@welltaut/core', 'WtEngine, WtValidation, EngineHistory, AsyncValidationService', 90],
  ['@welltaut/react', 'useWtEngine', 89],
  ['@welltaut/react', 'WtForm, WtField', 96],
  ['@welltaut/angular/runtime', 'WtEngineService', 89],
  ['@welltaut/angular/runtime', 'WtEngineService, WtFormService', 135],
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
