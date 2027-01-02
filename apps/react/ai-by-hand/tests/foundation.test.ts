import { expect, it } from 'vitest';
import { EngineHistory, lintSchema, WtValidation } from 'welltaut';

import { set } from '../src/engine/commands';
import { blockDependencies } from '../src/engine/lessons';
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

it('rejects invalid shapes, missing values and practice collisions before insertion', () => {
  const b = new Workbook();
  b.stage('inputs');
  expect(() => b.relu('h', [['a'], ['a', 'b']])).toThrow(/rectangular/);
  expect(() => b.inputMatrix('x', 1, 2, [Array<number>(2)])).toThrow();
  expect(b.schema.x_0_0).toBeUndefined();
  b.rule('z_0', '1');
  b.rule('z_1', '2');
  b.input('grade_z_1', 7);
  expect(() => attachPracticeCells(b.schema, 'z')).toThrow(/Duplicate/);
  expect(b.schema.grade_z_1.value).toBe('7');
  expect(b.schema.practice_z_0).toBeUndefined();
});

it('traces shared inputs through non-grid formulas without including unrelated cells', () => {
  const b = new Workbook();
  b.stage('Example');
  b.inputVector('x', 2, [1, 2]);
  b.rule('helper', 'x_0_0 * 2');
  b.grid('middle', 1, 2, (_, j) => (j ? 'helper + 1' : 'helper'));
  b.grid('result', 1, 1, () => 'middle_0_0 + middle_0_1');
  const engine = createEngine();
  engine.compile(b.schema);
  const graph = blockDependencies(engine, b.blocks);
  const visible = new Set(b.blocks.flatMap((block) => block.cells.flat()));
  expect(graph.upstream('result_0_0', visible)).toEqual(new Set(['middle_0_0', 'middle_0_1', 'x_0_0']));
  expect(graph.parents.get('middle')?.get('x')).toEqual([
    ['x_0_0', 'middle_0_0'],
    ['x_0_0', 'middle_0_1'],
  ]);
  expect(graph.upstream('x_0_0', visible).size).toBe(0);
});
