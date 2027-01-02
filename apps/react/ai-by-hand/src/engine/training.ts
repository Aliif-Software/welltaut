import type { WtEngine } from 'welltaut';

import { set } from './commands';
import { differentiate } from './differentiate';
import type { Workbook, Matrix } from './matrixBuilder';
import { workbookOptions } from './softmaxMode';

export const optimizers = ['SGD', 'Momentum', 'Adam'];
const loss = 'loss_0_0';
const trainingLimit = 100;
// Squaring a small gradient and multiplying by 0.001 needs more places than the final weight.
const momentScale = 36;
export const trainingOptions = {
  ...workbookOptions,
  engineOptions: {
    ...workbookOptions.engineOptions,
    decimal: {
      ...workbookOptions.engineOptions.decimal,
      divisionScale: momentScale,
      maxInputDigits: 512,
      // The final committed graph still evaluates the next bias corrections.
      maxExponent: trainingLimit + 1,
    },
  },
};

export function backward(b: Workbook, parameters: Record<string, Matrix>) {
  const paths = Object.values(parameters).flat(2);
  Object.assign(b.schema, differentiate(b.schema, { loss, parameters: paths }));
  b.stage('Backward pass');
  const show = (label: string, m: Matrix) =>
    b.show(
      label,
      m.map((row) => row.map((path) => 'd_' + path)),
      label,
    );
  for (const [field, label] of [
    ['Y', '∂L / ∂Y'],
    ['H', '∂L / ∂H'],
    ['Z', '∂L / ∂Z'],
  ]) {
    const source = b.blocks.find((block) => block.name === field);
    if (!source) throw new Error('Missing gradient source ' + field);
    show(label, source.cells);
  }
  for (const [name, m] of Object.entries(parameters)) show('d_' + name, m);
  b.stage('After one step');
  b.operation = 'Train';
  b.condition = 'canTrain';
  b.input('optimizer', 0);
  b.input('iteration', 0);
  b.input('previousLoss', 0);
  b.rule('nextIteration', 'iteration + 1');
  b.input('trained', 0);
  b.updates.trained = b.rule('trainingStep', '1');
  b.rule('improvement', `IF(trained == 0, 0, previousLoss - ${loss})`);
  b.rule('converged', `IF(${loss} < 0.01, 1, 0)`);
  b.rule('challengeWon', 'IF(trained == 1 && target_0_0 == 1 && converged == 1 && iteration <= 5, 1, 0)');

  b.schema.lr_0_0.validations = [
    { rule: 'value > 0 && value <= 1', message: 'Use a learning rate above zero and at most one.' },
  ];
  b.updates.iteration = 'nextIteration';
  b.updates.previousLoss = loss;
  for (const [name, m] of Object.entries(parameters)) {
    const next = b.grid('next_' + name, m.length, m[0].length, (i, j) => {
      const path = m[i][j],
        g = 'd_' + path;
      const state = (prefix: string, rule: string) => {
        const input = b.input(prefix + '_' + path, 0);
        const output = b.rule('next_' + input, `ROUND(${rule}, ${momentScale})`);
        b.updates[input] = output;
        return output;
      };
      const velocity = state('velocity', `0.9 * velocity_${path} + ${g}`);
      const first = state('first', `0.9 * first_${path} + 0.1 * ${g}`);
      const second = state('second', `0.999 * second_${path} + 0.001 * POWER(${g}, 2)`);
      const mean = b.rule('mean_' + path, `${first} / (1 - POWER(0.9, nextIteration))`);
      const variance = b.rule('variance_' + path, `${second} / (1 - POWER(0.999, nextIteration))`);
      const direction = b.rule(
        'direction_' + path,
        `IF(optimizer == 0, ${g}, IF(optimizer == 1, ${velocity}, ${mean} / (SQRT(${variance}) + 0.00000001)))`,
      );
      return `ROUND(${path} - lr_0_0 * ${direction}, 12)`;
    });
    m.forEach((row, i) => row.forEach((path, j) => (b.updates[path] = next[i][j])));
  }
  const changed = paths.map((p) => `${p} != ${b.updates[p]}`).join(' || ');
  b.rule('stalled', `IF(converged == 0 && !(${changed}), 1, 0)`);
  b.rule(
    'canTrain',
    `IF(converged == 0 && stalled == 0 && iteration < ${trainingLimit} && lr_0_0 > 0 && lr_0_0 <= 1, 1, 0)`,
  );
  b.input('epsilon', 0.0001);
  b.input('lossPlus', 0);
  b.input('lossMinus', 0);
  b.input('analytical', 0);
  b.rule('numerical', '(lossPlus - lossMinus) / (2 * epsilon)');
  b.rule('gap', 'ABS(numerical - analytical)');
  b.rule('matches', 'IF(gap <= 0.0001, 1, 0)');
  for (const path of paths) {
    b.rule('plus_' + path, path + ' + epsilon');
    b.rule('minus_' + path, path + ' - epsilon');
  }
}

export function checkGradient(engine: WtEngine, path: string) {
  function sample(prefix: string) {
    const value = engine.explain(prefix + path).value;
    if (value == null) throw new Error('Unavailable perturbation for ' + path);
    return engine.withPreview([set(path, String(value))], (view) => {
      const result = view.explain(loss);
      if (result.error) throw new Error(result.error.message);
      return String(result.value);
    });
  }
  const commands = [
    set('lossPlus', sample('plus_')),
    set('lossMinus', sample('minus_')),
    set('analytical', String(engine.explain('d_' + path).value)),
  ];
  return engine.withPreview(commands, (view) =>
    Object.fromEntries(
      ['lossPlus', 'lossMinus', 'analytical', 'numerical', 'gap', 'matches'].map((key) => [
        key,
        String(view.explain(key).value),
      ]),
    ),
  );
}
