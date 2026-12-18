import { appendFileSync } from 'node:fs';

import type { ChangeSet, WtEngine } from '../src';
import { CollectionRowRegistry } from '../src/core/collection-runtime';
import { EngineCompiler } from '../src/core/engine-compiler';
import { RowMap } from '../src/core/row-index';
import { RowOrder } from '../src/core/row-order';
import {
  type Location,
  StructuredBoundary,
  StructuredOperation,
} from '../src/core/structured-json';
import { StructuredShape } from '../src/core/structured-shape';
import { TransactionFrameManager, type TransactionFrameSavepoint } from '../src/core/transaction';
import { height, measure, model } from './order-work';

export function payloadSize(input: unknown) {
  let nodes = 0,
    units = 0;
  function visit(value: unknown) {
    nodes++;
    if (typeof value === 'string') units += value.length;
    if (Array.isArray(value)) for (const child of value) visit(child);
    else if (value && typeof value === 'object')
      for (const [name, child] of Object.entries(value)) {
        units += name.length;
        visit(child);
      }
  }
  visit(input);
  return { nodes, units };
}

export function observe(engine: WtEngine, label: string, n: number, action: () => void) {
  const counts = {
    inputs: 0,
    outputs: 0,
    keys: 0,
    pathUnits: 0,
    pathBytes: 0,
    sorts: 0,
    comparisons: 0,
    comparedUnits: 0,
    sortBound: 0,
    unitBound: 0,
    indexAdds: 0,
    indexRemovals: 0,
    indexSteps: 0,
    schemaReads: 0,
    unrelated: 0,
    allocated: 0,
    retired: 0,
    inverses: 0,
    pendingJournal: 0,
    presenceJournal: 0,
    flips: 0,
    publications: 0,
    emitted: 0,
    initialHeight: height(engine),
    maxHeight: height(engine),
    finalHeight: 0,
  };
  const state = model(engine);
  const cleanup: (() => void)[] = [];
  const record = (event: ChangeSet) => {
    counts.publications++;
    counts.flips += event.presenceChangedPaths?.length ?? 0;
    counts.emitted +=
      Object.keys(event.changes).length +
      Object.keys(event.errors).length +
      event.deletedPaths.length +
      Object.keys(event.visibilityChanges).length +
      (event.orderChangedPaths?.length ?? 0) +
      (event.presenceChangedPaths?.length ?? 0);
  };
  cleanup.push(engine.subscribe(record));
  let running = false;
  type Hook = (args: unknown[], source: unknown, value: unknown) => void;
  function hook(target: object, method: string, visit: Hook) {
    const fn: unknown = Reflect.get(target, method);
    if (typeof fn !== 'function') throw new Error(method);
    cleanup.push(() => Reflect.set(target, method, fn));
    Reflect.set(target, method, function (this: unknown, ...args: unknown[]) {
      const result: unknown = Reflect.apply(fn, this, args);
      if (running) visit(args, this, result);
      return result;
    });
  }
  function check(key: unknown) {
    if (typeof key === 'string' && key.startsWith('sibling')) counts.unrelated++;
  }
  const original = state.schema;
  state.schema = new Proxy(original, {
    get(target, key) {
      counts.schemaReads++;
      check(key);
      return Reflect.get(target, key);
    },
    getOwnPropertyDescriptor(target, key) {
      counts.schemaReads++;
      check(key);
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  cleanup.push(() => {
    state.schema = original;
  });
  try {
    hook(StructuredBoundary.prototype, 'enter', ([location, key], source) => {
      const { path } = location as Location;
      if ((source as StructuredBoundary).operation === StructuredOperation.Import) counts.inputs++;
      else counts.outputs++;
      counts.pathUnits += path.length;
      counts.pathBytes += Buffer.byteLength(path);
      if (typeof key === 'string') counts.keys += key.length;
    });
    hook(StructuredShape.prototype, 'add', () => counts.indexAdds++);
    hook(StructuredShape.prototype, 'removeRow', () => counts.indexRemovals++);
    hook(EngineCompiler.prototype, 'applyStructuralUndoOp', () => counts.inverses++);
    hook(CollectionRowRegistry.prototype, 'registerRow', (_, __, key) => {
      if (key !== undefined) counts.allocated++;
    });
    hook(CollectionRowRegistry.prototype, 'subtreeRowCount', (_, __, total) => {
      if (typeof total === 'number') counts.retired += total;
    });
    hook(TransactionFrameManager.prototype, 'popFrame', (_, __, value) => {
      const frame = value as TransactionFrameSavepoint | undefined;
      if (frame) {
        counts.pendingJournal +=
          (frame.pendingContextUndo?.size ?? 0) + (frame.pendingDeletedUndo?.size ?? 0);
        counts.presenceJournal += frame.containers?.size ?? 0;
      }
    });
    for (const proto of [Map.prototype, RowMap.prototype]) {
      hook(proto, 'get', ([key]) => {
        counts.indexSteps++;
        check(key);
      });
    }
    for (const type of ['add', 'delete'])
      hook(RowOrder.prototype, type, (_, tree) => {
        counts.maxHeight = Math.max(
          counts.maxHeight,
          (tree as { root?: { height: number } }).root?.height ?? 0,
        );
      });
    // Use the same ECMAScript string order for default string sorts. Measure
    // actual comparisons and the common prefix inspected by each comparison.
    const sort = Array.prototype.sort;
    cleanup.push(() => Reflect.set(Array.prototype, 'sort', sort));
    Reflect.set(Array.prototype, 'sort', function (this: unknown[], compare?: unknown) {
      if (compare !== undefined || this.length < 2 || typeof this[0] !== 'string')
        return Reflect.apply(sort, this, [compare]);
      counts.sorts++;
      const bound = this.length * Math.ceil(Math.log2(this.length + 1));
      counts.sortBound += bound;
      let max = 0;
      for (const key of this) if (typeof key === 'string') max = Math.max(max, key.length);
      counts.unitBound += bound * max;
      return Reflect.apply(sort, this, [
        (a: string, b: string) => {
          counts.comparisons++;
          for (let i = 0; i < Math.min(a.length, b.length); i++) {
            counts.comparedUnits++;
            const diff = a.charCodeAt(i) - b.charCodeAt(i);
            if (diff) return diff;
          }
          return a.length - b.length;
        },
      ]);
    });
    const work = measure(
      engine,
      label,
      n,
      () => {
        // Exclude installation of observers on the preexisting AVL nodes.
        running = true;
        try {
          action();
        } finally {
          running = false;
        }
      },
      false,
      true,
    );
    counts.finalHeight = height(engine);
    counts.maxHeight = Math.max(counts.maxHeight, counts.finalHeight);
    const result = { ...counts, ...work };
    if (process.env.WT_STRUCTURED_COUNTS)
      appendFileSync(
        process.env.WT_STRUCTURED_COUNTS,
        JSON.stringify({ label, n, ...result }) + '\n',
      );
    return result;
  } finally {
    for (const undo of cleanup.reverse()) undo();
  }
}
export type StructuredWork = ReturnType<typeof observe>;
