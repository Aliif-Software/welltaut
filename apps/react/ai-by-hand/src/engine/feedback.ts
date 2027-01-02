import { Workbook } from './matrixBuilder';

function loop(label: string) {
  const b = new Workbook();
  b.operation = label;
  b.condition = 'canAdvance';
  b.input('iteration', 0);
  b.rule('canAdvance', 'IF(iteration < 20, 1, 0)');
  b.updates.iteration = b.rule('nextIteration', 'iteration + 1');
  return b;
}

export function recurrent() {
  const b = loop('Advance state');
  b.stage('Recurrent inputs');
  const x = b.inputVector('x', 2, [1, 0], 'Input');
  const memory = b.inputVector('hidden', 2, [0, 0], 'Memory');
  const recurrent = b.inputMatrix(
    'R',
    2,
    2,
    [
      [0.5, 0],
      [1, 0.5],
    ],
    'Recurrent weights',
  );
  b.stage('One time step');
  const projected = b.matmul('projection', recurrent, memory, 'R × memory');
  const next = b.relu('nextHidden', b.elemAdd('sum', projected, x, 'Add input'), 'ReLU');
  memory.forEach(([path], i) => (b.updates[path] = b.rule('store_' + path, `ROUND(${next[i][0]}, 12)`)));
  return b;
}

export function reinforcement() {
  const b = loop('Update Q');
  b.stage('One-state environment');
  const values = b.inputVector('Q', 2, [0, 0], 'Action values');
  b.inputVector('reward', 2, [1, 2], 'Rewards');
  b.inputVector('alpha', 1, [0.5], 'Learning rate');
  b.inputVector('gamma', 1, [0.5], 'Discount');
  b.inputVector('action', 1, [0], 'Action · 0 or 1');
  for (const p of ['alpha_0_0', 'gamma_0_0'])
    b.schema[p].validations = [{ rule: 'value >= 0 && value <= 1', message: 'Use a fraction from 0 to 1.' }];
  b.schema.action_0_0.validations = [{ rule: 'value == 0 || value == 1', message: 'Choose action 0 or 1.' }];
  b.stage('Q-learning');
  b.grid('best', 1, 1, () => 'MAX(Q_0_0, Q_1_0)', 'Best value');
  b.grid('target', 2, 1, (i) => `reward_${i}_0 + gamma_0_0 * best_0_0`, 'Reward + discounted best');
  b.grid('delta', 2, 1, (i) => `target_${i}_0 - Q_${i}_0`, 'Prediction error');
  const next = b.grid(
    'nextQ',
    2,
    1,
    (i) => `IF(action_0_0 == ${i}, ROUND(Q_${i}_0 + alpha_0_0 * delta_${i}_0, 12), Q_${i}_0)`,
    'Next action values',
  );
  values.forEach(([path], i) => (b.updates[path] = next[i][0]));
  return b;
}
