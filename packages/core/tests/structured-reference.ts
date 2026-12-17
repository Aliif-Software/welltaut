import assert from 'node:assert/strict';

import {
  ErrorCode,
  EvalPhase,
  HiddenValueBehavior,
  PrecisionMode,
  type EngineStateV2,
  type EngineValue,
  type StructuredImportOptions,
  type WtSchema,
} from '../src';
import { StateVersion } from '../src/core/state-version';

// Raw input, canonical amount, double. Generated independently with
// Decimal.js 10.6.0, new Decimal(raw).toFixed() and .times(2).toFixed().
export const prices = [
  ['00010.500', '10.5', '21'],
  ['-0.000', '0', '0'],
  ['2.3e-4', '0.00023', '0.00046'],
  ['9007199254740993.75', '9007199254740993.75', '18014398509481987.5'],
  ['-181e3', '-181000', '-362000'],
  ['1.50', '1.5', '3'],
  ['110.0050', '110.005', '220.01'],
  ['0.05', '0.05', '0.1'],
] as const;

const missing = '(missing)' as const;
const noteDefault = 9;
type Input = string | number | null;
type Value = Input | typeof missing;
interface Detail {
  note?: number | null;
}
interface Entry {
  amount?: Input;
  secret?: number;
  children?: Entry[];
  tag?: Detail;
}
export interface Payload {
  flag?: boolean | null;
  info?: Detail;
  items?: Entry[];
}
interface Group {
  present: boolean;
  note: Value;
}
export interface List {
  present: boolean;
  rows: Row[];
}
export interface Row {
  key: string;
  index: number;
  amount: Value;
  secret: Value;
  rankOffset: number;
  children: List;
  tag: Group;
}
export interface Document {
  flag: boolean | null | typeof missing;
  info: Group;
  items: List;
}
export interface Scenario {
  decimal: boolean;
  nested: boolean;
}

export function initial(): Document {
  return {
    flag: missing,
    info: { present: true, note: noteDefault },
    items: { present: true, rows: [] },
  };
}

export function declarations({ decimal, nested }: Scenario): WtSchema {
  const fields: WtSchema = {
    amount: decimal ? { precision: PrecisionMode.Decimal, value: '1.50' } : { value: 15 },
    double: { rule: 'amount * 2' },
    rank: { rule: '$position + 1' },
    secret: { visibility: { rule: '$position == 0', onHide: HiddenValueBehavior.Omit } },
    'tag.note': {},
  };
  const itemSchema = nested
    ? { ...fields, children: { collection: { itemSchema: fields } } }
    : fields;
  return { flag: {}, 'info.note': { value: noteDefault }, items: { collection: { itemSchema } } };
}

export function price(n: number, decimal: boolean): string | number {
  const fixture = prices[n % prices.length];
  assert(fixture);
  return decimal ? fixture[0] : n % 10000;
}

function detail(n: number): Detail {
  return n % 3 === 0 ? {} : { note: n % 3 === 1 ? null : n };
}

// Build independently of declaration order. A different key order must
// yield the same concrete IDs and diagnostic order.
export function generate(a: number, b: number, c: number, shape: Scenario): Payload {
  function entry(n: number, nested: boolean): Entry {
    const item: Entry = {};
    if (n % 4 !== 0) item.tag = detail(n);
    if (n % 5 !== 0) item.secret = n;
    if (nested && n % 4 !== 1)
      item.children = Array.from({ length: n % 3 }, (_, i) => entry(n + i + 1, false));
    if (n % 7 !== 0) item.amount = n % 7 === 1 ? null : price(n, shape.decimal);
    return item;
  }
  return {
    ...(a % 4 !== 0
      ? { items: Array.from({ length: b % 4 }, (_, i) => entry(c + i, shape.nested)) }
      : {}),
    ...(b % 5 !== 0 ? { info: detail(b) } : {}),
    ...(a % 3 !== 0 ? { flag: c % 4 === 0 ? null : c % 2 === 0 } : {}),
  };
}

function readGroup(detail: Detail | undefined, defaults: boolean): Group {
  return {
    present: detail !== undefined,
    note: detail?.note !== undefined ? detail.note : detail && defaults ? noteDefault : missing,
  };
}

function toCanonical(value: Value): Value {
  if (value === missing || typeof value !== 'string') return value;
  const entry = prices.find(([raw]) => raw === value);
  assert(entry);
  return entry[1];
}

