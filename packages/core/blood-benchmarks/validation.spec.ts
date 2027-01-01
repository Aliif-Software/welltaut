import { appendFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { first, sizes, target, validationFixture } from '../benchmarks/validation-work';
import { CommandType, type ValidationScope } from '../src';
import { observeTraffic } from './traffic';

const one = { kind: 'field', path: target } as const;
const object = { kind: 'object', path: 'page' } as const;
const all = { kind: 'collection', path: 'items' } as const;
const sixteen = Array.from({ length: 16 }, (_, i) => ({ ...first, rowKey: 'K' + i }));
const writes = [{ type: CommandType.SetValue, path: target, payload: 9 }] as const;
type Fixture = ReturnType<typeof validationFixture>;

function measure(owner: Fixture, scopes: ValidationScope[], preview: boolean, repeats = 1) {
  owner.calls.length = 0;
  const { result, counts } = observeTraffic(owner.engine, () => {
    const read = () =>
      preview
        ? owner.validation.withPreview([...writes], (view) => view.getValidationStatus({ scopes }))
        : owner.validation.getValidationStatus({ scopes });
    for (let i = 1; i < repeats; i++) read();
    return read();
  });
  expect(result.ready).toBe(true);
  expect(counts.snapshots + counts.siblingReads).toBe(0);
  expect(counts.projects).toBe(preview ? repeats : 0);
  return { ...counts, fields: result.results.length, callbacks: owner.calls.length };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('scope and preview work through the release ABI', () => {
  it.each([false, true])(
    'bounds field, row and overlapping collection traffic with preview=%s',
    (preview) => {
      const previous = new Map<string, ReturnType<typeof measure>>();
      for (const n of sizes) {
        const owner = validationFixture(n);
        try {
          if (preview) owner.dirty();
          function check(label: string, scopes: ValidationScope[], width: number, callbacks: number, grows = false) {
            if (!preview) owner.dirty();
            const sample = measure(owner, scopes, preview);
            expect(sample.fields).toBe(width);
            expect(sample.callbacks).toBe(callbacks);
            expect(new Set(owner.calls).size).toBe(callbacks);
            const before = previous.get(label);
            if (before) {
              if (!grows) expect(sample, label).toEqual(before);
              else
                for (const key of Object.keys(sample) as (keyof typeof sample)[])
                  expect(sample[key], label + ' ' + key).toBeLessThanOrEqual(5 * before[key]);
            }
            previous.set(label, sample);
          }
          check('field', [one], 1, 1);
          check('row', [first], 3, 1);
          check('object', [object], 2, 1);
          check('sixteen', [...sixteen, first], 48, 16);
          check('collection', [all], 3 * n + 1, n, true);
          check('combined', [first, one, all, ...sixteen, all, one], 3 * n + 1, n, true);
          expect(owner.validation.getDrafts().size).toBe(n);
          expect(owner.remote.getPendingPaths()).toHaveLength(n);
        } finally {
          owner.engine.destroy();
        }
      }
    },
    60000,
  );

  it('keeps row traffic independent of unrelated pending validators and drafts', () => {
    const owner = validationFixture(Math.max(...sizes));
    try {
      let previous;
      for (const dimension of ['drafts', 'pending']) {
        for (const n of sizes) {
          const drafts = dimension === 'drafts' ? n : 0;
          const pending = dimension === 'pending' ? n : 0;
          owner.dirty(drafts, pending);
          expect(owner.validation.getDrafts().size).toBe(drafts);
          expect(owner.remote.getPendingPaths()).toHaveLength(pending);
          const sample = measure(owner, [first], true);
          expect(owner.calls).toEqual([target]);
          if (previous) expect(sample).toEqual(previous);
          previous = sample;
        }
      }
    } finally {
      owner.engine.destroy();
    }
  }, 60000);

  it('charges a fixed amount per repeated preview against 4096 pending jobs', () => {
    const n = Math.max(...sizes);
    const owner = validationFixture(n);
    try {
      owner.dirty();
      const single = measure(owner, [first], true);
      expect(single.fields).toBe(3);
      expect(single.callbacks).toBe(1);
      for (const repeats of sizes) {
        const sample = measure(owner, [first], true, repeats);
        for (const key of ['calls', 'requestBytes', 'replyBytes', 'projects', 'callbacks'] as const)
          expect(sample[key], key).toBe(single[key] * repeats);
        expect(new Set(owner.calls)).toEqual(new Set([target]));
      }
      expect(owner.remote.getPendingPaths()).toHaveLength(n);
      expect(owner.engine.explain(target).value).toBe(2);
      if (process.env.WT_BLOOD_COUNTS)
        appendFileSync(process.env.WT_BLOOD_COUNTS, JSON.stringify({ label: 'preview-row', n, ...single }) + '\n');
    } finally {
      owner.engine.destroy();
    }
  }, 60000);
});
