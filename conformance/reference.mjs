import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

const { outputFiles } = await build({
  stdin: {
    contents:
      "export * from './graph/dependency-graph'; export {WtEngine} from './core/engine'; export {EngineHistory} from './core/history'; export {Parser} from './parser/parser';",
    resolveDir: fileURLToPath(new URL('../packages/core/src/', import.meta.url)),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  write: false,
});
export const { WtEngine, EngineHistory, DependencyGraph, getTargetedExecutionPlan, Parser, extractDependencies } =
  await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
