import { describe, expect, it, vi } from 'vitest';

import { type ValidationScope } from '../src';
import { first, observeValidation, sizes, target, validationFixture } from './validation-work';

const one = { kind: 'field', path: target } as const;
const object = { kind: 'object', path: 'page' } as const;
const all = { kind: 'collection', path: 'items' } as const;
const sixteen = Array.from({ length: 16 }, (_, i) => ({ ...first, rowKey: 'K' + i }));
type Counts = ReturnType<typeof observeValidation>;

describe('scoped validation work after bulk edits', () => {
  it('only visits selected declarations and bounds every counter separately', () => {
    vi.useFakeTimers();
    const previous = new Map<string, Counts>();
    try {
      for (const n of sizes) {
        const owner = validationFixture(n);
        try {
          function check(
            label: string,
            scopes: ValidationScope[],
            width: number,
            checks: number,
            listed = 0,
          ) {
            owner.dirty();
            const sample = observeValidation(owner, label, n, () =>
              owner.validation.getValidationStatus({ scopes }),
            );
            expect(sample.results).toBe(width);
            expect(sample.fields).toBe(width);
            expect(sample.asyncReads).toBe(width);
            expect(sample.callbacks).toBe(checks);
            expect(sample.validators).toBe(checks);
            expect(sample.listed).toBe(listed);
            expect(new Set(owner.calls).size).toBe(checks);
            expect(sample.slots).toBeLessThanOrEqual(listed + scopes.length);
            expect(sample.branches).toBeLessThanOrEqual(6 * (width + scopes.length));
            const before = previous.get(label);
            if (before) {
              if (!listed) expect(sample).toEqual(before);
              else
                for (const key of Object.keys(sample) as (keyof Counts)[])
                  expect(sample[key], label + ' ' + key).toBeLessThanOrEqual(5 * before[key]);
            }
            previous.set(label, sample);
          }
          check('field', [one], 1, 1);
          check('row', [first], 3, 1);
          check('object', [object], 2, 1);
          check('sixteen', sixteen, 3 * sixteen.length, sixteen.length);
          check('collection', [all], 3 * n + 1, n, n);
          check('combined', [first, one, all, ...sixteen, all, one], 3 * n + 1, n, n);
        } finally {
          owner.engine.destroy();
        }
      }
    } finally {
      vi.useRealTimers();
    }
  }, 60000);
});
