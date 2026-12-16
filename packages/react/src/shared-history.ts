import { EngineHistory, type WtEngine } from '@welltaut/core';
import { rebindOwnedHistory } from '@welltaut/core/adapter';

const sharedHistories = new WeakMap<WtEngine, EngineHistory>();

export function getSharedHistory(engine: WtEngine): EngineHistory {
  let history = sharedHistories.get(engine);
  if (!history) {
    history = new EngineHistory(engine);
    sharedHistories.set(engine, history);
  }
  return history;
}

export function rebindSharedHistory(
  previous: WtEngine,
  next: WtEngine,
  mode: 'restore' | 'replace',
): void {
  const history = sharedHistories.get(previous);
  if (!history) return;
  sharedHistories.delete(previous);
  sharedHistories.set(next, history);
  rebindOwnedHistory(history, next, mode);
}
