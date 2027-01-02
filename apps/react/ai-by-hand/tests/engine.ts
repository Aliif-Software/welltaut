import { WtEngine } from 'welltaut';

import { buildLesson } from '../src/engine/lessons';
import { workbookOptions } from '../src/engine/softmaxMode';

export function createEngine(options = workbookOptions) {
  const engine = new WtEngine(options.engineOptions);
  for (const fn of options.functions) engine.registerFunction(fn.name, fn.arity, fn.evaluate, { pure: fn.pure });
  return engine;
}

export function openLesson(index: number) {
  const { workbook, options } = buildLesson(index);
  const engine = createEngine(options);
  engine.compile(workbook.schema);
  return { engine, b: workbook };
}
