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
