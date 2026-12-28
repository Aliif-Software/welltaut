import type { Input } from './protocol.mjs';

// Traversing each array once matters for shared subtrees. An entry still
// on the active stack is a back edge, while a completed child is reusable.
export function isInput(value: unknown): value is Input {
  if (!Array.isArray(value)) return isScalar(value);
  const stack = [{ items: value, next: 0 }];
  const active = new Set([value]);
  const done = new Set<unknown[]>();
  while (stack.length) {
    const frame = stack[stack.length - 1]!;
    if (frame.next === frame.items.length) {
      stack.pop();
      active.delete(frame.items);
      done.add(frame.items);
      continue;
    }
    if (!Object.hasOwn(frame.items, frame.next)) return false;
    const child: unknown = frame.items[frame.next++];
    if (!Array.isArray(child)) {
      if (!isScalar(child)) return false;
    } else if (active.has(child)) return false;
    else if (!done.has(child)) {
      active.add(child);
      stack.push({ items: child, next: 0 });
    }
  }
  return true;
}

function isScalar(value: unknown) {
  return value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value);
}
