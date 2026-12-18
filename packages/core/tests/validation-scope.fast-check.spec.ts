import { deepStrictEqual } from 'node:assert';
import { appendFileSync } from 'node:fs';

import fc from 'fast-check';
import { describe, it, vi } from 'vitest';

import {
  AsyncValidationService,
  CommandType,
  HiddenValueBehavior,
  ValidationRuleName,
  WtEngine,
  WtValidation,
  importStructuredData,
  type ValidationQuery,
  type ValidationScope,
} from '../src';
import { StateVersion } from '../src/core/state-version';
import { metadata, patch, rows } from './structured-fixtures';
import { referenceStatus } from './validation-reference';

const seeds = [23017, 78131, 12041, 20261217];
if (process.env.WT_SCOPE_SEED) seeds.push(Number(process.env.WT_SCOPE_SEED));
const steps = 40;
const runs = Number(process.env.WT_SCOPE_RUNS ?? 8);
const operation = fc.record({
  kind: fc.constantFrom(
    'edit',
    'budget',
    'append',
    'move',
    'remove',
    'patch',
    'import',
    'rejectEdit',
    'begin',
    'resolve',
    'toggle',
    'rollback',
    'nested',
  ),
  n: fc.nat(15),
  choice: fc.nat(7),
});
type Step = typeof operation extends fc.Arbitrary<infer T> ? T : never;
const required = { rule: ValidationRuleName.Required, message: 'Required' };
const draft = { text: '-', message: 'Finish editing' };
const list = 'a.lines';
const code = 'a.code';

