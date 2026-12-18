import { appendFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  CausePathLimit,
  CommandOrigin,
  CommandType,
  ValidationRuleName,
  WtEngine,
  WtValidation,
  type ValidationIssue,
  type WtSchema,
} from '../src';
import { getEngineInternalHost } from '../src/core/engine-internal';
import { NOTIFY_VALIDATION_STATUS } from '../src/validation/validation-internal';

const sizes = [256, 1024, 4096];
const nestedStormSizes = [64, 128, 256, 512];

class ExpectedRollbackError extends Error {
  constructor(message = 'expected nested rollback') {
    super(message);
    this.name = 'ExpectedRollbackError';
  }
}

function report(record: object) {
  if (process.env.WT_CAUSE_COUNTS) {
    appendFileSync(process.env.WT_CAUSE_COUNTS, JSON.stringify(record) + '\n');
  }
}

function withMapCounters<T>(run: () => T): {
  result: T;
  weakMapGets: number;
  weakMapSets: number;
  causeReads: number;
} {
  let weakMapGets = 0;
  let weakMapSets = 0;
  let causeReads = 0;
  const origGet = WeakMap.prototype.get;
  const origSet = WeakMap.prototype.set;
  WeakMap.prototype.get = function get(key: WeakKey) {
    weakMapGets += 1;
    return origGet.call(this, key);
  };
  WeakMap.prototype.set = function set(key: WeakKey, value: unknown) {
    weakMapSets += 1;
    return origSet.call(this, key, value);
  };
  try {
    const result = run();
    return { result, weakMapGets, weakMapSets, causeReads };
  } finally {
    WeakMap.prototype.get = origGet;
    WeakMap.prototype.set = origSet;
  }
}

