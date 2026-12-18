import { describe, expect, it, vi } from 'vitest';

import { CommandType, type ValidationScope, type ValidationStatus } from '../src';
import { first, observeValidation, sizes, target, validationFixture } from './validation-work';

const commands = [{ type: CommandType.SetValue, path: target, payload: 9 }] as const;
const all = { kind: 'collection', path: 'items' } as const;
const sixteen = Array.from({ length: 16 }, (_, i) => ({ ...first, rowKey: 'K' + i }));
type Sample = ReturnType<typeof observeValidation>;

function compare(before: Sample, sample: Sample) {
  for (const key of Object.keys(sample) as (keyof Sample)[])
    expect(sample[key], key).toBeLessThanOrEqual(5 * before[key]);
}

describe('staged validation work with unrelated dirty fields, drafts and pending requests', () => {
  it('bounds one row and overlapping rows independently of form size', () => {
    vi.useFakeTimers();
    const previous = new Map<string, Sample>();
    try {
      for (const n of sizes) {
        const owner = validationFixture(n);
        try {
          owner.dirty();
          function check(
            label: string,
            scopes: readonly ValidationScope[],
            count: number,
            listed = 0,
          ) {
            owner.calls.length = 0;
            const sample = observeValidation(owner, label, n, () =>
              owner.validation.withPreview([...commands], (view) =>
                view.getValidationStatus({ scopes }),
              ),
            );
            const width = 3 * count + (listed ? 1 : 0);
            expect(sample.results).toBe(width);
            expect(sample.fields).toBe(width);
            expect(sample.asyncReads).toBe(width);
            expect(sample.callbacks).toBe(count);
            expect(sample.validators).toBe(count);
            expect(sample.cacheWrites).toBe(0);
            expect(new Set(owner.calls).size).toBe(count);
            expect(owner.calls).toContain(target);
            expect(sample.listed).toBe(listed);
            expect(sample.evaluations).toBe(1);
            expect(sample.branches).toBeLessThanOrEqual(6 * (width + scopes.length));
            const before = previous.get(label);
            if (before) {
              if (!listed) expect(sample).toStrictEqual(before);
              else compare(before, sample);
            }
            previous.set(label, sample);
          }
          check('preview-row', [first], 1);
          check('preview-sixteen', [...sixteen, first], sixteen.length);
          check('preview-collection', [first, all, ...sixteen, all], n, n);
          expect(owner.validation.getDrafts().size).toBe(n);
          expect(owner.remote.getPendingPaths()).toHaveLength(n);
        } finally {
          owner.engine.destroy();
        }
      }
    } finally {
      vi.useRealTimers();
    }
  }, 60000);

  it('keeps the same row work when only drafts or only pending checks grow', () => {
    vi.useFakeTimers();
    const owner = validationFixture(Math.max(...sizes));
    try {
      let before: Sample | undefined;
      for (const dimension of ['drafts', 'pending']) {
        for (const n of sizes) {
          const drafts = dimension === 'drafts' ? n : 0;
          const pending = dimension === 'pending' ? n : 0;
          owner.dirty(drafts, pending);
          expect(owner.validation.getDrafts().size).toBe(drafts);
          expect(owner.remote.getPendingPaths()).toHaveLength(pending);
          const sample = observeValidation(owner, 'preview-' + dimension, n, () =>
            owner.validation.withPreview([...commands], (view) =>
              view.getValidationStatus({ scopes: [first] }),
            ),
          );
          expect(owner.calls).toEqual([target]);
          expect(sample.fields).toBe(3);
          expect(sample.cacheWrites).toBe(0);
          if (before) expect(sample).toStrictEqual(before);
          before = sample;
        }
      }
    } finally {
      owner.engine.destroy();
      vi.useRealTimers();
    }
  }, 60000);

  it('does constant work per projection against a fixed large owner', () => {
    vi.useFakeTimers();
    const n = Math.max(...sizes);
    const owner = validationFixture(n);
    try {
      owner.dirty();
      let before: Sample | undefined;
      const query = { scopes: [first] };
      for (const repeats of sizes) {
        owner.calls.length = 0;
        const sample = observeValidation(owner, 'preview-repeat', repeats, () => {
          let last: ValidationStatus | undefined;
          for (let i = 0; i < repeats; i++) {
            last = owner.validation.withPreview([...commands], (view) =>
              view.getValidationStatus(query),
            );
          }
          if (!last?.ready) throw new Error('Expected the final preview to be ready');
          return last;
        });
        expect(sample.callbacks).toBe(repeats);
        expect(sample.validators).toBe(repeats);
        expect(sample.fields).toBe(3 * repeats);
        expect(sample.evaluations).toBe(repeats);
        expect(sample.cacheWrites + sample.listed).toBe(0);
        expect(new Set(owner.calls)).toEqual(new Set([target]));
        if (before) compare(before, sample);
        before = sample;
      }
      expect(owner.remote.getPendingPaths()).toHaveLength(n);
    } finally {
      owner.engine.destroy();
      vi.useRealTimers();
    }
  }, 60000);
});
