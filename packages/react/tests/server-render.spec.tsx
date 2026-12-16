import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

import { useWtEngine } from '../src';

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
