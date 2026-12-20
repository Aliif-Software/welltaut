import { describe, expect, it } from 'vitest';

import {
  CausePathLimit,
  CommandOrigin,
  CommandType,
  WtEngine,
  WtValidation,
  type ValidationIssue,
  type WtSchema,
} from '../src';
import { getEngineInternalHost } from '../src/core/engine-internal';
import {
  sizes,
  nestedStormSizes,
  report,
  withMapCounters,
  measureNestedWorkload,
  measureValidationWorkload,
} from './cause-paths-work';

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
          (entry): entry is Extract<ValidationIssue, { kind: 'evaluation' }> => entry.kind === 'evaluation',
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
          (entry): entry is Extract<ValidationIssue, { kind: 'evaluation' }> => entry.kind === 'evaluation',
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

  it('keeps all nested-batch savepoint work counters linear across all four workloads', { timeout: 30_000 }, () => {
    const modes = ['healthy-read', 'failing-read', 'healthy-no-read', 'failing-no-read', 'caught-rollback'] as const;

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

      const keys = ['mapSet', 'mapOps', 'setOps', 'iterVisits', 'valueNodeMapWrites', 'provArrayWrites'] as const;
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
  });

  it('keeps all validation nested-batch savepoint work counters linear', { timeout: 30_000 }, () => {
    const modes = ['draft-siblings', 'lifecycle-siblings', 'mixed-siblings', 'depth3-control'] as const;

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

      const keys = ['draftMapWrites', 'mapSet', 'mapOps', 'setOps', 'iterVisits', 'arrayCopies'] as const;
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
  });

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
