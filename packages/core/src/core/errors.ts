import { ErrorCode } from '../constants';

export type EngineErrorCode = ErrorCode;

export const previewMutation = 'previewMutation';

export function assertNotPreview(inPreview: boolean | undefined): void {
  if (inPreview) {
    throw new WtProtocolError(ErrorCode.InvalidCommand, 'A preview is read-only.', {
      reason: previewMutation,
    });
  }
}

const PROTOCOL_ERROR_BRAND = Symbol.for('welltaut.error.protocol.v1');

/** Protocol error carrying a single, documented `ErrorCode` contract. */
export class WtProtocolError extends Error {
  readonly code: EngineErrorCode;
  readonly details?: Readonly<Record<string, unknown>> | undefined;

  constructor(code: EngineErrorCode, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = 'WtProtocolError';
    this.code = code;
    this.details = details;
    Object.defineProperty(this, PROTOCOL_ERROR_BRAND, { value: true });
  }

  static [Symbol.hasInstance](value: unknown): boolean {
    if (this !== WtProtocolError) {
      return Function.prototype[Symbol.hasInstance].call(this, value);
    }
    return (
      Function.prototype[Symbol.hasInstance].call(this, value) ||
      (typeof value === 'object' && value !== null && PROTOCOL_ERROR_BRAND in value)
    );
  }
}
