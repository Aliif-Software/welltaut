import { ErrorCode } from '../constants';
import type { EngineLimits } from './engine-options';
import { WtProtocolError } from './errors';

export type CollectionLimits = Readonly<
  Pick<EngineLimits, 'maxCollectionRows' | 'maxTotalCollectionRows' | 'maxCollectionIndex'>
>;

/** Check the target counts, including any new row. Replacements do not consume two slots. */
export function assertRowCounts(
  limits: CollectionLimits,
  path: string,
  rows: number,
  total: number,
): void {
  if (rows > limits.maxCollectionRows)
    throw new WtProtocolError(
      ErrorCode.CollectionLimitExceeded,
      `Collection "${path}" exceeds maximum rows (${limits.maxCollectionRows})`,
    );
  if (total > limits.maxTotalCollectionRows)
    throw new WtProtocolError(
      ErrorCode.CollectionLimitExceeded,
      `Engine total collection rows exceed maximum (${limits.maxTotalCollectionRows})`,
    );
}

export function assertRowIndex(path: string, index: number, maximum: number): void {
  if (!Number.isSafeInteger(index) || index < 0 || index > maximum)
    throw new WtProtocolError(
      ErrorCode.CollectionLimitExceeded,
      `Collection "${path}" index ${index} exceeds allowed range [0, ${maximum}]`,
    );
}
