import { CommandType, type WtEngine, type WtSchema } from 'welltaut';

import type { Block, Matrix, Workbook } from './matrixBuilder';

const matches = (answer: string, path: string) =>
  `IF(ROUND(${path}, 0) == ${path}, ${answer} == ${path}, ABS(${answer} - ${path}) <= 0.05)`;

export function attachPracticeCells(schema: WtSchema, prefix: string | Matrix) {
  const paths =
    typeof prefix === 'string' ? Object.keys(schema).filter((p) => p.startsWith(prefix + '_')) : prefix.flat();
  const additions: WtSchema = Object.create(null);
  for (const path of paths) {
    if (!schema[path].rule) continue;
    const answer = 'practice_' + path;
    for (const key of [answer, 'grade_' + path]) {
      if (Object.hasOwn(schema, key) || Object.hasOwn(additions, key)) throw new Error('Duplicate field ' + key);
    }
    additions[answer] = {
      value: null,
      numericInput: true,
      validations: [
        {
          rule: `IF(IS_NULL(value), true, ${matches('value', path)})`,
          message: 'Check the highlighted inputs and operation.',
        },
      ],
    };
    additions['grade_' + path] = {
      rule: `IF(IS_NULL(${answer}), 0, IF(${matches(answer, path)}, 1, IF(${answer} < ${path}, -1, -2)))`,
    };
  }
  Object.assign(schema, additions);
}

export function progress(b: Workbook, block: Block) {
  const { cells, tokenAxis } = block;
  attachPracticeCells(b.schema, cells);
  const axis = b.schema.length ? tokenAxis : undefined;
  const totals = cells.map((row, i) =>
    row.map((path, j) => {
      const condition =
        axis === 'rows' ? `length > ${i}` : axis === 'columns' ? `length > ${j}` : `length > ${Math.max(i, j)}`;
      const correct = `IF(grade_${path} == 1, 1, 0)`;
      return axis ? `IF(${condition}, ${correct}, 0)` : correct;
    }),
  );
  const total =
    axis === 'both'
      ? 'length * length'
      : axis === 'rows'
        ? 'length * ' + cells[0].length
        : axis === 'columns'
          ? 'length * ' + cells.length
          : String(cells.flat().length);
  const key = cells[0][0];
  b.rule('correct_' + key, `SUM(${totals.flat().join(', ')})`);
  b.rule('total_' + key, total);
  b.rule('progress_' + key, `ROUND(100 * correct_${key} / total_${key}, 0)`);
  b.rule('complete_' + key, `IF(correct_${key} == total_${key}, 1, 0)`);
}

export function clearAnswers(engine: WtEngine, targets: Block[], target: string) {
  const board = engine.getBlackboard();
  const commands = targets
    .flatMap((m) => m.cells.flat())
    .map((p) => 'practice_' + p)
    .filter((p) => {
      const node = board.get(p);
      return node?.kind === 'value' && node.value !== null;
    })
    .map((path) => ({ type: CommandType.SetValue, path, payload: null }));
  if (commands.length) {
    const previous = String(engine.explain('practiceExit').value);
    const count = Number(previous.split(':')[0]) + 1;
    engine.execute([...commands, { type: CommandType.SetValue, path: 'practiceExit', payload: count + ':' + target }]);
  }
}