function measureNestedWorkload(
  size: number,
  mode: 'healthy-read' | 'failing-read' | 'healthy-no-read' | 'failing-no-read' | 'caught-rollback',
) {
  const schema: WtSchema = {};
  for (let i = 0; i < size; i += 1) {
    schema[`x${i}`] = { value: 1 };
    schema[`y${i}`] = { rule: `x${i} * 2` };
  }
  const engine = new WtEngine();
  engine.compile(schema);

  let mapSet = 0;
  let mapOps = 0;
  let setOps = 0;
  let iterVisits = 0;
  let valueNodeMapWrites = 0;
  let provArrayWrites = 0;
  let rollbacksTriggered = 0;

  const origMapGet = Map.prototype.get;
  const origMapHas = Map.prototype.has;
  const origMapSet = Map.prototype.set;
  const origMapDelete = Map.prototype.delete;
  const origMapEntries = Map.prototype.entries;
  const origMapValues = Map.prototype.values;
  const origMapKeys = Map.prototype.keys;
  const origMapForEach = Map.prototype.forEach;
  const origMapIter = Map.prototype[Symbol.iterator];
  const origSetHas = Set.prototype.has;
  const origSetAdd = Set.prototype.add;
  const origSetDelete = Set.prototype.delete;
  const origSetValues = Set.prototype.values;
  const origSetForEach = Set.prototype.forEach;
  const origSetIter = Set.prototype[Symbol.iterator];

  const wrapIter = <T>(iter: IterableIterator<T>): IterableIterator<T> => {
    const origNext = iter.next.bind(iter);
    iter.next = () => {
      const next = origNext();
      if (!next.done) iterVisits += 1;
      return next;
    };
    return iter;
  };

  Map.prototype.get = function get(key: unknown) {
    mapOps += 1;
    return origMapGet.call(this, key);
  };
  Map.prototype.has = function has(key: unknown) {
    mapOps += 1;
    return origMapHas.call(this, key);
  };
  Map.prototype.set = function set(key: unknown, value: unknown) {
    mapOps += 1;
    mapSet += 1;
    if (Array.isArray(value)) provArrayWrites += 1;
    if (
      value !== null &&
      typeof value === 'object' &&
      'kind' in value &&
      (value.kind === 'value' || value.kind === 'error')
    ) {
      valueNodeMapWrites += 1;
    }
    return origMapSet.call(this, key, value);
  };
  Map.prototype.delete = function del(key: unknown) {
    mapOps += 1;
    return origMapDelete.call(this, key);
  };
  Map.prototype[Symbol.iterator] = function iter() {
    return wrapIter(origMapIter.call(this));
  };
  Map.prototype.entries = function entries() {
    return wrapIter(origMapEntries.call(this));
  };
  Map.prototype.values = function values() {
    return wrapIter(origMapValues.call(this));
  };
  Map.prototype.keys = function keys() {
    return wrapIter(origMapKeys.call(this));
  };
  Map.prototype.forEach = function forEach(cb, thisArg) {
    return origMapForEach.call(this, function (v, k, m) {
      iterVisits += 1;
      return cb.call(thisArg, v, k, m);
    });
  };
  Set.prototype.has = function has(value: unknown) {
    setOps += 1;
    return origSetHas.call(this, value);
  };
  Set.prototype.add = function add(value: unknown) {
    setOps += 1;
    return origSetAdd.call(this, value);
  };
  Set.prototype.delete = function del(value: unknown) {
    setOps += 1;
    return origSetDelete.call(this, value);
  };
  Set.prototype[Symbol.iterator] = function iter() {
    return wrapIter(origSetIter.call(this));
  };
  Set.prototype.values = function values() {
    return wrapIter(origSetValues.call(this));
  };
  Set.prototype.forEach = function forEach(cb, thisArg) {
    return origSetForEach.call(this, function (v, v2, s) {
      iterVisits += 1;
      return cb.call(thisArg, v, v2, s);
    });
  };

  try {
    engine.batch(() => {
      for (let i = 0; i < size; i += 1) {
        if (mode === 'caught-rollback' && i % 2 === 1) {
          const rollbackSentinel = new ExpectedRollbackError(`inner rollback ${i}`);
          let rolledBack = false;
          try {
            engine.batch((dispatch) => {
              dispatch({
                type: CommandType.SetValue,
                path: `x${i}`,
                payload: null,
                origin: CommandOrigin.User,
              });
              expect(engine.explain(`y${i}`).error).toBeDefined();
              throw rollbackSentinel;
            });
          } catch (error) {
            if (error !== rollbackSentinel) throw error;
            rolledBack = true;
            rollbacksTriggered += 1;
          }
          expect(rolledBack).toBe(true);
        } else {
          engine.batch((dispatch) => {
            const payload = mode === 'failing-read' || mode === 'failing-no-read' ? null : 2;
            dispatch({
              type: CommandType.SetValue,
              path: `x${i}`,
              payload,
              origin: CommandOrigin.User,
            });
            if (mode === 'healthy-read' || mode === 'failing-read' || mode === 'caught-rollback') {
              const exp = engine.explain(`y${i}`);
              if (mode === 'failing-read') expect(exp.error).toBeDefined();
              else expect(exp.value).toBe(4);
            }
          });
        }
      }
    });
  } finally {
    Map.prototype.get = origMapGet;
    Map.prototype.has = origMapHas;
    Map.prototype.set = origMapSet;
    Map.prototype.delete = origMapDelete;
    Map.prototype[Symbol.iterator] = origMapIter;
    Map.prototype.entries = origMapEntries;
    Map.prototype.values = origMapValues;
    Map.prototype.keys = origMapKeys;
    Map.prototype.forEach = origMapForEach;
    Set.prototype.has = origSetHas;
    Set.prototype.add = origSetAdd;
    Set.prototype.delete = origSetDelete;
    Set.prototype[Symbol.iterator] = origSetIter;
    Set.prototype.values = origSetValues;
    Set.prototype.forEach = origSetForEach;
  }

  try {
    if (mode === 'caught-rollback') {
      expect(rollbacksTriggered).toBe(Math.floor(size / 2));
      for (let i = 0; i < size; i += 1) {
        expect(engine.explain(`y${i}`).value).toBe(i % 2 === 0 ? 4 : 2);
      }
    } else if (mode === 'healthy-read' || mode === 'healthy-no-read') {
      for (let i = 0; i < size; i += 1) {
        expect(engine.explain(`y${i}`).value).toBe(4);
      }
    }
    if (mode === 'failing-read' || mode === 'failing-no-read') {
      const validation = new WtValidation(engine);
      const status = validation.getValidationStatus();
      const firstIssue = status.issues.find(
        (entry): entry is Extract<ValidationIssue, { kind: 'evaluation' }> =>
          entry.kind === 'evaluation' && entry.path === 'y0',
      );
      expect(firstIssue?.causePaths).toEqual(['x0']);
      validation.destroy();
    }
  } finally {
    engine.destroy();
  }

  return {
    mode,
    size,
    mapSet,
    mapOps,
    setOps,
    iterVisits,
    valueNodeMapWrites,
    provArrayWrites,
    rollbacksTriggered,
  };
}

