import { describe, expect, it } from 'vitest';

import {
  CommandOrigin,
  CommandType,
  ErrorCode,
  HiddenValueBehavior,
  WtEngine,
  WtValidation,
  type EvaluationTraceEvent,
} from '../src';

describe('boolean rules', () => {
  it('enforces strict boolean semantics on visibility rules and reports EVAL_TYPE_MISMATCH', () => {
    const traces: EvaluationTraceEvent[] = [];
    const engine = new WtEngine({ onTrace: (event) => traces.push(event) });
    engine.compile({
      flag: { value: 'false' },
      num: { value: 1 },
      a: {
        value: 'hi',
        visibility: { rule: 'flag', onHide: HiddenValueBehavior.Preserve },
      },
      b: {
        value: 'hi',
        visibility: { rule: 'num', onHide: HiddenValueBehavior.Preserve },
      },
    });
    expect(engine.isFieldVisible('a')).toBe(false);
    expect(engine.isFieldVisible('b')).toBe(false);

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'flag',
      payload: 'true',
      origin: CommandOrigin.User,
    });
    expect(engine.isFieldVisible('a')).toBe(false);
    const visError = traces.at(-1)?.visibilityErrors?.find((entry) => entry.path === 'a');
    expect(visError?.code).toBe(ErrorCode.EvalTypeMismatch);
  });

  it('enforces strict === true semantics on expression and custom validation rules', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    validation.registerValidator('truthyString', (() => 'yes') as unknown as () => boolean);
    engine.compile({
      items: { collection: { itemSchema: { flag: { value: false } } } },
      'items[0].flag': { value: false },
      strRule: { value: 'ok', validations: [{ rule: '"false"', message: 'must be bool' }] },
      numRule: { value: 'ok', validations: [{ rule: '1', message: 'must be bool' }] },
      arrRule: { value: 'ok', validations: [{ rule: 'items[*].flag', message: 'must be bool' }] },
      customRule: {
        value: 'ok',
        validations: [{ rule: 'truthyString', message: 'must be true' }],
      },
      validRule: { value: 5, validations: [{ rule: 'value > 0', message: 'positive' }] },
    });
    expect(validation.validateField('strRule').valid).toBe(false);
    expect(validation.validateField('numRule').valid).toBe(false);
    expect(validation.validateField('arrRule').valid).toBe(false);
    expect(validation.validateField('customRule').valid).toBe(false);
    expect(validation.validateField('validRule').valid).toBe(true);
  });
});
