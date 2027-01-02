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

// Each token supplies one editable embedding row and one vocabulary projection column.
// The shared embedding for mat, home and fly makes punctuation likely after each.
type Vector = [number, number, number, number];
const tokens: [word: string, embedding: Vector, projection: Vector][] = [
  ['the', [1, 0, 0, 0], [0, 0, 0, 4]],
  ['cat', [0, 1, 0, 0], [2, 0, -2, 0]],
  ['sat', [0, 0, 3, 0], [0, 2, 0, 0]],
  ['on', [0, 0, 0, 1], [0, 0, 3, 0]],
  ['mat', [0, -1, 0, 0], [1.5, 0, 1.5, 1]],
  ['.', [0, 0, -1, 0], [0, -6, 0, 0]],
  ['dog', [0, 0, 0, -1], [1, 0, 0, 0]],
  ['ran', [-1, 0, 0, 0], [0, 0, 0, -4]],
  ['home', [0, -1, 0, 0], [-4, 0, 0, 0.5]],
  ['birds', [0, 0, -1, 0], [1, 0, 0, 0]],
  ['can', [-1, 0, 0, -1], [0, 0, -5, 0]],
  ['fly', [0, -1, 0, 0], [-2, 0, 0, -3]],
];
export const vocab = tokens.map(([word]) => word);
export const contextSize = 7;
export const prompts = ['the cat', 'the', 'the dog', 'birds', 'the birds', 'the dog sat', 'the cat ran'].map((prompt) =>
  prompt.split(' ').map((word) => vocab.indexOf(word)),
);

function lookup(key: string, values: string[]) {
  const last = values.at(-1);
  if (last === undefined) throw new Error('Empty lookup for ' + key);
  return values.slice(0, -1).reduceRight((rest, v, i) => `IF(${key} == ${i}, ${v}, ${rest})`, last);
}

export function tiny() {
  const b = new Workbook();
  b.rule('causal', '1');
  b.input('temperature', 1);
  b.schema.temperature.validations = [
    { rule: 'value >= 0.25 && value <= 2', message: 'Temperature must be between 0.25 and 2.' },
  ];
  b.input('length', prompts[0].length);
  const ids = list(contextSize, (i) => b.input('token_' + i, prompts[0][i] ?? 0));
  b.stage('Vocabulary');
  const table = b.inputMatrix(
    'E',
    vocab.length,
    4,
    tokens.map(([, embedding]) => embedding),
    'Token embeddings',
  );
  const x = b.grid(
    'X',
    contextSize,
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
    vocab.length,
    list(4, (i) => tokens.map(([, , projection]) => projection[i])),
    'Vocabulary projection',
  );
  const logits = b.matmul('logits', last, projection, 'Logits');
  b.stage('Next token');
  const scaled = b.grid(
    'scaled',
    1,
    vocab.length,
    (_, j) => logits[0][j] + ' / MAX(temperature, 0.25)',
    'Temperature scaling',
  );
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
  b.rule(
    'canGenerate',
    `IF(length < ${contextSize} && lastId != ${vocab.indexOf('.')} && temperature >= 0.25 && temperature <= 2, 1, 0)`,
  );
  b.rule('nextLength', 'length + 1');
  return b;
}

function validToken(id: number) {
  return Number.isInteger(id) && id >= 0 && id < vocab.length;
}

export function promptCommands(prompt: number[]) {
  if (prompt.length < 1 || prompt.length > contextSize || !Array.from(prompt).every(validToken))
    throw new Error(`Choose 1 to ${contextSize} vocabulary tokens.`);
  return [set('length', prompt.length), ...list(contextSize, (i) => set('token_' + i, prompt[i] ?? 0))];
}

export function append(engine: WtEngine, choice?: number) {
  const n = Number(engine.explain('length').value);
  if (Number(engine.explain('canGenerate').value) !== 1) return;
  const token = choice ?? Number(engine.explain('argmax').value);
  if (!validToken(token)) throw new Error('Invalid token selection');
  engine.execute([set('token_' + n, token), set('length', String(engine.explain('nextLength').value))]);
}

export function finishSentence(engine: WtEngine) {
  // Recompute the distribution after every token, retaining one undo step per prediction.
  for (let i = Number(engine.explain('length').value); i < contextSize; i++) {
    if (Number(engine.explain('canGenerate').value) !== 1) break;
    append(engine);
  }
}
