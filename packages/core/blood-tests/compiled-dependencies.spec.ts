import { expect, it } from 'vitest';

import type { Session } from '../../../bindings/typescript/protocol.mts';
import { WtEngine } from '../src';

it('visits each dirty path once when propagating an input with no visibility cache', () => {
  const engine = new WtEngine();
  try {
    engine.compile({ input: { value: 1 }, total: { rule: 'input * 2' } });
    const { session } = engine as unknown as { session: Session };
    session.execute({ stage: { begin: true } });
    session.execute({ stage: { apply: { path: 'input', value: 2 } } });
    expect(session.execute({ stage: { seal: null } })).toMatchObject({
      ok: true,
      dependencyReads: ['input', 'total'],
      evaluatedPaths: ['total'],
      values: { input: 2, total: 4 },
    });
    session.execute({ stage: { discard: null } });
  } finally {
    engine.destroy();
  }
});
