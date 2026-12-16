import { describe, expect, it } from 'vitest';

import {
  ArityKind,
  AstNodeType,
  CommandOrigin,
  CommandType,
  Evaluator,
  FunctionRegistry,
  SchemaTransform,
  ValidationRuleName,
  WtEngine,
  WtProtocolError,
  applyMigrations,
  ensureDefault,
  isAuthoringSchema,
  lintSchema,
  renamePath,
  type AuthoringSchema,
  type EngineValue,
  type ExportedEngineState,
  type WtPlugin,
  type WtSchema,
} from '../src';

describe('input isolation', () => {
  it('blocks Object.prototype lookups and __proto__ mutations across core helpers', () => {
    const engine = new WtEngine();
    expect(() => engine.compile({ x: { rule: 'toString' } })).toThrowError(WtProtocolError);
    expect(lintSchema({ x: { rule: 'toString' } }).ok).toBe(false);

    engine.compile({ toString: { value: 'a' } });
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'toString',
      payload: 'b',
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('toString')).toEqual({ kind: 'value', value: 'b' });

    const clean = new WtEngine();
    clean.compile({ x: { value: 1 } });
    expect(clean.explain('toString').exists).toBe(false);
    expect(() =>
      clean.dispatch({
        type: CommandType.PatchMetadata,
        path: '__proto__',
        payload: { value: 123 },
        origin: CommandOrigin.System,
      }),
    ).toThrowError(WtProtocolError);

    const evaluator = new Evaluator(FunctionRegistry.createWithBuiltins());
    const badOp = evaluator.evaluate(
      {
        type: AstNodeType.BinaryExpression,
        operator: 'toString' as '+',
        left: { type: AstNodeType.Literal, value: 1 },
        right: { type: AstNodeType.Literal, value: 2 },
      },
      {},
    );
    expect(badOp.ok).toBe(false);

    expect(() =>
      new SchemaTransform({ schemaRegistry: {} }).transform({
        version: '1.0',
        fields: { items: { type: 'collection', collection: { itemSchema: 'constructor' } } },
      }),
    ).toThrowError(WtProtocolError);

    const protoSchema = JSON.parse(
      '{"version":"1.0","fields":{"__proto__":{"type":"number","value":1}}}',
    ) as AuthoringSchema;
    expect(() => new SchemaTransform().transform(protoSchema)).toThrowError(WtProtocolError);

    const emptyState: ExportedEngineState = { version: 1, values: {}, errors: {} };
    expect(Object.hasOwn(renamePath(emptyState, 'toString', 'label').values, 'label')).toBe(false);
    expect(ensureDefault(emptyState, 'toString', 'x').values['toString']).toBe('x');

    const colEngine = new WtEngine();
    colEngine.compile({ toString: { collection: { itemSchema: { x: { value: 1 } } } } });
    expect(() => colEngine.importState({ version: 1, values: {}, errors: {} })).not.toThrow();
  });

  it('rejects non-plain records in commands', () => {
    const engine = new WtEngine();
    engine.compile({ x: { value: 1 } });
    const protoPayload = Object.create({ value: 42 }) as Record<string, unknown>;
    expect(() =>
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path: 'x',
        payload: protoPayload,
        origin: CommandOrigin.System,
      }),
    ).toThrowError(WtProtocolError);
  });

  it('preserves read-only isolation in explain(), PatchMetadata, custom functions, SchemaTransform, and applyMigrations()', () => {
    const engine = new WtEngine();
    engine.registerFunction('MUTATE_ARR', { kind: ArityKind.Exact, count: 1 }, ([arg]) => {
      if (Array.isArray(arg)) {
        arg.push('mutated');
        return arg.length;
      }
      return 0;
    });
    engine.compile({
      tags: { value: ['a'] },
      count: { rule: 'MUTATE_ARR(tags)' },
    });
    expect(engine.getBlackboard().get('tags')).toEqual({ kind: 'value', value: ['a'] });

    const explained = engine.explain('tags');
    if (Array.isArray(explained.value)) {
      explained.value.push('hacked');
    }
    expect(engine.getBlackboard().get('tags')).toEqual({ kind: 'value', value: ['a'] });

    let pendingExplained: EngineValue | undefined;
    const plugin: WtPlugin = {
      name: 'peek-explain',
      init: () => {},
      deriveCommands: (_cs, view) => {
        pendingExplained = view.explain('tags').value;
        return [];
      },
      onDestroy: () => {},
    };
    engine.registerPlugin(plugin);
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'tags',
      payload: ['a', 'b'],
      origin: CommandOrigin.User,
    });
    expect(pendingExplained).toEqual(['a', 'b']);

    const patchPayload = { value: [1] as EngineValue };
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'tags',
      payload: patchPayload,
      origin: CommandOrigin.System,
    });
    (patchPayload.value as number[]).push(2);
    expect(engine.getSchema()['tags']?.value).toEqual([1]);

    const authoring: AuthoringSchema = {
      version: '1.0',
      fields: {
        tags: {
          type: 'text',
          value: ['x'],
          validations: [{ rule: ValidationRuleName.Required, message: 'req' }],
        },
      },
    };
    const transformed = new SchemaTransform().transform(authoring);
    expect(transformed.coreSchema['tags']?.value).not.toBe(authoring.fields['tags']?.value);
    expect(transformed.coreSchema['tags']?.validations).not.toBe(
      authoring.fields['tags']?.validations,
    );

    const liveSchema: WtSchema = { old: { value: 1 } };
    applyMigrations(
      { version: 1, schemaVersion: '1.0', values: {}, errors: {} },
      liveSchema,
      '2.0',
      [
        {
          from: '1.0',
          to: '2.0',
          migrate: (state, s) => {
            s['mutated'] = { value: 99 };
            return state;
          },
        },
      ],
    );
    expect(Object.hasOwn(liveSchema, 'mutated')).toBe(false);
    expect(isAuthoringSchema({ version: '1.0', fields: [] } as unknown as AuthoringSchema)).toBe(
      false,
    );
  });
});
