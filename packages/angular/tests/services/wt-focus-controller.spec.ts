import { CommandOrigin, CommandType, HiddenValueBehavior, WtEngine } from '@welltaut/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WtFieldType } from '../../src/constants';
import type { NgWtSchema } from '../../src/schema-transform';
import { WtFocusController } from '../../src/services/wt-focus-controller';
import { createFormScope } from '../helpers/form-scope';

const schema: NgWtSchema = {
  version: '1.0',
  fields: {
    showSecret: { type: WtFieldType.Checkbox, value: true },
    name: { type: WtFieldType.Text, value: 'Ada' },
    secret: {
      type: WtFieldType.Text,
      value: 'value',
      visibility: { rule: 'showSecret == true', onHide: HiddenValueBehavior.Preserve },
    },
    total: { type: WtFieldType.Computed, rule: '1 + 2' },
    groups: {
      type: WtFieldType.Collection,
      collection: {
        itemSchema: {
          version: '1.0',
          fields: {
            items: {
              type: WtFieldType.Collection,
              collection: {
                itemSchema: {
                  version: '1.0',
                  fields: {
                    price: { type: WtFieldType.Number, value: 10 },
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

function createFakeDom() {
  let activeElement: unknown = null;
  const listeners = new Map<string, Set<() => void>>();
  const fakeDoc = {
    get activeElement() {
      return activeElement;
    },
    addEventListener(type: string, handler: () => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(handler);
    },
    removeEventListener(type: string, handler: () => void) {
      listeners.get(type)?.delete(handler);
    },
    dispatch(type: string) {
      for (const handler of Array.from(listeners.get(type) ?? [])) handler();
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
  const makeElement = (overrides?: Partial<{ disabled: boolean; hidden: boolean; connected: boolean }>) => {
    const el = {
      disabled: overrides?.disabled ?? false,
      isConnected: overrides?.connected ?? true,
      ownerDocument: {
        get activeElement() {
          return activeElement;
        },
        defaultView: {
          getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
        },
      },
      getAttribute: (name: string) => (name === 'aria-hidden' && overrides?.hidden ? 'true' : null),
      hasAttribute: (name: string) => name === 'hidden' && Boolean(overrides?.hidden),
      closest: () => null,
      focus: vi.fn(() => {
        if (!overrides?.disabled && !overrides?.hidden && el.isConnected) {
          activeElement = el;
        }
      }),
      scrollIntoView: vi.fn(),
    } as unknown as HTMLElement;
    return el;
  };
  return {
    fakeDoc,
    makeElement,
    getActive: () => activeElement,
    clearActive: () => (activeElement = null),
  };
}

describe('Angular WtFormService validation-to-focus contract', () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;

  afterEach(() => {
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
    if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = originalDocument;
  });

  it('cancels old requests but preserves requests made by an earlier listener for the new compilation', () => {
    const dom = createFakeDom();
    vi.stubGlobal('window', {});
    vi.stubGlobal('document', dom.fakeDoc);
    const engine = new WtEngine();
    const controller = new WtFocusController(() => false);
    const target = dom.makeElement();
    const next = dom.makeElement();
    let request: string | undefined;
    try {
      engine.compile({ name: {}, email: {} });
      engine.subscribeToCompiles(() => {
        controller.registerTarget('name', target);
        request = controller.requestFocus('email', engine);
      });
      controller.syncOwner(engine);
      expect(controller.requestFocus('name', engine)).toBe('pending');
      engine.compile({ name: {}, email: {} });
      expect(request).toBe('pending');
      expect.soft(target.focus).not.toHaveBeenCalled();
      controller.registerTarget('email', next);
      expect(dom.getActive()).toBe(next);

      // Live engine swap migrates connected targets while cancelling pending requests
      const engine2 = new WtEngine();
      engine2.compile({ name: {}, email: {} });
      controller.syncOwner(engine2);
      expect(controller.requestFocus('name', engine2)).toBe('focused');
      expect(dom.getActive()).toBe(target);
      engine2.destroy();
    } finally {
      controller.dispose();
      engine.destroy();
      vi.unstubAllGlobals();
    }
  });

  it('returns unavailable safely in non-DOM SSR environments', () => {
    delete (globalThis as { window?: unknown }).window;
    delete (globalThis as { document?: unknown }).document;
    const scope = createFormScope();
    scope.formService.createForm(schema);
    expect(scope.formService.requestFocus('name')).toBe('unavailable');
    scope.formService.cancelFocusRequest();
    scope.destroy();
  });

  it('supports immediate focus, deferred pending handoff, stale cleanup, and user-intent cancellation', async () => {
    const dom = createFakeDom();
    (globalThis as { window?: unknown }).window = {};
    (globalThis as { document?: unknown }).document = dom.fakeDoc;

    const scope = createFormScope();
    scope.formService.createForm(schema);

    const nameEl = dom.makeElement();
    const unregisterOld = scope.formService.registerFocusTarget('name', nameEl);
    expect(scope.formService.requestFocus('name')).toBe('focused');
    expect(dom.getActive()).toBe(nameEl);
    expect(nameEl.scrollIntoView).toHaveBeenCalledTimes(1);

    // Replacing a registration protects the newer target from stale cleanup.
    const newerNameEl = dom.makeElement();
    scope.formService.registerFocusTarget('name', newerNameEl);
    unregisterOld();
    expect(scope.formService.requestFocus('name')).toBe('focused');
    expect(dom.getActive()).toBe(newerNameEl);

    // Unknown, computed, hidden, disabled targets return unavailable.
    expect(scope.formService.requestFocus('missing')).toBe('unavailable');
    expect(scope.formService.requestFocus('total')).toBe('unavailable');
    scope.formService.registerFocusTarget('secret', dom.makeElement({ disabled: true }));
    expect(scope.formService.requestFocus('secret')).toBe('unavailable');

    // Pending target fulfills once on mount.
    dom.clearActive();
    expect(scope.formService.requestFocus('secret')).toBe('unavailable');
    scope.engineService.dispatch({
      type: CommandType.SetValue,
      path: 'showSecret',
      payload: false,
      origin: CommandOrigin.User,
    });
    expect(scope.formService.requestFocus('secret')).toBe('unavailable');
    scope.engineService.dispatch({
      type: CommandType.SetValue,
      path: 'showSecret',
      payload: true,
      origin: CommandOrigin.User,
    });

    const lateScope = createFormScope();
    lateScope.formService.createForm(schema);
    expect(lateScope.formService.requestFocus('name')).toBe('pending');
    expect(dom.fakeDoc.listenerCount('pointerdown')).toBe(1);
    const lateEl = dom.makeElement();
    lateScope.formService.registerFocusTarget('name', lateEl);
    expect(dom.getActive()).toBe(lateEl);
    expect(dom.fakeDoc.listenerCount('pointerdown')).toBe(0);

    // Subsequent armed pointerdown cancels a pending request.
    dom.clearActive();
    const cancelEl = dom.makeElement();
    expect(lateScope.formService.requestFocus('secret')).toBe('pending');
    await Promise.resolve();
    dom.fakeDoc.dispatch('pointerdown');
    const unregisterSecret = lateScope.formService.registerFocusTarget('secret', cancelEl);
    expect(dom.getActive()).toBeNull();

    // Form disabled cancels pending and blocks immediate focus.
    unregisterSecret();
    expect(lateScope.formService.requestFocus('secret')).toBe('pending');
    lateScope.formService.setDisabled(true);
    expect(dom.fakeDoc.listenerCount('pointerdown')).toBe(0);
    lateScope.formService.setDisabled(false);
    lateScope.formService.registerFocusTarget('secret', cancelEl);
    expect(dom.getActive()).toBeNull();
    lateScope.formService.setDisabled(true);
    expect(lateScope.formService.requestFocus('name')).toBe('unavailable');

    scope.destroy();
    lateScope.destroy();
  });

  it('preserves row identity across moves, isolates two forms, and cancels on reused nested slots or recompile', () => {
    const dom = createFakeDom();
    (globalThis as { window?: unknown }).window = {};
    (globalThis as { document?: unknown }).document = dom.fakeDoc;

    const first = createFormScope();
    const second = createFormScope();
    first.formService.createForm(schema);
    second.formService.createForm(schema);

    const secondName = dom.makeElement();
    second.formService.registerFocusTarget('name', secondName);
    expect(first.formService.requestFocus('name')).toBe('pending');
    expect(dom.getActive()).toBeNull();
    expect(second.formService.requestFocus('name')).toBe('focused');
    expect(dom.getActive()).toBe(secondName);

    // Nested sparse row move keeps pending request valid.
    first.engineService.appendItem('groups');
    first.engineService.appendItem('groups');
    first.engineService.appendItem('groups[0].items', { price: 10 });
    expect(first.formService.requestFocus('groups[0].items[0].price')).toBe('pending');
    const groupKey = first.engineService.getEngine()?.getPresentationRows('groups')[0]?.key;
    if (groupKey) first.engineService.moveItemByKey('groups', groupKey, 1);
    dom.clearActive();
    const movedEl = dom.makeElement();
    first.formService.registerFocusTarget('groups[0].items[0].price', movedEl);
    expect(dom.getActive()).toBe(movedEl);

    // Slot reuse cancels pending request.
    dom.clearActive();
    const freshScope = createFormScope();
    freshScope.formService.createForm(schema);
    freshScope.engineService.appendItem('groups');
    freshScope.engineService.appendItem('groups[0].items', { price: 10 });
    expect(freshScope.formService.requestFocus('groups[0].items[0].price')).toBe('pending');
    freshScope.engineService.removeItem('groups', 0);
    freshScope.engineService.importState({
      version: 2,
      values: { 'groups[0].items[0].price': 20 },
      errors: {},
      rowKeys: {
        groups: [{ key: 'reused-g', index: 0 }],
        'groups[0].items': [{ key: 'reused-i', index: 0 }],
      },
      order: {
        groups: ['reused-g'],
        'groups[0].items': ['reused-i'],
      },
      presentContainers: ['groups', 'groups[0].items'],
    });
    const reusedEl = dom.makeElement();
    freshScope.formService.registerFocusTarget('groups[0].items[0].price', reusedEl);
    expect(dom.getActive()).toBeNull();

    // Recompile clears pending request.
    expect(freshScope.formService.requestFocus('name')).toBe('pending');
    freshScope.engineService.compile(schema);
    const afterRecompile = dom.makeElement();
    const unregisterAfterRecompile = freshScope.formService.registerFocusTarget('name', afterRecompile);
    expect(dom.getActive()).toBeNull();

    // Mounted field without a registered focus target returns unavailable (not pending).
    unregisterAfterRecompile();
    const unregisterMount = freshScope.formService.registerFieldMount('name');
    expect(freshScope.formService.requestFocus('name')).toBe('unavailable');
    unregisterMount();
    expect(freshScope.formService.requestFocus('name')).toBe('pending');

    first.destroy();
    second.destroy();
    freshScope.destroy();
  });

  it(
    'performs O(1) declaration, row-identity, and map work on unrelated edits with a pending focus request at 256, 1024, and 4096 rows',
    { timeout: 30_000 },
    () => {
      const dom = createFakeDom();
      (globalThis as { window?: unknown }).window = {};
      (globalThis as { document?: unknown }).document = dom.fakeDoc;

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
        const controller = new WtFocusController(() => false);
        expect(controller.requestFocus('items[0].price', engine)).toBe('pending');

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
});
