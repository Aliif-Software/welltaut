/** Freeze isolated JSON data at the publication boundary, including nested array values. */
export function immutable<T>(value: T): T {
  const stack: unknown[] = [value];
  while (stack.length) {
    const item = stack.pop();
    if (!item || typeof item !== 'object' || Object.isFrozen(item)) continue;
    Object.freeze(item);
    for (const child of Object.values(item)) {
      if (child && typeof child === 'object') stack.push(child);
    }
  }
  return value;
}

// Host callbacks receive isolated data. Keep sharing within one snapshot
// without using the stack-limited structured clone algorithm for arrays.
export function cloneData<T>(value: T): T {
  const seen = new Map<object, object>();
  const pending: [object, object][] = [];
  function copy(item: unknown): unknown {
    if (typeof item === 'symbol' || typeof item === 'function') return structuredClone(item);
    if (!item || typeof item !== 'object') return item;
    const existing = seen.get(item);
    if (existing) return existing;
    const array = Array.isArray(item);
    if (!array && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null)
      return structuredClone(item);
    const clone = array ? [] : {};
    seen.set(item, clone);
    pending.push([item, clone]);
    return clone;
  }
  const result = copy(value);
  while (pending.length) {
    const [source, target] = pending.pop()!;
    // Arrays carry indexed data only. Ignore host annotations such as toJSON
    // and retain any non-enumerable entries.
    if (Array.isArray(source)) {
      // Preserve holes until validation, including a missing final element.
      Reflect.set(target, 'length', source.length);
      for (let i = 0; i < source.length; i++) if (Object.hasOwn(source, i)) Reflect.set(target, i, copy(source[i]));
      continue;
    }
    for (const key of Object.keys(source)) {
      const child = copy(Reflect.get(source, key));
      if (key === '__proto__')
        Object.defineProperty(target, key, { value: child, enumerable: true, configurable: true, writable: true });
      else Reflect.set(target, key, child);
    }
  }
  return result as T;
}

/** Compare two snapshots. Sharing need not match, so remember pairs, never just one side. */
export function sameData(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  const seen = new Map<object, Set<object>>();
  const pending: [unknown, unknown][] = [[left, right]];
  while (pending.length) {
    const [a, b] = pending.pop()!;
    if (a === b) continue;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a) && a.length !== (b as unknown[]).length) return false;
    const partners = seen.get(a);
    if (partners?.has(b)) continue;
    if (partners) partners.add(b);
    else seen.set(a, new Set([b]));
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    for (const key of keys) {
      if (!Object.hasOwn(b, key)) return false;
      pending.push([Reflect.get(a, key), Reflect.get(b, key)]);
    }
  }
  return true;
}
