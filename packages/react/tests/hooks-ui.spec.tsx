import { cleanup, render, waitFor } from '@testing-library/react';
// @vitest-environment jsdom
import {
  ArityKind,
  AsyncValidationService,
  CommandOrigin,
  CommandType,
  WtEngine,
  WtProtocolError,
  EngineHistory,
  ErrorCode,
} from '@welltaut/core';
import { StrictMode, act, memo, useEffect, useState } from 'react';
import { afterEach, assert, describe, expect, it, vi } from 'vitest';

import { useWtCollection, useWtEngine, useWtField, useWtHistory, useEngineVersion } from '../src';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(cleanup);

function requireCollection(collection: ReturnType<typeof useWtCollection> | null) {
  assert.isOk(collection);
  return collection;
}

function requireEngine(engine: ReturnType<typeof useWtEngine> | null) {
  assert.isOk(engine);
  return engine;
}

const schema = {
  a: { value: 0 },
  b: { value: 0 },
  items: { collection: { itemSchema: { name: { value: '' } } } },
};

describe('React hook isolation and core-backed row identity', () => {
  it('produces zero extra renders in a memoized field-b consumer when field a changes', () => {
    let aRenders = 0;
    let bRenders = 0;

    function Probe() {
      const wt = useWtEngine(schema);
      const a = useWtField(wt.engine, 'a');
      aRenders += 1;
      return (
        <div>
          <button onClick={() => a.setValue(5)}>change-a</button>
          <button onClick={() => wt.setValue('b', 9)}>change-b</button>
          <BProbe engine={wt.engine} />
        </div>
      );
    }

    const BProbe = memo(function BProbe({ engine }: { engine: WtEngine }) {
      const b = useWtField(engine, 'b');
      bRenders += 1;
      return <span data-testid="b-val">{String(b.value)}</span>;
    });

    const view = render(<Probe />);
    const initialBRenders = bRenders;
    expect(aRenders).toBeGreaterThan(0);

    act(() => {
      view.getByText('change-a').click();
    });
    expect(bRenders).toBe(initialBRenders);
    expect(view.getByTestId('b-val').textContent).toBe('0');

    act(() => {
      view.getByText('change-b').click();
    });
    expect(bRenders).toBe(initialBRenders + 1);
    expect(view.getByTestId('b-val').textContent).toBe('9');
  });

  it('switches path props without stale slice leakage', () => {
    function Host() {
      const wt = useWtEngine(schema);
      const [path, setPath] = useState('a');
      const field = useWtField(wt, path);
      return (
        <>
          <button
            onClick={() => {
              wt.setValue('a', 7);
              wt.setValue('b', 3);
              setPath('b');
            }}
          >
            switch-to-b
          </button>
          <button onClick={() => setPath('a')}>switch-to-a</button>
          <span data-testid="field">{`${path}:${String(field.value)}`}</span>
        </>
      );
    }

    const view = render(<Host />);
    expect(view.getByTestId('field').textContent).toBe('a:0');

    act(() => {
      view.getByText('switch-to-b').click();
    });
    expect(view.getByTestId('field').textContent).toBe('b:3');

    act(() => {
      view.getByText('switch-to-a').click();
    });
    expect(view.getByTestId('field').textContent).toBe('a:7');
  });

  it('keeps stable sparse-index-safe row keys across append, removing index 0, undo, and redo', () => {
    let latestCollection: ReturnType<typeof useWtCollection> | null = null;

    function Probe() {
      const wt = useWtEngine(schema);
      const collection = useWtCollection(wt, 'items');
      const history = useWtHistory(wt.engine);
      latestCollection = collection;
      return (
        <div>
          <button
            onClick={() => {
              collection.append({ name: 'first' });
              collection.append({ name: 'second' });
            }}
          >
            append
          </button>
          <button onClick={() => collection.removeAt(0)}>remove-0</button>
          <button onClick={() => history.undo()}>undo</button>
          <button onClick={() => history.redo()}>redo</button>
          <span data-testid="keys">
            {collection.rows.map((row) => `${row.key}@${row.index}`).join(',')}
          </span>
        </div>
      );
    }

    const view = render(<Probe />);
    const keysText = () => view.getByTestId('keys').textContent ?? '';

    act(() => {
      view.getByText('append').click();
    });
    const initialPairs = keysText().split(',');
    expect(initialPairs).toHaveLength(2);
    const [first, second] = requireCollection(latestCollection).rows;
    assert.isDefined(first);
    assert.isDefined(second);
    const firstKey = first.key;
    const secondKey = second.key;
    expect(initialPairs).toEqual([`${firstKey}@0`, `${secondKey}@1`]);

    // Remove index 0 while index 1 stays intact (sparse index!)
    act(() => {
      view.getByText('remove-0').click();
    });
    expect(keysText()).toBe(`${secondKey}@1`);
    expect(requireCollection(latestCollection).resolveFieldPath(firstKey, 'name')).toBe('');
    expect(requireCollection(latestCollection).resolveFieldPath(secondKey, 'name')).toBe(
      'items[1].name',
    );

    // Undo restores both exact keys at concrete indices 0 and 1
    act(() => {
      view.getByText('undo').click();
    });
    expect(keysText()).toBe(`${firstKey}@0,${secondKey}@1`);
    expect(requireCollection(latestCollection).resolveFieldPath(firstKey, 'name')).toBe(
      'items[0].name',
    );
    expect(requireCollection(latestCollection).resolveFieldPath(secondKey, 'name')).toBe(
      'items[1].name',
    );

    // Redo restores sparse row at index 1 with exact secondKey
    act(() => {
      view.getByText('redo').click();
    });
    expect(keysText()).toBe(`${secondKey}@1`);
    expect(requireCollection(latestCollection).resolveFieldPath(secondKey, 'name')).toBe(
      'items[1].name',
    );
  });

  it('surfaces async validation updates in useWtField without firing ChangeSet or mutating history', async () => {
    let stateEmissions = 0;
    const holder: { history: EngineHistory | null } = { history: null };

    function AsyncProbe() {
      const wt = useWtEngine({ username: { value: 'taken' } });
      const field = useWtField(wt.engine, 'username');

      useEffect(() => {
        const history = new EngineHistory(wt.engine);
        history.attach();
        holder.history = history;
        const unsub = wt.engine.subscribe(() => {
          stateEmissions += 1;
        });
        const asyncService = new AsyncValidationService(wt.validation, { debounceMs: 1 });
        asyncService.registerAsyncValidator('username', async () => ({
          path: 'username',
          valid: false,
          message: 'Username taken',
        }));
        void asyncService.validateAsync('username', 'taken');
        return () => {
          unsub();
          asyncService.destroy();
          history.detach();
        };
      }, [wt.engine]);

      return <span data-testid="error">{field.error ?? 'ok'}</span>;
    }

    const view = render(<AsyncProbe />);
    await waitFor(() => expect(view.getByTestId('error').textContent).toBe('Username taken'));
    expect(stateEmissions).toBe(0);
    expect(holder.history?.canUndo()).toBe(false);
  });

  it('updates useEngineVersion(rawEngine) even when useWtEngine() is not mounted', () => {
    const rawEngine = new WtEngine();
    rawEngine.compile({ count: { value: 1 } });

    function VersionProbe({ engine }: { engine: WtEngine }) {
      const version = useEngineVersion(engine);
      return <span data-testid="ver">{version}</span>;
    }

    const view = render(<VersionProbe engine={rawEngine} />);
    const initial = Number(view.getByTestId('ver').textContent);
    expect(initial).toBeGreaterThanOrEqual(1);

    act(() => {
      rawEngine.dispatch({
        type: CommandType.SetValue,
        path: 'count',
        payload: 2,
        origin: CommandOrigin.User,
      });
    });
    expect(Number(view.getByTestId('ver').textContent)).toBe(initial + 1);
    rawEngine.destroy();
  });

  it('keeps useWtHistory subscriptions intact under React StrictMode and detaches on unmount', () => {
    const rawEngine = new WtEngine();
    rawEngine.compile({ a: { value: 1 } });

    function HistoryProbe({ engine }: { engine: WtEngine }) {
      const history = useWtHistory(engine);
      return (
        <div>
          <button onClick={() => history.undo()}>undo</button>
          <span data-testid="state">{`${String(history.canUndo)}:${history.depth.undo}`}</span>
        </div>
      );
    }

    const view = render(
      <StrictMode>
        <HistoryProbe engine={rawEngine} />
      </StrictMode>,
    );
    expect(view.getByTestId('state').textContent).toBe('false:0');

    act(() => {
      rawEngine.dispatch({
        type: CommandType.SetValue,
        path: 'a',
        payload: 9,
        origin: CommandOrigin.User,
      });
    });
    expect(view.getByTestId('state').textContent).toBe('true:1');

    act(() => {
      view.getByText('undo').click();
    });
    expect(view.getByTestId('state').textContent).toBe('false:0');
    expect(rawEngine.getBlackboard().get('a')).toEqual({ kind: 'value', value: 1 });

    view.unmount();
    rawEngine.destroy();
  });

  it('supports removeByKey(rowKey) in useWtCollection without tracking numeric indices', () => {
    let latestCollection: ReturnType<typeof useWtCollection> | null = null;

    function Probe() {
      const wt = useWtEngine(schema);
      const collection = useWtCollection(wt.engine, 'items');
      latestCollection = collection;
      return (
        <div>
          <button
            onClick={() => {
              collection.append({ name: 'alpha' });
              collection.append({ name: 'beta' });
            }}
          >
            seed
          </button>
          <span data-testid="rows">
            {collection.rows.map((r) => `${r.key}@${r.index}`).join(',')}
          </span>
        </div>
      );
    }

    const view = render(<Probe />);
    act(() => {
      view.getByText('seed').click();
    });
    const [first, second] = requireCollection(latestCollection).rows;
    assert.isDefined(first);
    assert.isDefined(second);

    act(() => {
      requireCollection(latestCollection).removeByKey(first.key);
    });
    expect(view.getByTestId('rows').textContent).toBe(`${second.key}@1`);
    expect(requireCollection(latestCollection).resolveFieldPath(second.key, 'name')).toBe(
      'items[1].name',
    );

    // Deleting an already-removed key is a clean no-op
    act(() => {
      requireCollection(latestCollection).removeByKey(first.key);
    });
    expect(view.getByTestId('rows').textContent).toBe(`${second.key}@1`);
  });

  it('registers custom functions, validators, and plugins via useWtEngine options before compile', () => {
    let latestWt: ReturnType<typeof useWtEngine> | null = null;

    function CustomFnProbe() {
      const wt = useWtEngine(
        {
          amount: {
            value: 200,
            validations: [{ rule: 'positiveEven', message: 'Must be positive even' }],
          },
          zakat: { rule: 'CALC_ZAKAT(amount)' },
          audit: { value: 0 },
        },
        {
          functions: [
            {
              name: 'CALC_ZAKAT',
              arity: { kind: ArityKind.Exact, count: 1 },
              evaluate: ([val]) => Number(val) * 0.025,
            },
          ],
          validators: {
            positiveEven: (val) => typeof val === 'number' && val > 0 && val % 2 === 0,
          },
          plugins: [
            {
              name: 'audit-plugin',
              init() {},
              deriveCommands(cmd, view) {
                if (cmd.type === CommandType.SetValue && cmd.path === 'amount') {
                  const prev = view.getValue('audit');
                  const next = prev?.kind === 'value' ? Number(prev.value) + 1 : 1;
                  return [
                    {
                      type: CommandType.SetValue,
                      path: 'audit',
                      payload: next,
                      origin: CommandOrigin.System,
                    },
                  ];
                }
                return [];
              },
              onDestroy() {},
            },
          ],
        },
      );
      latestWt = wt;
      return (
        <span data-testid="out">
          {`${String(wt.getValue('zakat'))}:${String(wt.getValue('audit'))}:${String(
            wt.validations.every((r) => r.valid),
          )}`}
        </span>
      );
    }

    const view = render(<CustomFnProbe />);
    expect(view.getByTestId('out').textContent).toBe('5:0:true');

    act(() => {
      requireEngine(latestWt).setValue('amount', 401);
    });
    expect(view.getByTestId('out').textContent).toBe('10.025:1:false');
  });

  it('supports imperative registerFunction() before compile() and throws RegistryFrozen after compile()', () => {
    let latestWt: ReturnType<typeof useWtEngine> | null = null;

    function ImperativeFnProbe() {
      const wt = useWtEngine();
      latestWt = wt;
      return <span data-testid="val">{String(wt.getValue('doubled') ?? '')}</span>;
    }

    const view = render(<ImperativeFnProbe />);
    act(() => {
      requireEngine(latestWt).registerFunction(
        'DOUBLE_VAL',
        { kind: ArityKind.Exact, count: 1 },
        ([v]) => Number(v) * 2,
      );
      requireEngine(latestWt).compile({ x: { value: 7 }, doubled: { rule: 'DOUBLE_VAL(x)' } });
    });
    expect(view.getByTestId('val').textContent).toBe('14');

    let caught: unknown;
    try {
      requireEngine(latestWt).registerFunction(
        'TOO_LATE',
        { kind: ArityKind.Exact, count: 1 },
        ([v]) => v ?? null,
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(WtProtocolError);
    expect((caught as WtProtocolError).code).toBe(ErrorCode.RegistryFrozen);
  });

  it('keeps useWtEngine alive across StrictMode remounts and runs plugin lifecycle once', () => {
    const initSpy = vi.fn();
    const onCompileSpy = vi.fn();
    const onDestroySpy = vi.fn();
    const latestRef: { current: ReturnType<typeof useWtEngine> | null } = { current: null };

    function StrictEngineProbe() {
      const wt = useWtEngine(
        { count: { value: 2 }, doubled: { rule: 'count * 2' } },
        {
          plugins: [
            {
              name: 'disposal-probe',
              init: initSpy,
              onCompile: onCompileSpy,
              onDestroy: onDestroySpy,
            },
          ],
        },
      );
      latestRef.current = wt;
      return <span data-testid="doubled">{String(wt.getValue('doubled'))}</span>;
    }

    const view = render(
      <StrictMode>
        <StrictEngineProbe />
      </StrictMode>,
    );

    expect(initSpy).toHaveBeenCalledTimes(1);
    expect(onCompileSpy).toHaveBeenCalledTimes(1);
    expect(onDestroySpy).toHaveBeenCalledTimes(0);
    expect(view.getByTestId('doubled').textContent).toBe('4');

    act(() => {
      latestRef.current?.setValue('count', 7);
    });
    expect(view.getByTestId('doubled').textContent).toBe('14');
    expect(initSpy).toHaveBeenCalledTimes(1);
    expect(onCompileSpy).toHaveBeenCalledTimes(1);
    expect(onDestroySpy).toHaveBeenCalledTimes(0);
    expect(latestRef.current?.engine.isCompiled()).toBe(true);

    view.unmount();
  });
});
