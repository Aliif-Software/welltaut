import type { Snapshot } from './calculate.mjs';
import { plainRecord } from './delivery.mts';
import { WtProtocolError } from './errors.mts';

// The transport cannot represent getters, sparse arrays, cycles or NaN.
// Inspect own descriptors before serialization can invoke any user code.
// Blood validates the document's paths, order, values and presence.
export function snapshotData(snapshot: Snapshot): Snapshot {
  const active = new Set<object>();
  const version =
    snapshot && typeof snapshot === 'object' && Object.getOwnPropertyDescriptor(snapshot, 'version')?.value;
  let count = 0;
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
