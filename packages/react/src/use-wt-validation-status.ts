import type { ValidationStatus, WtValidation } from '@welltaut/core';
import { useCallback, useMemo, useSyncExternalStore } from 'react';

import { useWtEngineContext } from './ui/wt-form';
import type { UseWtEngineResult } from './use-wt-engine';

/** Observe evaluation and validation status for a form or an explicit set of paths. */
export function useWtValidationStatus(
  source?: WtValidation | UseWtEngineResult,
  paths?: readonly string[],
): ValidationStatus {
  const context = useWtEngineContext();
  const validation =
    source && 'validation' in source ? source.validation : (source ?? context?.validation);
  if (!validation) {
    throw new Error('useWtValidationStatus requires a validation source or an enclosing WtForm');
  }
  const subscribe = useCallback(
    (listener: () => void) => validation.subscribeToValidationStatus(listener),
    [validation],
  );
  const getRevision = useCallback(() => validation.getValidationStatusRevision(), [validation]);
  const revision = useSyncExternalStore(subscribe, getRevision, getRevision);
  const scopeKey = paths === undefined ? null : JSON.stringify(paths);
  return useMemo(() => validation.getValidationStatus(paths), [validation, scopeKey, revision]);
}
