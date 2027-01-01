import type { Session, ValidationQuery } from './calculate.mjs';
import { WtProtocolError } from './errors.mts';

function invalid(offset: number): never {
  throw new WtProtocolError('WT_INVALID_COMMAND', '', 'Invalid validation scope.', {
    reason: 'scope',
    operation: 'getValidationStatus',
    offset,
  });
}

function data(record: object, key: PropertyKey, offset: number): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) invalid(offset);
  return descriptor.value;
}

function record(value: unknown): value is object {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function list(value: unknown, read: (entry: unknown, index: number) => void) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) invalid(0);
  for (let i = 0; i < value.length; i++) read(data(value, i, i), i);
  if (Reflect.ownKeys(value).length !== value.length + 1) invalid(0);
}

/** Reject accessors, sparse lists and unknown properties before serializing a selector. */
export function checkQuery(query: ValidationQuery | undefined) {
  if (query === undefined) return;
  if (Array.isArray(query)) {
    list(query, (item, index) => {
      if (typeof item !== 'string') invalid(index);
    });
    return;
  }
  if (!record(query)) invalid(0);
  const size = Reflect.ownKeys(query).length;
  if (!size) return;
  if (size !== 1) invalid(0);
  list(data(query, 'scopes', 0), (scope, index) => {
    if (!record(scope)) invalid(index);
    const kind = data(scope, 'kind', index);
    const path = data(scope, 'path', index);
    if (typeof kind !== 'string' || typeof path !== 'string') invalid(index);
    if (Reflect.ownKeys(scope).length !== (kind === 'row' ? 3 : 2)) invalid(index);
    if (kind === 'row' && typeof data(scope, 'rowKey', index) !== 'string') invalid(index);
  });
}

export function selectedFields(session: Session, query: ValidationQuery) {
  if (!query) return undefined;
  if (Array.isArray(query)) return new Set<string>(query);
  const result = session.execute({ validationPaths: query });
  if (!result.ok) {
    if (result.code === 'WT_INVALID_COMMAND') invalid(Number(result.path) || 0);
    throw new WtProtocolError(result.code, result.path);
  }
  return new Set(result.paths);
}
