// DOM option values must distinguish arrays even when their display text is identical.
export function serializeOptionArray(root: readonly unknown[]): string {
  const ids = new Map<readonly unknown[], number>();
  const nodes: unknown[][] = [];
  const order: number[] = [];
  const active = new Set<readonly unknown[]>();
  let cyclic = false;
  function frame(array: readonly unknown[]) {
    const id = nodes.length;
    ids.set(array, id);
    active.add(array);
    const parts: unknown[] = [array.length];
    nodes.push(parts);
    return { array, id, parts, keys: Object.getOwnPropertyNames(array), index: 0 };
  }
  const stack = [frame(root)];
  while (stack.length) {
    const current = stack[stack.length - 1];
    if (!current) break;
    const key = current.keys[current.index++];
    if (key === undefined) {
      order.push(current.id);
      active.delete(current.array);
      stack.pop();
      continue;
    }
    // The length and present indices encode holes without scanning a sparse array.
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0 || index >= current.array.length || String(index) !== key) continue;
    current.parts.push(index);
    const value = current.array[index];
    if (Array.isArray(value)) {
      if (active.has(value)) cyclic = true;
      const id = ids.get(value);
      current.parts.push(id ?? nodes.length);
      if (id === undefined) stack.push(frame(value));
    } else if (typeof value === 'number') {
      current.parts.push(['number', Object.is(value, -0) ? '-0' : String(value)]);
    } else if (value === null || typeof value === 'string' || typeof value === 'boolean') {
      current.parts.push(value);
    } else {
      current.parts.push([typeof value]);
    }
  }

  // Cycles need absolute references to preserve which node each edge returns to.
  if (cyclic) return 'graph:' + JSON.stringify(nodes);

  // For acyclic values, intern children first so shared and copied subtrees match.
  const definitions = new Map<string, number>();
  const canonical: number[] = [];
  for (const id of order) {
    const parts = nodes[id];
    if (!parts) continue;
    // Entries alternate between an index and a value. Only references use bare numbers.
    for (let i = 2; i < parts.length; i += 2) {
      const child = parts[i];
      if (typeof child === 'number') parts[i] = canonical[child];
    }
    const signature = JSON.stringify(parts);
    const key = definitions.get(signature) ?? definitions.size;
    definitions.set(signature, key);
    canonical[id] = key;
  }
  return 'array:' + Array.from(definitions.keys()).join('\n');
}
