import { expect } from 'vitest';

import {
  CommandType,
  ErrorCode,
  WtEngine,
  type EngineOptions,
  type PatchMetadataCommand,
  type WtField,
  type WtSchema,
} from '../src';

export const patch = { mode: 'patch' } as const;
export const replace = { mode: 'replace' } as const;
export const inputs = { includeComputed: false };
export const rows = (itemSchema: WtSchema): WtField => ({ collection: { itemSchema } });

export function setup(schema: WtSchema, options?: EngineOptions) {
  const engine = new WtEngine(options);
  engine.compile(schema, { positionBindings: true });
  return engine;
}

export const metadata = (
  path: string,
  payload: PatchMetadataCommand['payload'],
): PatchMetadataCommand => ({
  type: CommandType.PatchMetadata,
  path,
  payload,
});

export function rejected(
  reason: string,
  pointer?: string,
  code: ErrorCode = ErrorCode.InvalidCommand,
  path?: string,
) {
  return expect.objectContaining({
    code,
    details: expect.objectContaining({
      reason,
      ...(pointer === undefined ? {} : { pointer }),
      ...(path === undefined ? {} : { path }),
    }),
  });
}
