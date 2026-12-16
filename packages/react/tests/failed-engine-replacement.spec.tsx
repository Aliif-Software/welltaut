import { act, cleanup, render, renderHook } from '@testing-library/react';
import {
  ArityKind,
  ErrorCode,
  FunctionRegistry,
  InMemoryBlackboard,
  PrecisionMode,
  WtProtocolError,
  type AuthoringSchema,
  type WtPluginFactory,
} from '@welltaut/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

// @vitest-environment jsdom
import { useWtEngine, type UseWtEngineResult } from '../src/use-wt-engine';
import { flushMicrotasks } from './helpers/flush-microtasks';

afterEach(cleanup);

describe('failed engine replacement', () => {
  it('rejects malformed rules before acquiring replacement plugin resources', () => {
    const init = vi.fn();
    const onDestroy = vi.fn();
    const factory = vi.fn(() => ({ name: 'observer', init, onDestroy }));
    const { result, rerender } = renderHook(
      (replace: boolean) =>
        useWtEngine(replace ? { total: { rule: '3 +' } } : { total: { value: 3 } }, {
          engineOptions: { maxReentrantQueueDepth: replace ? 2 : 3 },
          plugins: [factory],
        }),
      { initialProps: false },
    );
    const original = result.current.engine;
    expect(() => rerender(true)).toThrow(
      expect.objectContaining({ code: ErrorCode.CompileInvalidSyntax }),
    );
    expect(factory).toHaveBeenCalledOnce();
    expect(init).toHaveBeenCalledOnce();
    expect(onDestroy).not.toHaveBeenCalled();
    expect(result.current.engine).toBe(original);
    expect(original.withPreview([], (view) => view.explain('total').value)).toBe(3);
  });

  it.each([true, false])(
    'rejects blank validator names before creating replacement plugins (compiled %s)',
    (compiled) => {
      const init = vi.fn();
      const onDestroy = vi.fn();
      const factory = vi.fn(() => ({ name: 'observer', init, onDestroy }));
      const schema = compiled ? { price: { value: 1 } } : undefined;
      const { result, rerender } = renderHook(
        (replace: boolean) =>
          useWtEngine(schema, {
            engineOptions: { maxReentrantQueueDepth: replace ? 2 : 3 },
            plugins: [factory],
            validators: replace ? { '   ': () => true } : {},
          }),
        { initialProps: false },
      );
      const original = result.current.engine;
      expect(() => rerender(true)).toThrow(
        expect.objectContaining({ code: ErrorCode.InvalidValidatorName }),
      );
      expect(result.current.engine).toBe(original);
      expect(factory).toHaveBeenCalledTimes(1);
      expect(init).toHaveBeenCalledTimes(1);
      expect(onDestroy).not.toHaveBeenCalled();
    },
  );

  it('disposes just the candidate plugin when evaluation fails after initialization', () => {
    const live = { name: 'live', init: vi.fn(), onDestroy: vi.fn() };
    const candidate = { name: 'candidate', init: vi.fn(), onDestroy: vi.fn() };
    const factory = vi.fn(() => candidate).mockReturnValueOnce(live);
    const { result, rerender } = renderHook(
      (replace: boolean) =>
        useWtEngine(replace ? { price: { rule: 'FAIL()' } } : { price: { value: 3 } }, {
          engineOptions: { maxReentrantQueueDepth: replace ? 2 : 3 },
          plugins: [factory],
          functions: [
            {
              name: 'FAIL',
              arity: { kind: ArityKind.Exact, count: 0 },
              evaluate: () => {
                throw new Error('evaluation failed');
              },
            },
          ],
        }),
      { initialProps: false },
    );
    expect(() => rerender(true)).toThrow('evaluation failed');
    expect(factory).toHaveBeenCalledTimes(2);
    expect(candidate.init).toHaveBeenCalledTimes(1);
    expect(candidate.onDestroy).toHaveBeenCalledTimes(1);
    expect(live.onDestroy).not.toHaveBeenCalled();
    expect(result.current.getValue('price')).toBe(3);
  });

  it('keeps live engine, validation, uiSchema, extensions, state, and plugin resource intact on failed engineOptions replacement', async () => {
    const validSchema: AuthoringSchema = {
      version: '1.0',
      fields: {
        note: {
          type: 'text',
          value: 'initial',
          ui: { label: 'Original Note' },
          validations: [{ rule: 'noteCheck', message: 'Invalid note' }],
        },
      },
    };
    const cyclicSchema: AuthoringSchema = {
      version: '2.0',
      fields: {
        note: {
          type: 'computed',
          rule: 'other + 1',
          ui: { label: 'Broken Note' },
        },
        other: {
          type: 'computed',
          rule: 'note + 1',
        },
      },
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // Subcase A: failing plugin factory init() during replacement with updated validator
      const initResources: Array<{ active: boolean }> = [];
      let initCalls = 0;
      const flakyFactory: WtPluginFactory = () => {
        initCalls += 1;
        const callIndex = initCalls;
        const resource = { active: false };
        initResources.push(resource);
        return {
          name: `flaky-${callIndex}`,
          init: () => {
            if (callIndex === 2) {
              throw new Error('candidate init boom');
            }
            resource.active = true;
          },
          onDestroy: () => {
            resource.active = false;
          },
        };
      };
      const apiA: { current: UseWtEngineResult | null } = { current: null };
      function FlakyHarness({
        precision,
        validators,
      }: {
        precision: PrecisionMode;
        validators: Readonly<Record<string, (value: unknown) => boolean>>;
      }) {
        const wt = useWtEngine(validSchema, {
          engineOptions: { defaultPrecision: precision, logger: {} },
          plugins: [flakyFactory],
          validators,
        });
        apiA.current = wt;
        return <span>{String(wt.getValue('note') ?? '')}</span>;
      }

      const viewA = render(
        <FlakyHarness
          precision={PrecisionMode.Standard}
          validators={{ noteCheck: (v) => v === 'edited' }}
        />,
      );
      const engineA = apiA.current?.engine;
      const validationA = apiA.current?.validation;
      const uiSchemaA = apiA.current?.uiSchema;
      act(() => {
        apiA.current?.setValue('note', 'edited');
      });
      expect(apiA.current?.validation.validateField('note').valid).toBe(true);

      let caughtA: unknown;
      try {
        viewA.rerender(
          <FlakyHarness
            precision={PrecisionMode.Decimal}
            validators={{ noteCheck: (v) => v === 'ONLY_CANDIDATE' }}
          />,
        );
      } catch (error) {
        caughtA = error;
      }
      expect(caughtA).toBeInstanceOf(Error);
      expect((caughtA as Error).message).toBe('candidate init boom');
      expect(apiA.current?.engine).toBe(engineA);
      expect(apiA.current?.validation).toBe(validationA);
      expect(apiA.current?.uiSchema).toBe(uiSchemaA);
      expect(apiA.current?.resolveUiField('note')?.ui?.label).toBe('Original Note');
      expect(apiA.current?.getValue('note')).toBe('edited');
      expect(apiA.current?.validation.validateField('note').valid).toBe(true);
      expect(initResources).toHaveLength(2);
      expect(initResources[0]?.active).toBe(true);
      expect(initResources[1]?.active).toBe(false);
      viewA.unmount();
      await flushMicrotasks();
      expect(initResources[0]?.active).toBe(false);

      // Subcase B: invalid candidate schema paired with updated validator
      const schemaResources: Array<{ active: boolean }> = [];
      const goodFactory: WtPluginFactory = () => {
        const resource = { active: false };
        schemaResources.push(resource);
        return {
          name: `good-${schemaResources.length}`,
          init: () => {
            resource.active = true;
          },
          onDestroy: () => {
            resource.active = false;
          },
        };
      };
      const apiB: { current: UseWtEngineResult | null } = { current: null };
      function CyclicSwapHarness({
        schema,
        precision,
        validators,
      }: {
        schema: AuthoringSchema;
        precision: PrecisionMode;
        validators: Readonly<Record<string, (value: unknown) => boolean>>;
      }) {
        const wt = useWtEngine(schema, {
          engineOptions: { defaultPrecision: precision, logger: {} },
          plugins: [goodFactory],
          validators,
        });
        apiB.current = wt;
        return <span>{String(wt.getValue('note') ?? '')}</span>;
      }

      const viewB = render(
        <CyclicSwapHarness
          schema={validSchema}
          precision={PrecisionMode.Standard}
          validators={{ noteCheck: (v) => v === 'kept' }}
        />,
      );
      const engineB = apiB.current?.engine;
      const validationB = apiB.current?.validation;
      const uiSchemaB = apiB.current?.uiSchema;
      act(() => {
        apiB.current?.setValue('note', 'kept');
      });
      expect(apiB.current?.validation.validateField('note').valid).toBe(true);

      let caughtB: unknown;
      try {
        viewB.rerender(
          <CyclicSwapHarness
            schema={cyclicSchema}
            precision={PrecisionMode.Decimal}
            validators={{ noteCheck: (v) => v === 'NEVER_APPLIED' }}
          />,
        );
      } catch (error) {
        caughtB = error;
      }
      expect(caughtB).toBeInstanceOf(WtProtocolError);
      expect((caughtB as WtProtocolError).code).toBe(ErrorCode.CompileCycleDetected);
      expect(apiB.current?.engine).toBe(engineB);
      expect(apiB.current?.validation).toBe(validationB);
      expect(apiB.current?.uiSchema).toBe(uiSchemaB);
      expect(apiB.current?.resolveUiField('note')?.ui?.label).toBe('Original Note');
      expect(apiB.current?.getValue('note')).toBe('kept');
      expect(apiB.current?.validation.validateField('note').valid).toBe(true);
      expect(schemaResources).toHaveLength(1);
      expect(schemaResources[0]?.active).toBe(true);
      expect(schemaResources[1]).toBeUndefined();
      viewB.unmount();
      await flushMicrotasks();
      expect(schemaResources[0]?.active).toBe(false);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('rejects live engineOptions replacement when reusing the same custom blackboard or registry instance', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const schema: AuthoringSchema = {
        version: '1.0',
        fields: { x: { type: 'number', value: 7, precision: PrecisionMode.Standard } },
      };
      const sharedBb = new InMemoryBlackboard();
      const apiRef: { current: UseWtEngineResult | null } = { current: null };
      function BbHarness({
        precision,
        blackboard,
      }: {
        precision: PrecisionMode;
        blackboard: InMemoryBlackboard;
      }) {
        const wt = useWtEngine(schema, {
          engineOptions: { defaultPrecision: precision, blackboard, logger: {} },
        });
        apiRef.current = wt;
        return <span>{String(wt.getValue('x'))}</span>;
      }

      const bbView = render(<BbHarness precision={PrecisionMode.Standard} blackboard={sharedBb} />);
      const bbEngineBefore = apiRef.current?.engine;
      let bbError: unknown;
      try {
        bbView.rerender(<BbHarness precision={PrecisionMode.Decimal} blackboard={sharedBb} />);
      } catch (error) {
        bbError = error;
      }
      expect(bbError).toBeInstanceOf(WtProtocolError);
      expect((bbError as WtProtocolError).code).toBe(ErrorCode.InvalidCommand);
      expect(apiRef.current?.engine).toBe(bbEngineBefore);
      expect(apiRef.current?.getValue('x')).toBe(7);
      bbView.unmount();
      await flushMicrotasks();

      const sharedReg = FunctionRegistry.createWithBuiltins();
      function RegHarness({ precision }: { precision: PrecisionMode }) {
        const wt = useWtEngine(schema, {
          engineOptions: { defaultPrecision: precision, registry: sharedReg, logger: {} },
        });
        apiRef.current = wt;
        return <span>{String(wt.getValue('x'))}</span>;
      }
      const regView = render(<RegHarness precision={PrecisionMode.Standard} />);
      const regEngineBefore = apiRef.current?.engine;
      let regError: unknown;
      try {
        regView.rerender(<RegHarness precision={PrecisionMode.Decimal} />);
      } catch (error) {
        regError = error;
      }
      expect(regError).toBeInstanceOf(WtProtocolError);
      expect((regError as WtProtocolError).code).toBe(ErrorCode.InvalidCommand);
      expect(apiRef.current?.engine).toBe(regEngineBefore);
      regView.unmount();
      await flushMicrotasks();
    } finally {
      consoleSpy.mockRestore();
    }
  });
});
