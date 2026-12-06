import { CommandOrigin, CommandType, type EngineValue } from '@welltaut/core';
import type { ReactNode } from 'react';

import { publishIfUnpublishedChange, type WtCollectionRow } from '../engine-version';
import { useWtCollection } from '../use-wt-collection';
import type { WtEngineSource } from '../use-wt-field';
import { useWtEngineContext } from './wt-form';

export interface WtCollectionRenderProps {
  /** Transactional collection rows with stable keys and concrete engine indices. */
  rows: readonly WtCollectionRow[];
  /** Concrete item indices present in the collection (sorted ascending). */
  indices: number[];
  /** Build canonical item field path from a stable row key, or '' if the row was deleted. */
  resolveFieldPath: (rowKey: string, fieldKey: string) => string;
  /** Build canonical item field path, e.g. `items[0].quantity`. */
  itemPath: (index: number, fieldKey: string) => string;
  /** Append a new row to the collection with optional initial overrides. */
  append: (overrides?: Record<string, EngineValue>) => void;
  /** Remove the row at `index`. */
  remove: (index: number) => void;
  /** Remove the row identified by its stable `rowKey`. */
  removeByKey: (rowKey: string) => void;
  /** Remove all rows in the collection in one atomic transaction. */
  clear: () => void;
}

export interface WtCollectionProps {
  /** Engine instance; optional when rendered inside `<WtForm>`. */
  engine?: WtEngineSource;
  /** Collection root path, e.g. `"items"`. */
  path: string;
  children: (api: WtCollectionRenderProps) => ReactNode;
}

/**
 * Headless collection orchestrator for `@welltaut/react`. Exposes core transactional rows,
 * sparse-index-safe path resolution, and atomic `append` / `remove` / `removeByKey` / `clear`
 * helpers without imposing table markup.
 */
export function WtCollection({ engine: engineProp, path, children }: WtCollectionProps) {
  const engineCtx = useWtEngineContext();
  const rawEngine = engineProp
    ? 'engine' in engineProp
      ? engineProp.engine
      : engineProp
    : engineCtx?.engine;
  if (!rawEngine) {
    throw new Error(
      `WtCollection at "${path}" requires either an engine prop or an enclosing <WtForm>.`,
    );
  }

  const validation = engineProp
    ? 'engine' in engineProp
      ? 'validation' in engineProp
        ? engineProp.validation
        : engineProp
      : undefined
    : engineCtx?.validation;
  const { rows, resolveFieldPath, append, removeAt, removeByKey } = useWtCollection(
    rawEngine,
    path,
  );
  const indices = rows.map((row) => row.index);
  const itemPath = (index: number, fieldKey: string) => `${path}[${index}].${fieldKey}`;
  const clear = () => {
    const liveRows = rawEngine.isCompiled() ? rawEngine.getCollectionRows(path) : [];
    const descending = liveRows.map((row) => row.index).sort((a, b) => b - a);
    if (descending.length === 0) return;
    const changeSet = rawEngine.batch((dispatch) => {
      for (const idx of descending) {
        dispatch({
          type: CommandType.RemoveItem,
          path,
          index: idx,
          origin: CommandOrigin.User,
        });
      }
    });
    publishIfUnpublishedChange(rawEngine, changeSet, validation);
  };

  return (
    <>
      {children({
        rows,
        indices,
        resolveFieldPath,
        itemPath,
        append,
        remove: removeAt,
        removeByKey,
        clear,
      })}
    </>
  );
}
