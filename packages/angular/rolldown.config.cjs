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
      // Keep schema imports framework-free and allow service-only consumers to omit Signal Forms.
      codeSplitting: {
        groups: [
          { name: 'schema', test: /[/\\]schema-transform\.js$/, priority: 3 },
          { name: 'engine-service', test: /[/\\]wt-engine\.service\.js$/, priority: 2 },
          { name: 'form-ui', test: /[/\\]\.ngc-out[/\\](components|directives|services|numeric-editor)[/\\.]/, priority: 1 },
        ],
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
