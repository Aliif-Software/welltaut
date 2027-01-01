import { ErrorCode } from '../../packages/core/src/constants';
import type { StructuredImportOptions, StructuredExportOptions, WtSchema } from '../../packages/core/src/core/model';
import {
  StructuredBoundary,
  StructuredOperation,
  ROOT,
  type Location,
  element,
  property,
  isObject,
} from '../../packages/core/src/core/structured-json';
import { StructuredShape, type Shape } from '../../packages/core/src/core/structured-shape';
import { isDecimalInput } from '../../packages/core/src/precision/decimal-input';
import { parseNormalizedDecimal } from '../../packages/core/src/precision/decimal-lexeme';
import { type Engine, type ValueNode } from './engine.mts';
import { WtProtocolError } from './errors.mts';
import { cloneData, immutable } from './immutable.mts';
import type { StructuredData, StructuredValue } from './protocol.mts';
import { request, importDocument, structuredContext } from './request.mts';

// A caller-provided blackboard can hold references which cannot cross a
// JSON transport. Blood supplies the visited shape and concrete leaf paths.
function fromBoard(
  json: StructuredBoundary,
  nodes: Readonly<Record<string, ValueNode>>,
  paths: StructuredData,
  at: Location,
): StructuredData {
  const output: Record<string, StructuredValue> = Object.create(null);
  for (const [name, child] of Object.entries(paths)) {
    const next = property(at, name);
    if (typeof child === 'string') {
      const node = Object.hasOwn(nodes, child) ? nodes[child] : undefined;
      if (!node) continue;
      const leaf = { ...next, path: child };
      if (node.kind === 'error')
        json.fail('evaluation', leaf, node.error.code as ErrorCode, { error: cloneData(node.error) });
      output[name] = json.copy(node.value, leaf, name);
      continue;
    }
    json.enter(next, name);
    if (Array.isArray(child)) {
      json.capacity(next, child.length);
      output[name] = Object.freeze(
        child.map((row: StructuredData, i: number) => {
          const item = element(next, i, i);
          json.enter(item);
          return fromBoard(json, nodes, row, item);
        }),
      );
    } else if (isObject(child)) output[name] = fromBoard(json, nodes, child, next);
    else json.fail('shape', next);
  }
  return Object.freeze({ ...output });
}

export function toStructuredData(engine: Engine, options?: StructuredExportOptions): StructuredData {
  const { board } = engine[structuredContext]();
  if (engine.isInTransaction()) throw new WtProtocolError(ErrorCode.TransactionAlreadyActive);
  const json = new StructuredBoundary(StructuredOperation.Export);
  const includeComputed = json.includeComputed(options);
  const { data } = request(engine.session, { structuredExport: { includeComputed, leafPaths: !!board } });
  if (!board) return immutable(data);
  json.enter(ROOT);
  return fromBoard(json, board.snapshot(), data, ROOT);
}

function checkLeaf(json: StructuredBoundary, at: Location, value: StructuredValue): void {
  if (isObject(value)) json.fail('shape', at);
  if (Array.isArray(value)) for (const [i, child] of value.entries()) checkLeaf(json, element(at, i), child);
}

// This slow path only runs when the raw document alone is already over the
// total limit. Do not read ordinary getters while locating untouched regions.
function retainedRows(engine: Engine, root: Shape, data: unknown) {
  let count = 0;
  function countRows(path: string, item: Shape) {
    for (const row of engine.getCollectionRows(path)) {
      count++;
      visit(item, undefined, path + '[' + row.index + ']');
    }
  }
  function visit(shape: Shape, value: unknown, path: string) {
    if (!shape.children) return;
    for (const [name, child] of shape.children) {
      const descriptor = isObject(value) ? Object.getOwnPropertyDescriptor(value, name) : undefined;
      const supplied = descriptor?.enumerable && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
      const key = path ? path + '.' + name : name;
      if (child.item) {
        if (!Array.isArray(supplied)) countRows(key, child.item);
      } else if (!child.field || child.field.group) visit(child, supplied, key);
    }
  }
  visit(root, data, '');
  return count;
}

// The host shape is needed for descriptor-safe copying. A staged schema can
// be discarded, so only committed shapes can be cached by revision.
const shapes = new WeakMap<Engine, { revision: number; shape: StructuredShape }>();
export function structuredShape(engine: Engine) {
  const revision = engine[structuredContext]().recordRevision;
  const cached = engine.isInTransaction() ? undefined : shapes.get(engine);
  if (cached?.revision === revision) return cached.shape;
  const schema = engine.getSchema() as WtSchema;
  const shape = new StructuredShape();
  for (const [path, field] of Object.entries(schema)) shape.add(path, field, schema);
  if (!engine.isInTransaction()) shapes.set(engine, { revision, shape });
  return shape;
}

export function importStructuredData(engine: Engine, raw: unknown, options: StructuredImportOptions) {
  const { precision, decimal } = engine[structuredContext]();
  engine.assertWritable();
  if (engine.isEmitting()) throw new WtProtocolError(ErrorCode.ReentrantTransaction);
  const shape = structuredShape(engine);
  const written: string[] = [];
  const limits = engine.getCollectionLimits();
  let seen = 0;
  // Ordinary descriptors must be inspected before serialization. Report a
  // field error before inspecting an invalid sibling, in UTF-16 key order.
  function accept(at: Location, target: Shape | undefined, value: StructuredValue) {
    if (!target) json.fail('unknownKey', at);
    const { field, item } = target;
    if (item) {
      if (!Array.isArray(value)) json.fail('shape', at);
    } else if (!field || field.group) {
      if (!isObject(value)) json.fail('shape', at);
    } else if (field.rule !== undefined) json.fail('computed', at, ErrorCode.ReadOnlyComputedField);
    else {
      if (isDecimalInput(field, precision) && value !== null) {
        if (
          typeof value !== 'string' ||
          typeof parseNormalizedDecimal(value, decimal?.maxInputDigits, decimal?.maxScale, decimal?.maxExponent) ===
            'string'
        )
          json.fail('decimal', at);
      }
      checkLeaf(json, at, value);
      written.push(at.path);
    }
  }
  function checkLength(at: Location, count: number) {
    const code = ErrorCode.CollectionLimitExceeded;
    json.limit(at, count, limits.maxCollectionRows, 'rows', code);
    json.limit(at, count - 1, limits.maxCollectionIndex, 'slot index', code);
    seen += count;
    if (seen > limits.maxTotalCollectionRows) {
      const retained = flags.mode === 'patch' ? retainedRows(engine, shape.root, raw) : 0;
      json.limit(at, seen + retained, limits.maxTotalCollectionRows, 'total rows', code);
    }
  }
  const json: StructuredBoundary = new StructuredBoundary(StructuredOperation.Import, accept, checkLength);
  const flags = json.importOptions(options);
  const issue = shape.issue();
  if (issue !== undefined) json.fail('shape', { ...ROOT, path: issue });
  const data = json.copy(raw, ROOT, undefined, shape.root);
  if (!isObject(data)) json.fail('json');
  return engine[importDocument]({ ...flags, data }, written);
}
