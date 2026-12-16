/** @type {import('rolldown').Config} */
module.exports = {
  input: { index: 'src/index.ts', adapter: 'src/adapter.ts' },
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
  target: 'es2022',
};
