import type { WtEngine } from 'welltaut';

import { set } from './commands';
import { Workbook } from './matrixBuilder';
import { backward } from './training';

export function linear() {
  const b = new Workbook();
  b.stage('Inputs');
  const x = b.inputVector('x', 3, [1, 2, 1], 'Input · x');
  const w = b.inputMatrix(
    'W',
    2,
    3,
    [
      [2, 1, -1],
      [-1, 0, 1],
    ],
    'Weights · W',
  );
  const bias = b.inputVector('b', 2, [1, -1], 'Bias · b');
  b.stage('Linear layer');
  const z = b.addBias('Z', b.matmul('dot', w, x, 'W × x'), bias, 'Sum · Z');
  b.relu('h', z, 'ReLU');
  return b;
}

export function xor() {
  const b = new Workbook();
  b.stage('Hidden layer');
  const x = b.grid(
    'points',
    2,
    4,
    (i, j) =>
      String(
        [
          [0, 0, 1, 1],
          [0, 1, 0, 1],
        ][i][j],
      ),
    'Points · columns',
  );
  const w = b.inputMatrix('W1', 4, 2, [
    [1, -1],
    [-1, 1],
    [1, 1],
    [-1, -1],
  ]);
  const bias = b.inputVector('b1', 4, [0, 0, -1, 1]);
  const z = b.addBias('Z', b.matmul('dot', w, x), bias);
  const h = b.relu('H', z, 'ReLU');
  b.stage('Output layer');
  const w2 = b.inputMatrix('W2', 1, 4, [[1, 1, 0, 0]]);
  const b2 = b.inputVector('b2', 1, [0]);
  const y = b.addBias('Y', b.matmul('logit', w2, h), b2, 'Scores');
  b.stage('Decision grid');
  const truth = b.grid('truth', 2, 2, (i, j) => String(Number(i !== j)), 'XOR target');
  const predictions = b.grid('prediction', 2, 2, (i, j) => `IF(${y[0][i * 2 + j]} >= 0.5, 1, 0)`, 'Predicted');
  b.input('challenge', 0);
  b.input('edits', 0);
  b.rule('nextEdits', 'edits + 1');
  for (const path of [w, bias, w2, b2].flat(2)) b.challengeParameters.add(path);
  const answers = truth.flat();
  const matches = predictions.flat().map((path, i) => `IF(${path} == ${answers[i]}, 1, 0)`);
  b.rule('matched', `SUM(${matches.join(', ')})`);
  b.rule('solved', 'IF(matched == 4, 1, 0)');
  return b;
}

export function training() {
  const b = new Workbook();
  b.stage('Parameters');
  const x = b.inputVector('x', 2, [1, 0]);
  const w = b.inputMatrix('W1', 3, 2, [
    [1, 0],
    [0, 1],
    [1, 1],
  ]);
  const bias = b.inputVector('b1', 3, [0, 0, 0]);
  const w2 = b.inputMatrix('W2', 1, 3, [[1, -1, 1]]);
  const bias2 = b.inputVector('b2', 1, [0]);
  const target = b.inputVector('target', 1, [1])[0][0];
  b.inputVector('lr', 1, [0.05], 'Learning rate');
  b.stage('Forward pass');
  const z = b.addBias('Z', b.matmul('dot', w, x), bias);
  const h = b.relu('H', z, 'ReLU');
  const y = b.addBias('Y', b.matmul('logit', w2, h), bias2)[0][0];
  b.grid('loss', 1, 1, () => `POWER(${y} - ${target}, 2)`, 'Squared loss');
  backward(b, { W1: w, b1: bias, W2: w2, b2: bias2 });
  return b;
}

export function startXor(engine: WtEngine, b: Workbook) {
  const parameters = [...b.challengeParameters];
  engine.execute([
    ...parameters.map((path) => set(path, path.startsWith('W2_') ? 0 : String(b.schema[path].value))),
    set('challenge', 1),
    set('edits', 0),
  ]);
}
