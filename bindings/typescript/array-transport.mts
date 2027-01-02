import type { Input } from './protocol.mjs';

type Atom = Exclude<Input, readonly unknown[]> | { $ref: number };
type Row = Atom[];
type PackedArray = { $wtArray: Row[] };

// Only internally built, getter-free, array-free command envelopes may bypass
// the single-read replacer below. Caller-supplied values always go through
// encodeJson's single-read validation and array packing path.
let trustedCommand: unknown;

export function isTrustedJson(value: unknown): boolean {
  return value !== undefined && value === trustedCommand;
}

export function withTrustedJson<T>(command: unknown, run: () => T): T {
  const previous = trustedCommand;
  trustedCommand = command;
  try {
    return run();
  } finally {
    trustedCommand = previous;
  }
}

// Ordinary JSON has no way to express shared children. Put each distinct
// array in a postorder table once, with indices pointing only backwards.
// This keeps the wire size proportional to the graph and bounds JSON depth.
function pack(value: unknown[], checked: WeakSet<object>): PackedArray | undefined {
  const rows: Row[] = [];
  const finished = new Map<unknown[], number>();
  const active = new Set([value]);
  const stack = [{ items: value, next: 0, row: [] as Row }];
  let compact = false;
  while (stack.length) {
    const frame = stack[stack.length - 1]!;
    if (frame.next === frame.items.length) {
      finished.set(frame.items, rows.length);
      active.delete(frame.items);
      rows.push(frame.row);
      stack.pop();
      if (stack.length) stack[stack.length - 1]!.row.push({ $ref: rows.length - 1 });
      continue;
    }
    if (!Object.hasOwn(frame.items, frame.next)) return;
    const child: unknown = frame.items[frame.next++];
    if (Array.isArray(child)) {
      const id = finished.get(child);
      if (id !== undefined) {
        compact = true;
        frame.row.push({ $ref: id });
      } else {
        if (active.has(child)) throw new TypeError('Cyclic array');
        // Domain documents allow up to 64 levels of ordinary JSON.
        if (stack.length >= 64) compact = true;
        active.add(child);
        stack.push({ items: child, next: 0, row: [] });
      }
    } else if (child === null || typeof child === 'number' || typeof child === 'boolean' || typeof child === 'string') {
      frame.row.push(child);
    } else return; // An array of records, such as a command list.
  }
  if (!compact) {
    for (const list of finished.keys()) checked.add(list);
    return;
  }
  checked.add(rows);
  for (const row of rows) checked.add(row);
  return { $wtArray: rows };
}

export function encodeJson(request: unknown): string {
  if (request !== undefined && request === trustedCommand) {
    trustedCommand = undefined;
    return JSON.stringify(request);
  }
  const checked = new WeakSet<object>();
  return JSON.stringify(request, (_key, v) => {
    if (typeof v === 'number' && !Number.isFinite(v)) throw new TypeError('Expected a finite input');
    if (v === undefined || typeof v === 'symbol' || typeof v === 'function')
      throw new TypeError('Expected a JSON value');
    if (Array.isArray(v) && !checked.has(v) && v.some(Array.isArray)) return pack(v, checked) ?? v;
    return v;
  });
}

function restore(rows: unknown[]): Input[] {
  const arrays: Input[][] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) throw new TypeError('Invalid array row');
    const items: Input[] = [];
    for (const atom of row) {
      if (atom === null || typeof atom !== 'object') items.push(atom);
      else {
        const id = atom.$ref;
        if (
          !Object.hasOwn(atom, '$ref') ||
          Object.keys(atom).length !== 1 ||
          !Number.isSafeInteger(id) ||
          id < 0 ||
          id >= arrays.length
        )
          throw new TypeError('Invalid array reference');
        items.push(arrays[id]!);
      }
    }
    arrays.push(items);
  }
  const result = arrays.at(-1);
  if (!result) throw new TypeError('Missing array root');
  return result;
}

export function decodeJson(text: string): unknown {
  if (!text.includes('"$wtArray"')) return JSON.parse(text);
  return JSON.parse(text, (_key, value) => {
    if (
      value &&
      typeof value === 'object' &&
      Object.hasOwn(value, '$wtArray') &&
      Array.isArray(value.$wtArray) &&
      Object.keys(value).length === 1 &&
      // The encoder packs only shared or deep arrays. At least one row
      // must reference a child. Plain field values contain no objects.
      value.$wtArray.some(
        (row: unknown) =>
          Array.isArray(row) && row.some((atom) => atom && typeof atom === 'object' && Object.hasOwn(atom, '$ref')),
      )
    ) {
      return restore(value.$wtArray);
    }
    return value;
  });
}
