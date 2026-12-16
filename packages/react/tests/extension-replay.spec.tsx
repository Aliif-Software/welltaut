import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import {
  ArityKind,
  ErrorCode,
  PrecisionMode,
  WtProtocolError,
  type AuthoringSchema,
} from '@welltaut/core';
import { afterEach, describe, expect, it } from 'vitest';

// @vitest-environment jsdom
import { useWtEngine, type UseWtEngineResult } from '../src/use-wt-engine';
import { flushMicrotasks } from './helpers/flush-microtasks';

afterEach(cleanup);

describe('extension replay', () => {
  it('replays imperative api.registerFunction across engineOptions replacement with decimal precision', async () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        a: { type: 'number', value: 0.2, precision: PrecisionMode.Standard },
        total: { type: 'computed', rule: 'TENTH() + a' },
      },
    };
    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    function FunctionHarness({ precision }: { precision: PrecisionMode }) {
      const wt = useWtEngine(undefined, {
        engineOptions: { defaultPrecision: precision, logger: {} },
      });
      apiRef.current = wt;
      return <span data-testid="fn-total">{String(wt.getValue('total') ?? '')}</span>;
    }

    const view = render(<FunctionHarness precision={PrecisionMode.Standard} />);
    const engineBefore = apiRef.current?.engine;
    act(() => {
      apiRef.current?.registerFunction('TENTH', { kind: ArityKind.Exact, count: 0 }, () => 0.1);
      apiRef.current?.compile(schema);
    });
    expect(apiRef.current?.getValue('total')).not.toBe(0.3);

    view.rerender(<FunctionHarness precision={PrecisionMode.Decimal} />);
    expect(apiRef.current?.engine).not.toBe(engineBefore);
    expect(apiRef.current?.getValue('total')).toBe('0.3');
    expect(screen.getByTestId('fn-total').textContent).toBe('0.3');

    act(() => {
      apiRef.current?.setValue('a', 0.5);
    });
    expect(apiRef.current?.getValue('total')).toBe('0.6');

    view.unmount();
    await flushMicrotasks();
  });

  it('replays functions and validators passed via imperative api.compile across engineOptions replacement', async () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        b: { type: 'number', value: 0.2, precision: PrecisionMode.Standard },
        total: {
          type: 'computed',
          rule: 'ADD_PAIR(0.1, 0) + b',
          validations: [{ rule: 'withinLimit', message: 'Exceeds limit' }],
        },
      },
    };
    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    function CompileExtHarness({ precision }: { precision: PrecisionMode }) {
      const wt = useWtEngine(undefined, {
        engineOptions: { defaultPrecision: precision, logger: {} },
      });
      apiRef.current = wt;
      return <span data-testid="comp-total">{String(wt.getValue('total') ?? '')}</span>;
    }

    const view = render(<CompileExtHarness precision={PrecisionMode.Standard} />);
    const engineBefore = apiRef.current?.engine;
    act(() => {
      apiRef.current?.compile(schema, {
        functions: [
          {
            name: 'ADD_PAIR',
            arity: { kind: ArityKind.Exact, count: 2 },
            evaluate: ([left, right]) => Number(left) + Number(right),
          },
        ],
        validators: {
          withinLimit: (val) =>
            (typeof val === 'number' || typeof val === 'string') && Number(val) <= 1,
        },
      });
    });
    expect(apiRef.current?.validation.validateField('total').valid).toBe(true);

    view.rerender(<CompileExtHarness precision={PrecisionMode.Decimal} />);
    expect(apiRef.current?.engine).not.toBe(engineBefore);
    expect(apiRef.current?.getValue('total')).toBe('0.3');
    expect(apiRef.current?.validation.validateField('total').valid).toBe(true);

    act(() => {
      apiRef.current?.setValue('b', 1.2);
    });
    expect(apiRef.current?.getValue('total')).toBe('1.3');
    const failed = apiRef.current?.validation.validateField('total');
    expect(failed?.valid).toBe(false);
    expect(failed?.errors[0]?.message).toBe('Exceeds limit');

    view.unmount();
    await flushMicrotasks();
  });

  it('replays a prototype method and the validator installed by a compile listener on replacement', () => {
    class Twice {
      readonly name = 'TWICE';
      readonly arity = { kind: ArityKind.Exact, count: 1 } as const;
      evaluate([value]: readonly unknown[]) {
        return Number(value) * 2;
      }
    }
    const { result, rerender } = renderHook<UseWtEngineResult, PrecisionMode>(
      (defaultPrecision) => useWtEngine(undefined, { engineOptions: { defaultPrecision } }),
      { initialProps: PrecisionMode.Standard },
    );
    const api = result.current;
    const twice = new Twice();
    const rule = 'check';
    const schema = {
      answer: { rule: `${twice.name}(3)`, validations: [{ rule, message: 'Rejected' }] },
    };
    const unsubscribe = api.engine.subscribeToCompiles(() =>
      api.registerValidator(rule, () => false),
    );
    act(() => api.compile(schema, { functions: [twice], validators: { [rule]: () => true } }));
    unsubscribe();
    const expected = 6;
    expect(api.getValue('answer')).toBe(expected);
    expect(api.validation.validateField('answer').valid).toBe(false);

    rerender(PrecisionMode.Decimal);
    expect(result.current.engine).not.toBe(api.engine);
    expect(result.current.getValue('answer')).toBe(expected);
    expect(result.current.validation.validateField('answer').valid).toBe(false);
  });

  it('preserves function arity and pure: false metadata across engineOptions replacement', async () => {
    let liveThreshold = 3;
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        score: {
          type: 'number',
          value: 5,
          precision: PrecisionMode.Standard,
          validations: [{ rule: 'score >= LIVE_MIN()', message: 'Below live minimum' }],
        },
        withOffset: { type: 'computed', rule: 'LIVE_MIN(2)' },
        tooManyArgs: { type: 'computed', rule: 'LIVE_MIN(1, 2)' },
      },
    };
    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    function MetadataHarness({ precision }: { precision: PrecisionMode }) {
      const wt = useWtEngine(undefined, {
        engineOptions: { defaultPrecision: precision, logger: {} },
      });
      apiRef.current = wt;
      return <span>{String(wt.getValue('withOffset') ?? '')}</span>;
    }

    const view = render(<MetadataHarness precision={PrecisionMode.Standard} />);
    const mutableArity = { kind: ArityKind.Range, min: 0, max: 1 };
    act(() => {
      apiRef.current?.registerFunction(
        'LIVE_MIN',
        mutableArity,
        ([offset]) => liveThreshold + (offset === undefined ? 0 : Number(offset)),
        { pure: false },
      );
      mutableArity.max = 99;
      apiRef.current?.compile(schema);
    });

    view.rerender(<MetadataHarness precision={PrecisionMode.Decimal} />);
    const replayed = apiRef.current?.engine.getFunctionRegistry().get('LIVE_MIN');
    expect(replayed?.pure).toBe(false);
    expect(replayed?.arity).toEqual({ kind: ArityKind.Range, min: 0, max: 1 });
    expect(apiRef.current?.getValue('withOffset')).toBe(5);

    const arityNode = apiRef.current?.engine.getBlackboard().get('tooManyArgs');
    expect(arityNode?.kind).toBe('error');
    if (arityNode?.kind === 'error') {
      expect(arityNode.error.code).toBe(ErrorCode.EvalInvalidArguments);
    }

    const firstCheck = apiRef.current?.validation.validateField('score');
    expect(firstCheck?.valid).toBe(true);
    liveThreshold = 10;
    const secondCheck = apiRef.current?.validation.validateField('score');
    expect(secondCheck?.valid).toBe(false);
    expect(secondCheck?.errors[0]?.message).toBe('Below live minimum');

    view.unmount();
    await flushMicrotasks();
  });

  it('retains invalid validator results, whitespace-trimmed overrides, and rejects blank names across replacement', async () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        tag: {
          type: 'text',
          value: 'v2',
          validations: [{ rule: 'customCheck', message: 'Tag mismatch' }],
        },
      },
    };
    const initialValidator = (value: unknown) => value === 'v1';
    const propOverrideValidator = (value: unknown) => value === 'v3';
    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    function ValidatorHarness({
      precision,
      validators,
    }: {
      precision: PrecisionMode;
      validators: Readonly<Record<string, (value: unknown) => boolean>>;
    }) {
      const wt = useWtEngine(schema, {
        engineOptions: { defaultPrecision: precision, logger: {} },
        validators,
      });
      apiRef.current = wt;
      return <span>{String(wt.getValue('tag') ?? '')}</span>;
    }

    const initialMap = { customCheck: initialValidator };
    const view = render(
      <ValidatorHarness precision={PrecisionMode.Standard} validators={initialMap} />,
    );
    expect(apiRef.current?.validation.validateField('tag').valid).toBe(false);

    act(() => {
      apiRef.current?.registerValidator('  customCheck  ', (value) => value === 'v2');
    });
    expect(apiRef.current?.validation.validateField('tag').valid).toBe(true);

    let blankError: unknown;
    try {
      apiRef.current?.registerValidator('   ', () => true);
    } catch (error) {
      blankError = error;
    }
    expect(blankError).toBeInstanceOf(WtProtocolError);
    expect((blankError as WtProtocolError).code).toBe(ErrorCode.InvalidValidatorName);

    // Same prop validator reference does not clobber the imperative trimmed override
    view.rerender(<ValidatorHarness precision={PrecisionMode.Decimal} validators={initialMap} />);
    expect(apiRef.current?.validation.validateField('tag').valid).toBe(true);
    act(() => {
      apiRef.current?.setValue('tag', 'v1');
    });
    const invalidAfterSwap = apiRef.current?.validation.validateField('tag');
    expect(invalidAfterSwap?.valid).toBe(false);
    expect(invalidAfterSwap?.errors[0]?.message).toBe('Tag mismatch');

    // Updated prop validator callback overrides normalized key on engineOptions swap
    view.rerender(
      <ValidatorHarness
        precision={PrecisionMode.Standard}
        validators={{ ' customCheck ': propOverrideValidator }}
      />,
    );
    expect(apiRef.current?.validation.validateField('tag').valid).toBe(false);
    act(() => {
      apiRef.current?.setValue('tag', 'v3');
    });
    expect(apiRef.current?.validation.validateField('tag').valid).toBe(true);

    view.unmount();
    await flushMicrotasks();
  });

  it('does not record rejected DuplicateFunction or RegistryFrozen registerFunction calls', async () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        x: { type: 'number', value: 4, precision: PrecisionMode.Standard },
        out: { type: 'computed', rule: 'DOUBLE(x)' },
      },
    };
    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    function RejectedFnHarness({ precision }: { precision: PrecisionMode }) {
      const wt = useWtEngine(undefined, {
        engineOptions: { defaultPrecision: precision, logger: {} },
      });
      apiRef.current = wt;
      return <span>{String(wt.getValue('out') ?? '')}</span>;
    }

    const view = render(<RejectedFnHarness precision={PrecisionMode.Standard} />);
    act(() => {
      apiRef.current?.registerFunction(
        'DOUBLE',
        { kind: ArityKind.Exact, count: 1 },
        ([val]) => Number(val) * 2,
      );
    });

    let dupError: unknown;
    try {
      apiRef.current?.registerFunction(
        'DOUBLE',
        { kind: ArityKind.Exact, count: 1 },
        ([val]) => Number(val) * 999,
      );
    } catch (error) {
      dupError = error;
    }
    expect(dupError).toBeInstanceOf(WtProtocolError);
    expect((dupError as WtProtocolError).code).toBe(ErrorCode.DuplicateFunction);

    act(() => {
      apiRef.current?.compile(schema);
    });
    expect(apiRef.current?.getValue('out')).toBe(8);

    let frozenNewError: unknown;
    try {
      apiRef.current?.registerFunction('LATE_FN', { kind: ArityKind.Exact, count: 0 }, () => 1);
    } catch (error) {
      frozenNewError = error;
    }
    expect(frozenNewError).toBeInstanceOf(WtProtocolError);
    expect((frozenNewError as WtProtocolError).code).toBe(ErrorCode.RegistryFrozen);

    let frozenDupError: unknown;
    try {
      apiRef.current?.registerFunction(
        'DOUBLE',
        { kind: ArityKind.Exact, count: 1 },
        ([val]) => Number(val) * 500,
      );
    } catch (error) {
      frozenDupError = error;
    }
    expect(frozenDupError).toBeInstanceOf(WtProtocolError);
    expect((frozenDupError as WtProtocolError).code).toBe(ErrorCode.RegistryFrozen);

    view.rerender(<RejectedFnHarness precision={PrecisionMode.Decimal} />);
    expect(apiRef.current?.getValue('out')).toBe(8);
    expect(apiRef.current?.engine.getFunctionRegistry().get('LATE_FN')).toBeUndefined();

    view.unmount();
    await flushMicrotasks();
  });
});
