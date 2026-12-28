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
