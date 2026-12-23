import { describe, expect, it, vi } from 'vitest';

import {
  AsyncValidationService,
  CommandType,
  HiddenValueBehavior,
  PrecisionMode,
  WtEngine,
  WtValidation,
} from '../src';
import { getAdapterSnapshot, subscribeAdapter } from '../src/adapter';
import { ValidationBatch } from '../src/validation/validation-batch';

const draft = { text: 'aborted', message: 'Invalid' };
const write = { type: CommandType.SetValue, path: 'y', payload: 1 } as const;

function abort(engine: WtEngine, body: () => void) {
  const failure = new Error('abort');
  expect(() =>
    engine.batch(() => {
      body();
      throw failure;
    }),
  ).toThrow(failure);
}

function pair() {
  const engine = new WtEngine();
  engine.compile({
    x: { value: 1, validations: [{ rule: 'check', message: 'Bad' }] },
    y: { value: 0 },
  });
  const a = new WtValidation(engine);
  const b = new WtValidation(engine);
  a.registerValidator('check', () => true);
  b.registerValidator('check', () => true);
  return { engine, a, b };
}

describe('rollback across validation owners', () => {
  it.each([false, true])('publishes both validation counters before callbacks (reverse=%s)', (reverse) => {
    const { engine, a, b } = pair();
    const bare = getAdapterSnapshot(engine);
    const first = getAdapterSnapshot(engine, a);
    const second = getAdapterSnapshot(engine, b);
    const log: string[] = [];
    const listen = (owner: WtValidation, label: string) => {
      subscribeAdapter(
        engine,
        () => {
          const left = getAdapterSnapshot(engine, a).validation - first.validation;
          const right = getAdapterSnapshot(engine, b).validation - second.validation;
          log.push(`${label} ${left} ${right}`);
        },
        owner,
      );
    };
    if (reverse) listen(b, 'B');
    listen(a, 'A');
    if (!reverse) listen(b, 'B');
    a.subscribeToValidations(() => log.push('results A'));
    b.subscribeToValidations(() => log.push('results B'));
    abort(engine, () => {
      a.registerValidator('check', () => false);
      b.registerValidator('check', () => false);
    });
    const adapters = ['A 1 1', 'B 1 1'];
    expect(log).toEqual([...(reverse ? adapters.reverse() : adapters), 'results A', 'results B']);
    expect(getAdapterSnapshot(engine)).toBe(bare);
    expect(a.validateField('x').valid).toBe(false);
    expect(b.validateField('x').valid).toBe(false);
    engine.destroy();
  });

  it.each(['draft', 'registration', 'request'])(
    'discards a staged %s before a queued write can commit it',
    async (job) => {
      const { engine, a, b } = pair();
      const service = new AsyncValidationService(b, { debounceMs: 0 });
      const validate = vi.fn(async () => ({ path: 'x', valid: true }));
      if (job === 'request') service.registerAsyncValidator('x', validate);
      const stop = subscribeAdapter(
        engine,
        () => {
          stop();
          engine.dispatch(write);
        },
        a,
      );
      let request: ReturnType<typeof service.validateAsync> | undefined;
      abort(engine, () => {
        if (job === 'draft') b.setDraft('x', draft);
        if (job === 'registration') service.registerAsyncValidator('x', validate);
        if (job === 'request') request = service.validateAsync('x', 1);
        a.registerValidator('check', () => false);
      });
      expect(engine.exportState().values.y).toBe(1);
      expect(b.getDrafts().size).toBe(0);
      if (job === 'registration') {
        expect(b.getValidationStatus({}).ready).toBe(true);
        await service.validateAsync('x', 1);
      }
      if (job === 'request') await request;
      expect(validate).not.toHaveBeenCalled();
      engine.destroy();
    },
  );

  it.each(['inner abort', 'parent abort', 'commit'])(
    'tracks an owner created three batches deep through %s',
    async (outcome) => {
      const engine = new WtEngine();
      engine.compile({ x: { value: 1 }, y: { value: 0 } });
      const validate = vi.fn(async () => ({ path: 'x', valid: true }));
      let created: { owner: WtValidation; service: AsyncValidationService } | undefined;
      const create = () => {
        const owner = new WtValidation(engine);
        const service = new AsyncValidationService(owner, { debounceMs: 0 });
        owner.setDraft('x', draft);
        service.registerAsyncValidator('x', validate);
        created = { owner, service };
      };
      const parent = () => {
        if (outcome === 'inner abort') abort(engine, create);
        else engine.batch(create);
      };
      engine.batch((send) => {
        if (outcome === 'parent abort') abort(engine, parent);
        else engine.batch(parent);
        send(write);
      });
      if (!created) throw new Error('Expected an owner');
      const { owner, service } = created;
      const kept = outcome === 'commit';
      expect(owner.getDrafts().get('x')).toEqual(kept ? draft : undefined);
      await service.validateAsync('x', 1);
      expect(validate).toHaveBeenCalledTimes(kept ? 1 : 0);
      expect(engine.exportState().values.y).toBe(1);
      engine.destroy();
    },
  );

  it('preserves impure custom-validator invalidation after a full-backup nested rollback', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    validation.registerValidator('matchesX', (val, ctx) => {
      const target = ctx.engine.getBlackboard().get('x');
      return target?.kind === 'value' && val === target.value;
    });
    engine.compile({
      x: { value: 1 },
      a: { value: 1, validations: [{ rule: 'matchesX', message: 'Must match x' }] },
      b: { value: 2 },
    });
    expect(validation.validateField('a').valid).toBe(true);

    const notifiedFields: string[] = [];
    const fieldsKey = Symbol.for('welltaut.adapter.fields.v1');
    const stop = subscribeAdapter(
      engine,
      (event) => {
        const affected = Reflect.get(event, fieldsKey) as readonly string[] | undefined;
        if (affected) notifiedFields.push(...affected);
      },
      validation,
    );

    engine.batch((outer) => {
      expect(() =>
        engine.batch((inner) => {
          inner({
            type: CommandType.PatchMetadata,
            path: 'b',
            payload: { value: 3 },
          });
          throw new Error('rollback full backup');
        }),
      ).toThrow('rollback full backup');
      outer({ type: CommandType.SetValue, path: 'x', payload: 99 });
    });

    stop();
    expect(notifiedFields).toContain('a');
    engine.destroy();
  });

  it.each(['outer', 'nested', 'nested-commit-outer-abort'] as const)(
    'preserves impure custom-validator tracking when failed PatchMetadata targets the field itself (%s)',
    (mode) => {
      const engine = new WtEngine();
      const validation = new WtValidation(engine);
      validation.registerValidator('matchesX', (val, ctx) => {
        const target = ctx.engine.getBlackboard().get('x');
        return target?.kind === 'value' && val === target.value;
      });
      engine.compile({
        x: { value: 1 },
        a: { value: 1, validations: [{ rule: 'matchesX', message: 'Must match x' }] },
      });
      expect(validation.validateField('a').valid).toBe(true);

      const notifiedFields: string[] = [];
      const fieldsKey = Symbol.for('welltaut.adapter.fields.v1');
      const stop = subscribeAdapter(
        engine,
        (event) => {
          const affected = Reflect.get(event, fieldsKey) as readonly string[] | undefined;
          if (affected) notifiedFields.push(...affected);
        },
        validation,
      );

      const patchSelf = {
        type: CommandType.PatchMetadata,
        path: 'a',
        payload: { validations: [{ rule: 'matchesX', message: 'Updated message' }] },
      };

      if (mode === 'outer') {
        expect(() =>
          engine.batch((send) => {
            send(patchSelf);
            throw new Error('rollback outer');
          }),
        ).toThrow('rollback outer');
      } else if (mode === 'nested') {
        engine.batch(() => {
          expect(() =>
            engine.batch((inner) => {
              inner(patchSelf);
              throw new Error('rollback nested');
            }),
          ).toThrow('rollback nested');
        });
      } else {
        expect(() =>
          engine.batch(() => {
            engine.batch((inner) => {
              inner(patchSelf);
            });
            throw new Error('rollback outer after nested commit');
          }),
        ).toThrow('rollback outer after nested commit');
      }

      engine.dispatch({ type: CommandType.SetValue, path: 'x', payload: 99 });
      stop();
      expect(validation.validateField('a').valid).toBe(false);
      expect(notifiedFields).toContain('a');
      engine.destroy();
    },
  );

  it('preserves conditionally impure validator tracking across nested rollback and non-rule PatchMetadata', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    let mode = 2;
    validation.registerValidator('condImpure', (_val, ctx) => {
      if (mode === 2) {
        const target = ctx.engine.getBlackboard().get('x');
        return target?.kind === 'value' && target.value === 1;
      }
      return true;
    });
    engine.compile({
      x: { value: 1 },
      a: { value: 1, validations: [{ rule: 'condImpure', message: 'Bad x' }] },
      b: { value: 0 },
    });
    expect(validation.validateField('a').valid).toBe(true);
    mode = 1;
    engine.execute([
      {
        type: CommandType.PatchMetadata,
        path: 'a',
        payload: { precision: PrecisionMode.Standard },
      },
    ]);
    mode = 2;
    engine.dispatch({ type: CommandType.SetValue, path: 'x', payload: 99 });
    expect(validation.validateField('a').valid).toBe(false);

    // Inner rollback beneath outer visibility.rule patch on impure field must not shadow outerImpureUndo
    engine.batch((outer) => {
      outer({
        type: CommandType.PatchMetadata,
        path: 'a',
        payload: { visibility: { rule: 'x > 0', onHide: HiddenValueBehavior.Preserve } },
      });
      expect(() =>
        engine.batch((inner) => {
          inner({ type: CommandType.PatchMetadata, path: 'b', payload: { value: 2 } });
          throw new Error('inner fail');
        }),
      ).toThrow('inner fail');
    });
    engine.dispatch({ type: CommandType.SetValue, path: 'x', payload: 1 });
    expect(validation.validateField('a').valid).toBe(true);
    engine.dispatch({ type: CommandType.SetValue, path: 'x', payload: 99 });
    expect(validation.validateField('a').valid).toBe(false);
    validation.destroy();
    engine.destroy();
  });

  it('returns only the rolling-back frame impure undo entries when a sibling nested batch fails', () => {
    const batch = new ValidationBatch();
    batch.recordImpure('a', true);
    const inner = batch.beginNested();
    batch.recordImpure('a', false);
    inner.commit();

    const sibling = batch.beginNested();
    batch.recordImpure('b', true);
    const siblingUndo = batch.getImpureUndo();
    expect(siblingUndo?.has('a')).toBe(false);
    expect(siblingUndo?.get('b')).toBe(true);
    sibling.rollback();

    const outerUndo = batch.getImpureUndo();
    expect(outerUndo?.get('a')).toBe(true);
    expect(outerUndo?.has('b')).toBe(false);
  });
});
