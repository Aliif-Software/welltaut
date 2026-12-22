// Each group includes its dependencies unless a higher priority group owns them.
// Leave the public index as re-exports so consumers can drop entire features.
const esmGroups = [
  ['adapter-internal', /[/\\]adapter-internal\.ts$/],
  ['constants', /[/\\]constants\.ts$/],
  ['decimal', /[/\\]precision[/\\](decimal-input|numeric-draft)\.ts$/],
  ['language', /[/\\](pattern-engine|schema-transform|parser|dependency-graph)\.ts$/],
  // Keep shared runtime code out of the WtEngine class chunk. Its computed
  // symbol methods can otherwise retain the entire engine for helper imports.
  ['runtime', /[/\\]core[/\\]engine-[^/\\]+\.ts$/],
  ['engine', /[/\\]core[/\\]engine\.ts$/],
  ['validation', /[/\\]validation[/\\]wt-validation\.ts$/],
  ['history', /[/\\]core[/\\]history\.ts$/],
  ['async-validation', /[/\\]validation[/\\]async-validation\.ts$/],
  ['extras', /[/\\]src[/\\](core|validation|schema|precision|parser|graph)[/\\]/],
];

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
      codeSplitting: {
        groups: esmGroups.map(([name, test], index) => ({ name, test, priority: esmGroups.length - index })),
      },
      entryFileNames: '[name].mjs',
      chunkFileNames: '[name].mjs',
      sourcemap: true,
    },
  ],
  platform: 'neutral',
  target: 'es2022',
};
