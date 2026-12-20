import { appendFileSync } from 'node:fs';

import { expect } from 'vitest';

import {
  CommandOrigin,
  CommandType,
  ValidationRuleName,
  WtEngine,
  WtValidation,
  type ValidationIssue,
  type WtSchema,
} from '../src';
import { NOTIFY_VALIDATION_STATUS } from '../src/validation/validation-internal';

export const sizes = [256, 1024, 4096];
export const nestedStormSizes = [64, 128, 256, 512];

class ExpectedRollbackError extends Error {
  constructor(message = 'expected nested rollback') {
    super(message);
    this.name = 'ExpectedRollbackError';
  }
}

export function report(record: object) {
  if (process.env.WT_CAUSE_COUNTS) {
    appendFileSync(process.env.WT_CAUSE_COUNTS, JSON.stringify(record) + '\n');
  }
}

export function withMapCounters<T>(run: () => T): {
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

export function measureNestedWorkload(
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

export function measureValidationWorkload(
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
