import { WtEngine } from '@welltaut/core';
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

import { useEngineVersion, useWtCollection, useWtEngine } from '../src';

it('renders computed values on the server without acquiring plugin resources', () => {
  const plugin = vi.fn(() => ({ name: 'client', init: vi.fn(), onDestroy: vi.fn() }));
  function Price() {
    const wt = useWtEngine(
      { unit: { value: 4 }, total: { rule: 'unit * 2' } },
      { plugins: [plugin] },
    );
    return <output>{String(wt.getValue('total'))}</output>;
  }
  expect(renderToString(<Price />)).toBe('<output>8</output>');
  expect(plugin).not.toHaveBeenCalled();
});

it('renders the current bare version and both sparse row orders without a client subscription', () => {
  const engine = new WtEngine();
  engine.compile({ items: { collection: { itemSchema: {} } } });
  engine.importState({
    version: 1,
    values: {},
    errors: {},
    rowKeys: {
      items: [
        { key: 'a', index: 1 },
        { key: 'b', index: 8 },
      ],
    },
  });
  engine.moveItemByKey('items', 'b', 0);
  function List() {
    const version = useEngineVersion(engine);
    const numeric = useWtCollection(engine, 'items');
    const ordered = useWtCollection(engine, 'items', 'presentation');
    return <output>{[version, numeric.rows[0]?.path, ordered.rows[0]?.path].join('/')}</output>;
  }
  expect(renderToString(<List />)).toBe('<output>3/items[1]/items[8]</output>');
  engine.destroy();
});
