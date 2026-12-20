import { expect } from 'vitest';

import { WtProtocolError, ErrorCode } from '../src';
export function expectProtocolError(fn: () => unknown, code: ErrorCode, messageMatch?: RegExp): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(WtProtocolError);
  const protocolError = caught as WtProtocolError;
  expect(protocolError.code).toBe(code);
  if (messageMatch) {
    expect(protocolError.message).toMatch(messageMatch);
  }
}
