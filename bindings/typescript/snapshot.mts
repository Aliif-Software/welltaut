import type { Snapshot } from './calculate.mjs';
import { plainRecord } from './delivery.mts';
import { WtProtocolError } from './errors.mts';
import { isInput } from './value-input.mts';

// The transport cannot represent getters, sparse arrays, cycles or NaN.
// Inspect own descriptors before serialization can invoke any user code.
// Blood validates the document's paths, order, values and presence.
export function snapshotData(snapshot: Snapshot): Snapshot {
  const active = new Set<object>();
  const version =
    snapshot && typeof snapshot === 'object' && Object.getOwnPropertyDescriptor(snapshot, 'version')?.value;
  let count = 0;
  const arrays = new Map<unknown[], unknown[]>();
  function copyArray(root: unknown[], invalid: () => never) {
    const pending: unknown[][] = [];
    function reserve(array: unknown[]): unknown[] {
      const previous = arrays.get(array);
      if (previous) return previous;
      count += array.length;
      if (
        count > 1_048_576 ||
        Object.getPrototypeOf(array) !== Array.prototype ||
        Reflect.ownKeys(array).length !== array.length + 1
      )
        invalid();
      const result: unknown[] = [];
      arrays.set(array, result);
      pending.push(array);
      return result;
    }
    const result = reserve(root);
    while (pending.length) {
      const source = pending.pop()!;
      const target = arrays.get(source)!;
      for (let i = 0; i < source.length; i++) {
        const property = Object.getOwnPropertyDescriptor(source, i);
        if (!property?.enumerable || !('value' in property)) invalid();
        const child: unknown = property.value;
        if (child !== null && typeof child === 'object' && !Array.isArray(child)) invalid();
        target.push(Array.isArray(child) ? reserve(child) : child);
      }
    }
    if (!isInput(result)) invalid();
    return result;
  }
  function copy(value: unknown, section: string, key: string, depth: number): unknown {
    const reason = section === 'presentContainers' ? 'statePresence' : 'stateOrder';
    function invalid(): never {
      throw new WtProtocolError('WT_INVALID_COMMAND', key, 'Invalid snapshot data', { reason, path: key });
    }
    if (++count > 1_048_576 || depth > 128) invalid();
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'number') {
      if (Number.isFinite(value)) return value;
      if (version === 1 && section === 'rowKeys' && key === 'index')
        throw new WtProtocolError('WT_COLLECTION_LIMIT_EXCEEDED', key);
      invalid();
    }
    if (typeof value !== 'object' || active.has(value)) invalid();
    if (section === 'values' && depth === 2) {
      if (!Array.isArray(value)) invalid();
      return copyArray(value, invalid);
    }
    active.add(value);
    try {
      const list = Array.isArray(value);
      if (list ? Object.getPrototypeOf(value) !== Array.prototype : !plainRecord(value)) invalid();
      const entries = Reflect.ownKeys(value);
      if (list) {
        if (entries.length !== value.length + 1) invalid();
        const result: unknown[] = [];
        for (let i = 0; i < value.length; i++) {
          const descriptor = Object.getOwnPropertyDescriptor(value, i);
          if (!descriptor?.enumerable || !('value' in descriptor)) invalid();
          result.push(copy(descriptor.value, section, key, depth + 1));
        }
        return result;
      }
      const result: Record<string, unknown> = Object.create(null);
      for (const name of entries) {
        if (typeof name !== 'string') invalid();
        const descriptor = Object.getOwnPropertyDescriptor(value, name);
        if (!descriptor?.enumerable || !('value' in descriptor)) invalid();
        if (
          descriptor.value === undefined &&
          ((depth === 0 && (name === 'schemaVersion' || name === 'rowKeys')) || (section === 'errors' && depth === 2))
        )
          continue;
        result[name] = copy(descriptor.value, section || name, name, depth + 1);
      }
      return result;
    } finally {
      active.delete(value);
    }
  }
  if (!plainRecord(snapshot)) throw new WtProtocolError('WT_INVALID_COMMAND');
  return copy(snapshot, '', '', 0) as Snapshot;
}
