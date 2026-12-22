// Earlier groups own shared dependencies. Keep headless editors independent
// of the engine service, and services independent of component declarations.
const esmGroups = [
  ['schema', /[/\\]schema-transform\.js$/],
  ['editors', /[/\\](wt-focus-controller|numeric-editor|constants|wt-text-resolver)\.js$/],
  ['engine-service', /[/\\]wt-engine\.service\.js$/],
  ['history-service', /[/\\]wt-history\.service\.js$/],
  ['form-service', /[/\\]wt-form\.service\.js$/],
  ['form-ui', /[/\\]\.ngc-out[/\\](components|directives|services)[/\\]/],
];

/** @type {import('rolldown').Config} */
module.exports = {
  input: {
    index: './.ngc-out/index.js',
    runtime: './.ngc-out/runtime.js',
    'schema-transform': './.ngc-out/schema-transform.js',
  },
  treeshake: true,
  output: [
    {
      dir: 'dist',
      format: 'cjs',
      entryFileNames: '[name].js',
      chunkFileNames: '[name].js',
      sourcemap: true,
    },
    {
      dir: 'dist',
      format: 'esm',
      codeSplitting: {
        groups: esmGroups.map(([name, test], index) => ({ name, test, priority: esmGroups.length - index })),
      },
      entryFileNames: '[name].mjs',
      chunkFileNames: '[name].mjs',
      sourcemap: true,
    },
  ],
  platform: 'neutral',
  external: [
    '@welltaut/core',
    '@welltaut/core/adapter',
    '@angular/core',
    '@angular/core/rxjs-interop',
    '@angular/common',
    '@angular/forms',
    '@angular/forms/signals',
    '@angular/platform-browser',
    'rxjs',
    'rxjs/operators',
  ],
  target: 'es2022',
};
