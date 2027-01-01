import { expect, it } from 'vitest';

import type { Session } from '../../../bindings/typescript/protocol.mts';
import { WtEngine, WtValidation, PrecisionMode, CommandType } from '../src';

it('isolates wildcard precision and concrete overrides across preview and failed edits', () => {
  const engine = new WtEngine();
  const { session } = engine as unknown as { session: Session };
  const path = 'items[0].amount';
  const patch = {
    type: CommandType.PatchMetadata,
    path,
    payload: { precision: PrecisionMode.Decimal, value: '0.1' },
  } as const;
  const precision = () => session.execute({ precision: [path, 'items[*].amount', 'total'] });
  try {
    engine.compile({
      items: { collection: { itemSchema: { amount: { value: 0 } } } },
      total: { rule: 'SUM(items[*].amount)' },
    });
    engine.appendItem('items', { amount: 0.1 });
    engine.appendItem('items', { amount: 0.2 });
    const initial = engine.exportState();
    expect(precision()).toMatchObject({ exact: [] });
    expect(engine.preview([patch]).changes.total).toBe('0.3');
    expect(precision()).toMatchObject({ exact: [] });
    expect(engine.exportState()).toEqual(initial);
    expect(() =>
      engine.batch((send) => {
        send(patch);
        expect(engine.explain('total').value).toBe('0.3');
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
    expect(precision()).toMatchObject({ exact: [] });
    expect(engine.exportState()).toEqual(initial);
    for (const value of [0.3, 0.2]) {
      engine.dispatch({ type: CommandType.SetValue, path: 'items[1].amount', payload: value });
      expect(engine.explain('total').value).toBe(0.1 + value);
    }
    engine.dispatch(patch);
    expect(precision()).toMatchObject({ exact: [path, 'items[*].amount', 'total'] });
  } finally {
    engine.destroy();
  }
});

it('updates calculation and validation readers when the last wildcard binding is removed or restored', () => {
  const engine = new WtEngine();
  const validation = new WtValidation(engine);
  const wildcard = 'orders[0].items[*].p';
  const concrete = 'orders[0].items[0].p';
  const field = {
    rule: 'SUM(' + wildcard + ')',
    validations: [{ rule: 'SUM(' + wildcard + ') >= 0', message: 'positive' }],
  };
  const stop = (path: string) =>
    engine.dispatch({ type: CommandType.PatchMetadata, path, payload: { rule: '1', validations: [] } });
  function check(readers: string[], materialized = true) {
    for (const name of ['first', 'second']) {
      const active = readers.includes(name);
      expect(engine.explain(name).dependencies).toEqual(active ? [wildcard] : []);
      expect(engine.explain(name).validations.length).toBe(active ? 1 : 0);
    }
    expect(engine.explain('direct').dependencies).toEqual([concrete]);
    expect(engine.explain('other').dependencies).toEqual(['orders[1].items[*].p']);
    expect(engine.explain('direct').error === undefined).toBe(materialized);
  }
  try {
    engine.compile({
      orders: { collection: { itemSchema: { items: { collection: { itemSchema: { p: { value: 0 } } } } } } },
      first: field,
      second: field,
      direct: { rule: concrete, validations: [{ rule: concrete + ' >= 0', message: 'positive' }] },
      other: { rule: 'SUM(orders[1].items[*].p)' },
    });
    check(['first', 'second'], false);
    engine.appendItem('orders');
    engine.appendItem('orders[0].items');
    check(['first', 'second']);
    stop('first');
    check(['second']);
    expect(() =>
      engine.batch(() => {
        stop('second');
        check([]);
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
    check(['second']);
    engine.dispatch({ type: CommandType.SetValue, path: concrete, payload: -1 });
    expect(validation.validateField('first').valid).toBe(true);
    expect(validation.validateField('second').valid).toBe(false);
    stop('second');
    check([]);
    engine.removeItem('orders', 0);
    check([], false);
  } finally {
    validation.destroy();
    engine.destroy();
  }
});
