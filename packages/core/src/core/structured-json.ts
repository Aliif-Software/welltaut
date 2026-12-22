import { ErrorCode } from '../constants';
import { WtProtocolError } from './errors';
import { isPlainRecord } from './field-guards';
import type { StructuredData, StructuredImportOptions, StructuredValue } from './model';
import { type Shape, validKey } from './structured-shape';

export const StructuredOperation = {
  Export: 'toStructuredData',
  Import: 'importStructuredData',
} as const;
type Operation = (typeof StructuredOperation)[keyof typeof StructuredOperation];

const MAX_DEPTH = 64;
const MAX_NODES = 1_000_000;
const MAX_UNITS = 16_777_216;
const MAX_KEY = 256;
const MAX_PATH = 4096;

export interface Location {
  readonly pointer: string;
  readonly path: string;
  readonly depth: number;
}

export const ROOT: Location = { pointer: '', path: '', depth: 0 };

export function property(parent: Location, key: string): Location {
  return {
    path: parent.path ? parent.path + '.' + key : key,
    pointer: parent.pointer + '/' + key.replaceAll('~', '~0').replaceAll('/', '~1'),
    depth: parent.depth + 1,
  };
}

export function element(parent: Location, offset: number, slot?: number): Location {
  return {
    path: slot === undefined ? parent.path : `${parent.path}[${slot}]`,
    pointer: parent.pointer + '/' + offset,
    depth: parent.depth + 1,
  };
}

