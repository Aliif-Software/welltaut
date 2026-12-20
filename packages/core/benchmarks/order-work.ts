import { appendFileSync } from 'node:fs';

import { EngineHistory, WtEngine, WtValidation } from '../src';
import { CollectionRowRegistry } from '../src/core/collection-runtime';
import { ContainerPresence } from '../src/core/container-presence';
import { EngineEvaluation } from '../src/core/engine-evaluation';
import { PrecisionResolver } from '../src/core/engine-precision';
import type { EngineSchema } from '../src/core/engine-schema';
import { PositionReaders } from '../src/core/position-readers';
import { RowOrder } from '../src/core/row-order';
import { TransactionFrameManager } from '../src/core/transaction';
import { DependencyGraph } from '../src/graph/dependency-graph';
import { ValidationRules } from '../src/validation/validation-rules';

function counters() {
  return {
    treeReads: 0,
    refresh: 0,
    rotations: 0,
    rangeVisits: 0,
    owners: 0,
    sites: 0,
    bindings: 0,
    moves: 0,
    adds: 0,
    deletes: 0,
    undoOps: 0,
    links: 0,
    reads: 0,
    listed: 0,
    listingReads: 0,
    numericReads: 0,
    numericRows: 0,
    rowCopies: 0,
    evaluations: 0,
    visibility: 0,
    precision: 0,
    captures: 0,
    edges: 0,
    plans: 0,
    validations: 0,
    resultLists: 0,
    sibling: 0,
    presence: 0,
    presenceScans: 0,
    schema: 0,
    schemaScans: 0,
    maps: 0,
    sets: 0,
    exports: 0,
    checkpoints: 0,
    folds: 0,
    foldBuild: 0,
    foldReads: 0,
    foldRefresh: 0,
    replays: 0,
    imports: 0,
    rowsOut: 0,
  };
}
export type Counts = ReturnType<typeof counters>;

interface Sequence {
  root?: { height: number };
  nodes: Map<string, object>;
}
export function model(engine: WtEngine): EngineSchema {
  return (engine as unknown as { model: EngineSchema }).model;
}
const sequence = (tree: RowOrder) => tree as unknown as Sequence;
export function height(engine: WtEngine) {
  const tree = model(engine).rowRegistry.order('items');
  return tree ? (sequence(tree).root?.height ?? 0) : 0;
}

