import { deepStrictEqual } from 'node:assert';
import { appendFileSync } from 'node:fs';

import fc from 'fast-check';
import { describe, it } from 'vitest';

import {
  CommandType,
  HiddenValueBehavior,
  ValidationRuleName,
  WtValidation,
  type ActionCommand,
  type EngineValue,
  type ValidationQuery,
  type ValidationScope,
  type WtSchema,
} from '../src';
import { StateVersion } from '../src/core/state-version';
import { metadata, rows, setup } from './structured-fixtures';
import { referenceStatus } from './validation-reference';

const seeds = [30259, 48017, 71707, 20261218];
if (process.env.WT_PREVIEW_SEED) seeds.push(Number(process.env.WT_PREVIEW_SEED));
const runs = Number(process.env.WT_PREVIEW_RUNS ?? 5);
const steps = 40;
const operation = fc.record({
  kind: fc.constantFrom(
    'edit',
    'append',
    'move',
    'remove',
    'replace',
    'toggle',
    'pattern',
    'patch',
    'nested',
    'delete',
    'resetField',
    'rejectEdit',
    'budget',
    'equal',
  ),
  index: fc.nat(31),
  n: fc.nat(8),
  choice: fc.nat(7),
  draft: fc.boolean(),
});
type Step = typeof operation extends fc.Arbitrary<infer T> ? T : never;
const list = 'a.items';
const draft = { text: '3.', message: 'Finish typing', code: 'partial' };
const required = { rule: ValidationRuleName.Required, message: 'Missing' };
const set = (path: string, payload: EngineValue): ActionCommand => ({
  type: CommandType.SetValue,
  path,
  payload,
});