export function isObject(value: unknown): value is StructuredData {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Reflection never reads an accessor on an ordinary object. Proxy traps and duplicate keys already dropped by a decoder
 * are outside this boundary.
 */
export class StructuredBoundary {
  private nodes = 0;
  private units = 0;
  private readonly seen = new WeakSet<object>();

  constructor(
    readonly operation: Operation,
    private readonly onField?: (at: Location, target: Shape | undefined, value: StructuredValue) => void,
    private readonly onCollection?: (at: Location, length: number) => void,
  ) {}

  fail(
    reason: string,
    at: Location = ROOT,
    code: ErrorCode = ErrorCode.InvalidCommand,
    details?: Readonly<Record<string, unknown>>,
  ): never {
    throw new WtProtocolError(code, `${this.operation} failed (${reason}).`, {
      operation: this.operation,
      reason,
      path: at.path,
      pointer: at.pointer,
      ...details,
    });
  }

  private own(object: object, name: string | number, at: Location, reason = 'json'): unknown {
    const descriptor = Object.getOwnPropertyDescriptor(object, name);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) this.fail(reason, at);
    return descriptor.value;
  }

  private options(options: unknown, booleanKey: string, importing = false) {
    if (!isPlainRecord(options)) this.fail('options');
    let flag: boolean | undefined;
    let mode: StructuredImportOptions['mode'] | undefined;
    for (const name of Reflect.ownKeys(options)) {
      if (typeof name !== 'string') this.fail('options');
      const at = property(ROOT, name);
      const value = this.own(options, name, at, 'options');
      if (importing && name === 'mode') {
        if (value !== 'replace' && value !== 'patch') this.fail('mode', at);
        mode = value;
      } else if (name === booleanKey && typeof value === 'boolean') flag = value;
      else this.fail('options', at);
    }
    return { mode, flag };
  }

  includeComputed(options: unknown): boolean {
    return options === undefined || this.options(options, 'includeComputed').flag !== false;
  }

  importOptions(options: unknown): StructuredImportOptions {
    if (options === undefined) this.fail('mode');
    const { mode, flag } = this.options(options, 'applyDefaults', true);
    if (!mode) this.fail('mode');
    return Object.freeze({ mode, applyDefaults: flag === true });
  }

  limit(at: Location, actual: number, limit: number, units: string, code: ErrorCode = ErrorCode.InvalidCommand): void {
    if (actual > limit) this.fail('resource', at, code, { actual, limit, units });
  }

  path(at: Location): void {
    this.limit(at, at.path.length, MAX_PATH, 'path UTF-16 units');
  }

  private string(at: Location, value: string): void {
    this.units += value.length;
    this.limit(at, this.units, MAX_UNITS, 'UTF-16 units');
  }

  capacity(at: Location, children: number): void {
    this.limit(at, this.nodes + children, MAX_NODES, 'nodes');
  }

  enter(at: Location, key?: string): void {
    this.limit(at, at.depth, MAX_DEPTH, 'depth');
    this.limit(at, ++this.nodes, MAX_NODES, 'nodes');
    if (key !== undefined) {
      this.limit(at, key.length, MAX_KEY, 'key UTF-16 units');
      if (!validKey(key)) this.fail('key', at);
      this.string(at, key);
    }
    this.path(at);
  }

  /**
   * For input, copy before planning or invoking plugins. For projection, call only on included leaves, counting emitted
   * containers separately.
   */
  copy(
    value: unknown,
    at: Location,
    key?: string,
    shape?: Shape,
    seen = this.seen,
    allowSharedArrays = false,
  ): StructuredValue {
    this.enter(at, key);
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      this.string(at, value);
      return value;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) this.fail('number', at);
      return value === 0 ? 0 : value;
    }
    if (typeof value !== 'object' || seen.has(value)) this.fail('json', at);
    seen.add(value);
    const exporting = this.operation === StructuredOperation.Export;
    if (Array.isArray(value)) {
      try {
        if (Object.getPrototypeOf(value) !== Array.prototype) this.fail('json', at);
        const length = value.length;
        this.capacity(at, length);
        // The intrinsic length is the sole non-index property of a dense array.
        if (Reflect.ownKeys(value).length !== length + 1) this.fail('json', at);
        const item = shape?.item;
        if (item) this.onCollection?.(at, length);
        const copy: StructuredValue[] = [];
        for (let i = 0; i < length; i++) {
          const child = element(at, i, item ? i : undefined);
          const entry = this.copy(this.own(value, i, child), child, undefined, item, seen, allowSharedArrays);
          if (item && !isObject(entry)) this.fail('shape', child);
          copy.push(entry);
        }
        return Object.freeze(copy);
      } finally {
        // Inputs must be trees. Calculated values and internal defaults may share arrays outside the active path.
        if (exporting || allowSharedArrays) seen.delete(value);
      }
    }
    if (!isPlainRecord(value)) this.fail('json', at);
    if (exporting) this.fail('shape', at);
    const names = Reflect.ownKeys(value);
    this.capacity(at, names.length);
    let minimum = this.units;
    let oversized: string | undefined;
    for (const name of names) {
      if (typeof name !== 'string') this.fail('json', at);
      minimum += name.length;
      if (name.length > MAX_KEY && (oversized === undefined || name < oversized)) oversized = name;
    }
    this.limit(at, minimum, MAX_UNITS, 'UTF-16 units');
    const copy: Record<string, StructuredValue> = Object.create(null);
    // Only sort bounded names preceding the first oversized one. A later
    // resource failure must not mask an earlier field diagnostic.
    const keys = names as string[];
    const first = oversized;
    const sorted = first === undefined ? keys : keys.filter((key) => key < first);
    for (const name of sorted.sort()) {
      const child = property(at, name);
      const target = shape?.children?.get(name);
      const entry = this.copy(this.own(value, name, child), child, name, target, seen);
      // Finish this property before examining the next sibling. An invalid
      // value later in the document must not mask a prior domain error.
      if (shape && !shape.item && (!shape.field || shape.field.group)) this.onField?.(child, target, entry);
      copy[name] = entry;
    }
    if (first !== undefined) {
      const target = first.length <= MAX_KEY * 4 ? property(at, first) : at;
      this.limit(target, first.length, MAX_KEY, 'key UTF-16 units');
    }
    return Object.freeze(copy);
  }
}