export function rowAt(
  index: number,
  key: string,
  entry: Entry,
  defaults: boolean,
  shape: Scenario,
  allocate: (path: string, slot: number) => string,
  materialize = false,
): Row {
  const amount =
    entry.amount === undefined
      ? defaults
        ? shape.decimal
          ? '1.50'
          : 15
        : missing
      : entry.amount;
  const root = `items[${index}].children`;
  return {
    key,
    index,
    amount: toCanonical(amount),
    rankOffset: 1,
    secret: entry.secret ?? missing,
    tag: readGroup(entry.tag, false),
    children: {
      present: shape.nested && (materialize || entry.children !== undefined),
      rows: (entry.children ?? []).map((item, i) =>
        rowAt(i, allocate(root, i), item, defaults, { ...shape, nested: false }, allocate),
      ),
    },
  };
}

export function ingest(
  document: Document,
  data: Payload,
  options: StructuredImportOptions,
  shape: Scenario,
  allocate: (path: string, slot: number) => string,
) {
  const replace = options.mode === 'replace';
  const defaults = options.applyDefaults === true;
  if (replace || data.flag !== undefined)
    document.flag = data.flag === undefined ? missing : data.flag;
  if (replace) document.info = readGroup(data.info, defaults);
  else if (data.info) {
    document.info.present = true;
    if (data.info.note !== undefined) document.info.note = data.info.note;
  }
  if (replace || data.items !== undefined) {
    document.items = {
      present: data.items !== undefined,
      rows: (data.items ?? []).map((item, i) =>
        rowAt(i, allocate('items', i), item, defaults, shape, allocate),
      ),
    };
  }
}

function twice(amount: string | number) {
  if (typeof amount === 'number') return amount * 2;
  const entry = prices.find(([, value]) => value === amount);
  assert(entry);
  return entry[2];
}

/**
 * Recalculate all outputs from plain records. No engine reads or production path, shape, ordering,
 * precision, history, or traversal helpers.
 */
export function render(document: Document, shape: Scenario, computed = true) {
  const values: Record<string, EngineValue> = {};
  const errors: EngineStateV2['errors'] = {};
  const order: EngineStateV2['order'] = {};
  const rowKeys: EngineStateV2['rowKeys'] = {};
  const visible = new Map<string, boolean>();
  const presentContainers: string[] = [];
  let first: { pointer: string; path: string } | undefined;
  function group(path: string, group: Group) {
    if (!group.present) return {};
    presentContainers.push(path);
    const obj: Record<string, unknown> = {};
    if (group.note !== missing) values[path + '.note'] = obj.note = group.note;
    return obj;
  }
  function list(
    path: string,
    pointer: string,
    items: List,
    nested: boolean,
  ): Record<string, unknown>[] {
    if (items.present) presentContainers.push(path);
    order[path] = items.rows.map((row) => row.key);
    rowKeys[path] = items.rows
      .map(({ index, key }) => ({ index, key }))
      .sort((a, b) => a.index - b.index);
    return items.rows.map((row, position) => {
      const output: Record<string, unknown> = {};
      const base = `${path}[${row.index}].`;
      const offset = pointer + '/' + position;
      if (row.amount !== missing) values[base + 'amount'] = output.amount = row.amount;
      if (nested) {
        const children = list(base + 'children', offset + '/children', row.children, false);
        if (row.children.present) output.children = children;
      }
      const field = base + 'double';
      if (row.amount === missing || row.amount === null) {
        const absent = row.amount === missing;
        errors[field] = {
          code: absent ? ErrorCode.EvalUndefinedRuntimeValue : ErrorCode.EvalNullOperand,
          message: absent
            ? 'Identifier "amount" is not defined'
            : 'Operator * cannot be applied to null',
          phase: EvalPhase.Evaluate,
          path: field,
          rowKey: row.key,
          dependencyChain: absent ? ['amount', field] : [field],
          ...(absent ? { dependencyPath: 'amount' } : {}),
        };
        first ??= { pointer: offset + '/double', path: field };
      } else {
        values[field] = twice(row.amount);
        if (computed) output.double = values[field];
      }
      values[base + 'rank'] = position + row.rankOffset;
      if (computed) output.rank = position + row.rankOffset;
      visible.set(base + 'secret', position === 0);
      if (row.secret !== missing) {
        values[base + 'secret'] = row.secret;
        if (position === 0) output.secret = row.secret;
      }
      if (row.tag.present) output.tag = group(base + 'tag', row.tag);
      return output;
    });
  }
  const payload: Record<string, unknown> = {};
  if (document.flag !== missing) values.flag = payload.flag = document.flag;
  if (document.info.present) payload.info = group('info', document.info);
  const items = list('items', '/items', document.items, shape.nested);
  if (document.items.present) payload.items = items;
  const state: EngineStateV2 = {
    version: StateVersion.Ordered,
    values,
    errors,
    order,
    rowKeys,
    presentContainers: presentContainers.sort(),
  };
  return { state, visible, payload, first };
}