function trace(nested: boolean, ops: Step[], counts: Record<string, number>) {
  const onHide = nested ? HiddenValueBehavior.Reset : HiddenValueBehavior.Omit;
  const schema: WtSchema = {
    show: { value: true },
    cap: { value: 4 },
    source: { value: '^[A-Z]{2}$' },
    ab: { value: '', validations: [required] },
    'a.note': {
      value: '',
      validations: [required],
      visibility: { rule: 'show', onHide: HiddenValueBehavior.Preserve },
    },
    [list]: rows({
      sku: {
        value: 'OK',
        validations: [required, { rule: 'MATCH(value, source)', message: 'Invalid code' }],
        visibility: { rule: 'show', onHide },
      },
      qty: {
        value: 1,
        validations: [
          { rule: 'positive', message: 'Positive' },
          { rule: 'value <= cap', message: 'Over budget' },
          { rule: '$position != 1', message: 'Second', severity: 'warning' },
        ],
      },
      rate: { rule: '8 / qty' },
      label: { value: '', visibility: { rule: '1 / qty > 0', onHide }, validations: [required] },
      ...(nested
        ? {
            fees: rows({
              charge: {
                value: 1,
                validations: [{ rule: 'value <= $parent.qty', message: 'Charge' }],
              },
            }),
          }
        : {}),
    }),
  };
  const settings = { clock: () => 0, idGenerator: () => 'fixed' };
  const seed = setup(schema, settings);
  seed.importState({
    version: StateVersion.Legacy,
    rowKeys: {
      [list]: [
        { key: 'first', index: 1 },
        { key: 'last', index: 10 },
      ],
    },
    values: {
      show: true,
      cap: 4,
      source: '^[A-Z]{2}$',
      [list + '[1].qty']: 1,
      [list + '[10].qty']: 4,
    },
    errors: {},
  });
  // Start both engines from the same wire version. A legacy import can allocate
  // provisional row keys before installing the saved non-numeric identities.
  const engine = setup(schema, settings);
  engine.importState(seed.exportState(), { applyDefaults: false });
  seed.destroy();
  const clone = setup(schema, settings);
  clone.importState(engine.exportState(), { applyDefaults: false });
  const validation = new WtValidation(engine),
    committed = new WtValidation(clone);
  for (const owner of [validation, committed])
    owner.registerValidator('positive', (value) => typeof value === 'number' && value > 0);
  // Commit each trace prefix to both owners to preserve the row allocator even after retirements.
  try {
    for (const { kind, index, n, choice, draft: reject } of ops) {
      const before = engine.exportState();
      deepStrictEqual(clone.exportState(), before);
      const rowsBefore = engine.getPresentationRows(list);
      const target = rowsBefore[index % rowsBefore.length];
      const root = list + '[' + target?.index + ']';
      const qty = root + '.qty';
      const sku = root + '.sku';
      const commands: ActionCommand[] = [];
      if (target && (reject || kind === 'rejectEdit' || kind === 'equal')) {
        const path = kind === 'equal' || choice % 2 === 0 ? qty : sku;
        for (const owner of [validation, committed]) owner.setDraft(path, draft);
      }
      const resolved = !target ? 'append' : kind;
      counts[resolved] = (counts[resolved] ?? 0) + 1;
      if (!target || kind === 'append')
        commands.push({
          type: CommandType.AppendItem,
          path: list,
          payload: { qty: n, sku: n % 2 ? 'OK' : '' },
        });
      else if (kind === 'move')
        commands.push({
          type: CommandType.MoveItem,
          path: list,
          rowKey: target.key,
          toPosition: choice % rowsBefore.length,
        });
      else if (kind === 'remove' || kind === 'replace') {
        commands.push({ type: CommandType.RemoveItem, path: list, index: target.index });
        if (kind === 'replace')
          commands.push({ type: CommandType.AppendItem, path: list, payload: { qty: n } });
      } else if (kind === 'toggle') commands.push(set('show', !before.values.show));
      else if (kind === 'pattern')
        commands.push(set('source', choice % 2 ? '[' : '^[A-Z]{2}$'), set(sku, n % 2 ? 'OK' : '1'));
      else if (kind === 'patch')
        commands.push(
          metadata(qty, {
            validations: choice % 2 ? [required] : [{ rule: 'value >= cap', message: 'Minimum' }],
          }),
        );
      else if (kind === 'nested' && nested)
        commands.push({
          type: CommandType.AppendItem,
          path: root + '.fees',
          payload: { charge: n },
        });
      else if (kind === 'delete') commands.push({ type: CommandType.Delete, path: qty });
      else if (kind === 'resetField') commands.push({ type: CommandType.Reset, path: qty });
      else if (kind === 'budget') commands.push(set('cap', n), set(qty, choice));
      else if (kind === 'equal') commands.push(set(qty, before.values[qty] ?? 1));
      else if (kind !== 'rejectEdit') commands.push(set(qty, n), set(sku, n % 2 ? 'OK' : ''));
      const priorDrafts = validation.getDrafts();
      const revision = validation.getValidationStatusRevision();
      clone.execute(commands);
      const live = clone.getPresentationRows(list);
      const selected = live[n % live.length];
      const candidates: ValidationScope[] = [
        { kind: 'field', path: 'a.note' },
        { kind: 'collection', path: list },
        { kind: 'object', path: 'a' },
      ];
      if (selected) {
        const item = list + '[' + selected.index + ']';
        candidates.unshift(
          { kind: 'row', path: list, rowKey: selected.key },
          { kind: 'field', path: item + '.qty' },
        );
        if (nested) candidates.push({ kind: 'collection', path: item + '.fees' });
      }
      const query: ValidationQuery = {
        scopes: Array.from(
          { length: choice },
          (_, i) => candidates[(index + i) % candidates.length],
        ).filter((scope): scope is ValidationScope => scope !== undefined),
      };
      const expected = referenceStatus(committed, query);
      const full = referenceStatus(committed, {});
      const staged = validation.withPreview(commands, (view) => ({
        scoped: view.getValidationStatus(query),
        full: view.getValidationStatus(),
        order: view.getPresentationRows(list),
      }));
      deepStrictEqual(staged.scoped, expected);
      deepStrictEqual(staged.full, full);
      deepStrictEqual(staged.order, live);
      deepStrictEqual(engine.exportState(), before);
      deepStrictEqual(validation.getDrafts(), priorDrafts);
      deepStrictEqual(validation.getValidationStatusRevision(), revision);
      engine.execute(commands);
      deepStrictEqual(validation.getDrafts(), committed.getDrafts());
    }
  } finally {
    engine.destroy();
    clone.destroy();
  }
}

describe('preview compared with a separate engine and enumerated committed schema', () => {
  for (const nested of [false, true])
    it.each(seeds)(
      (nested ? 'nested' : 'sparse') + ' seed %i',
      (seed) => {
        const counts: Record<string, number> = {};
        fc.assert(
          fc.property(fc.array(operation, { minLength: steps, maxLength: steps }), (ops) =>
            trace(nested, ops, counts),
          ),
          {
            numRuns: runs,
            seed,
            ...(process.env.WT_PREVIEW_PATH ? { path: process.env.WT_PREVIEW_PATH } : {}),
          },
        );
        if (process.env.WT_PREVIEW_COVERAGE)
          appendFileSync(
            process.env.WT_PREVIEW_COVERAGE,
            JSON.stringify({ seed, steps, runs, nested, counts }) + '\n',
          );
      },
      60000,
    );
});
