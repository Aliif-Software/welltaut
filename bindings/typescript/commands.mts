import { plainRecord } from './delivery.mts';
import type { Action } from './engine-options.mjs';
import { WtProtocolError } from './errors.mts';
import { cloneData } from './immutable.mts';
import type { Input, Mutation } from './protocol.mjs';
import { isInput } from './value-input.mts';

export function isWrite(command: Action): command is Extract<Action, { value: Input } | { type: 'SET_VALUE' }> {
  return plainRecord(command) && (!('type' in command) || command.type === 'SET_VALUE');
}

export function assertAction(command: Action) {
  if (!plainRecord(command as unknown)) throw new WtProtocolError('WT_INVALID_COMMAND');
  const invalid = () => {
    throw new WtProtocolError('WT_INVALID_COMMAND', command.path);
  };
  if (!('type' in command)) {
    if (!isInput(command.value)) invalid();
    return;
  }
  switch (command.type) {
    case 'SET_VALUE':
      if (!isInput(command.payload)) invalid();
      break;
    case 'PATCH_METADATA':
      if (!plainRecord(command.payload) || (command.payload.value !== undefined && !isInput(command.payload.value)))
        invalid();
      break;
    case 'APPEND_ITEM':
      if (
        command.payload !== undefined &&
        (!plainRecord(command.payload) || !Object.values(command.payload).every(isInput))
      )
        invalid();
      break;
  }
}

export function encodeAction(command: Action): Mutation {
  assertAction(command);
  if ('type' in command && command.type === 'MOVE_ITEM' && !Number.isSafeInteger(command.toPosition)) {
    throw new WtProtocolError('WT_INVALID_COMMAND', command.path, 'Invalid move position', {
      path: command.path,
      reason: 'position',
    });
  }
  // The JSON encoder invokes an array's toJSON before its replacer.
  // Copy only indexed values so annotations cannot replace a submitted value.
  if (!('type' in command)) {
    return Array.isArray(command.value) ? { ...command, value: cloneData(command.value) } : command;
  }
  if (command.type === 'SET_VALUE' && Array.isArray(command.payload)) {
    return { ...command, payload: cloneData(command.payload) };
  }
  if (command.type === 'APPEND_ITEM' && command.payload && Object.values(command.payload).some(Array.isArray)) {
    return { ...command, payload: cloneData(command.payload) };
  }
  if (command.type !== 'PATCH_METADATA') return command;
  if (Array.isArray(command.payload.value)) {
    command = { ...command, payload: { ...command.payload, value: cloneData(command.payload.value) } };
  }
  const entries = Object.entries(command.payload);
  const unset = [...(command.unset ?? []), ...entries.filter(([, value]) => value === undefined).map(([name]) => name)];
  if (!unset.length) return command;
  return { ...command, unset, payload: Object.fromEntries(entries.filter(([, value]) => value !== undefined)) };
}
