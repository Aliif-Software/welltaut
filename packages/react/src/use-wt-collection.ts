import type { WtEngine, EngineValue } from '@welltaut/core';
import { useCallback, useSyncExternalStore } from 'react';

import {
  getCachedCollectionRows,
  publishIfUnpublishedChange,
  subscribeEngineStructure,
  type WtCollectionRow,
} from './engine-version';
import type { WtEngineSource } from './use-wt-field';

export type { WtCollectionRow };

function unwrapEngine(source: WtEngineSource): WtEngine {
  return 'engine' in source ? source.engine : source;
}

export interface UseWtCollectionResult {
  readonly rows: readonly WtCollectionRow[];
  readonly count: number;
  resolveFieldPath(rowKey: string, fieldName: string): string;
  append(initial?: Record<string, EngineValue>): void;
  removeAt(index: number): void;
  removeByKey(rowKey: string): void;
}

/**
 * React parity hook for Angular's collection row-key API, backed by core transactional keys.
 * Snapshot arrays are cached per collection path so unrelated edits trigger zero extra renders.
 */
export function useWtCollection(
  engineSource: WtEngineSource,
  collectionPath: string,
): UseWtCollectionResult {
  const engine = unwrapEngine(engineSource);
  const subscribe = useCallback(
    (onStoreChange: () => void) => subscribeEngineStructure(engine, onStoreChange),
    [engine],
  );
  const getRows = useCallback(
    (): readonly WtCollectionRow[] => getCachedCollectionRows(engine, collectionPath),
    [engine, collectionPath],
  );
  const rows = useSyncExternalStore(subscribe, getRows, getRows);

  return {
    rows,
    count: rows.length,
    resolveFieldPath: useCallback(
      (rowKey: string, fieldName: string) =>
        engine.resolveCollectionPath(collectionPath, rowKey, fieldName),
      [engine, collectionPath],
    ),
    append: useCallback(
      (initial: Record<string, EngineValue> = {}) => {
        const changeSet = engine.appendItem(collectionPath, initial);
        publishIfUnpublishedChange(engine, changeSet);
      },
      [engine, collectionPath],
    ),
    removeAt: useCallback(
      (index: number) => {
        const changeSet = engine.removeItem(collectionPath, index);
        publishIfUnpublishedChange(engine, changeSet);
      },
      [engine, collectionPath],
    ),
    removeByKey: useCallback(
      (rowKey: string) => {
        const changeSet = engine.removeItemByKey(collectionPath, rowKey);
        publishIfUnpublishedChange(engine, changeSet);
      },
      [engine, collectionPath],
    ),
  };
}
