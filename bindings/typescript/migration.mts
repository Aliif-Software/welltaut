import type { Runtime, Input, Snapshot, Migration } from './calculate.mjs';
import { request } from './request.mts';

/** Stateless transforms have no dependency on a compiled schema or user session. */
export function createMigrations(runtime: Pick<Runtime, 'createSession'>) {
  function migrate(state: Snapshot, steps: readonly Migration[]) {
    const session = runtime.createSession();
    try {
      return request(session, { migrate: { state, steps } }).state;
    } finally {
      session.dispose();
    }
  }
  return Object.freeze({
    migrate,
    renamePath: (state: Snapshot, from: string, to: string) => migrate(state, [{ type: 'rename', from, to }]),
    ensureDefault: (state: Snapshot, path: string, value: Input) => migrate(state, [{ type: 'default', path, value }]),
  });
}