async function trace(nested: boolean, operations: Step[], counts: Record<string, number>) {
  const engine = new WtEngine({ clock: () => 0, idGenerator: () => 'fixed' });
  const validation = new WtValidation(engine);
  const asyncService = new AsyncValidationService(validation, { debounceMs: 1 });
  const policy = nested ? HiddenValueBehavior.Preserve : HiddenValueBehavior.Omit;
  engine.compile(
    {
      ab: { value: '', validations: [required] },
      cap: { value: 2 },
      show: { value: true },
      [code]: { value: 'X', validations: [required], visibility: { rule: 'show', onHide: policy } },
      [list]: rows({
        name: { value: '', validations: [required], visibility: { rule: 'show', onHide: policy } },
        price: {
          value: 1,
          validations: [
            { rule: 'value <= cap', message: 'Cap' },
            { rule: '$position != 1', message: 'Order', severity: 'warning' },
          ],
        },
        total: { rule: '10 / price' },
        ...(nested ? { taxes: rows({ cost: { value: '', validations: [required] } }) } : {}),
      }),
    },
    { positionBindings: true },
  );
  engine.importState({
    version: StateVersion.Legacy,
    rowKeys: {
      [list]: [
        { key: 'X', index: 1 },
        { key: 'Y', index: 10 },
      ],
    },
    values: { show: true, cap: 2, [code]: 'X', [list + '[1].price']: 1, [list + '[10].price']: 0 },
    errors: {},
  });
  let certification: 'missing' | 'pending' | 'done' = 'missing';
  asyncService.registerAsyncValidator(code, async ({ path, value }) => ({
    path,
    valid: value === 'X',
    message: 'Denied',
  }));
  let shown = true;
  try {
    for (const { kind, n, choice } of operations) {
      const all = engine.getCollectionRows(list);
      const target = all[n % all.length];
      const root = `${list}[${target?.index}]`;
      const input = root + '.price';
      const value = n % 4;
      const count = (name: string) => {
        counts[name] = (counts[name] ?? 0) + 1;
      };
      if (kind === 'toggle') {
        shown = !shown;
        engine.dispatch({ type: CommandType.SetValue, path: 'show', payload: shown });
        if (!shown) certification = 'missing';
      } else if (kind === 'budget')
        engine.dispatch({ type: CommandType.SetValue, path: 'cap', payload: value });
      else if (kind === 'begin' && shown) {
        const node = engine.getBlackboard().get(code);
        if (node?.kind !== 'value') throw new Error('Missing code');
        void asyncService.validateAsync(code, node.value);
        certification = 'pending';
      } else if (kind === 'resolve') {
        await vi.advanceTimersByTimeAsync(1);
        if (certification === 'pending') certification = 'done';
      } else if (kind === 'import') {
        importStructuredData(
          engine,
          {
            a: {
              lines: Array.from({ length: value }, (_, price) => ({
                price,
                name: price ? 'OK' : '',
              })),
            },
          },
          patch,
        );
      } else if (kind === 'append' || !target) {
        engine.appendItem(list, { price: value });
      } else if (kind === 'remove') engine.removeItemByKey(list, target.key);
      else if (kind === 'move') engine.moveItemByKey(list, target.key, choice % all.length);
      else if (kind === 'patch')
        engine.dispatch(
          metadata(input, {
            validations: choice % 2 ? [required] : [{ rule: 'value >= cap', message: 'Min' }],
          }),
        );
      else if (kind === 'rejectEdit') validation.setDraft(choice % 2 ? code : input, draft);
      else if (kind === 'nested' && nested) {
        engine.appendItem(root + '.taxes', { cost: value ? 'ok' : '' });
      } else if (kind === 'rollback') {
        const before = engine.exportState();
        const abort = new Error('abort');
        try {
          engine.batch((dispatch) => {
            dispatch(metadata(root + '.extra', { validations: [required] }));
            dispatch({ type: CommandType.RemoveItem, path: list, index: target.index });
            throw abort;
          });
        } catch (error) {
          if (error !== abort) throw error;
        }
        deepStrictEqual(engine.exportState(), before);
      } else if (kind === 'edit' && choice % 2) {
        const payload = value ? 'X' : 'Y';
        const old = engine.getBlackboard().get(code);
        engine.dispatch({ type: CommandType.SetValue, path: code, payload });
        if (old?.kind !== 'value' || old.value !== payload) certification = 'missing';
      } else engine.dispatch({ type: CommandType.SetValue, path: input, payload: value });
      count(kind);
      count(certification);
      const live = engine.getCollectionRows(list);
      const selected = live[choice % live.length];
      const scopes: ValidationScope[] = [
        { kind: 'field', path: code },
        { kind: 'object', path: 'a' },
        { kind: 'collection', path: list },
      ];
      if (selected) {
        scopes.push({ kind: 'row', path: list, rowKey: selected.key });
        if (nested) scopes.push({ kind: 'collection', path: `${list}[${selected.index}].taxes` });
      }
      const query: ValidationQuery =
        choice === 0
          ? {}
          : {
              scopes: Array.from(
                { length: choice - 1 },
                (_, i) => scopes[(n + i) % scopes.length],
              ).filter((scope): scope is ValidationScope => scope !== undefined),
            };
      const revision = validation.getValidationStatusRevision();
      const epoch = asyncService.getPathEpoch(code);
      const prior = validation.getDrafts();
      const actual = validation.getValidationStatus(query);
      deepStrictEqual(
        actual,
        referenceStatus(validation, query, new Set(certification === 'missing' ? [code] : [])),
      );
      deepStrictEqual(
        [
          validation.getValidationStatusRevision(),
          asyncService.getPathEpoch(code),
          validation.getDrafts(),
        ],
        [revision, epoch, prior],
      );
    }
  } finally {
    engine.destroy();
  }
}

describe('scopes against a filtered full-form reference', () => {
  for (const nested of [false, true])
    it.each(seeds)(
      (nested ? 'nested' : 'sparse') + ' seed %i',
      async (seed) => {
        const counts: Record<string, number> = {};
        vi.useFakeTimers();
        try {
          await fc.assert(
            fc.asyncProperty(fc.array(operation, { minLength: steps, maxLength: steps }), (ops) =>
              trace(nested, ops, counts),
            ),
            {
              numRuns: runs,
              seed,
              ...(process.env.WT_SCOPE_PATH ? { path: process.env.WT_SCOPE_PATH } : {}),
            },
          );
          if (process.env.WT_SCOPE_COVERAGE)
            appendFileSync(
              process.env.WT_SCOPE_COVERAGE,
              JSON.stringify({ seed, steps, runs, nested, counts }) + '\n',
            );
        } finally {
          vi.useRealTimers();
        }
      },
      60000,
    );
});
