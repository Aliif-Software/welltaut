import { expect, it } from 'vitest';
import { EngineHistory, lintSchema, WtValidation } from 'welltaut';

import { set } from '../src/engine/commands';
import { Workbook, attachPracticeCells } from '../src/engine/matrixBuilder';
import { precision } from '../src/engine/softmaxMode';
import { createEngine } from './engine';

it('evaluates, explains, previews, grades and rewinds decimal fields', () => {
  const b = new Workbook();
  b.stage('test');
  const x = b.inputVector('x', 2, [0.1, 0.2]);
  b.matmul('z', b.inputMatrix('w', 1, 2, [[1, 1]]), x);
  b.softmaxRow('A', ['x_0_0', 'x_1_0']);
  attachPracticeCells(b.schema, 'z');
  const e = createEngine();
  expect(
    lintSchema(b.schema, { defaultPrecision: precision, registry: e.getFunctionRegistry() }).issues.filter(
      (i) => i.severity === 'error',
    ),
  ).toEqual([]);
  e.compile(b.schema);
  const v = new WtValidation(e),
    h = new EngineHistory(e);
  h.attach();
  expect(e.explain('z_0_0')).toMatchObject({ value: '0.3', dependencies: expect.arrayContaining(['x_0_0']) });
  expect(e.withPreview([set('x_0_0', 1)], (view) => view.explain('z_0_0').value)).toBe('1.2');
  expect(e.explain('z_0_0').value).toBe('0.3');
  expect(v.validateFieldValue('practice_z_0_0', '0.31').valid).toBe(true);
  expect(v.validateFieldValue('practice_z_0_0', '1').valid).toBe(false);
  e.dispatch(set('useExp', 1));
  expect(Number(e.explain('A_0').value)).toBeCloseTo(0.475);
  h.undo();
  expect(e.explain('A_0').value).toBe('0.5');
  h.redo();
  expect(e.explain('useExp').value).toBe('1');
});
