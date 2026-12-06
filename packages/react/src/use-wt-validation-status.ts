import type { ValidationStatus, WtValidation } from '@welltaut/core';
import { useCallback, useMemo, useSyncExternalStore } from 'react';

/** Observe evaluation and validation status for a form or an explicit set of paths. */
export function useWtValidationStatus(
  validation: WtValidation,
  paths?: readonly string[],
): ValidationStatus {
  const subscribe = useCallback(
    (listener: () => void) => validation.subscribeToValidationStatus(listener),
    [validation],
  );
  const getRevision = useCallback(() => validation.getValidationStatusRevision(), [validation]);
  const revision = useSyncExternalStore(subscribe, getRevision, getRevision);
  return useMemo(() => validation.getValidationStatus(paths), [validation, paths, revision]);
}
