import { plainRecord } from './delivery.mts';
import type { Action } from './engine-options.mjs';
import { WtProtocolError } from './errors.mts';
import { cloneData } from './immutable.mts';
import type { Input, Mutation } from './protocol.mjs';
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
// Snapshot and validate inputs in a single pass so caller getters are never
// read twice after passing validation.
function captureInput(value: unknown, path: string): Input {
  if (!Array.isArray(value)) {
    if (!isInput(value)) invalid(path);
    return value;
  }
  const copied = new Map<unknown[], unknown[]>();
  const stack: Array<{ readonly source: unknown[]; readonly target: unknown[]; next: number }> = [];
  const active = new Set<unknown[]>();
  const root: unknown[] = [];
  copied.set(value, root);
  active.add(value);
  stack.push({ source: value, target: root, next: 0 });
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    if (frame.next === frame.source.length) {
      stack.pop();
      active.delete(frame.source);
      continue;
    }
    const index = frame.next;
    frame.next += 1;
    if (!Object.hasOwn(frame.source, index)) invalid(path);
    const child: unknown = frame.source[index];
    if (!Array.isArray(child)) {
      if (!isInput(child)) invalid(path);
      frame.target.push(child);
      continue;
    }
    if (active.has(child)) invalid(path);
    const existing = copied.get(child);
    if (existing) {
      frame.target.push(existing);
      continue;
    }
    const target: unknown[] = [];
    copied.set(child, target);
    active.add(child);
    frame.target.push(target);
    stack.push({ source: child, target, next: 0 });
  }
  return root as Input;
}

export function captureAction(command: Write): Write;
export function captureAction(command: Action): Action;
export function captureAction(command: Action): Action {
  if (!plainRecord(command as unknown)) invalid();
  const { type, path, origin } = command;
  if (typeof path !== 'string' || !path.trim()) invalid();
  if (origin !== undefined && origin !== 'USER' && origin !== 'SYSTEM' && origin !== 'AI') invalid(path);
  if (type === 'SET_VALUE') {
    const payload = captureInput(command.payload, path);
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
      if (!plainRecord(payload)) invalid(path);
      const cloned = cloneData(payload);
      if (cloned.value !== undefined) cloned.value = captureInput(cloned.value, path);
      return { ...base, type, payload: cloned };
    }
    case 'APPEND_ITEM': {
      const { payload } = command;
      if (payload === undefined) return { ...base, type };
      if (!plainRecord(payload)) invalid(path);
      const cloned: Record<string, Input> = Object.create(null);
      for (const key of Object.keys(payload)) {
        const entry = captureInput(payload[key], path);
        if (key === '__proto__') {
          Object.defineProperty(cloned, key, { value: entry, enumerable: true, configurable: true, writable: true });
        } else {
          cloned[key] = entry;
        }
      }
      return { ...base, type, payload: cloned };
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
