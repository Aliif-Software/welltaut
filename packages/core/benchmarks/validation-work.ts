import { appendFileSync } from 'node:fs';

import { expect } from 'vitest';

import {
  AsyncValidationService,
  CommandType,
  WtEngine,
  WtValidation,
  type ActionCommand,
  type ValidationStatus,
} from '../src';
import { RowMap } from '../src/core/row-index';
import { StateVersion } from '../src/core/state-version';
import type { Shape } from '../src/core/structured-shape';
import { ValidationReader } from '../src/validation/validation-reader';
import { measure, model } from './order-work';

export const sizes = [256, 1024, 4096];
export const target = 'items[1].meta.deep.qty';
export const first = { kind: 'row', path: 'items', rowKey: 'K0' } as const;
const qty = (i: number) => `items[${3 * i + 1}].meta.deep.qty`;
const sibling = (i: number) => `sibling[${3 * i + 1}].value`;

/** Timers are held by the caller's fake clock. Nothing settles inside a measurement. */
export function validationFixture(n: number) {
  const engine = new WtEngine();
  const validation = new WtValidation(engine);
  const calls: string[] = [];
  validation.registerValidator('countVisit', (value, { path }) => {
    calls.push(path);
    return typeof value === 'number' && value > 0;
  });
  const checked = { value: 1, validations: [{ rule: 'countVisit', message: 'Positive' }] };
  engine.compile({
    items: {
      collection: {
        itemSchema: {
          'meta.deep.qty': checked,
          name: { value: 'X' },
          line: { rule: 'meta.deep.qty * 2' },
        },
      },
    },
    sibling: { collection: { itemSchema: { value: checked } } },
    'page.form.detail.qty': checked,
    'page.form.detail.note': {},
  });
  const rows = Array.from({ length: n }, (_, i) => ({ index: 3 * i + 1, key: 'K' + i }));
  engine.importState({
    version: StateVersion.Legacy,
    rowKeys: { items: rows, sibling: rows },
    values: {},
    errors: {},
  });
  const remote = new AsyncValidationService(validation);
  let version = 1;
  let registered = 0;
  const edits = ['page.form.detail.qty', ...rows.flatMap((_, i) => [qty(i), sibling(i)])];
  function dirty(drafts = n, pending = n) {
    calls.length = 0;
    version++;
    engine.execute(edits.map((path): ActionCommand => ({ type: CommandType.SetValue, path, payload: version })));
    expect(calls).toEqual([]);
    for (let i = 0; i < n; i++) {
      const path = sibling(i);
      if (i < drafts) validation.setDraft(path, { text: '-', message: 'Number' });
      if (i >= pending) continue;
      if (i >= registered) {
        remote.registerAsyncValidator(path, async ({ path }) => ({ path, valid: true }));
        registered++;
      }
      void remote.validateAsync(path, version);
    }
    expect(calls).toEqual([]);
  }
  return { engine, validation, remote, calls, dirty };
}

export function observeValidation(
  owner: ReturnType<typeof validationFixture>,
  label: string,
  n: number,
  read: () => ValidationStatus,
) {
  const { engine, validation, calls } = owner;
  const counts = {
    lookups: 0,
    branches: 0,
    slots: 0,
    fields: 0,
    asyncReads: 0,
    siblingReads: 0,
    scans: 0,
    cacheWrites: 0,
  };
  const index = model(engine).shape.root;
  const children = new WeakSet<object>();
  const rows = new WeakSet<object>();
  function record(node: Shape) {
    if (node.children) {
      children.add(node.children);
      for (const child of node.children.values()) record(child);
    }
    if (node.rows) {
      rows.add(node.rows);
      for (const row of node.rows.values()) record(row);
    }
  }
  record(index);
  const sensitive = new WeakSet<object>([
    validation['rules'].syncResultCache,
    validation['rules'].fieldSliceCache,
    validation['inputs'].drafts,
    validation['batch'].pendingDirtyPaths,
    validation['batch'].pendingCandidatePaths,
    validation['rules'].impureValidationPaths,
    owner.remote['asyncValidators'],
    owner.remote['epochByPath'],
    owner.remote['pendingValidations'],
    owner.remote['resolvedResults'],
    owner.remote['evidence'],
  ]);
  const restore: Array<() => void> = [];
  function intercept(prototype: object, name: PropertyKey, before: (source: object, arg: unknown) => void) {
    const original: unknown = Reflect.get(prototype, name);
    if (typeof original !== 'function') throw new Error(String(name));
    restore.push(() => Reflect.set(prototype, name, original));
    Reflect.set(prototype, name, function (this: object, ...args: unknown[]) {
      before(this, args[0]);
      return Reflect.apply(original, this, args);
    });
  }
  let results = 0;
  const work = measure(engine, label, n, () => {
    try {
      for (const proto of [Map.prototype, Set.prototype]) {
        for (const name of ['get', 'has']) {
          if (!Reflect.has(proto, name)) continue;
          intercept(proto, name, (map, key) => {
            counts.lookups++;
            if (children.has(map)) counts.branches++;
            if (typeof key === 'string' && key.startsWith('sibling')) counts.siblingReads++;
          });
        }
        for (const name of ['keys', 'values', 'entries', 'forEach', Symbol.iterator])
          intercept(proto, name, (map) => {
            if (sensitive.has(map)) counts.scans++;
          });
        for (const name of ['set', 'add', 'clear', 'delete'])
          if (Reflect.has(proto, name))
            intercept(proto, name, (map) => {
              if (sensitive.has(map)) counts.cacheWrites++;
            });
      }
      intercept(RowMap.prototype, 'get', (map) => {
        if (rows.has(map)) counts.slots++;
      });
      intercept(ValidationReader.prototype, 'asyncEvidence', () => {
        counts.asyncReads++;
      });
      const countField = () => {
        counts.fields++;
      };
      intercept(WtValidation.prototype, 'validateField', countField);
      intercept(ValidationReader.prototype, 'previewResult', countField);
      results = read().results.length;
    } finally {
      for (const undo of restore.reverse()) undo();
    }
  });
  const sample = {
    ...counts,
    results,
    callbacks: calls.length,
    listed: work.listed,
    maps: work.maps,
    sets: work.sets,
    validators: work.validations,
    evaluations: work.evaluations,
    edges: work.edges,
    plans: work.plans,
    undo: work.undoOps,
    unrelated:
      work.schemaScans +
      work.rowCopies +
      work.numericRows +
      work.checkpoints +
      work.exports +
      work.resultLists +
      work.sibling,
  };
  const output = label.startsWith('preview-') ? process.env.WT_PREVIEW_COUNTS : process.env.WT_VALIDATION_COUNTS;
  if (output) appendFileSync(output, JSON.stringify({ label, n, ...sample }) + '\n');
  expect(sample.unrelated + counts.siblingReads + counts.scans).toBe(0);
  return sample;
}
