import { JSON_FILE_MAX_BYTES, JSON_FILE_MAX_NODES, SHARE_MAX_DECOMPRESSED_BYTES } from './constants';

export class ShareTransformError extends Error {
  constructor(
    readonly reason: 'invalid' | 'oversized' | 'encode_error',
    message: string,
  ) {
    super(message);
  }
}

const TABLE_TAG = '$t';
const ESCAPE_TAG = '$e';
const SHARE_MAX_DEPTH = 64;
const SHARE_MAX_NODES = 32_768;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return;
  }
  target[key] = value;
}

function getUniformTableColumns(value: readonly unknown[]): string[] | null {
  if (value.length < 2) return null;
  const first = value[0];
  if (!isPlainObject(first)) return null;
  const cols = Object.keys(first).sort();
  if (cols.length === 0) return null;
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    if (!isPlainObject(entry)) return null;
    const keys = Object.keys(entry);
    if (keys.length !== cols.length) return null;
    for (const col of cols) {
      if (!Object.hasOwn(entry, col) || entry[col] === undefined) return null;
    }
  }
  return cols;
}

// Count each occurrence in the expanded JSON, but inspect a shared subtree only once.
// The final UTF-8 check also counts quoting, escapes, and multibyte characters.
export function assertBoundedTree(
  root: unknown,
  maxText = SHARE_MAX_DECOMPRESSED_BYTES,
  maxNodes = SHARE_MAX_NODES,
): void {
  type Size = { nodes: number; text: number; height: number };
  const measured = new Map<object, Size>();
  const active = new Set<object>();
  const stack: { source: object; keys: string[]; index: number; size: Size }[] = [];
  function enter(value: unknown): Size | undefined {
    if (stack.length > SHARE_MAX_DEPTH)
      throw new ShareTransformError('oversized', 'Shared payload exceeds nesting limit.');
    if (!Array.isArray(value) && !isPlainObject(value)) {
      return { nodes: 1, text: typeof value === 'string' ? value.length : 0, height: 0 };
    }
    const known = measured.get(value);
    if (known) return known;
    if (active.has(value)) throw new ShareTransformError('encode_error', 'Cannot share cyclic data.');
    if (Array.isArray(value) && value.length >= maxNodes) {
      throw new ShareTransformError('oversized', 'Shared payload exceeds node limit.');
    }
    const keys = Object.keys(value);
    if (Array.isArray(value) && (keys.length !== value.length || keys.some((key, i) => key !== String(i)))) {
      throw new ShareTransformError('encode_error', 'Sparse arrays are not supported.');
    }
    active.add(value);
    stack.push({ source: value, keys, index: 0, size: { nodes: 1, text: 0, height: 0 } });
    return undefined;
  }
  function checkSize(size: Size): void {
    if (size.nodes > maxNodes) throw new ShareTransformError('oversized', 'Shared payload exceeds node limit.');
    if (size.text > maxText)
      throw new ShareTransformError('oversized', 'Shared payload exceeds serialized size limit.');
    if (size.height > SHARE_MAX_DEPTH)
      throw new ShareTransformError('oversized', 'Shared payload exceeds nesting limit.');
  }
  const scalar = enter(root);
  if (scalar) return checkSize(scalar);
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    const { source, keys, size } = frame;
    const key = keys[frame.index++];
    let child: Size | undefined;
    if (key === undefined) {
      measured.set(source, size);
      active.delete(source);
      stack.pop();
      child = size;
    } else {
      if (!Array.isArray(source)) size.text += key.length;
      child = enter(Reflect.get(source, key));
    }
    const parent = stack[stack.length - 1];
    if (!child) continue;
    if (!parent) return checkSize(child);
    parent.size.nodes += child.nodes;
    parent.size.text += child.text;
    parent.size.height = Math.max(parent.size.height, child.height + 1);
    checkSize(parent.size);
  }
}

export function assertFileTree(payload: unknown): void {
  assertBoundedTree(payload, JSON_FILE_MAX_BYTES, JSON_FILE_MAX_NODES);
}

export function exceedsFileLimit(text: string): boolean {
  return text.length > JSON_FILE_MAX_BYTES || new TextEncoder().encode(text).byteLength > JSON_FILE_MAX_BYTES;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (!isPlainObject(entry)) return entry;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(entry).sort()) setOwnProperty(sorted, key, entry[key]);
    return sorted;
  });
}

