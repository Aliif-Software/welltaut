/** @type {import('rolldown').Config} */
module.exports = {
  input: 'src/index.ts',
  treeshake: true,
  output: [
    {
      dir: 'dist',
      format: 'cjs',
      entryFileNames: '[name].js',
      sourcemap: true,
    },
    {
      dir: 'dist',
      format: 'esm',
      entryFileNames: '[name].mjs',
      sourcemap: true,
    },
  ],
  platform: 'neutral',
  external: [
    'react',
    'react-dom',
    'react/jsx-runtime',
    'react/jsx-dev-runtime',
    '@welltaut/core',
    '@welltaut/core/adapter',
  ],
  target: 'es2022',
};
