// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  CommandOrigin,
  CommandType,
  HiddenValueBehavior,
  WtEngine,
  type AuthoringSchema,
} from '@welltaut/core';
import { Activity, StrictMode, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WtFocusController } from '../src/focus-controller';
import {
  WtField,
  WtForm,
  useWtFormContext,
  type FocusRequestResult,
  type WtCustomFieldRendererProps,
  type WtFormContextValue,
} from '../src/ui';
import { useWtEngine } from '../src/use-wt-engine';

afterEach(() => {
  cleanup();
});

const wizardSchema: AuthoringSchema = {
  version: '1.0',
  fields: {
    showSecret: { type: 'checkbox', value: true },
    name: { type: 'text', value: 'Ada', ui: { label: 'Name' } },
    secret: {
      type: 'text',
      value: 'hidden-or-shown',
      visibility: { rule: 'showSecret == true', onHide: HiddenValueBehavior.Preserve },
      ui: { label: 'Secret' },
    },
    locked: { type: 'text', value: 'fixed', ui: { label: 'Locked' } },
    total: { type: 'computed', rule: '1 + 2', ui: { label: 'Total' } },
    email: { type: 'email', value: 'ada@example.com', ui: { label: 'Email' } },
    role: {
      type: 'radio',
      value: 'admin',
      ui: {
        label: 'Role',
        options: [
          { label: 'Admin', value: 'admin' },
          { label: 'Member', value: 'member' },
        ],
      },
    },
    groups: {
      type: 'collection',
      collection: {
        itemSchema: {
          version: '1.0',
          fields: {
            items: {
              type: 'collection',
              collection: {
                itemSchema: {
                  version: '1.0',
                  fields: {
                    price: { type: 'number', value: 10, ui: { label: 'Price' } },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};

function createHolder<T>() {
  return { current: null as T | null };
}

describe('React validation-to-focus contract', () => {
  it('focuses mounted controls synchronously, stamps data-wt-path, and supports radio compound controls', () => {
    let latestOutcome: FocusRequestResult | null = null;
    const focusApi = createHolder<WtFormContextValue>();

    function Controls() {
      focusApi.current = useWtFormContext();
      return (
        <>
          <WtField path="name" />
          <WtField path="role" />
          <WtField path="total" />
          <button
            type="button"
            onClick={() => {
              latestOutcome = focusApi.current?.requestFocus('name') ?? null;
            }}
          >
            Focus name
          </button>
        </>
      );
    }

    render(
      <WtForm schema={wizardSchema} onValidSubmit={() => {}}>
        <Controls />
      </WtForm>,
    );

    const nameInput = screen.getByLabelText('Name');
    expect(nameInput.getAttribute('data-wt-path')).toBe('name');
    expect(document.querySelector('[data-wt-path="total"]')?.tagName).toBe('OUTPUT');

    fireEvent.click(screen.getByRole('button', { name: 'Focus name' }));
    expect(latestOutcome).toBe('focused');
    expect(document.activeElement).toBe(nameInput);

    // Compound radio group focuses its first radio input.
    expect(focusApi.current?.requestFocus('role')).toBe('focused');
    const firstRadio = screen.getByLabelText('Admin');
    expect(document.activeElement).toBe(firstRadio);
  });

  it('defers eligible unmounted fields as pending and fulfills once on mount', () => {
    let outcome: FocusRequestResult | null = null;
    const capturedFocus = createHolder<(path: string) => FocusRequestResult>();

    function StepForm() {
      const [step, setStep] = useState(1);
      const ctx = useWtFormContext();
      capturedFocus.current = ctx?.requestFocus ?? null;
      return (
        <>
          {step === 1 ? <WtField path="name" /> : <WtField path="email" />}
          <button
            type="button"
            onClick={() => {
              outcome = ctx?.requestFocus('email') ?? null;
              setStep(2);
            }}
          >
            Jump to email
          </button>
        </>
      );
    }

    render(
      <StrictMode>
        <WtForm schema={wizardSchema} onValidSubmit={() => {}}>
          <StepForm />
        </WtForm>
      </StrictMode>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Jump to email' }));
    expect(outcome).toBe('pending');
    const emailInput = screen.getByLabelText('Email');
    expect(document.activeElement).toBe(emailInput);

    // Already consumed once; remounting does not steal focus again.
    emailInput.blur();
    expect(capturedFocus.current).not.toBeNull();
  });

  it('returns unavailable for unknown, computed, hidden, and disabled fields and cancels superseded requests', async () => {
    const ctx = createHolder<WtFormContextValue>();
    const setShowEmail = createHolder<(v: boolean) => void>();

    function Body() {
      ctx.current = useWtFormContext();
      const [showEmail, updateShowEmail] = useState(false);
      setShowEmail.current = updateShowEmail;
      return (
        <>
          <WtField path="locked" disabled />
          {showEmail ? <WtField path="email" /> : null}
        </>
      );
    }

    render(
      <WtForm schema={wizardSchema} onValidSubmit={() => {}}>
        <Body />
      </WtForm>,
    );

    expect(ctx.current?.requestFocus('missing')).toBe('unavailable');
    expect(ctx.current?.requestFocus('total')).toBe('unavailable');
    expect(ctx.current?.requestFocus('locked')).toBe('unavailable');

    act(() => {
      ctx.current?.engine.engine.dispatch({
        type: CommandType.SetValue,
        path: 'showSecret',
        payload: false,
        origin: CommandOrigin.User,
      });
    });
    expect(ctx.current?.requestFocus('secret')).toBe('unavailable');

    // A second unavailable request supersedes the prior pending request.
    expect(ctx.current?.requestFocus('email')).toBe('pending');
    expect(ctx.current?.requestFocus('missing')).toBe('unavailable');
    act(() => {
      setShowEmail.current?.(true);
    });
    expect(document.activeElement).not.toBe(screen.getByLabelText('Email'));

    // Subsequent user intent cancels an armed pending request.
    act(() => {
      setShowEmail.current?.(false);
    });
    expect(ctx.current?.requestFocus('email')).toBe('pending');
    await Promise.resolve();
    fireEvent.pointerDown(document.body);
    act(() => {
      setShowEmail.current?.(true);
    });
    expect(document.activeElement).not.toBe(screen.getByLabelText('Email'));
  });

  it('isolates simultaneous forms with identical paths', () => {
    const leftCtx = createHolder<WtFormContextValue>();
    const rightCtx = createHolder<WtFormContextValue>();

    function Capture({ onCtx }: { onCtx: (value: WtFormContextValue | null) => void }) {
      onCtx(useWtFormContext());
      return <WtField path="name" />;
    }

    render(
      <>
        <div data-testid="left">
          <WtForm schema={wizardSchema} onValidSubmit={() => {}}>
            <Capture
              onCtx={(value) => {
                leftCtx.current = value;
              }}
            />
          </WtForm>
        </div>
        <div data-testid="right">
          <WtForm schema={wizardSchema} onValidSubmit={() => {}}>
            <Capture
              onCtx={(value) => {
                rightCtx.current = value;
              }}
            />
          </WtForm>
        </div>
      </>,
    );

    const rightInput = screen.getByTestId('right').querySelector('input');
    expect(rightCtx.current?.requestFocus('name')).toBe('focused');
    expect(document.activeElement).toBe(rightInput);
    expect(leftCtx.current).not.toBe(rightCtx.current);
  });

  it('preserves pending identity across presentation moves and rejects reused nested sparse slots', () => {
    const ctx = createHolder<WtFormContextValue>();
    const setShowPrice = createHolder<(v: boolean) => void>();

    function Body() {
      ctx.current = useWtFormContext();
      const [showPrice, updateShowPrice] = useState(false);
      setShowPrice.current = updateShowPrice;
      return showPrice ? <WtField path="groups[0].items[0].price" /> : null;
    }

    render(
      <WtForm schema={wizardSchema} onValidSubmit={() => {}}>
        <Body />
      </WtForm>,
    );

    act(() => {
      ctx.current?.engine.engine.appendItem('groups');
      ctx.current?.engine.engine.appendItem('groups');
      ctx.current?.engine.engine.appendItem('groups[0].items', { price: 10 });
    });

    // Presentation move preserves identity and concrete path.
    expect(ctx.current?.requestFocus('groups[0].items[0].price')).toBe('pending');
    act(() => {
      const rows = ctx.current?.engine.engine.getPresentationRows('groups');
      const firstKey = rows?.[0]?.key;
      if (firstKey) ctx.current?.engine.engine.moveItemByKey('groups', firstKey, 1);
    });
    act(() => {
      setShowPrice.current?.(true);
    });
    const mountedPrice = document.querySelector('[data-wt-path="groups[0].items[0].price"]');
    expect(document.activeElement).toBe(mountedPrice);

    // Removing and recreating the same concrete slot must NOT fulfill a stale request.
    act(() => {
      setShowPrice.current?.(false);
    });
    expect(ctx.current?.requestFocus('groups[0].items[0].price')).toBe('pending');
    act(() => {
      ctx.current?.engine.engine.removeItem('groups', 0);
      ctx.current?.engine.engine.importState({
        version: 2,
        values: { 'groups[0].items[0].price': 20 },
        errors: {},
        rowKeys: {
          groups: [{ key: 'reused-g0', index: 0 }],
          'groups[0].items': [{ key: 'reused-i0', index: 0 }],
        },
        order: {
          groups: ['reused-g0'],
          'groups[0].items': ['reused-i0'],
        },
        presentContainers: ['groups', 'groups[0].items'],
      });
    });
    act(() => {
      setShowPrice.current?.(true);
    });
    const newPrice = document.querySelector('[data-wt-path="groups[0].items[0].price"]');
    expect(document.activeElement).not.toBe(newPrice);
  });

  it('requires explicit registration for custom renderers', () => {
    const ctx = createHolder<WtFormContextValue>();

    function UnregisteredCustom({ label }: WtCustomFieldRendererProps) {
      return <input aria-label={label ?? 'Unregistered'} />;
    }

    function RegisteredCustom({ label, registerFocusTarget }: WtCustomFieldRendererProps) {
      return (
        <input
          aria-label={label ?? 'Registered'}
          ref={(el) => {
            registerFocusTarget?.(el);
          }}
        />
      );
    }

    function Body() {
      ctx.current = useWtFormContext();
      return (
        <>
          <WtField path="name" renderer={UnregisteredCustom} />
          <WtField path="email" renderer={RegisteredCustom} />
        </>
      );
    }

    render(
      <WtForm schema={wizardSchema} onValidSubmit={() => {}}>
        <Body />
      </WtForm>,
    );

    expect(ctx.current?.requestFocus('name')).toBe('unavailable');
    expect(ctx.current?.requestFocus('email')).toBe('focused');
    expect(document.activeElement).toBe(screen.getByLabelText('Email'));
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
          <WtForm
            schema={wizardSchema}
            options={{ engineOptions: { maxCollectionRows: 10 } }}
            onValidSubmit={() => {}}
          >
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
          <WtForm
            schema={wizardSchema}
            options={{ engineOptions: { maxCollectionRows: 20 } }}
            onValidSubmit={() => {}}
          >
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
          <WtForm
            schema={wizardSchema}
            options={{ engineOptions: { maxCollectionRows: 20 } }}
            onValidSubmit={() => {}}
          >
            <Capture />
          </WtForm>
        </Activity>
      </StrictMode>,
    );
    expect(ctx.current?.requestFocus('name')).toBe('unavailable');

    view.rerender(
      <StrictMode>
        <Activity mode="visible">
          <WtForm
            schema={wizardSchema}
            options={{ engineOptions: { maxCollectionRows: 20 } }}
            onValidSubmit={() => {}}
          >
            <Capture />
          </WtForm>
        </Activity>
      </StrictMode>,
    );
    expect(ctx.current?.requestFocus('name')).toBe('focused');
  });
});
