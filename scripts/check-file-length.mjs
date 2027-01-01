import { globSync, readFileSync } from 'node:fs';

const target = 600;
const limit = 800;
const extensions = '{ts,tsx,mts,cts,js,jsx,mjs,cjs,css,scss,html}';
const sources = [
  '*',
  'packages/*/*',
  'packages/*/{src,tests,benchmarks}/**/*',
  'internal/*/src/**/*',
  'apps/*/*/*',
  'apps/*/*/{src,tests,cypress}/**/*',
  'apps/shared/**/*',
  'apps/docs/*',
  'apps/docs/{client,styles,src,tests}/**/*',
  'scripts/**/*',
  'bindings/typescript/*',
  'conformance/**/*',
  'examples/blood/*',
  'packages/*/{blood-tests,blood-benchmarks}/**/*',
];
const files = globSync(
  sources.map((source) => `${source}.${extensions}`),
  {
    // Dependency directories and Cypress screenshot folders can end in .js or .ts.
    exclude: ['**/node_modules/**', '**/dist/**', '**/cypress/{screenshots,videos,downloads}/**'],
  },
);
let overTarget = 0;
let violations = 0;

for (const path of files.sort()) {
  const text = readFileSync(path, 'utf8');
  const lines = text.split('\n').length - Number(text.endsWith('\n'));
  if (lines < target) continue;
  overTarget++;
  if (lines <= limit) {
    console.log(`${path} has ${lines} lines (target below ${target}).`);
    continue;
  }
  console.error(`${path} has ${lines} lines (maximum ${limit}).`);
  violations++;
}

console.log(
  `Checked ${files.length} files. ${overTarget} have ${target} or more lines. ${violations} exceed ${limit}.`,
);
if (violations > 0) process.exitCode = 1;