function measureValidationWorkload(
  size: number,
  mode: 'draft-siblings' | 'lifecycle-siblings' | 'mixed-siblings' | 'depth3-control',
) {
  const schema: WtSchema =
    mode === 'lifecycle-siblings'
      ? {
          items: {
            collection: {
              itemSchema: {
                v: {
                  value: 0,
                  validations: [{ rule: ValidationRuleName.Required, message: 'Required' }],
                },
              },
            },
          },
        }
      : {};
  if (mode !== 'lifecycle-siblings') {
    for (let i = 0; i < size; i += 1) {
      schema[`f${i}`] = {
        value: i,
        validations: [{ rule: ValidationRuleName.Required, message: 'Required' }],
      };
    }
  }
  const engine = new WtEngine();
  const validation = new WtValidation(engine);
  engine.compile(schema);

  let mapSet = 0;
  let draftMapWrites = 0;
  let mapOps = 0;
  let setOps = 0;
  let iterVisits = 0;
  let arrayCopies = 0;
  let rollbacksTriggered = 0;

  const origMapGet = Map.prototype.get;
  const origMapHas = Map.prototype.has;
  const origMapSet = Map.prototype.set;
  const origMapDelete = Map.prototype.delete;
  const origMapEntries = Map.prototype.entries;
  const origMapValues = Map.prototype.values;
  const origMapKeys = Map.prototype.keys;
  const origMapForEach = Map.prototype.forEach;
  const origMapIter = Map.prototype[Symbol.iterator];
  const origSetHas = Set.prototype.has;
  const origSetAdd = Set.prototype.add;
  const origSetDelete = Set.prototype.delete;
  const origSetValues = Set.prototype.values;
  const origSetForEach = Set.prototype.forEach;
  const origSetIter = Set.prototype[Symbol.iterator];
  const origArraySlice = Array.prototype.slice;

  const wrapIter = <T>(iter: IterableIterator<T>): IterableIterator<T> => {
    const origNext = iter.next.bind(iter);
    iter.next = () => {
      const next = origNext();
      if (!next.done) iterVisits += 1;
      return next;
    };
    return iter;
  };

  Map.prototype.get = function get(key: unknown) {
    mapOps += 1;
    return origMapGet.call(this, key);
  };
  Map.prototype.has = function has(key: unknown) {
    mapOps += 1;
    return origMapHas.call(this, key);
  };
  Map.prototype.set = function set(key: unknown, value: unknown) {
    mapOps += 1;
    mapSet += 1;
    if (value !== null && typeof value === 'object' && 'text' in value && 'message' in value) {
      draftMapWrites += 1;
    }
    return origMapSet.call(this, key, value);
  };
  Map.prototype.delete = function del(key: unknown) {
    mapOps += 1;
    return origMapDelete.call(this, key);
  };
  Map.prototype[Symbol.iterator] = function iter() {
    return wrapIter(origMapIter.call(this));
  };
  Map.prototype.entries = function entries() {
    return wrapIter(origMapEntries.call(this));
  };
  Map.prototype.values = function values() {
    return wrapIter(origMapValues.call(this));
  };
  Map.prototype.keys = function keys() {
    return wrapIter(origMapKeys.call(this));
  };
  Map.prototype.forEach = function forEach(cb, thisArg) {
    return origMapForEach.call(this, function (v, k, m) {
      iterVisits += 1;
      return cb.call(thisArg, v, k, m);
    });
  };
  Set.prototype.has = function has(value: unknown) {
    setOps += 1;
    return origSetHas.call(this, value);
  };
  Set.prototype.add = function add(value: unknown) {
    setOps += 1;
    return origSetAdd.call(this, value);
  };
  Set.prototype.delete = function del(value: unknown) {
    setOps += 1;
    return origSetDelete.call(this, value);
  };
  Set.prototype[Symbol.iterator] = function iter() {
    return wrapIter(origSetIter.call(this));
  };
  Set.prototype.values = function values() {
    return wrapIter(origSetValues.call(this));
  };
  Set.prototype.forEach = function forEach(cb, thisArg) {
    return origSetForEach.call(this, function (v, v2, s) {
      iterVisits += 1;
      return cb.call(thisArg, v, v2, s);
    });
  };
  Array.prototype.slice = function slice(start?: number, end?: number) {
    arrayCopies += 1;
    return origArraySlice.call(this, start, end);
  };

  try {
    engine.batch(() => {
      if (mode === 'draft-siblings') {
        for (let i = 0; i < size; i += 1) {
          engine.batch(() => {
            validation.setDraft(`f${i}`, { text: `bad${i}`, message: `err${i}` });
          });
        }
      } else if (mode === 'lifecycle-siblings') {
        for (let i = 0; i < size; i += 1) {
          engine.batch(() => {
            engine.appendItem('items', { v: i });
            validation[NOTIFY_VALIDATION_STATUS]([`items[${i}].v`], true);
          });
        }
      } else if (mode === 'mixed-siblings') {
        validation.setDraft('f0', { text: 'root', message: 'root-err' });
        validation[NOTIFY_VALIDATION_STATUS](['f0'], true);
        for (let i = 1; i < size; i += 1) {
          if (i % 3 === 1) {
            const sentinel = new ExpectedRollbackError(`validation rollback ${i}`);
            let rolledBack = false;
            try {
              engine.batch(() => {
                validation.setDraft('f0', { text: `temp${i}`, message: `temp-err${i}` });
                validation.setDraft(`f${i - 1}`, undefined);
                validation.setDraft(`f${i}`, { text: `rb${i}`, message: `rb-err${i}` });
                validation[NOTIFY_VALIDATION_STATUS]([`f${i}`], true);
                throw sentinel;
              });
            } catch (error) {
              if (error !== sentinel) throw error;
              rolledBack = true;
              rollbacksTriggered += 1;
            }
            expect(rolledBack).toBe(true);
          } else if (i % 3 === 2) {
            engine.batch(() => {
              validation.setDraft(`f${i}`, { text: `clr${i}`, message: `clr-err${i}` });
              validation.setDraft(`f${i}`, undefined);
            });
          } else {
            engine.batch(() => {
              validation.setDraft(`f${i}`, { text: `ok${i}`, message: `ok-err${i}` });
              validation[NOTIFY_VALIDATION_STATUS]([`f${i}`], true);
            });
          }
        }
      } else {
        for (let i = 0; i < size; i += 1) {
          const sentinel = new ExpectedRollbackError(`depth3 rollback ${i}`);
          let rolledBack = false;
          if (i % 2 === 0) {
            engine.batch(() => {
              engine.batch(() => {
                validation.setDraft(`f${i}`, { text: `d3-${i}`, message: `d3-err-${i}` });
                validation[NOTIFY_VALIDATION_STATUS]([`f${i}`], true);
              });
            });
          } else {
            try {
              engine.batch(() => {
                engine.batch(() => {
                  validation.setDraft(`f${i}`, { text: `d3-rb-${i}`, message: `d3-rb-err-${i}` });
                  validation[NOTIFY_VALIDATION_STATUS]([`f${i}`], true);
                });
                throw sentinel;
              });
            } catch (error) {
              if (error !== sentinel) throw error;
              rolledBack = true;
              rollbacksTriggered += 1;
            }
            expect(rolledBack).toBe(true);
          }
        }
      }
    });
  } finally {
    Map.prototype.get = origMapGet;
    Map.prototype.has = origMapHas;
    Map.prototype.set = origMapSet;
    Map.prototype.delete = origMapDelete;
    Map.prototype[Symbol.iterator] = origMapIter;
    Map.prototype.entries = origMapEntries;
    Map.prototype.values = origMapValues;
    Map.prototype.keys = origMapKeys;
    Map.prototype.forEach = origMapForEach;
    Set.prototype.has = origSetHas;
    Set.prototype.add = origSetAdd;
    Set.prototype.delete = origSetDelete;
    Set.prototype[Symbol.iterator] = origSetIter;
    Set.prototype.values = origSetValues;
    Set.prototype.forEach = origSetForEach;
    Array.prototype.slice = origArraySlice;
  }

  try {
    const drafts = validation.getDrafts();
    if (mode === 'draft-siblings') {
      expect(drafts.size).toBe(size);
      for (let i = 0; i < size; i += 1) {
        expect(drafts.get(`f${i}`)).toMatchObject({ text: `bad${i}`, message: `err${i}` });
      }
    } else if (mode === 'lifecycle-siblings') {
      expect(engine.getCollectionRows('items')).toHaveLength(size);
    } else if (mode === 'mixed-siblings') {
      expect(rollbacksTriggered).toBe(Math.floor((size - 1 + 2) / 3));
      expect(drafts.get('f0')).toMatchObject({ text: 'root', message: 'root-err' });
      for (let i = 1; i < size; i += 1) {
        if (i % 3 === 0) {
          expect(drafts.get(`f${i}`)).toMatchObject({ text: `ok${i}`, message: `ok-err${i}` });
        } else {
          expect(drafts.has(`f${i}`)).toBe(false);
        }
      }
    } else {
      expect(rollbacksTriggered).toBe(Math.floor(size / 2));
      for (let i = 0; i < size; i += 1) {
        if (i % 2 === 0) {
          expect(drafts.get(`f${i}`)).toMatchObject({ text: `d3-${i}`, message: `d3-err-${i}` });
        } else {
          expect(drafts.has(`f${i}`)).toBe(false);
        }
      }
    }
  } finally {
    validation.destroy();
    engine.destroy();
  }

  return {
    mode,
    size,
    draftMapWrites,
    mapSet,
    mapOps,
    setOps,
    iterVisits,
    arrayCopies,
    rollbacksTriggered,
  };
}

