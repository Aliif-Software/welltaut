import {
  EngineHistory,
  type WtEngine,
  type HistorySnapshot,
  type MigrationPolicy,
} from '@welltaut/core';
import { useCallback, useSyncExternalStore } from 'react';

import { invokeStoreListener } from './engine-version';
import { useWtEngineContext } from './ui/wt-form';

export interface UseWtHistoryResult {
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly depth: { readonly undo: number; readonly redo: number };
  undo(): boolean;
  redo(): boolean;
  clear(): void;
  migrate(policy: MigrationPolicy): void;
}

const EMPTY_HISTORY_SNAPSHOT: HistorySnapshot = Object.freeze({
  version: 0,
  canUndo: false,
  canRedo: false,
  depth: Object.freeze({ undo: 0, redo: 0 }),
});

const sharedHistories = new WeakMap<WtEngine, EngineHistory>();

function getSharedHistory(engine: WtEngine): EngineHistory {
  let existing = sharedHistories.get(engine);
  if (!existing) {
    existing = new EngineHistory(engine);
    sharedHistories.set(engine, existing);
  }
  return existing;
}

/** React wrapper around a shared per-engine EngineHistory with no render-time ref writes. */
export function useWtHistory(engine?: WtEngine): UseWtHistoryResult {
  const engineContext = useWtEngineContext();
  const target = engine ?? engineContext?.engine;
  if (!target) {
    throw new Error('useWtHistory requires an engine or an enclosing <WtForm>.');
  }

  const history = getSharedHistory(target);

  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      history.subscribe(() => invokeStoreListener(target, onStoreChange)),
    [history, target],
  );
  const getSnapshot = useCallback(() => history.getSnapshot(), [history]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_HISTORY_SNAPSHOT);

  return {
    canUndo: snapshot.canUndo,
    canRedo: snapshot.canRedo,
    depth: snapshot.depth,
    undo: useCallback(() => history.undo(), [history]),
    redo: useCallback(() => history.redo(), [history]),
    clear: useCallback(() => history.clear(), [history]),
    migrate: useCallback((policy: MigrationPolicy) => history.migrate(policy), [history]),
  };
}