// Count the synchronous operation only. A test can optionally retain the raw
// counters in a local report. Never time these instrumented runs.
export function measure(
  engine: WtEngine,
  label: string,
  n: number,
  run: () => void,
  treeDetail = false,
  allTrees = false,
): Counts {
  const work = counters();
  const initialHeight = height(engine);
  const restore: Array<() => void> = [];
  const registry = model(engine).rowRegistry;
  const order = registry.order('items');
  const historyTrees = new Set<unknown>();
  let range = false;
  let listing = false;
  let backingUp = false;
  type Hook = (source: unknown, args: unknown[], value: unknown) => void;
  function wrap(target: object, name: string, counter: keyof Counts | Hook) {
    const original: unknown = Reflect.get(target, name);
    if (typeof original !== 'function') throw new Error(name);
    const own = Object.hasOwn(target, name);
    restore.push(() => (own ? Reflect.set(target, name, original) : Reflect.deleteProperty(target, name)));
    Reflect.set(target, name, function (this: unknown, ...args: unknown[]) {
      const previous = range;
      const previousListing = listing;
      const previousBackup = backingUp;
      if (name === 'createStateBackup') backingUp = true;
      if (name === 'visitReaders') range = true;
      if (name === 'forEach') listing = true;
      if (name === 'move' && this !== order && !historyTrees.has(this)) {
        // Observe every move against the folded checkpoint, including the first.
        const tree = sequence(this as RowOrder);
        work.foldBuild += tree.nodes.size;
        historyTrees.add(this);
        tree.nodes.forEach((node) => observeNode(node, true));
      }
      try {
        const value: unknown = Reflect.apply(original, this, args);
        if (typeof counter === 'function') counter(this, args, value);
        else work[counter]++;
        return value;
      } finally {
        range = previous;
        listing = previousListing;
        backingUp = previousBackup;
      }
    });
  }

  // A refresh writes height once. Each AVL rotation refreshes exactly two
  // nodes. Read the call site only for single edits, never for timing.
  function observeNode(node: object, folding = false) {
    for (const key of ['left', 'right', 'parent', 'size', 'height', 'observed']) {
      const descriptor = Object.getOwnPropertyDescriptor(node, key);
      if (!descriptor) throw new Error(key);
      let current: unknown = descriptor.value;
      restore.push(() => Object.defineProperty(node, key, { ...descriptor, value: current }));
      Object.defineProperty(node, key, {
        configurable: true,
        enumerable: true,
        get() {
          if (listing) work.listingReads++;
          else if (folding) work.foldReads++;
          else if (range) {
            if (key === 'observed') work.rangeVisits++;
          } else work.treeReads++;
          return current;
        },
        set(value: unknown) {
          current = value;
          if (key !== 'height') return;
          if (folding) {
            work.foldRefresh++;
            return;
          }
          work.refresh++;
          if (treeDetail) {
            const { sets, maps } = work;
            if (/\brotate(?:Left|Right)\b/.test(new Error().stack ?? '')) work.rotations += 0.5;
            // Stack formatting itself traverses runtime source map caches.
            work.maps = maps;
            work.sets = sets;
          }
        },
      });
    }
  }
  function signal(kind: 'evaluations' | 'validations' | 'visibility'): Hook {
    return (_, [path]) => {
      if (typeof path === 'string' && path.startsWith('sibling')) work.sibling++;
      work[kind]++;
    };
  }
  try {
    if (allTrees) {
      for (const path of registry.getTrackedCollections().keys()) {
        const tree = registry.order(path);
        if (tree) for (const node of sequence(tree).nodes.values()) observeNode(node);
      }
    } else if (order) for (const node of sequence(order).nodes.values()) observeNode(node);
    wrap(RowOrder.prototype, 'move', (source) => {
      if (source === order) work.moves++;
      else work.folds++;
    });
    wrap(RowOrder.prototype, 'add', (source, [key]) => {
      work.adds++;
      if ((allTrees || source === order) && typeof key === 'string') {
        const node = sequence(source as RowOrder).nodes.get(key);
        if (node) observeNode(node);
      }
    });
    wrap(RowOrder.prototype, 'delete', 'deletes');
    wrap(RowOrder.prototype, 'visitReaders', () => {});
    wrap(RowOrder.prototype, 'forEach', (tree) => {
      work.listed += sequence(tree as RowOrder).nodes.size;
    });
    wrap(RowOrder.prototype, 'rows', 'reads');
    wrap(PositionReaders.prototype, 'assign', (_, [owner]) => {
      work.owners++;
      work.sites += (owner as { paths: Map<string, number> }).paths.size;
    });
    wrap(PositionReaders.prototype, 'index', 'bindings');
    wrap(TransactionFrameManager.prototype, 'pushStructuralUndoOp', 'undoOps');
    wrap(CollectionRowRegistry.prototype, 'orderChanges', (_, [paths]) => {
      for (const group of (paths as Map<string, Map<string, unknown>>).values()) work.links += group.size;
    });
    wrap(CollectionRowRegistry.prototype, 'getRows', 'numericReads');
    wrap(CollectionRowRegistry.prototype, 'numericRows', (_, __, result) => {
      if (Array.isArray(result)) work.numericRows += result.length;
    });
    wrap(CollectionRowRegistry.prototype, 'cloneRowsMap', 'rowCopies');
    wrap(CollectionRowRegistry.prototype, 'restoreRows', 'imports');
    wrap(ContainerPresence.prototype, 'set', 'presence');
    wrap(ContainerPresence.prototype, 'export', 'presenceScans');
    wrap(ContainerPresence.prototype, 'replace', 'presenceScans');
    wrap(EngineEvaluation.prototype, 'recomputeField', signal('evaluations'));
    wrap(EngineEvaluation.prototype, 'resolveFieldVisibilityLive', signal('visibility'));
    wrap(PrecisionResolver.prototype, 'captureIndexedPrecision', 'captures');
    wrap(PrecisionResolver.prototype, 'isEffectiveDecimalPath', 'precision');
    wrap(DependencyGraph.prototype, 'getDependents', (_, __, result) => {
      if (Array.isArray(result)) work.edges += result.length;
    });
    wrap(DependencyGraph.prototype, 'getExecutionPlan', (_, __, result) => {
      if (Array.isArray(result)) work.plans += result.length;
    });
    wrap(ValidationRules.prototype, 'computeSyncValidation', signal('validations'));
    wrap(WtValidation.prototype, 'validateAll', 'resultLists');
    wrap(EngineHistory.prototype, 'fullCheckpoint', 'checkpoints');
    wrap(EngineHistory.prototype, 'applyMoves', 'replays');
    wrap(WtEngine.prototype, 'exportState', (_, __, result) => {
      work.exports++;
      for (const entries of Object.values((result as ReturnType<WtEngine['exportState']>).rowKeys))
        work.rowsOut += entries.length;
    });
    // Count entries copied by the first structural savepoint, but distinguish
    // an analysis pass over the live schema from that single copy.
    wrap(model(engine), 'createStateBackup', () => {});
    for (const key of ['keys', 'entries', 'values']) {
      wrap(Object, key, (_, [source], values) => {
        if (source !== model(engine).schema || !Array.isArray(values)) return;
        work.schema += values.length;
        if (!backingUp) work.schemaScans++;
      });
    }
    wrap(Object.getPrototypeOf(new Map().keys()), 'next', 'maps');
    wrap(Object.getPrototypeOf(new Set().keys()), 'next', 'sets');
    run();
  } finally {
    for (const undo of restore.reverse()) undo();
  }
  if (process.env.WT_ORDER_COUNTS)
    appendFileSync(
      process.env.WT_ORDER_COUNTS,
      JSON.stringify({ label, n, initialHeight, finalHeight: height(engine), ...work }) + '\n',
    );
  return work;
}
