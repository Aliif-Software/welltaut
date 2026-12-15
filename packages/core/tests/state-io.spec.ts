import { describe, it, expect } from 'vitest';

import { CommandType, ErrorCode } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { HiddenValueBehavior } from '../src/core/model';
import {
  buildExportedState,
  buildFieldExplanation,
  findDependents,
  neededCollectionMaxIndex,
  presentCollectionIndices,
} from '../src/core/state-io';
import { WtValidation } from '../src/validation/wt-validation';

describe('state-io helpers', () => {
  it('preserves unkeyed ad-hoc fields without disabling flat row inference for legacy snapshots', () => {
    const engine = new WtEngine();
    const restored = new WtEngine();
    engine.compile({ base: { value: 1 } });
    expect(engine.exportState().rowKeys).toBeUndefined();
    const path = 'prices[2].rate';
    engine.dispatch({ type: CommandType.PatchMetadata, path, payload: { rule: '1 / 0' } });
    const state = engine.exportState();
    expect(state.errors[path]?.rowKey).toBeUndefined();
    restored.compile(engine.getSchema());
    restored.importState(state, { applyDefaults: false });
    expect(restored.getCollectionRows('prices')).toEqual([]);
    expect(restored.exportState()).toEqual(state);
    const legacy = { ...state };
    delete legacy.rowKeys;
    restored.importState(legacy);
    const key = restored.getCollectionRowKey('prices', 2);
    expect(key).toBeDefined();
    expect(restored.exportState().errors[path]?.rowKey).toBe(key);
    restored.destroy();
    engine.destroy();
  });

  it('orders sparse wildcard values by numeric index regardless of declaration order', () => {
    const engine = new WtEngine();
    engine.compile({
      items: { collection: { itemSchema: { value: {} } } },
      'items[10].value': { value: 10 },
      'items[2].value': { value: 2 },
      values: { rule: 'items[*].value' },
    });
    expect(engine.exportState().values.values).toEqual([2, 10]);
    engine.destroy();
  });

  it('refreshes calculation and visibility errors when only the imported key changes', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      items: {
        collection: {
          itemSchema: {
            total: { rule: '1 / 0' },
            note: {
              value: 'held',
              visibility: { rule: '1 / 0 > 0', onHide: HiddenValueBehavior.Preserve },
            },
          },
        },
      },
    });
    engine.appendItem('items');
    const key = 'saved-key';
    const change = engine.importState({
      ...engine.exportState(),
      rowKeys: { items: [{ key, index: 0 }] },
    });
    expect(engine.getCollectionRowKey('items', 0)).toBe(key);
    expect(change.errors['items[0].total']?.rowKey).toBe(key);
    expect(change.visibilityErrorChanges?.['items[0].note']?.rowKey).toBe(key);
    expect(engine.getBlackboard().get('items[0].total')).toMatchObject({ error: { rowKey: key } });
    const issues = validation.getValidationStatus().issues;
    expect(issues).toHaveLength(2);
    for (const issue of issues)
      expect(issue).toMatchObject({ rowKey: key, error: { rowKey: key } });
    engine.destroy();
  });

  it('buildExportedState separates values and errors', () => {
    const state = buildExportedState({
      a: { kind: 'value', value: 1 },
      b: {
        kind: 'error',
        error: { code: ErrorCode.EvalTypeMismatch, message: 'bad' },
      },
    });
    expect(state.version).toBe(1);
    expect(state.values).toEqual({ a: 1 });
    expect(state.errors['b']?.message).toBe('bad');
  });

  it('neededCollectionMaxIndex finds highest index per collection', () => {
    const map = neededCollectionMaxIndex({
      version: 1,
      values: {
        'items[0].q': 1,
        'items[2].q': 1,
        'other[1].x': 1,
        scalar: 3,
      },
      errors: {},
    });
    expect(map.get('items')).toBe(2);
    expect(map.get('other')).toBe(1);
  });

  it('presentCollectionIndices groups indices', () => {
    const map = presentCollectionIndices({
      version: 1,
      values: { 'items[0].a': 1, 'items[0].b': 2, 'items[1].a': 3 },
      errors: {},
    });
    expect(map.get('items')).toEqual(new Set([0, 1]));
  });

  it('findDependents matches wildcard-normalized paths without false sibling matches', () => {
    const deps = findDependents('items[0].total', [
      { path: 'subtotal', dependencies: ['items[*].total'] },
      { path: 'items[0].tax', dependencies: ['items[0].total'] },
      { path: 'items[1].tax', dependencies: ['items[1].total'] },
      { path: 'other', dependencies: ['price'] },
    ]);
    expect(deps).toEqual(['subtotal', 'items[0].tax']);
  });

  it('buildExportedState deep-clones array values', () => {
    const rawArray = [1, 2, 3];
    const state = buildExportedState({
      tags: { kind: 'value', value: rawArray },
    });
    (state.values['tags'] as number[]).push(4);
    expect(rawArray).toEqual([1, 2, 3]);
  });

  it('neededCollectionMaxIndex and presentCollectionIndices inspect both values and errors', () => {
    const state = {
      version: 1 as const,
      values: { 'items[0].a': 1 },
      errors: {
        'items[3].b': { code: ErrorCode.EvalDivisionByZero, message: 'div0' },
      },
    };
    expect(neededCollectionMaxIndex(state).get('items')).toBe(3);
    expect(presentCollectionIndices(state).get('items')).toEqual(new Set([0, 3]));
  });

  it('buildFieldExplanation fills optional fields', () => {
    const exp = buildFieldExplanation({
      path: 'total',
      field: {
        rule: 'a + b',
        visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'a > 0' },
        validations: [{ rule: 'required', message: 'req' }],
      },
      dependencies: ['a', 'b'],
      dependents: ['grand'],
      node: { kind: 'value', value: 3 },
      visible: true,
    });
    expect(exp.rule).toBe('a + b');
    expect(exp.visibilityRule).toBe('a > 0');
    expect(exp.value).toBe(3);
    expect(exp.validations).toHaveLength(1);
  });
});
