import { ErrorCode } from '../constants';

export type EngineErrorCode = ErrorCode;

/** Protocol error carrying a single, documented `ErrorCode` contract. */
export class WtProtocolError extends Error {
  readonly code: EngineErrorCode;
  readonly details?: Readonly<Record<string, unknown>> | undefined;

  constructor(code: EngineErrorCode, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = 'WtProtocolError';
    this.code = code;
    this.details = details;
  }
}
