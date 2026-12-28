import { basename } from 'node:path';

import { alias } from './consumer.config.mjs';

const core = basename(process.cwd()) === 'core';
const api = alias.find(({ find }) => find.test?.('@welltaut/core')).replacement;
const adapter = alias.find(({ find }) => find === '@welltaut/core/adapter').replacement;

export default {
  test: { include: ['benchmarks/**/*.bench.spec.{ts,tsx}', 'blood-benchmarks/**/*.spec.ts'], maxWorkers: 1 },
  resolve: {
    alias: [
      ...(core
        ? [
            { find: /^\.\.\/src\/adapter$/, replacement: adapter },
            {
              find: /^\.\.\/src(?:\/(?:core\/(?:blackboard|engine|registry|transaction)|graph\/dependency-graph|parser\/(?:parser|evaluator)|validation\/(?:wt-validation|async-validation)))?$/,
              replacement: api,
            },
          ]
        : []),
      ...alias,
    ],
  },
};
