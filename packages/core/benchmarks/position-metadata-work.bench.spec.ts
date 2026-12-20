import { describe, expect, it } from 'vitest';

import { CommandType, FieldMetadataKey, HiddenValueBehavior, WtEngine, WtValidation } from '../src';
import { measure, type Counts } from './order-work';

describe('incremental position metadata work', () => {
  const patchSizes = [128, 256, 512];
  const patches = {
    [FieldMetadataKey.Validations]: { validations: [{ rule: '$position >= 1', message: 'Rank' }] },
    [FieldMetadataKey.Value]: { value: 2 },
    [FieldMetadataKey.Rule]: { rule: '$position + 1' },
    [FieldMetadataKey.Visibility]: {
      visibility: { rule: '$position > 0', onHide: HiddenValueBehavior.Preserve },
    },
  };
  function checkGrowth(results: Counts[]) {
    for (const work of results) {
      expect(work.schemaScans).toBe(0);
      expect(work.rowCopies).toBeLessThanOrEqual(1);
    }
    const [small, , large] = results;
    if (!small || !large) throw new Error('Missing metadata scaling results');
    for (const key of ['schema', 'maps', 'sets'] as const) {
      expect(large[key], key).toBeLessThanOrEqual(5 * small[key]);
    }
  }

  it.each([
    [FieldMetadataKey.Validations, false],
    [FieldMetadataKey.Value, false],
    [FieldMetadataKey.Validations, true],
    [FieldMetadataKey.Value, true],
    [FieldMetadataKey.Rule, true],
    [FieldMetadataKey.Visibility, true],
  ] as const)('patches %s without repeated schema analysis (validation attached: %s)', (kind, attached) => {
    const results: Counts[] = [];
    for (const n of patchSizes) {
      const engine = new WtEngine();
      const validation = attached ? new WtValidation(engine) : undefined;
      engine.compile(
        {
          items: {
            collection: {
              itemSchema: {
                rank: { rule: '$position' },
                input: { value: 1, validations: [{ rule: '$position >= 0', message: 'Rank' }] },
              },
            },
          },
        },
        { positionBindings: true },
      );
      engine.batch((send) => {
        for (let i = 0; i < n; i++) send({ type: CommandType.AppendItem, path: 'items' });
      });
      const work = measure(engine, 'position metadata ' + kind + (attached ? ' with validation' : ''), n, () => {
        engine.batch((send) => {
          for (let i = 0; i < n; i++) {
            send({
              type: CommandType.PatchMetadata,
              path: `items[${i}].input`,
              payload: patches[kind],
            });
          }
        });
      });
      // The structural backup copies at most one root and two fields per row.
      expect(work.schema).toBeLessThanOrEqual(2 * n + 1);
      expect(engine.explain(`items[${n - 1}].rank`).value).toBe(n - 1);
      expect(engine.explain('items[0].input').value).toBe(kind === FieldMetadataKey.Value ? 2 : 1);
      if (kind === FieldMetadataKey.Rule) expect(engine.explain(`items[${n - 1}].input`).value).toBe(n);
      if (kind === FieldMetadataKey.Visibility) expect(engine.isFieldVisible('items[0].input')).toBe(false);
      if (validation) {
        expect(validation.validateField('items[0].input').valid).toBe(kind !== FieldMetadataKey.Validations);
        expect(validation.validateField(`items[${n - 1}].input`).valid).toBe(true);
        validation.destroy();
      }
      results.push(work);
      engine.destroy();
    }
    checkGrowth(results);
  });

  it.each(['implicit', 'root', 'same row'] as const)('rebinds only readers of new declarations (%s)', (scope) => {
    const results: Counts[] = [];
    for (const n of patchSizes) {
      const engine = new WtEngine();
      const validation = new WtValidation(engine);
      const input = { value: 1, validations: [{ rule: '$position >= 0', message: 'Rank' }] };
      const implicit = scope === 'implicit';
      engine.compile(
        implicit
          ? Object.fromEntries(Array.from({ length: n }, (_, i) => [`items[${i}].input`, input]))
          : { items: { collection: { itemSchema: { input } } } },
        { positionBindings: true },
      );
      if (!implicit)
        engine.batch((send) => {
          for (let i = 0; i < n; i++) send({ type: CommandType.AppendItem, path: 'items' });
        });
      const path = (i: number) =>
        implicit ? `items[${i}].position` : scope === 'root' ? `extra${i}` : `items[0].extra${i}`;
      const work = measure(engine, 'position declaration ' + scope, n, () => {
        engine.batch((send) => {
          for (let i = 0; i < n; i++) {
            send({ type: CommandType.PatchMetadata, path: path(i), payload: { value: i } });
          }
        });
      });
      expect(work.schema).toBeLessThanOrEqual(n + 1);
      expect(engine.explain(path(n - 1)).value).toBe(n - 1);
      results.push(work);
      validation.destroy();
      engine.destroy();
    }
    checkGrowth(results);
  });
});