export function compactTables(root: unknown): unknown {
  if (!Array.isArray(root) && !isPlainObject(root)) return root;
  const active = new Set<object>();
  const memo = new Map<object, unknown>();
  const weights = new Map<object, number>();
  const heights = new Map<object, number>();
  const stack: Array<{ readonly source: object; readonly depth: number; entered: boolean }> = [
    { source: root, depth: 0, entered: false },
  ];
  const visitChild = (child: unknown, depth: number): void => {
    if (!Array.isArray(child) && !isPlainObject(child)) return;
    if (active.has(child)) throw new ShareTransformError('encode_error', 'Cannot share cyclic data.');
    const nextDepth = depth + 1;
    if (memo.has(child)) {
      if (nextDepth + (heights.get(child) ?? 0) > SHARE_MAX_DEPTH) {
        throw new ShareTransformError('oversized', `Payload exceeds maximum nesting depth (${SHARE_MAX_DEPTH}).`);
      }
      return;
    }
    stack.push({ source: child, depth: nextDepth, entered: false });
  };
  const addWeight = (current: number, delta: number): number => {
    const next = current + delta;
    if (next > SHARE_MAX_DECOMPRESSED_BYTES) {
      throw new ShareTransformError('oversized', 'Payload exceeds serialized size limit.');
    }
    return next;
  };
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    const { source, depth } = frame;
    if (!frame.entered) {
      if (memo.has(source)) {
        stack.pop();
        continue;
      }
      if (active.has(source)) throw new ShareTransformError('encode_error', 'Cannot share cyclic data.');
      if (depth > SHARE_MAX_DEPTH) {
        throw new ShareTransformError('oversized', `Payload exceeds maximum nesting depth (${SHARE_MAX_DEPTH}).`);
      }
      frame.entered = true;
      active.add(source);
      if (Array.isArray(source)) {
        if (source.length > 0 && Reflect.ownKeys(source).length !== source.length + 1) {
          throw new ShareTransformError('encode_error', 'Sparse arrays are not supported.');
        }
        for (let i = source.length - 1; i >= 0; i -= 1) visitChild(source[i], depth);
      } else {
        const record = source as Record<string, unknown>;
        const keys = Object.keys(record);
        for (let i = keys.length - 1; i >= 0; i -= 1) {
          const key = keys[i];
          if (key !== undefined) visitChild(record[key], depth);
        }
      }
      continue;
    }
    stack.pop();
    active.delete(source);
    const resolveChild = (child: unknown): unknown =>
      Array.isArray(child) || isPlainObject(child) ? memo.get(child) : child;
    const childWeight = (child: unknown): number =>
      typeof child === 'string'
        ? child.length + 2
        : Array.isArray(child) || isPlainObject(child)
          ? (weights.get(child) ?? 2)
          : 6;
    const childHeight = (child: unknown): number =>
      Array.isArray(child) || isPlainObject(child) ? (heights.get(child) ?? 0) + 1 : 0;
    let weight = 2;
    let height = 0;
    if (Array.isArray(source)) {
      const cols = getUniformTableColumns(source);
      if (cols !== null) {
        weight = addWeight(weight, 6 + cols.reduce((acc, col) => acc + col.length + 3, 0));
        const rows = source.map((entry) => {
          const record = entry as Record<string, unknown>;
          weight = addWeight(weight, 2);
          return cols.map((col) => {
            const cell = record[col];
            weight = addWeight(weight, childWeight(cell) + 1);
            height = Math.max(height, childHeight(cell) + 1);
            return resolveChild(cell);
          });
        });
        memo.set(source, [TABLE_TAG, cols, rows]);
      } else {
        const mapped = source.map((entry) => {
          weight = addWeight(weight, childWeight(entry) + 1);
          height = Math.max(height, childHeight(entry));
          return resolveChild(entry);
        });
        const needsEscape = mapped.length > 0 && (mapped[0] === TABLE_TAG || mapped[0] === ESCAPE_TAG);
        if (needsEscape) {
          weight = addWeight(weight, 6);
          height += 1;
        }
        memo.set(source, needsEscape ? [ESCAPE_TAG, mapped] : mapped);
      }
    } else {
      const record = source as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(record)) {
        const entry = record[key];
        weight = addWeight(weight, key.length + 4 + childWeight(entry));
        height = Math.max(height, childHeight(entry));
        setOwnProperty(out, key, resolveChild(entry));
      }
      memo.set(source, out);
    }
    weights.set(source, weight);
    heights.set(source, height);
  }
  return memo.get(root);
}

