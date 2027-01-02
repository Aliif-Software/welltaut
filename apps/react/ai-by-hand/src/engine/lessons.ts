import type { WtEngine } from 'welltaut';

import { worksheets } from '../catalog';
import { attention } from './attention';
import { recurrent, reinforcement } from './feedback';
import { type Block } from './matrixBuilder';
import { linear, xor, training } from './networks';
import { progress } from './practice';
import { workbookOptions } from './softmaxMode';
import { trainingOptions } from './training';
import { transformer, tiny } from './transformer';

const definitions = {
  linear: {
    build: linear,
    focus: 'Z_0_0',
    description: 'Edit the inputs, weights and biases to see which neurons fire after ReLU.',
  },
  xor: {
    build: xor,
    focus: 'Y_0_1',
    description: 'Match the XOR grid at a threshold of 0.5. Rows give the first bit and columns give the second.',
  },
  backpropagation: {
    build: training,
    options: trainingOptions,
    focus: 'loss_0_0',
    description: 'Follow the loss gradient through the network and update all parameters in one step.',
  },
  attention: {
    build: attention,
    focus: 'score_2_1',
    description: 'Trace how three tokens mix information through queries, keys and values.',
  },
  transformer: {
    build: transformer,
    focus: 'result_0_0',
    description: 'Combine two attention heads and trace both residual paths through RMSNorm and a feed-forward layer.',
  },
  'tiny-llm': {
    build: tiny,
    focus: 'prob_2',
    description: 'Choose a prompt and predict the next word or finish the sentence with causal attention.',
  },
  recurrent: {
    build: recurrent,
    focus: 'nextHidden_0_0',
    description: 'Feed the next hidden vector back into memory. Change the input between steps.',
  },
  'q-learning': {
    build: reinforcement,
    focus: 'nextQ_0_0',
    description: 'Choose action 0 or 1 in a one-state environment. Only the chosen action learns from its reward.',
  },
};

export const lessons = worksheets.map((sheet) => ({ ...sheet, ...definitions[sheet.slug] }));

export function buildLesson(index: number) {
  const lesson = lessons[index];
  const workbook = lesson.build();
  const targets: Block[] = [];
  for (const block of workbook.blocks) {
    if (workbook.schema[block.cells[0][0]].rule) {
      // Literal data (XOR points and truth table) has no calculation to solve.
      if (block.cells.flat().every((p) => /^-?\d+(?:\.\d+)?$/.test(workbook.schema[p].rule ?? ''))) continue;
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
  // A clear is undoable. Remember the exercise to reopen when replaying across it.
  workbook.schema.practiceExit = { value: '' };
  const keys = targets.map((block) => block.cells[0][0]);
  workbook.rule('completedMatrices', `SUM(${keys.map((key) => 'complete_' + key).join(', ')})`);
  workbook.rule('lessonProgress', `ROUND(100 * completedMatrices / ${keys.length},0)`);
  return { workbook, targets, options: 'options' in lesson ? lesson.options : workbookOptions };
}

export function blockDependencies(engine: WtEngine, blocks: Block[]) {
  const owner = new Map(blocks.flatMap((block) => block.cells.flat().map((path) => [path, block.name] as const)));
  const inputs = new Map<string, string[]>();
  // Cross helper formulas that have no matrix of their own, stopping at
  // the next displayed cells so each connector represents one visual step.
  function predecessors(path: string) {
    const cached = inputs.get(path);
    if (cached) return cached;
    const visible = new Set<string>();
    const seen = new Set([path]);
    for (const field of seen) {
      for (const dep of engine.explain(field).dependencies) {
        if (owner.has(dep)) visible.add(dep);
        else seen.add(dep);
      }
    }
    const paths = [...visible];
    inputs.set(path, paths);
    return paths;
  }

  const parents = new Map<string, Map<string, [string, string][]>>();
  for (const block of blocks) {
    const edges = new Map<string, [string, string][]>();
    for (const path of block.cells.flat()) {
      for (const dep of predecessors(path)) {
        const name = owner.get(dep);
        if (name === undefined) throw new Error('Missing block for ' + dep);
        const pairs = edges.get(name) ?? [];
        pairs.push([dep, path]);
        edges.set(name, pairs);
      }
    }
    parents.set(block.name, edges);
  }

  function upstream(path: string, visible: Set<string>) {
    const visited = new Set([path]);
    for (const field of visited) {
      for (const dep of predecessors(field)) {
        if (visible.has(dep)) visited.add(dep);
      }
    }
    visited.delete(path);
    return visited;
  }
  return { parents, upstream, owner };
}

export type WorkbookLinks = ReturnType<typeof blockDependencies>;
