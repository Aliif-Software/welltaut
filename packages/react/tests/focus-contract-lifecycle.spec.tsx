// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { CommandOrigin, CommandType, WtEngine } from '@welltaut/core';
import { subscribeAdapter } from '@welltaut/core/adapter';
import { FocusSession } from '@welltaut/internal-focus';
import { Activity, StrictMode, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WtFocusController } from '../src/focus-controller';
import { WtField, WtForm, useWtFormContext, type WtFormContextValue } from '../src/ui';
import { useWtEngine } from '../src/use-wt-engine';
import { wizardSchema, createHolder } from './helpers/focus-fixture';
afterEach(() => {
  cleanup();
});

describe('React validation-to-focus contract', () => {
  it.each(['adapter', 'plugin', 'earlier listener', 'later listener'])(
    'distinguishes old and new requests during recompile (%s)',
    (hook) => {
      const engine = new WtEngine();
      const controller = new WtFocusController();
      const first = document.createElement('input');
      const second = document.createElement('input');
      document.body.append(first, second);
      let request: string | undefined;
      let staleFocus = false;
      const onCompile = () => {
        controller.registerTarget('name', first, engine);
        staleFocus = document.activeElement === first;
        request = controller.requestFocus('email');
      };
      try {
        const schema = { name: {}, email: {} };
        if (hook === 'plugin') {
          engine.registerPlugin({
            name: 'focus',
            init: vi.fn(),
            onCompile() {
              if (engine.getCompileRevision() > 1) onCompile();
            },
            onDestroy: vi.fn(),
          });
        }
        engine.compile(schema);
        if (hook === 'adapter') subscribeAdapter(engine, onCompile);
        if (hook === 'earlier listener') engine.subscribeToCompiles(onCompile);
        controller.attach(engine);
        if (hook === 'later listener') engine.subscribeToCompiles(onCompile);
        expect(controller.requestFocus('name')).toBe('pending');
        engine.compile(schema);
        expect(request).toBe('pending');
        expect.soft(staleFocus).toBe(false);
        controller.registerTarget('email', second, engine);
        expect(document.activeElement).toBe(second);
      } finally {
        controller.dispose();
        engine.destroy();
        first.remove();
        second.remove();
      }
    },
  );

  it('keeps only matching targets and field mounts registered before the first attachment', () => {
    const engine = new WtEngine();
    const foreign = new WtEngine();
    engine.compile({ name: {}, email: {}, phone: {} });
    const controller = new WtFocusController();
    const target = document.createElement('input');
    document.body.append(target);
    try {
      controller.registerTarget('name', target, engine);
      controller.registerFieldMount('email', engine);
      controller.registerTarget('phone', target, foreign);
      controller.registerFieldMount('phone', foreign);
      controller.attach(engine);
      expect(controller.requestFocus('name')).toBe('focused');
      expect(controller.requestFocus('email')).toBe('unavailable');
      expect(controller.requestFocus('phone')).toBe('pending');
    } finally {
      controller.dispose();
      target.remove();
      engine.destroy();
      foreign.destroy();
    }
  });

  it('isolates a WtField bound to a foreign engine inside an enclosing WtForm', () => {
    const formCtx = createHolder<WtFormContextValue>();

    function ForeignField() {
      formCtx.current = useWtFormContext();
      const otherEngine = useWtEngine(wizardSchema);
      return <WtField engine={otherEngine} path="name" label="Foreign Name" />;
    }

    render(
      <WtForm schema={wizardSchema} onValidSubmit={() => {}}>
        <ForeignField />
      </WtForm>,
    );

    // Enclosing form has no mounted or registered target for `name` (the mounted field belongs to another engine).
    expect(formCtx.current?.requestFocus('name')).toBe('pending');
    expect(document.activeElement).not.toBe(screen.getByLabelText('Foreign Name'));
  });

  it('returns unavailable when detached, rejects retained stale callbacks after engine replacement, and reattaches across StrictMode and Activity', () => {
    const engineA = new WtEngine();
    const engineB = new WtEngine();
    engineA.compile({ name: { value: 'Ada' }, email: { value: 'a@example.com' } });
    engineB.compile({ name: { value: 'Grace' }, email: { value: 'b@example.com' } });

    const controller = new WtFocusController();
    const elA = document.createElement('input');
    const elB = document.createElement('input');
    document.body.append(elA, elB);

    controller.attach(engineA);
    const unregisterA = controller.registerTarget('name', elA, engineA);
    expect(controller.requestFocus('name')).toBe('focused');
    expect(document.activeElement).toBe(elA);

    // Detaching marks the owner unavailable immediately (never pending or focused).
    controller.detach(engineA);
    expect(controller.requestFocus('email')).toBe('unavailable');
    expect(controller.requestFocus('name')).toBe('unavailable');

    // Re-attaching the same engine (StrictMode / Activity reveal) restores focusability.
    controller.attach(engineA);
    expect(controller.requestFocus('name')).toBe('focused');

    // Replacing engine clears old target and ignores retained callbacks bound to engineA.
    controller.attach(engineB);
    expect(controller.registerTarget('name', elA, engineA)).toBeTypeOf('function');
    expect(controller.requestFocus('name')).toBe('pending');
    const unregisterB = controller.registerTarget('name', elB, engineB);
    expect(document.activeElement).toBe(elB);

    // Retained cleanup from engineA cannot remove engineB's target.
    unregisterA();
    elB.blur();
    expect(controller.requestFocus('name')).toBe('focused');
    expect(document.activeElement).toBe(elB);

    unregisterB();
    controller.dispose();
    elA.remove();
    elB.remove();
    engineA.destroy();
    engineB.destroy();

    // React 19 <Activity> hide/reveal and StrictMode reattachment.
    const activityCtx = createHolder<WtFormContextValue>();
    function ActivityForm() {
      activityCtx.current = useWtFormContext();
      return <WtField path="name" />;
    }

    const view = render(
      <StrictMode>
        <Activity mode="visible">
          <WtForm schema={wizardSchema} onValidSubmit={() => {}}>
            <ActivityForm />
          </WtForm>
        </Activity>
      </StrictMode>,
    );

    expect(activityCtx.current?.requestFocus('name')).toBe('focused');
    expect(document.activeElement).toBe(screen.getByLabelText('Name'));

    view.rerender(
      <StrictMode>
        <Activity mode="hidden">
          <WtForm schema={wizardSchema} onValidSubmit={() => {}}>
            <ActivityForm />
          </WtForm>
        </Activity>
      </StrictMode>,
    );
    expect(activityCtx.current?.requestFocus('email')).toBe('unavailable');

    view.rerender(
      <StrictMode>
        <Activity mode="visible">
          <WtForm schema={wizardSchema} onValidSubmit={() => {}}>
            <ActivityForm />
          </WtForm>
        </Activity>
      </StrictMode>,
    );
    expect(activityCtx.current?.requestFocus('name')).toBe('focused');
  });

  it(
    'performs O(1) declaration, row-identity, and map work on unrelated edits with a pending focus request at 256, 1024, and 4096 rows',
    { timeout: 30_000 },
    () => {
      const countsBySize = new Map<
        number,
        {
          schemaClones: number;
          lookupFieldCalls: number;
          hasOwnCalls: number;
          rowKeyLookups: number;
          mapOps: number;
        }
      >();

      for (const rowCount of [256, 1024, 4096]) {
        const engine = new WtEngine();
        engine.compile({
          unrelated: { value: 0 },
          items: {
            collection: {
              itemSchema: {
                price: { value: 1 },
              },
            },
          },
        });
        engine.batch(() => {
          for (let i = 0; i < rowCount; i += 1) {
            engine.appendItem('items', { price: i });
          }
        });

        const controller = new WtFocusController();
        controller.attach(engine);
        expect(controller.requestFocus('items[0].price')).toBe('pending');

        const hostSym = Symbol.for('welltaut.internalHost.v1');
        const internalHost = (
          engine as unknown as Record<
            symbol,
            {
              lookupField: (path: string) => unknown;
              validationIndex: {
                rows: { getRowKey: (collectionPath: string, index: number) => string | undefined };
              };
            }
          >
        )[hostSym];
        if (!internalHost) throw new Error('Expected internal host');
        const getSchemaSpy = vi.spyOn(engine, 'getSchema');
        const lookupFieldSpy = vi.spyOn(internalHost, 'lookupField');
        const rowKeySpy = vi.spyOn(internalHost.validationIndex.rows, 'getRowKey');
        const origHasOwn = Object.hasOwn;
        const origMapGet = Map.prototype.get;
        const origMapSet = Map.prototype.set;
        let hasOwnCalls = 0;
        let mapOps = 0;
        Object.hasOwn = function countedHasOwn(obj: object, prop: PropertyKey) {
          hasOwnCalls += 1;
          return origHasOwn.call(Object, obj, prop);
        };
        Map.prototype.get = function countedGet(key: unknown) {
          mapOps += 1;
          return origMapGet.call(this, key);
        };
        Map.prototype.set = function countedSet(key: unknown, value: unknown) {
          mapOps += 1;
          return origMapSet.call(this, key, value);
        };

        try {
          engine.dispatch({
            type: CommandType.SetValue,
            path: 'unrelated',
            payload: 1,
            origin: CommandOrigin.User,
          });
        } finally {
          Object.hasOwn = origHasOwn;
          Map.prototype.get = origMapGet;
          Map.prototype.set = origMapSet;
        }

        countsBySize.set(rowCount, {
          schemaClones: getSchemaSpy.mock.calls.length,
          lookupFieldCalls: lookupFieldSpy.mock.calls.length,
          hasOwnCalls,
          rowKeyLookups: rowKeySpy.mock.calls.length,
          mapOps,
        });

        getSchemaSpy.mockRestore();
        lookupFieldSpy.mockRestore();
        rowKeySpy.mockRestore();
        controller.dispose();
        engine.destroy();
      }

      const c256 = countsBySize.get(256);
      const c1024 = countsBySize.get(1024);
      const c4096 = countsBySize.get(4096);
      expect(c256?.schemaClones).toBe(0);
      expect(c1024?.schemaClones).toBe(0);
      expect(c4096?.schemaClones).toBe(0);
      expect(c256?.lookupFieldCalls).toBe(1);
      expect(c4096?.lookupFieldCalls).toBe(1);
      expect(c256?.rowKeyLookups).toBe(1);
      expect(c4096?.rowKeyLookups).toBe(1);
      expect(c4096?.hasOwnCalls).toBe(c256?.hasOwnCalls);
      expect(c4096?.mapOps).toBe(c256?.mapOps);
    },
  );

  it('keeps mounted fields immediately focusable after live WtForm engine replacement', () => {
    const ctx = createHolder<WtFormContextValue>();
    const setShowEmail = createHolder<(value: boolean) => void>();

    function Capture() {
      ctx.current = useWtFormContext();
      const [showEmail, updateShowEmail] = useState(false);
      setShowEmail.current = updateShowEmail;
      return (
        <>
          <WtField path="name" />
          {showEmail ? <WtField path="email" /> : null}
        </>
      );
    }

    const view = render(
      <StrictMode>
        <Activity mode="visible">
          <WtForm schema={wizardSchema} options={{ engineOptions: { maxCollectionRows: 10 } }} onValidSubmit={() => {}}>
            <Capture />
          </WtForm>
        </Activity>
      </StrictMode>,
    );

    const firstEngine = ctx.current?.engine.engine;
    const oldRequestFocus = ctx.current?.requestFocus;
    const oldRegisterTarget = ctx.current?.registerFocusTarget;
    const firstInput = screen.getByLabelText('Name');
    expect(ctx.current?.requestFocus('name')).toBe('focused');
    expect(document.activeElement).toBe(firstInput);
    // Queue a pending request against the first engine before replacing it.
    expect(ctx.current?.requestFocus('email')).toBe('pending');
    firstInput.blur();

    // Changing engineOptions replaces the live engine instance while the field stays mounted.
    view.rerender(
      <StrictMode>
        <Activity mode="visible">
          <WtForm schema={wizardSchema} options={{ engineOptions: { maxCollectionRows: 20 } }} onValidSubmit={() => {}}>
            <Capture />
          </WtForm>
        </Activity>
      </StrictMode>,
    );

    expect(ctx.current?.engine.engine).not.toBe(firstEngine);
    // Retained callbacks from the old engine generation are immediately detached/unavailable.
    expect(oldRequestFocus?.('name')).toBe('unavailable');
    expect(oldRequestFocus?.('email')).toBe('unavailable');

    const secondInput = screen.getByLabelText('Name');
    expect(ctx.current?.requestFocus('name')).toBe('focused');
    expect(document.activeElement).toBe(secondInput);

    // Retained registerFocusTarget from the old generation cannot hijack the new engine's slot.
    const hijackEl = document.createElement('input');
    document.body.append(hijackEl);
    oldRegisterTarget?.('name', hijackEl);
    secondInput.blur();
    expect(ctx.current?.requestFocus('name')).toBe('focused');
    expect(document.activeElement).toBe(secondInput);
    hijackEl.remove();

    // Deferred mount after replacement works, and old pending request was cancelled.
    act(() => {
      setShowEmail.current?.(true);
    });
    expect(document.activeElement).not.toBe(screen.getByLabelText('Email'));
    act(() => {
      setShowEmail.current?.(false);
    });
    expect(ctx.current?.requestFocus('email')).toBe('pending');
    act(() => {
      setShowEmail.current?.(true);
    });
    expect(document.activeElement).toBe(screen.getByLabelText('Email'));

    // Activity hide detaches the active controller; reveal restores immediate focus.
    view.rerender(
      <StrictMode>
        <Activity mode="hidden">
          <WtForm schema={wizardSchema} options={{ engineOptions: { maxCollectionRows: 20 } }} onValidSubmit={() => {}}>
            <Capture />
          </WtForm>
        </Activity>
      </StrictMode>,
    );
    expect(ctx.current?.requestFocus('name')).toBe('unavailable');

    view.rerender(
      <StrictMode>
        <Activity mode="visible">
          <WtForm schema={wizardSchema} options={{ engineOptions: { maxCollectionRows: 20 } }} onValidSubmit={() => {}}>
            <Capture />
          </WtForm>
        </Activity>
      </StrictMode>,
    );
    expect(ctx.current?.requestFocus('name')).toBe('focused');
  });

  it('preserves pre-registered targets, onCompile listeners, detach state, and prunes disconnected mounts on syncOwner', () => {
    const engineA = new WtEngine();
    const engineB = new WtEngine();
    engineA.compile({ name: { value: 'Ada' }, email: { value: 'a@example.com' } });
    engineB.compile({ name: { value: 'Grace' }, email: { value: 'b@example.com' } });
    const controller = new FocusSession();
    const onCompile = vi.fn();
    const nameEl = document.createElement('input');
    const detachedEl = document.createElement('input');
    document.body.append(nameEl);
    try {
      controller.registerTarget('name', nameEl, engineA);
      controller.syncOwner(engineA);
      expect(controller.requestFocus('name')).toBe('focused');

      controller.attach(engineA, onCompile);
      controller.registerFieldMount('email', engineA);
      controller.registerTarget('email', detachedEl, engineA);
      controller.syncOwner(engineB);
      expect(controller.requestFocus('email')).toBe('unavailable');
      engineB.compile({ name: { value: 'Grace' }, email: { value: 'b@example.com' } });
      expect(onCompile).toHaveBeenCalledTimes(1);

      controller.detach(engineB);
      controller.syncOwner(engineA);
      expect(controller.requestFocus('name')).toBe('unavailable');

      const fresh = new FocusSession();
      fresh.registerTarget('name', detachedEl, engineA);
      fresh.syncOwner(engineA);
      expect(fresh.requestFocus('name')).toBe('pending');
      fresh.dispose();
    } finally {
      controller.dispose();
      nameEl.remove();
      detachedEl.remove();
      engineA.destroy();
      engineB.destroy();
    }
  });
});
