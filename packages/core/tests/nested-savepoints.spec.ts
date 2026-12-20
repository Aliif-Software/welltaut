import { describe, expect, it, vi } from 'vitest';

import {
  CommandOrigin,
  CommandType,
  ErrorCode,
  FieldMetadataKey,
  HiddenValueBehavior,
  PrecisionMode,
  ValidationRuleName,
  WtEngine,
  WtValidation,
} from '../src';
import { subscribeAdapter } from '../src/adapter';
import { NOTIFY_VALIDATION_STATUS, STAGE_ASYNC } from '../src/validation/validation-internal';

class ExpectedRollbackError extends Error {
  constructor(message = 'expected rollback') {
    super(message);
    this.name = 'ExpectedRollbackError';
  }
}

describe('nested savepoint undo-journal semantics', () => {
  it('restores indexed precision baseline by map identity across nested flush and replacement', () => {
    const createEngine = () => {
      const engine = new WtEngine();
      engine.compile({
        rate: { value: '0' },
        items: {
          collection: {
            itemSchema: { line: { rule: 'rate * 2' } },
          },
        },
        total: { rule: 'SUM(items[*].line) + 0.1 + 0.2' },
      });
      return engine;
    };
    const patch = (engine: WtEngine, precision: PrecisionMode) =>
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path: 'rate',
        payload: { [FieldMetadataKey.Precision]: precision },
        origin: CommandOrigin.User,
      });

    // 1. Exact reproduction with staged and committed reads.
    const engine = createEngine();
    expect(engine.explain('total').value).toBe(0.1 + 0.2);
    const rollback = new ExpectedRollbackError('expected child rollback');
    let caught = false;
    engine.batch(() => {
      patch(engine, PrecisionMode.Decimal);
      try {
        engine.batch(() => {
          engine.evaluateVisibility();
          expect(engine.explain('total').value).toBe('0.3');
          patch(engine, PrecisionMode.Standard);
          expect(engine.explain('total').value).toBe(0.1 + 0.2);
          throw rollback;
        });
      } catch (error) {
        if (error !== rollback) throw error;
        caught = true;
      }
      expect(caught).toBe(true);
      expect(engine.explain('total').value).toBe('0.3');
    });
    expect(engine.explain('total').value).toBe('0.3');
    engine.destroy();

    // 2. Variant with no staged read after child rollback.
    const engineNoRead = createEngine();
    caught = false;
    engineNoRead.batch(() => {
      patch(engineNoRead, PrecisionMode.Decimal);
      try {
        engineNoRead.batch(() => {
          engineNoRead.evaluateVisibility();
          patch(engineNoRead, PrecisionMode.Standard);
          engineNoRead.explain('total');
          throw rollback;
        });
      } catch (error) {
        if (error !== rollback) throw error;
        caught = true;
      }
      expect(caught).toBe(true);
    });
    expect(engineNoRead.explain('total').value).toBe('0.3');
    engineNoRead.destroy();

    // 3. Depth-3 commit of replaced baseline, repeated flushes, absent-to-present, and ancestor rollback.
    const engineDeep = createEngine();
    let midCaught = false;
    engineDeep.batch(() => {
      // Baseline initially absent; depth-2 creates first baseline then grandchild replaces it twice.
      try {
        engineDeep.batch(() => {
          engineDeep.evaluateVisibility();
          patch(engineDeep, PrecisionMode.Decimal);
          engineDeep.evaluateVisibility();
          expect(engineDeep.explain('total').value).toBe('0.3');
          engineDeep.batch(() => {
            patch(engineDeep, PrecisionMode.Standard);
            expect(engineDeep.explain('total').value).toBe(0.1 + 0.2);
            engineDeep.evaluateVisibility();
            patch(engineDeep, PrecisionMode.Decimal);
            expect(engineDeep.explain('total').value).toBe('0.3');
          });
          throw rollback;
        });
      } catch (error) {
        if (error !== rollback) throw error;
        midCaught = true;
      }
      expect(midCaught).toBe(true);
      expect(engineDeep.explain('total').value).toBe(0.1 + 0.2);
      // After rollback from absent baseline, patching to Decimal still promotes cleanly.
      patch(engineDeep, PrecisionMode.Decimal);
    });
    expect(engineDeep.explain('total').value).toBe('0.3');
    engineDeep.destroy();
  });

  it('restores removed-row precision baselines across nested collection removal and rollback', () => {
    const engine = new WtEngine({ defaultPrecision: PrecisionMode.Standard });
    const validation = new WtValidation(engine);
    engine.compile({
      rate: { value: '0' },
      groups: {
        collection: {
          itemSchema: {
            items: {
              collection: {
                itemSchema: {
                  qty: { value: 1 },
                  line: { rule: 'qty * rate' },
                },
              },
            },
          },
        },
      },
      wildcardTotal: {
        rule: 'SUM(groups[0].items[*].line) + 0.1 + 0.2',
        validations: [{ rule: ValidationRuleName.Required, message: 'Required' }],
      },
      directRead: {
        rule: 'groups[0].items[0].line + 0.1 + 0.2',
        visibility: { rule: 'rate != null', onHide: HiddenValueBehavior.Preserve },
      },
    });
    engine.appendItem('groups');
    engine.appendItem('groups[0].items', { qty: 2 });
    const groupKey = engine.getCollectionRowKey('groups', 0);
    const itemKey = engine.getCollectionRowKey('groups[0].items', 0);
    const rollback = new ExpectedRollbackError('collection rollback');

    const patchRate = (precision: PrecisionMode) =>
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path: 'rate',
        payload: { [FieldMetadataKey.Precision]: precision },
        origin: CommandOrigin.User,
      });

    // Caught child removes row after parent changed precision, then flushes and replaces baseline.
    let caught = false;
    engine.batch(() => {
      patchRate(PrecisionMode.Decimal);
      try {
        engine.batch(() => {
          engine.removeItem('groups[0].items', 0);
          engine.evaluateVisibility();
          patchRate(PrecisionMode.Standard);
          expect(engine.explain('wildcardTotal').value).toBe(0.1 + 0.2);
          throw rollback;
        });
      } catch (error) {
        if (error !== rollback) throw error;
        caught = true;
      }
      expect(caught).toBe(true);
      expect(engine.explain('wildcardTotal').value).toBe('0.3');
      expect(engine.explain('directRead').value).toBe('0.3');
    });
    expect(engine.explain('wildcardTotal').value).toBe('0.3');
    expect(engine.explain('directRead').value).toBe('0.3');
    expect(engine.getCollectionRowKey('groups', 0)).toBe(groupKey);
    expect(engine.getCollectionRowKey('groups[0].items', 0)).toBe(itemKey);
    expect(engine.isFieldVisible('directRead')).toBe(true);
    expect(validation.getValidationStatus(['wildcardTotal']).ready).toBe(true);

    // Outermost rollback and preview leave committed precision, data, and row keys intact.
    let outerCaught = false;
    try {
      engine.batch(() => {
        engine.removeItem('groups[0].items', 0);
        patchRate(PrecisionMode.Standard);
        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
      outerCaught = true;
    }
    expect(outerCaught).toBe(true);
    expect(engine.explain('wildcardTotal').value).toBe('0.3');
    expect(engine.getCollectionRowKey('groups[0].items', 0)).toBe(itemKey);

    const previewError = engine.withPreview(
      [
        {
          type: CommandType.PatchMetadata,
          path: 'rate',
          payload: { [FieldMetadataKey.Precision]: PrecisionMode.Standard },
          origin: CommandOrigin.User,
        },
      ],
      (view) => view.explain('wildcardTotal').error?.code,
    );
    expect(previewError).toBe(ErrorCode.EvalTypeMismatch);
    expect(engine.explain('wildcardTotal').value).toBe('0.3');

    const previewVal = engine.withPreview(
      [
        {
          type: CommandType.PatchMetadata,
          path: 'rate',
          payload: {
            [FieldMetadataKey.Precision]: PrecisionMode.Standard,
            [FieldMetadataKey.Value]: 0,
          },
          origin: CommandOrigin.User,
        },
      ],
      (view) => view.explain('wildcardTotal').value,
    );
    expect(previewVal).toBe(0.1 + 0.2);
    expect(engine.explain('wildcardTotal').value).toBe('0.3');

    validation.destroy();
    engine.destroy();
  });

  it('keeps validation drafts, dirty/candidate sets, pending paths, and staged async isolated across nested savepoints', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      a: { value: '1', validations: [{ rule: ValidationRuleName.Required, message: 'Required' }] },
      b: { value: '2', validations: [{ rule: ValidationRuleName.Required, message: 'Required' }] },
      c: { value: '3', validations: [{ rule: ValidationRuleName.Required, message: 'Required' }] },
      d: { value: '4', validations: [{ rule: ValidationRuleName.Required, message: 'Required' }] },
      items: {
        collection: {
          itemSchema: {
            v: {
              value: 'x',
              validations: [{ rule: ValidationRuleName.Required, message: 'Required' }],
            },
          },
        },
      },
    });
    const listener = vi.fn();
    const unsub = subscribeAdapter(engine, listener, validation);
    const asyncEvents: string[] = [];
    const rollback = new ExpectedRollbackError('validation rollback');

    engine.batch(() => {
      validation.setDraft('a', { text: 'parent-a', message: 'err-a' });
      validation.setDraft('b', undefined);
      validation[STAGE_ASYNC](
        () => asyncEvents.push('commit-parent'),
        () => asyncEvents.push('discard-parent'),
      );
      validation[NOTIFY_VALIDATION_STATUS](['a'], false);

      // Caught child mutates drafts (overwrite, clear, new), pending validation (allPaths), async, and schema metadata.
      let childCaught = false;
      try {
        engine.batch(() => {
          validation.setDraft('a', { text: 'child-a', message: 'err-child-a' });
          validation.setDraft('b', { text: 'child-b', message: 'err-child-b' });
          validation.setDraft('c', { text: 'child-c', message: 'err-child-c' });
          validation.setDraft('d', undefined);
          validation[STAGE_ASYNC](
            () => asyncEvents.push('commit-child'),
            () => asyncEvents.push('discard-child'),
          );
          engine.appendItem('items', { v: 'row0' });
          validation[NOTIFY_VALIDATION_STATUS](undefined, true);
          engine.dispatch({
            type: CommandType.PatchMetadata,
            path: 'c',
            payload: { [FieldMetadataKey.Value]: '30' },
            origin: CommandOrigin.User,
          });
          throw rollback;
        });
      } catch (error) {
        if (error !== rollback) throw error;
        childCaught = true;
      }
      expect(childCaught).toBe(true);
      expect(asyncEvents).toEqual(['discard-child']);
      expect(listener).not.toHaveBeenCalled();

      // Depth-3 commit preserves grandchild draft/async; sibling depth-2 rollback discards its own.
      engine.batch(() => {
        engine.batch(() => {
          validation.setDraft('c', { text: 'grand-c', message: 'err-grand-c' });
          validation[STAGE_ASYNC](
            () => asyncEvents.push('commit-grand'),
            () => asyncEvents.push('discard-grand'),
          );
        });
      });

      let midCaught = false;
      try {
        engine.batch(() => {
          engine.batch(() => {
            validation.setDraft('d', { text: 'mid-d', message: 'err-mid-d' });
            validation[STAGE_ASYNC](
              () => asyncEvents.push('commit-mid'),
              () => asyncEvents.push('discard-mid'),
            );
          });
          validation.setDraft('a', { text: 'mid-a', message: 'err-mid-a' });
          throw rollback;
        });
      } catch (error) {
        if (error !== rollback) throw error;
        midCaught = true;
      }
      expect(midCaught).toBe(true);
      expect(asyncEvents).toEqual(['discard-child', 'discard-mid']);
      expect(listener).not.toHaveBeenCalled();
    });

    // Exactly one committed notification and exact surviving drafts and async commits.
    expect(listener).toHaveBeenCalledTimes(1);
    expect(asyncEvents).toEqual(['discard-child', 'discard-mid', 'commit-parent', 'commit-grand']);
    const drafts = validation.getDrafts();
    expect(drafts.size).toBe(2);
    expect(drafts.get('a')).toMatchObject({ text: 'parent-a', message: 'err-a' });
    expect(drafts.get('c')).toMatchObject({ text: 'grand-c', message: 'err-grand-c' });
    expect(drafts.has('b')).toBe(false);
    expect(drafts.has('d')).toBe(false);
    expect(engine.getCollectionRows('items')).toHaveLength(0);

    // Outermost rollback after committed nested drafts and async discards all staged work cleanly.
    const revBefore = validation.getValidationStatus().ready;
    const callsBefore = listener.mock.calls.length;
    asyncEvents.length = 0;
    let outerCaught = false;
    try {
      engine.batch(() => {
        engine.batch(() => {
          validation.setDraft('d', { text: 'outer-d', message: 'err-outer-d' });
          validation[STAGE_ASYNC](
            () => asyncEvents.push('commit-outer-child'),
            () => asyncEvents.push('discard-outer-child'),
          );
        });
        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
      outerCaught = true;
    }
    expect(outerCaught).toBe(true);
    expect(asyncEvents).toEqual(['discard-outer-child']);
    expect(validation.getDrafts().has('d')).toBe(false);
    expect(validation.getValidationStatus().ready).toBe(revBefore);
    expect(listener).toHaveBeenCalledTimes(callsBefore);

    // Preview success and throw do not leak drafts, revisions, or notifications.
    engine.withPreview([{ type: CommandType.SetValue, path: 'd', payload: '', origin: CommandOrigin.User }], () => {});
    expect(() =>
      engine.withPreview(
        [{ type: CommandType.SetValue, path: 'd', payload: 'boom', origin: CommandOrigin.User }],
        () => {
          throw rollback;
        },
      ),
    ).toThrow(rollback);
    expect(validation.getDrafts().size).toBe(2);
    expect(listener).toHaveBeenCalledTimes(callsBefore);

    unsub();
    validation.destroy();
    engine.destroy();
  });
});
