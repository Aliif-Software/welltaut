import type { WtEngine } from 'welltaut';

import { head, identity } from './attention';
import { set } from './commands';
import { Workbook, list, type Matrix } from './matrixBuilder';

function block(b: Workbook, x: Matrix) {
  b.stage('Head 1 · weights');
  const left = head(b, x, 'a_', 0);
  b.stage('Head 2 · weights');
  const right = head(b, x, 'b_', 2);
  b.stage('Combine heads');
  const concat = b.grid('concat', x.length, 4, (i, j) => [...left[i], ...right[i]][j], 'Concatenate');
  const wo = b.inputMatrix('W_O', 4, 4, identity(4));
  const attn = b.matmul('attn', concat, wo, 'Projection');
  const h = b.elemAdd('h', x, attn, 'First sum · X + attn');
  b.stage('Normalize');
  const norm = b.show(
    'norm',
    h.map((r, i) => b.rmsNormRow('norm_' + i, r)),
    'RMSNorm',
  );
  const rms = b.show(
    'rms',
    h.map((_, i) => ['norm_' + i + '_rms']),
    'RMS',
  );
  b.stage('Feed-forward');
  const up = b.inputMatrix('W1', 4, 4, identity(4));
  const z = b.matmul('Z', norm, up);
  const hidden = b.relu('relu', z, 'ReLU');
  const down = b.inputMatrix('W2', 4, 4, identity(4));
  b.stage('Residual');
  const ffn = b.matmul('mlp', hidden, down, 'MLP');
  const result = b.elemAdd('result', h, ffn, 'Second sum · h + MLP');
  b.tokens('rows', x, concat, attn, h, norm, rms, z, hidden, ffn, result);
  return result;
}

export function transformer() {
  const b = new Workbook();
  b.input('causal', 1);
  b.stage('Embeddings');
  block(
    b,
    b.inputMatrix('X', 3, 4, [
      [1, 0, 0, 1],
      [0, 1, 1, 0],
      [1, 1, 0, 1],
    ]),
  );
  return b;
}
export const vocab = ['the', 'cat', 'sat', 'on', 'mat', '.'];
export const prompts = [[0, 1], [0], [0, 4], [1, 2]];

function lookup(key: string, values: string[]) {
  return values.slice(0, -1).reduceRight((rest, v, i) => `IF(${key} == ${i}, ${v}, ${rest})`, values.at(-1)!);
}

export function tiny() {
  const b = new Workbook();
  b.rule('causal', '1');
  b.input('temperature', 1);
  b.schema.temperature.validations = [
    { rule: 'value >= 0.25 && value <= 2', message: 'Temperature must be between 0.25 and 2.' },
  ];
  b.input('length', 2);
  const ids = list(4, (i) => b.input('token_' + i, prompts[0][i] ?? 0));
  b.stage('Vocabulary');
  const table = b.inputMatrix('E', 6, 4, [...identity(4), [0, -1, 0, 0], [0, 0, -1, 0]], 'Token embeddings');
  const x = b.grid(
    'X',
    4,
    4,
    (i, j) =>
      lookup(
        ids[i],
        table.map((row) => row[j]),
      ),
    'Sequence · X',
  );
  const output = block(b, x);
  b.stage('Readout');
  const last = b.grid(
    'last',
    1,
    4,
    (_, j) =>
      lookup(
        'length - 1',
        output.map((row) => row[j]),
      ),
    'Last token',
  );
  const projection = b.inputMatrix(
    'vocabW',
    4,
    6,
    [
      [0, 2, 0, 0, 1, 0],
      [0, 0, 2, 0, 0, -2],
      [0, 0, 0, 2, 0, -1],
      [2, 0, 0, 0, 0, 0],
    ],
    'Vocabulary projection',
  );
  const logits = b.matmul('logits', last, projection, 'Logits');
  b.stage('Next token');
  const scaled = b.grid('scaled', 1, 6, (_, j) => logits[0][j] + ' / MAX(temperature, 0.25)', 'Temperature scaling');
  const probs = b.softmaxRow('prob', scaled[0]);
  b.show('maximum', [['max_prob']], 'Maximum');
  b.show('mass', [probs.map((_, j) => 'weight_prob_' + j)], 'Numerators');
  b.show('denominator', [['den_prob']], 'Sum');
  b.show('prob', [probs], 'Probabilities');
  const max = b.rule('best', `MAX(${probs.join(', ')})`);

  b.stage('Selection');
  b.show('best', [[max]], 'Highest probability');
  const [ties] = b.grid('ties', 1, vocab.length, (_, j) => `IF(${probs[j]} == best, 1, 0)`, 'Matches');
  b.rule(
    'argmax',
    ties.reduceRight((rest, v, i) => `IF(${v} == 1, ${i}, ${rest})`, '0'),
  );
  b.show('argmax', [['argmax']], 'First match');
  b.rule('lastId', lookup('length - 1', ids));
  b.rule('canGenerate', 'IF(length < 4 && lastId != 5 && temperature >= 0.25 && temperature <= 2, 1, 0)');
  b.rule('nextLength', 'length + 1');
  return b;
}

export function promptCommands(prompt: number[]) {
  if (prompt.length < 1 || prompt.length > 4 || prompt.some((id) => !Number.isInteger(id) || !vocab[id]))
    throw new Error('Choose one to four vocabulary tokens.');
  return [set('length', prompt.length), ...list(4, (i) => set('token_' + i, prompt[i] ?? 0))];
}

export function append(engine: WtEngine, choice?: number) {
  const n = Number(engine.explain('length').value);
  if (Number(engine.explain('canGenerate').value) !== 1) return;
  const token = choice ?? Number(engine.explain('argmax').value);
  if (!Number.isInteger(token) || !vocab[token]) throw new Error('Invalid token selection');
  engine.execute([set('token_' + n, token), set('length', String(engine.explain('nextLength').value))]);
}
