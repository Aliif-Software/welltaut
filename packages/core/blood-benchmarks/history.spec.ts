import { expect, it } from 'vitest';

import { CommandType, EngineHistory, PrecisionMode, WtEngine } from '../src';
import { observeTraffic } from './traffic';

it('records changed values and decimal tags without reading each node back from the session', () => {
  const engine = new WtEngine();
  engine.compile({
    price: { precision: PrecisionMode.Decimal, value: '1.25' },
    total: { rule: 'price * 2' },
    tax: { rule: 'total / 10' },
  });
  const history = new EngineHistory(engine);
  history.attach();
  try {
    const { counts } = observeTraffic(engine, () =>
      engine.dispatch({ type: CommandType.SetValue, path: 'price', payload: '2.25' }),
    );
    expect(counts.calls).toBe(1);
    expect(counts.values).toBe(3);
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values.total).toBe('2.5');
    expect(history.redo()).toBe(true);
    expect(engine.exportState().values.total).toBe('4.5');
    expect(engine.getBlackboard().get('tax')).toMatchObject({ value: '0.45', decimal: true });
  } finally {
    history.detach();
    engine.destroy();
  }
});
