import {
  CommandOrigin,
  CommandType,
  type WtEngine,
  type WtValidation,
  type EngineValue,
  type FieldSlice,
} from '@welltaut/core';
import { useCallback, useSyncExternalStore } from 'react';

import {
  getEngineFieldSlice,
  publishIfUnpublishedChange,
  subscribeEngineField,
} from './engine-version';
import type { UseWtEngineResult } from './use-wt-engine';

export type WtEngineSource = UseWtEngineResult | WtValidation | WtEngine;

function resolveEngineAndValidation(
  source: WtEngineSource,
  explicitValidation?: WtValidation,
): { readonly engine: WtEngine; readonly validation: WtValidation | undefined } {
  if ('engine' in source) {
    if ('validation' in source) {
      return { engine: source.engine, validation: explicitValidation ?? source.validation };
    }
    return { engine: source.engine, validation: explicitValidation ?? source };
  }
  return { engine: source, validation: explicitValidation };
}

export interface UseWtFieldResult {
  value: EngineValue | undefined;
  setValue: (value: EngineValue) => void;
  visible: boolean;
  validation: FieldSlice['validation'];
  error: string | undefined;
  draft?: FieldSlice['draft'];
  evaluationError?: FieldSlice['evaluationError'];
  getExplanation: () => ReturnType<UseWtEngineResult['explain']> | null;
  readonly explanation: ReturnType<UseWtEngineResult['explain']> | null;
}

/**
 * Field-level hook bound to a useWtEngine() result, a WtValidation instance, or a raw WtEngine. The
 * external-store snapshot is cached per field (value + visibility + validation), so unrelated field
 * edits produce zero extra renders in memoized consumers.
 */
export function useWtField(
  engineSource: WtEngineSource,
  path: string,
  explicitValidation?: WtValidation,
): UseWtFieldResult {
  const { engine, validation } = resolveEngineAndValidation(engineSource, explicitValidation);
  const subscribe = useCallback(
    (onStoreChange: () => void) => subscribeEngineField(engine, path, onStoreChange, validation),
    [engine, path, validation],
  );
  const getSnapshot = useCallback(
    (): FieldSlice => getEngineFieldSlice(engine, path, validation),
    [engine, path, validation],
  );
  const slice = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const setValue = useCallback(
    (value: EngineValue) => {
      const changeSet = engine.dispatch({
        type: CommandType.SetValue,
        path,
        payload: value,
        origin: CommandOrigin.User,
      });
      publishIfUnpublishedChange(engine, changeSet, validation);
    },
    [engine, path, validation],
  );
  const getExplanation = useCallback(
    () => (engine.isCompiled() ? engine.explain(path) : null),
    [engine, path],
  );

  return {
    value: slice.value,
    setValue,
    visible: slice.visible,
    validation: slice.validation,
    error: slice.error,
    ...(slice.draft ? { draft: slice.draft } : {}),
    ...(slice.evaluationError ? { evaluationError: slice.evaluationError } : {}),
    getExplanation,
    get explanation() {
      return getExplanation();
    },
  };
}
