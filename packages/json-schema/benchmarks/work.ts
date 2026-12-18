import { appendFileSync } from 'node:fs';

import { DependencyGraph, FieldMetadataKey, Parser } from '@welltaut/core';

import { Node } from '../src/graph';
import { compare, JsonReader } from '../src/json';

function counters() {
  return {
    visits: 0,
    units: 0,
    comparisons: 0,
    comparedUnits: 0,
    graphVisits: 0,
    contextVisits: 0,
    schemas: 0,
    links: 0,
    expanded: 0,
    refs: 0,
    traversal: 0,
    mapSteps: 0,
    setSteps: 0,
    paths: 0,
    pathUnits: 0,
    emitted: 0,
    outputUnits: 0,
    parses: 0,
    analysisEdges: 0,
    attempts: 0,
    uniqueUnits: 0,
    inserts: 0,
  };
}
export type Work = ReturnType<typeof counters>;
type Observer = (args: unknown[], result: unknown) => void;

// Intercept only the synchronous production call. Count actual sizes stored by
// the memoized graph pass, visits to its maps and entries in the emitted plan.
export function measure<T>(label: string, n: number, run: () => T) {
  const work = counters();
  const restore: (() => void)[] = [];
  const install = (target: object, key: string, observer: Observer) => {
    const original: unknown = Reflect.get(target, key);
    if (typeof original !== 'function') throw new Error('Missing operation ' + key);
    const own = Object.hasOwn(target, key);
    restore.push(() =>
      own ? Reflect.set(target, key, original) : Reflect.deleteProperty(target, key),
    );
    Reflect.set(target, key, function (this: unknown, ...args: unknown[]) {
      if (key === 'sort' && args[0] === compare) {
        args[0] = (a: string, b: string) => {
          work.comparisons++;
          for (let i = 0; i < Math.min(a.length, b.length); i++) {
            work.comparedUnits++;
            if (a[i] !== b[i]) break;
          }
          return compare(a, b);
        };
      }
      const result: unknown = Reflect.apply(original, this, args);
      observer(args, result);
      return result;
    });
  };
  let value: T;
  try {
    install(Array.prototype, 'sort', () => {});
    install(JsonReader.prototype, 'read', () => {
      work.visits++;
    });
    install(JsonReader.prototype, 'text', ([text]) => {
      if (typeof text === 'string') work.units += text.length;
    });
    install(Parser.prototype, 'parse', () => {
      work.parses++;
    });
    install(DependencyGraph.prototype, 'register', ([, edges]) => {
      if (Array.isArray(edges)) work.analysisEdges += edges.length;
    });
    install(Map.prototype, 'get', ([key], result) => {
      work.mapSteps++;
      // The root size completes the graph pass. Later node lookups
      // decide which disconnected templates need a lint context.
      if (key instanceof Node) {
        if (work.expanded) work.contextVisits++;
        else work.graphVisits++;
      }
      if (
        typeof key === 'string' &&
        result instanceof Node &&
        result.site.pointer.startsWith('/$defs/')
      )
        work.links++;
    });
    install(Map.prototype, 'has', () => {
      work.mapSteps++;
    });
    install(Map.prototype, 'set', ([key, entry]) => {
      work.mapSteps++;
      if (
        key instanceof Node &&
        entry &&
        typeof entry === 'object' &&
        'nodes' in entry &&
        'refs' in entry
      ) {
        work.schemas++;
        if (key.site.pointer === '') {
          work.expanded = Number(entry.nodes);
          work.refs = Number(entry.refs);
        }
      }
      if (
        typeof key === 'string' &&
        entry &&
        typeof entry === 'object' &&
        'node' in entry &&
        entry.node instanceof Node
      ) {
        work.paths++;
        work.pathUnits += key.length;
        work.outputUnits += key.length + entry.node.outputUnits;
      }
    });
    install(Object.getPrototypeOf(new Map().values()), 'next', (_, result) => {
      work.mapSteps++;
      if (result && typeof result === 'object' && 'value' in result) {
        const { value } = result;
        if (value instanceof Node || (Array.isArray(value) && value[1] instanceof Node))
          work.traversal++;
      }
    });
    install(Object.getPrototypeOf(new Set().values()), 'next', () => {
      work.setSteps++;
    });
    for (const op of ['add', 'has', 'delete'])
      install(Set.prototype, op, ([key]) => {
        work.setSteps++;
        if (typeof key !== 'string' || !key.startsWith('scommon-prefix-')) return;
        if (op === 'has') {
          work.attempts++;
          work.uniqueUnits += key.length;
        } else if (op === 'add') work.inserts++;
      });
    install(Object, 'freeze', ([item]) => {
      // Source fragments are frozen before the first emitted path.
      if (
        work.paths &&
        item &&
        typeof item === 'object' &&
        ('group' in item || 'collection' in item || FieldMetadataKey.Precision in item) &&
        !('type' in item)
      )
        work.emitted++;
    });
    value = run();
  } finally {
    for (const undo of restore.reverse()) undo();
  }
  if (process.env.WT_JSON_COUNTS)
    appendFileSync(process.env.WT_JSON_COUNTS, JSON.stringify({ label, n, ...work }) + '\n');
  return { value, work };
}
