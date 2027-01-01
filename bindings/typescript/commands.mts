import { plainRecord } from './delivery.mts';
import type { Action } from './engine-options.mjs';
import { WtProtocolError } from './errors.mts';
import { cloneData } from './immutable.mts';
import type { Mutation } from './protocol.mjs';
import { isInput } from './value-input.mts';

type Write = Extract<Action, { type: 'SET_VALUE' }>;

export function isWrite(command: Action): command is Write {
  return plainRecord(command) && command.type === 'SET_VALUE';
}

function invalid(path = ''): never {
  throw new WtProtocolError('WT_INVALID_COMMAND', path);
}

// Read the public command fields explicitly. They can be non-enumerable.
// Optional undefined properties mean "absent" except in a metadata patch.
// Never hand an application object's serialization hooks to the transport.
export function captureAction(command: Write): Write;
export function captureAction(command: Action): Action;
export function captureAction(command: Action): Action {
  if (!plainRecord(command as unknown)) invalid();
  const { type, path, origin } = command;
  if (typeof path !== 'string' || !path.trim()) invalid();
  if (origin !== undefined && origin !== 'USER' && origin !== 'SYSTEM' && origin !== 'AI') invalid(path);
  if (type === 'SET_VALUE') {
    const input = command.payload;
    if (!isInput(input)) invalid(path);
    const payload = Array.isArray(input) ? cloneData(input) : input;
    return origin === undefined ? { path, type, payload } : { path, origin, type, payload };
  }
  const base = origin === undefined ? { path } : { path, origin };
  switch (type) {
    case 'DELETE':
      return { ...base, type };
    case 'RESET': {
      const { payload } = command;
      if (payload === undefined) return { ...base, type };
      if (!plainRecord(payload)) invalid(path);
      const { scope, mode } = payload;
      if (scope !== undefined && scope !== 'PATH' && scope !== 'SUBTREE') invalid(path);
      if (mode !== undefined && mode !== 'TO_SCHEMA_DEFAULT' && mode !== 'DELETE') invalid(path);
      return { ...base, type, payload: { ...(scope && { scope }), ...(mode && { mode }) } };
    }
    case 'PATCH_METADATA': {
      const { payload } = command;
      if (!plainRecord(payload) || (payload.value !== undefined && !isInput(payload.value))) invalid(path);
      return { ...base, type, payload: cloneData(payload) };
    }
    case 'APPEND_ITEM': {
      const { payload } = command;
      if (payload === undefined) return { ...base, type };
      if (!plainRecord(payload) || !Object.values(payload).every(isInput)) invalid(path);
      return { ...base, type, payload: cloneData(payload) };
    }
    case 'REMOVE_ITEM': {
      const { index } = command;
      if (!Number.isInteger(index) || index < 0) invalid(path);
      return { ...base, type, index };
    }
    case 'MOVE_ITEM': {
      const { rowKey, toPosition } = command;
      if (typeof rowKey !== 'string' || !Number.isSafeInteger(toPosition)) {
        const reason = typeof rowKey !== 'string' ? 'rowKey' : 'position';
        throw new WtProtocolError('WT_INVALID_COMMAND', path, 'Invalid move', { path, reason });
      }
      return { ...base, type, rowKey, toPosition };
    }
    default:
      invalid(path);
  }
}

// The ABI has an explicit removal list because JSON cannot carry undefined.
export function encodeAction(command: Action): Mutation {
  if (command.type !== 'PATCH_METADATA') return command;
  const entries = Object.entries(command.payload);
  const unset = entries.filter(([, value]) => value === undefined).map(([name]) => name);
  if (!unset.length) return command;
  return { ...command, unset, payload: Object.fromEntries(entries.filter(([, value]) => value !== undefined)) };
}