export function assertExpandedSize(root: unknown): void {
  // Bound shared references before stringifying, then count escapes and UTF-8 bytes.
  assertBoundedTree(root);
  if (new TextEncoder().encode(JSON.stringify(root)).length > SHARE_MAX_DECOMPRESSED_BYTES)
    throw new ShareTransformError('oversized', 'Expanded data exceeds the share link size limit.');
}

export function expandTables(root: unknown): unknown {
  let columnBytes = 0;
  const encoder = new TextEncoder();
  const holder: { value: unknown } = { value: undefined };
  let nodes = 0;
  const stack: Array<{ readonly value: unknown; readonly depth: number; readonly assign: (next: unknown) => void }> = [
    {
      value: root,
      depth: 0,
      assign: (next) => {
        holder.value = next;
      },
    },
  ];
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item) break;
    nodes += 1;
    if (nodes > SHARE_MAX_NODES) {
      throw new ShareTransformError('invalid', 'Shared payload exceeds node limit.');
    }
    const { value, depth, assign } = item;
    if (depth > SHARE_MAX_DEPTH) {
      throw new ShareTransformError('invalid', `Shared payload exceeds maximum nesting depth (${SHARE_MAX_DEPTH}).`);
    }
    if (Array.isArray(value)) {
      if (value.length === 2 && value[0] === ESCAPE_TAG && Array.isArray(value[1])) {
        const inner = value[1];
        const out: unknown[] = new Array(inner.length);
        assign(out);
        for (let i = inner.length - 1; i >= 0; i -= 1) {
          stack.push({
            value: inner[i],
            depth: depth + 1,
            assign: (next) => {
              out[i] = next;
            },
          });
        }
        continue;
      }
      if (
        value.length === 3 &&
        value[0] === TABLE_TAG &&
        Array.isArray(value[1]) &&
        value[1].every((col): col is string => typeof col === 'string') &&
        Array.isArray(value[2])
      ) {
        const cols = value[1];
        const rows = value[2];
        if (cols.length === 0 || new Set(cols).size !== cols.length) {
          throw new ShareTransformError('invalid', 'Compact table columns must be non-empty and unique.');
        }
        // Each table repeats its column names in every output row.
        columnBytes += rows.length * cols.reduce((sum, key) => sum + encoder.encode(JSON.stringify(key)).length + 1, 0);
        if (columnBytes > SHARE_MAX_DECOMPRESSED_BYTES)
          throw new ShareTransformError('oversized', 'Expanded table exceeds the share link size limit.');
        const out: Record<string, unknown>[] = new Array(rows.length);
        assign(out);
        for (let r = rows.length - 1; r >= 0; r -= 1) {
          nodes += 1;
          if (nodes > SHARE_MAX_NODES) throw new ShareTransformError('invalid', 'Shared payload exceeds node limit.');
          if (depth + 1 > SHARE_MAX_DEPTH) {
            throw new ShareTransformError(
              'invalid',
              `Shared payload exceeds maximum nesting depth (${SHARE_MAX_DEPTH}).`,
            );
          }
          const row = rows[r];
          if (!Array.isArray(row) || row.length !== cols.length) {
            throw new ShareTransformError('invalid', 'Compact table row does not match column count.');
          }
          const obj: Record<string, unknown> = {};
          out[r] = obj;
          for (let c = cols.length - 1; c >= 0; c -= 1) {
            const col = cols[c];
            if (col === undefined) continue;
            stack.push({
              value: row[c],
              // A table cell sits below both the array and its row object.
              depth: depth + 2,
              assign: (next) => setOwnProperty(obj, col, next),
            });
          }
        }
        continue;
      }
      const out: unknown[] = new Array(value.length);
      assign(out);
      for (let i = value.length - 1; i >= 0; i -= 1) {
        stack.push({
          value: value[i],
          depth: depth + 1,
          assign: (next) => {
            out[i] = next;
          },
        });
      }
      continue;
    }
    if (isPlainObject(value)) {
      const out: Record<string, unknown> = {};
      assign(out);
      const keys = Object.keys(value);
      for (let i = keys.length - 1; i >= 0; i -= 1) {
        const key = keys[i];
        if (key === undefined) continue;
        stack.push({
          value: value[key],
          depth: depth + 1,
          assign: (next) => setOwnProperty(out, key, next),
        });
      }
      continue;
    }
    assign(value);
  }
  assertExpandedSize(holder.value);
  return holder.value;
}
