import type { WtEngine } from 'welltaut';

import { attention } from './attention';
import { recurrent, reinforcement } from './feedback';
import { type Block } from './matrixBuilder';
import { linear, xor, training } from './networks';
import { progress } from './practice';
import { workbookOptions } from './softmaxMode';
import { trainingOptions } from './training';
import { transformer, tiny } from './transformer';

export const lessons = [
  {
    title: 'Linear layer',
    build: linear,
    focus: 'Z_0_0',
    description: 'Edit the inputs, weights and biases to see which neurons fire after ReLU.',
  },
  {
    title: 'XOR network',
    build: xor,
    focus: 'Y_0_1',
    description: 'Match the XOR grid at a threshold of 0.5. Rows give the first bit and columns give the second.',
  },
  {
    title: 'Backpropagation',
    build: training,
    options: trainingOptions,
    focus: 'loss_0_0',
    description: 'Follow the loss gradient through the network and update all parameters in one step.',
  },
  {
    title: 'Self-attention',
    build: attention,
    focus: 'score_2_1',
    description: 'Trace how three tokens mix information through queries, keys and values.',
  },
  {
    title: 'Transformer block',
    build: transformer,
    focus: 'result_0_0',
    description: 'Combine two attention heads and trace both residual paths through RMSNorm and a feed-forward layer.',
  },
  {
    title: 'Tiny LLM',
    build: tiny,
    focus: 'prob_2',
    description: 'Choose a prompt, preview the temperature and generate up to four tokens with causal attention.',
  },
  {
    title: 'Recurrent state',
    build: recurrent,
    focus: 'nextHidden_0_0',
    description: 'Feed the next hidden vector back into memory. Change the input between steps.',
  },
  {
    title: 'Q-learning',
    build: reinforcement,
    focus: 'nextQ_0_0',
    description: 'Choose action 0 or 1 in a one-state environment. Only the chosen action learns from its reward.',
  },
];

export function buildLesson(index: number) {
  const workbook = lessons[index].build();
  const targets: Block[] = [];
  for (const block of workbook.blocks) {
    if (workbook.schema[block.cells[0][0]].rule) {
      targets.push(block);
      progress(workbook, block);
      continue;
    }
    for (const path of block.cells.flat()) {
      workbook.schema[path].validations ??= [
        { rule: 'ABS(value) <= 100', message: 'Use a value between −100 and 100.' },
      ];
      workbook.rule('inc_' + path, path + ' + 1');
      workbook.rule('dec_' + path, path + ' - 1');
    }
  }
  const keys = targets.map((block) => block.cells[0][0]);
  workbook.rule('completedMatrices', `SUM(${keys.map((key) => 'complete_' + key).join(', ')})`);
  workbook.rule('lessonProgress', `ROUND(100 * completedMatrices / ${keys.length},0)`);
  return { workbook, targets, options: lessons[index].options ?? workbookOptions };
}

export function blockDependencies(engine: WtEngine, blocks: Block[]) {
  const owner = new Map(blocks.flatMap((block) => block.cells.flat().map((path) => [path, block.name] as const)));
  const links = new Map<string, Set<string>>();
  for (const block of blocks) {
    const parents = new Set<string>();
    for (const path of block.cells.flat()) {
      for (const dep of engine.explain(path).dependencies) {
        const name = owner.get(dep);
        if (name) parents.add(name);
      }
    }
    links.set(block.name, parents);
  }
  return links;
}
