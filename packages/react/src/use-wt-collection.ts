import type { WtEngine, EngineValue } from '@welltaut/core';
import { useCallback, useSyncExternalStore } from 'react';

import {
  getCachedCollectionRows,
  subscribeCollection,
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
  order: 'numeric' | 'presentation' = 'numeric',
): UseWtCollectionResult {
  const engine = unwrapEngine(engineSource);
  const subscribe = useCallback(
    (onStoreChange: () => void) => subscribeCollection(engine, collectionPath, onStoreChange),
    [engine, collectionPath],
  );
  const getRows = useCallback(
    (): readonly WtCollectionRow[] => getCachedCollectionRows(engine, collectionPath, order),
    [engine, collectionPath, order],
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
        engine.appendItem(collectionPath, initial);
      },
      [engine, collectionPath],
    ),
    removeAt: useCallback(
      (index: number) => {
        engine.removeItem(collectionPath, index);
      },
      [engine, collectionPath],
    ),
    removeByKey: useCallback(
      (rowKey: string) => {
        engine.removeItemByKey(collectionPath, rowKey);
      },
      [engine, collectionPath],
    ),
  };
}