describe('causePaths deterministic work', () => {
  it('adds zero failure-attribution calls on healthy edits across scaling sizes', () => {
    for (const size of sizes) {
      const schema: WtSchema = {};
      for (let i = 0; i < size; i += 1) {
        schema[`a${i}`] = { value: 1 };
        schema[`b${i}`] = { rule: `a${i} * 2` };
      }
      const engine = new WtEngine();
      const validation = new WtValidation(engine);
      engine.compile(schema);
      const host = getEngineInternalHost(engine);
      const origGetFailureCauses = host.getFailureCauses?.bind(host);
      let causeReads = 0;
      if (origGetFailureCauses) {
        host.getFailureCauses = (path, phase) => {
          causeReads += 1;
          return origGetFailureCauses(path, phase);
        };
      }
      let weakMapSets = 0;
      const origSet = WeakMap.prototype.set;
      WeakMap.prototype.set = function set(key: WeakKey, value: unknown) {
        weakMapSets += 1;
        return origSet.call(this, key, value);
      };
      try {
        engine.dispatch({
          type: CommandType.SetValue,
          path: 'a0',
          payload: 2,
          origin: CommandOrigin.User,
        });
        const status = validation.getValidationStatus(['b0']);
        expect(status.ready).toBe(true);
        expect(causeReads).toBe(0);
        expect(weakMapSets).toBe(0);
        report({ case: 'healthy', size, causeReads, weakMapSets });
      } finally {
        WeakMap.prototype.set = origSet;
        if (origGetFailureCauses) host.getFailureCauses = origGetFailureCauses;
        engine.destroy();
      }
    }
  });

  it('bounds attribution reads under wide distinct error storms at all scales', () => {
    for (const size of sizes) {
      const schema: WtSchema = {};
      for (let i = 0; i < size; i += 1) {
        schema[`x${i}`] = { value: null };
        schema[`y${i}`] = { rule: `x${i} * 2` };
      }
      const engine = new WtEngine();
      const validation = new WtValidation(engine);
      engine.compile(schema);
      const host = getEngineInternalHost(engine);
      const origGetFailureCauses = host.getFailureCauses?.bind(host);
      let causeReads = 0;
      if (origGetFailureCauses) {
        host.getFailureCauses = (path, phase) => {
          causeReads += 1;
          return origGetFailureCauses(path, phase);
        };
      }
      try {
        const status = validation.getValidationStatus();
        const evalIssues = status.issues.filter(
          (entry): entry is Extract<ValidationIssue, { kind: 'evaluation' }> =>
            entry.kind === 'evaluation',
        );
        expect(evalIssues).toHaveLength(size);
        expect(causeReads).toBeLessThanOrEqual(CausePathLimit.MaxVisitedNodesPerStatus);
        report({ case: 'wide-storm', size, causeReads });
      } finally {
        if (origGetFailureCauses) host.getFailureCauses = origGetFailureCauses;
        engine.destroy();
      }
    }
  });

  it('avoids quadratic traversal on overlapping failing computed chains', () => {
    for (const size of sizes) {
      const schema: WtSchema = {
        root: { value: null },
        base: { rule: 'root * 2' },
      };
      for (let i = 0; i < size; i += 1) {
        schema[`fan${i}`] = { rule: 'base + 1' };
      }
      const engine = new WtEngine();
      const validation = new WtValidation(engine);
      engine.compile(schema);
      const host = getEngineInternalHost(engine);
      const origGetFailureCauses = host.getFailureCauses?.bind(host);
      let causeReads = 0;
      if (origGetFailureCauses) {
        host.getFailureCauses = (path, phase) => {
          causeReads += 1;
          return origGetFailureCauses(path, phase);
        };
      }
      try {
        const measured = withMapCounters(() => validation.getValidationStatus());
        const evalIssues = measured.result.issues.filter(
          (entry): entry is Extract<ValidationIssue, { kind: 'evaluation' }> =>
            entry.kind === 'evaluation',
        );
        expect(evalIssues).toHaveLength(size + 1);
        expect(causeReads).toBeLessThanOrEqual(CausePathLimit.MaxVisitedNodesPerStatus);
        expect(measured.weakMapGets).toBe(0);
        report({ case: 'overlapping-fanout', size, causeReads });
      } finally {
        if (origGetFailureCauses) host.getFailureCauses = origGetFailureCauses;
        engine.destroy();
      }
    }
  });

  it(
    'keeps all nested-batch savepoint work counters linear across all four workloads',
    { timeout: 30_000 },
    () => {
      const modes = [
        'healthy-read',
        'failing-read',
        'healthy-no-read',
        'failing-no-read',
        'caught-rollback',
      ] as const;

      for (const mode of modes) {
        const bySize = new Map<number, ReturnType<typeof measureNestedWorkload>>();
        for (const size of nestedStormSizes) {
          const record = measureNestedWorkload(size, mode);
          bySize.set(size, record);
          report({ case: `savepoint-${mode}`, ...record });
        }
        const s64 = bySize.get(64);
        const s128 = bySize.get(128);
        const s256 = bySize.get(256);
        const s512 = bySize.get(512);
        if (!s64 || !s128 || !s256 || !s512) throw new Error('Missing benchmark samples');

        const keys = [
          'mapSet',
          'mapOps',
          'setOps',
          'iterVisits',
          'valueNodeMapWrites',
          'provArrayWrites',
        ] as const;
        for (const key of keys) {
          if (s64[key] === 0) {
            expect(s256[key]).toBe(0);
          } else {
            expect(s256[key] / s64[key]).toBeLessThanOrEqual(5);
          }
          if (s128[key] === 0) {
            expect(s512[key]).toBe(0);
          } else {
            expect(s512[key] / s128[key]).toBeLessThanOrEqual(5);
          }
        }
        if (mode === 'healthy-read' || mode === 'healthy-no-read') {
          expect(s512.provArrayWrites).toBe(0);
        }
      }
    },
  );

  it(
    'keeps all validation nested-batch savepoint work counters linear',
    { timeout: 30_000 },
    () => {
      const modes = [
        'draft-siblings',
        'lifecycle-siblings',
        'mixed-siblings',
        'depth3-control',
      ] as const;

      for (const mode of modes) {
        const bySize = new Map<number, ReturnType<typeof measureValidationWorkload>>();
        for (const size of nestedStormSizes) {
          const record = measureValidationWorkload(size, mode);
          bySize.set(size, record);
          report({ case: `validation-savepoint-${mode}`, ...record });
        }
        const s64 = bySize.get(64);
        const s128 = bySize.get(128);
        const s256 = bySize.get(256);
        const s512 = bySize.get(512);
        if (!s64 || !s128 || !s256 || !s512) throw new Error('Missing validation samples');

        const keys = [
          'draftMapWrites',
          'mapSet',
          'mapOps',
          'setOps',
          'iterVisits',
          'arrayCopies',
        ] as const;
        for (const key of keys) {
          if (s64[key] === 0) {
            expect(s256[key]).toBe(0);
          } else {
            expect(s256[key] / s64[key]).toBeLessThanOrEqual(5);
          }
          if (s128[key] === 0) {
            expect(s512[key]).toBe(0);
          } else {
            expect(s512[key] / s128[key]).toBeLessThanOrEqual(5);
          }
        }
      }
    },
  );

  it('performs zero provenance map writes on healthy nested batches', () => {
    for (const size of [64, 256]) {
      const schema: WtSchema = {};
      for (let i = 0; i < size; i += 1) {
        schema[`x${i}`] = { value: 1 };
        schema[`y${i}`] = { rule: `x${i} * 2` };
      }
      const engine = new WtEngine();
      engine.compile(schema);
      const host = getEngineInternalHost(engine);
      const origGetFailureCauses = host.getFailureCauses?.bind(host);
      let causeReads = 0;
      if (origGetFailureCauses) {
        host.getFailureCauses = (path, phase) => {
          causeReads += 1;
          return origGetFailureCauses(path, phase);
        };
      }
      let weakMapSets = 0;
      const origWeakSet = WeakMap.prototype.set;
      WeakMap.prototype.set = function set(key: WeakKey, value: unknown) {
        weakMapSets += 1;
        return origWeakSet.call(this, key, value);
      };
      try {
        engine.batch(() => {
          for (let i = 0; i < size; i += 1) {
            engine.batch((dispatch) => {
              dispatch({
                type: CommandType.SetValue,
                path: `x${i}`,
                payload: 2,
                origin: CommandOrigin.User,
              });
              expect(engine.explain(`y${i}`).value).toBe(4);
            });
          }
        });
        expect(causeReads).toBe(0);
        expect(weakMapSets).toBe(0);
      } finally {
        WeakMap.prototype.set = origWeakSet;
        if (origGetFailureCauses) host.getFailureCauses = origGetFailureCauses;
        engine.destroy();
      }
    }
  });
});
