import { isDeepStrictEqual } from 'node:util';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { CommandOrigin, CommandType } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { WtProtocolError } from '../src/core/errors';
import { EngineHistory } from '../src/core/history';
import { type ActionCommand, HiddenValueBehavior, PrecisionMode } from '../src/core/model';
import { canonicalDecimal } from '../src/precision/decimal-input';
import { WtValidation } from '../src/validation/wt-validation';

describe('real WellTaut engine protocol invariants (fast-check)', () => {
  it('maintains exportState -> importState round-trip idempotence across random command sequences', () => {
    const schema = {
      a: { value: 0 },
      b: { value: 0 },
      flag: { value: true },
      sum: { rule: 'a + b + SUM(items[*].qty)' },
      guarded: {
        value: 10,
        visibility: { rule: 'flag', onHide: HiddenValueBehavior.Reset },
      },
      items: {
        collection: {
          itemSchema: {
            qty: { value: 1 },
            doubled: { rule: 'qty * 2' },
          },
        },
      },
    };

    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.record({
              kind: fc.constant('setNum' as const),
              field: fc.constantFrom('a', 'b', 'guarded'),
              value: fc.integer({ min: -10, max: 10 }),
            }),
            fc.record({ kind: fc.constant('setFlag' as const), value: fc.boolean() }),
            fc.record({
              kind: fc.constant('append' as const),
              qty: fc.integer({ min: 0, max: 10 }),
            }),
            fc.record({
              kind: fc.constant('remove' as const),
              idx: fc.integer({ min: 0, max: 5 }),
            }),
          ),
          { minLength: 3, maxLength: 20 },
        ),
        (ops) => {
          const source = new WtEngine();
          source.compile(schema, { schemaVersion: '1.0.0' });
          for (const op of ops) {
            if (op.kind === 'setNum') {
              source.dispatch({
                type: CommandType.SetValue,
                path: op.field,
                payload: op.value,
                origin: CommandOrigin.User,
              });
            } else if (op.kind === 'setFlag') {
              source.dispatch({
                type: CommandType.SetValue,
                path: 'flag',
                payload: op.value,
                origin: CommandOrigin.User,
              });
            } else if (op.kind === 'append') {
              source.appendItem('items', { qty: op.qty });
            } else {
              const rows = source.getCollectionRows('items');
              const row = rows[op.idx % Math.max(1, rows.length)];
              if (row) source.removeItemByKey('items', row.key);
            }
          }

          const exported1 = source.exportState();
          const replay = new WtEngine();
          replay.compile(schema, { schemaVersion: '1.0.0' });
          replay.importState(exported1);
          const exported2 = replay.exportState();

          expect(exported2).toEqual(exported1);
          expect(replay.getBlackboard().snapshot()).toEqual(source.getBlackboard().snapshot());
          expect(replay.getCollectionRows('items')).toEqual(source.getCollectionRows('items'));
          expect(replay.evaluateVisibility()).toEqual(source.evaluateVisibility());

          source.destroy();
          replay.destroy();
        },
      ),
      { numRuns: 40 },
    );
  });

  it('guarantees preview() never mutates live state and matches subsequent execute() diffs', () => {
    const schema = {
      a: { value: 1 },
      b: { value: 2 },
      flag: { value: true },
      sum: { rule: 'a + b + SUM(items[*].qty)' },
      note: {
        value: 'hi',
        visibility: { rule: 'flag', onHide: HiddenValueBehavior.Preserve },
      },
      resetField: {
        value: 5,
        visibility: { rule: 'flag', onHide: HiddenValueBehavior.Reset },
      },
      items: {
        collection: {
          itemSchema: {
            qty: { value: 1 },
          },
        },
      },
    };

    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.record({
              kind: fc.constant('setNum' as const),
              field: fc.constantFrom('a', 'b', 'resetField'),
              value: fc.integer({ min: -5, max: 5 }),
            }),
            fc.record({ kind: fc.constant('setFlag' as const), value: fc.boolean() }),
            fc.record({
              kind: fc.constant('append' as const),
              qty: fc.integer({ min: 1, max: 5 }),
            }),
            fc.record({
              kind: fc.constant('remove' as const),
              idx: fc.integer({ min: 0, max: 3 }),
            }),
          ),
          { minLength: 1, maxLength: 6 },
        ),
        (candidateOps) => {
          const engine = new WtEngine();
          engine.compile(schema);
          engine.appendItem('items', { qty: 3 });

          const history = new EngineHistory(engine);
          history.attach();
          let emissions = 0;
          engine.subscribe(() => {
            emissions += 1;
          });

          const beforeSnapshot = engine.getBlackboard().snapshot();
          const beforeExport = engine.exportState();
          const beforeVisibility = engine.evaluateVisibility();
          const beforeRows = engine.getCollectionRows('items');
          const beforeHistory = history.getSnapshot();

          const commands: ActionCommand[] = [];
          for (const op of candidateOps) {
            if (op.kind === 'setNum') {
              commands.push({
                type: CommandType.SetValue,
                path: op.field,
                payload: op.value,
                origin: CommandOrigin.User,
              });
            } else if (op.kind === 'setFlag') {
              commands.push({
                type: CommandType.SetValue,
                path: 'flag',
                payload: op.value,
                origin: CommandOrigin.User,
              });
            } else if (op.kind === 'append') {
              commands.push({
                type: CommandType.AppendItem,
                path: 'items',
                payload: { qty: op.qty },
                origin: CommandOrigin.User,
              });
            } else {
              commands.push({
                type: CommandType.RemoveItem,
                path: 'items',
                index: op.idx,
                origin: CommandOrigin.User,
              });
            }
          }

          const previewCs = engine.preview(commands);

          expect(emissions).toBe(0);
          expect(engine.getBlackboard().snapshot()).toEqual(beforeSnapshot);
          expect(engine.exportState()).toEqual(beforeExport);
          expect(engine.evaluateVisibility()).toEqual(beforeVisibility);
          expect(engine.getCollectionRows('items')).toEqual(beforeRows);
          expect(history.getSnapshot()).toEqual(beforeHistory);

          const actualCs = engine.execute(commands);
          expect(actualCs.changes).toEqual(previewCs.changes);
          expect(actualCs.errors).toEqual(previewCs.errors);
          expect(actualCs.deletedPaths).toEqual(previewCs.deletedPaths);
          expect(actualCs.visibilityChanges).toEqual(previewCs.visibilityChanges);

          history.detach();
          engine.destroy();
        },
      ),
      { numRuns: 40 },
    );
  });

  it('preserves nested collection structural invariants, rollback, and round-trip exportState()', () => {
    const nestedSchema = {
      groups: {
        collection: {
          itemSchema: {
            label: { value: 'G' },
            items: {
              collection: {
                itemSchema: {
                  qty: { value: 1 },
                },
              },
            },
          },
        },
      },
      grandTotal: { rule: 'SUM(groups[*].items[*].qty)' },
    };

    const opArb = fc.oneof(
      fc.record({
        kind: fc.constant('appendGroup' as const),
        seed: fc.integer({ min: 1, max: 9 }),
      }),
      fc.record({
        kind: fc.constant('removeGroup' as const),
        slot: fc.integer({ min: 0, max: 4 }),
      }),
      fc.record({
        kind: fc.constant('appendChild' as const),
        groupSlot: fc.integer({ min: 0, max: 4 }),
        qty: fc.integer({ min: -10, max: 20 }),
      }),
      fc.record({
        kind: fc.constant('removeChild' as const),
        groupSlot: fc.integer({ min: 0, max: 4 }),
        childSlot: fc.integer({ min: 0, max: 4 }),
      }),
      fc.record({
        kind: fc.constant('setChild' as const),
        groupSlot: fc.integer({ min: 0, max: 4 }),
        childSlot: fc.integer({ min: 0, max: 4 }),
        qty: fc.integer({ min: -10, max: 20 }),
      }),
      fc.record({
        kind: fc.constant('rollbackBatch' as const),
        groupSlot: fc.integer({ min: 0, max: 4 }),
        qty: fc.integer({ min: 1, max: 15 }),
      }),
    );

    fc.assert(
      fc.property(fc.array(opArb, { minLength: 1, maxLength: 20 }), (ops) => {
        const engine = new WtEngine();
        engine.compile(nestedSchema);

        for (const op of ops) {
          const groupRows = engine.getCollectionRows('groups');

          if (op.kind === 'appendGroup') {
            engine.appendItem('groups', { label: `G-${op.seed}` });
          } else if (op.kind === 'removeGroup') {
            const target = groupRows[op.slot % Math.max(groupRows.length, 1)];
            if (target) {
              engine.removeItem('groups', target.index);
            }
          } else if (op.kind === 'appendChild') {
            const targetGroup = groupRows[op.groupSlot % Math.max(groupRows.length, 1)];
            if (targetGroup) {
              engine.appendItem(`groups[${targetGroup.index}].items`, { qty: op.qty });
            }
          } else if (op.kind === 'removeChild') {
            const targetGroup = groupRows[op.groupSlot % Math.max(groupRows.length, 1)];
            if (targetGroup) {
              const itemsPath = `groups[${targetGroup.index}].items`;
              const childRows = engine.getCollectionRows(itemsPath);
              const targetChild = childRows[op.childSlot % Math.max(childRows.length, 1)];
              if (targetChild) {
                engine.removeItem(itemsPath, targetChild.index);
              }
            }
          } else if (op.kind === 'setChild') {
            const targetGroup = groupRows[op.groupSlot % Math.max(groupRows.length, 1)];
            if (targetGroup) {
              const itemsPath = `groups[${targetGroup.index}].items`;
              const childRows = engine.getCollectionRows(itemsPath);
              const targetChild = childRows[op.childSlot % Math.max(childRows.length, 1)];
              if (targetChild) {
                engine.dispatch({
                  type: CommandType.SetValue,
                  path: `${itemsPath}[${targetChild.index}].qty`,
                  payload: op.qty,
                  origin: CommandOrigin.User,
                });
              }
            }
          } else {
            const beforeRows = engine.getCollectionRows('groups');
            const beforeChildren = new Map(
              beforeRows.map((row) => [row.index, engine.getCollectionRows(`groups[${row.index}].items`)]),
            );
            const beforeSnapshot = engine.getBlackboard().snapshot();
            const beforeExport = engine.exportState();

            let threw = false;
            try {
              engine.batch((dispatch) => {
                dispatch({
                  type: CommandType.AppendItem,
                  path: 'groups',
                  payload: { label: 'rolled-back' },
                  origin: CommandOrigin.User,
                });
                const firstGroup = beforeRows[op.groupSlot % Math.max(beforeRows.length, 1)];
                if (firstGroup) {
                  dispatch({
                    type: CommandType.AppendItem,
                    path: `groups[${firstGroup.index}].items`,
                    payload: { qty: op.qty },
                    origin: CommandOrigin.User,
                  });
                  if (beforeRows.length > 1) {
                    dispatch({
                      type: CommandType.RemoveItem,
                      path: 'groups',
                      index: firstGroup.index,
                      origin: CommandOrigin.User,
                    });
                  }
                }
                dispatch({
                  type: CommandType.SetValue,
                  path: 'grandTotal',
                  payload: 999,
                  origin: CommandOrigin.User,
                });
              });
            } catch (error) {
              threw = true;
              expect(error).toBeInstanceOf(WtProtocolError);
            }

            expect(threw).toBe(true);
            expect(engine.getCollectionRows('groups')).toEqual(beforeRows);
            for (const row of beforeRows) {
              expect(engine.getCollectionRows(`groups[${row.index}].items`)).toEqual(beforeChildren.get(row.index));
            }
            expect(engine.getBlackboard().snapshot()).toEqual(beforeSnapshot);
            expect(engine.exportState()).toEqual(beforeExport);
          }

          // Zero zombie descendant paths and exact grandTotal aggregate check
          const liveGroupRows = engine.getCollectionRows('groups');
          const liveGroupIndices = new Set(liveGroupRows.map((row) => row.index));
          const liveChildPathsByGroup = new Map<number, Set<number>>();
          let expectedSum = 0;

          for (const row of liveGroupRows) {
            const itemsPath = `groups[${row.index}].items`;
            const childRows = engine.getCollectionRows(itemsPath);
            liveChildPathsByGroup.set(row.index, new Set(childRows.map((child) => child.index)));
            for (const child of childRows) {
              const qtyNode = engine.getBlackboard().get(`${itemsPath}[${child.index}].qty`);
              expect(qtyNode?.kind).toBe('value');
              if (qtyNode?.kind === 'value') {
                expectedSum += Number(qtyNode.value);
              }
            }
          }

          const currentSchema = engine.getSchema();
          for (const schemaPath of Object.keys(currentSchema)) {
            const groupMatch = schemaPath.match(/^groups\[(\d+)\]/);
            if (groupMatch?.[1] !== undefined) {
              const gIdx = Number(groupMatch[1]);
              expect(liveGroupIndices.has(gIdx)).toBe(true);
              const childMatch = schemaPath.match(/^groups\[\d+\]\.items\[(\d+)\]/);
              if (childMatch?.[1] !== undefined) {
                const cIdx = Number(childMatch[1]);
                expect(liveChildPathsByGroup.get(gIdx)?.has(cIdx)).toBe(true);
              }
            }
          }

          expect(engine.getBlackboard().get('grandTotal')).toEqual({
            kind: 'value',
            value: expectedSum,
          });
        }

        // Round-trip exportState() -> fresh importState() equivalence
        const exported = engine.exportState();
        const cloned = new WtEngine();
        cloned.compile(nestedSchema);
        cloned.importState(exported);

        expect(cloned.getCollectionRows('groups')).toEqual(engine.getCollectionRows('groups'));
        for (const row of engine.getCollectionRows('groups')) {
          const itemsPath = `groups[${row.index}].items`;
          expect(cloned.getCollectionRows(itemsPath)).toEqual(engine.getCollectionRows(itemsPath));
        }
        expect(cloned.getBlackboard().snapshot()).toEqual(engine.getBlackboard().snapshot());
        expect(cloned.exportState()).toEqual(exported);

        cloned.destroy();
        engine.destroy();
      }),
      { numRuns: 35 },
    );
  });
});

