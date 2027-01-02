import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

const { outputFiles } = await build({
  stdin: {
    contents:
      "export {EngineTransitions} from './validation/engine-transitions'; export {WtValidation} from './validation/wt-validation'; export {AsyncValidationService} from './validation/async-validation'; export * from './graph/dependency-graph'; export {WtEngine} from './core/engine'; export {EngineHistory} from './core/history'; export {renamePath,ensureDefault} from './core/migration'; export {Parser} from './parser/parser';",
    resolveDir: fileURLToPath(new URL('../packages/core/src/', import.meta.url)),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  write: false,
});
export const {
  WtEngine,
  EngineTransitions,
  WtValidation,
  AsyncValidationService,
  EngineHistory,
  renamePath,
  ensureDefault,
  DependencyGraph,
  getTargetedExecutionPlan,
  Parser,
  extractDependencies,
} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