const HistoryEdit = {
  Append: CommandType.AppendItem,
  Replace: 'replace',
  Remove: CommandType.RemoveItem,
  Edit: CommandType.SetValue,
  PatchRule: 'patchRule',
  PatchValidator: 'patchValidator',
  AddField: 'addField',
  Undo: 'undo',
  Redo: 'redo',
  RoundTrip: 'roundTrip',
} as const;

describe('Decimal history and portable snapshots', () => {
  it('replays mixed runtime edits, row identities and diagnostics exactly', () => {
    const precision = PrecisionMode.Decimal;
    const schema = {
      items: {
        collection: {
          itemSchema: {
            price: { precision, value: '0' },
            line: { rule: 'price * 2' },
            ratio: { rule: '1 / price' },
          },
        },
      },
      total: { rule: 'SUM(items[*].line) + 0.1 + 0.2' },
    };
    const operation = fc.record({
      kind: fc.constantFrom(...Object.values(HistoryEdit)),
      slot: fc.nat(5),
      cents: fc.oneof(fc.constant(0), fc.integer({ min: -10000, max: 10000 })),
    });
    fc.assert(
      fc.property(fc.array(operation, { minLength: 8, maxLength: 24 }), (steps) => {
        const engine = new WtEngine();
        const validation = new WtValidation(engine);
        engine.compile(schema);
        const history = new EngineHistory(engine);
        history.attach();
        const capture = () => ({
          schema: engine.getSchema(),
          state: engine.exportState(),
          errors: validation.getValidationStatus().errorsByPath,
        });
        const past: ReturnType<typeof capture>[] = [];
        const future: ReturnType<typeof capture>[] = [];
        const check = () => {
          const snapshot = capture();
          const { state } = snapshot;
          // Sum in integer cents independently of the engine's expression evaluator.
          let totalCents = 30n;
          for (const { key, index } of engine.getCollectionRows('items')) {
            const prefix = `items[${index}]`;
            const price = state.values[`${prefix}.price`];
            if (typeof price !== 'string') throw new Error(`Expected a Decimal price at ${prefix}`);
            const [whole, fraction = ''] = price.split('.');
            const cents = BigInt(`${whole}${fraction.padEnd(2, '0')}`);
            const factor = snapshot.schema[`${prefix}.line`]?.rule === 'price * 3' ? 3n : 2n;
            totalCents += cents * factor;
            if (cents === 0n) {
              const path = `${prefix}.ratio`;
              expect(state.errors[path]?.rowKey).toBe(key);
              expect(validation.getValidationStatus([path]).issues).toContainEqual(
                expect.objectContaining({
                  path,
                  rowKey: key,
                  error: expect.objectContaining({ rowKey: key }),
                }),
              );
            }
          }
          expect(state.values.total).toBe(canonicalDecimal(`${totalCents}e-2`));
          const fresh = new WtEngine();
          const freshValidation = new WtValidation(fresh);
          try {
            // Version 1 carries state only. Recreate runtime declarations from the live schema.
            fresh.compile(snapshot.schema);
            fresh.importState(JSON.parse(JSON.stringify(state)), { applyDefaults: false });
            expect(fresh.exportState()).toEqual(state);
            expect(fresh.getBlackboard().snapshot()).toEqual(engine.getBlackboard().snapshot());
            expect(freshValidation.getValidationStatus().errorsByPath).toEqual(snapshot.errors);
          } finally {
            fresh.destroy();
          }
        };
        try {
          check();
          for (const { kind, slot, cents } of steps) {
            const before = capture();
            const rows = engine.getCollectionRows('items');
            const row = rows[slot % Math.max(1, rows.length)];
            const price = canonicalDecimal(`${cents}e-2`);
            if (kind === HistoryEdit.Undo || kind === HistoryEdit.Redo) {
              const undo = kind === HistoryEdit.Undo;
              const target = (undo ? past : future).pop();
              expect(undo ? history.undo() : history.redo()).toBe(target !== undefined);
              if (target) (undo ? future : past).push(before);
              expect(capture()).toEqual(target ?? before);
            } else {
              if (kind === HistoryEdit.RoundTrip) {
                engine.importState(before.state, { applyDefaults: false });
                expect(capture()).toEqual(before);
              } else if (!row || kind === HistoryEdit.Append) {
                engine.appendItem('items', { price });
              } else {
                const prefix = `items[${row.index}]`;
                if (kind === HistoryEdit.Remove) engine.removeItemByKey('items', row.key);
                if (kind === HistoryEdit.Replace) {
                  engine.batch(() => {
                    engine.removeItemByKey('items', row.key);
                    engine.appendItem('items', { price });
                  });
                }
                if (kind === HistoryEdit.Edit)
                  engine.dispatch({
                    type: CommandType.SetValue,
                    path: `${prefix}.price`,
                    payload: price,
                  });
                if (kind === HistoryEdit.PatchRule)
                  engine.dispatch({
                    type: CommandType.PatchMetadata,
                    path: `${prefix}.line`,
                    payload: { rule: 'price * 3' },
                  });
                if (kind === HistoryEdit.PatchValidator)
                  engine.dispatch({
                    type: CommandType.PatchMetadata,
                    path: `${prefix}.price`,
                    payload: {
                      validations: [{ rule: 'value > 0', message: 'Expected a positive price' }],
                    },
                  });
                if (kind === HistoryEdit.AddField)
                  engine.dispatch({
                    type: CommandType.PatchMetadata,
                    path: `${prefix}.fee`,
                    payload: { precision, value: price },
                  });
              }
              const after = capture();
              if (!isDeepStrictEqual(before, after)) {
                past.push(before);
                future.length = 0;
              }
            }
            expect(history.depth()).toEqual({ undo: past.length, redo: future.length });
            check();
          }
          while (past.length) {
            expect(history.undo()).toBe(true);
            expect(capture()).toEqual(past.pop());
          }
        } finally {
          history.detach();
          engine.destroy();
        }
      }),
      { numRuns: 40 },
    );
  });
});
