import { describe, it, expect } from 'vitest';

import { CommandType, ErrorCode, SchemaLintCode, ValidationRuleName } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { HiddenValueBehavior, PrecisionMode, type WtSchema } from '../src/core/model';
import { lintSchema } from '../src/validation/schema-linter';
import { WtValidation } from '../src/validation/wt-validation';

describe('lintSchema', () => {
  it('recognizes the scale of signed bases in POWER', () => {
    expect(
      lintSchema({ x: { rule: 'POWER(-0.1,37)', precision: PrecisionMode.Decimal } }).issues.map((i) => i.code),
    ).toContain('UNROUNDED_DECIMAL_DIVISION');
  });
  describe('shared compile diagnostics', () => {
    const validation = (rule: string) => ({ validations: [{ rule, message: 'Rejected' }] });
    const visibility = (rule: string) => ({
      visibility: { rule, onHide: HiddenValueBehavior.Preserve },
    });
    const nested = (itemSchema: WtSchema) => ({ rows: { collection: { itemSchema } } });
    const invalid = ErrorCode.CompileInvalidSyntax;
    const undefinedRef = ErrorCode.CompileUndefinedIdentifier;
    const cycle = ErrorCode.CompileCycleDetected;

    it.each([
      [{ x: { rule: ' ' } }, SchemaLintCode.EmptyRule, invalid],
      [{ x: { rule: '1 +' } }, SchemaLintCode.InvalidRuleSyntax, invalid],
      [{ x: visibility(' ') }, SchemaLintCode.EmptyVisibility, invalid],
      [{ x: visibility('1 +') }, SchemaLintCode.InvalidVisibilitySyntax, invalid],
      [{ x: validation(' ') }, SchemaLintCode.EmptyValidation, invalid],
      [{ x: validation('value >') }, SchemaLintCode.InvalidValidationSyntax, invalid],
      [{ x: { rule: 'absent' } }, SchemaLintCode.UndefinedDependency, undefinedRef],
      [{ x: visibility('absent > 0') }, SchemaLintCode.UndefinedDependency, undefinedRef],
      [{ x: validation('value > absent') }, SchemaLintCode.UndefinedDependency, undefinedRef],
      [{ x: validation('$parent1.bad') }, SchemaLintCode.UndefinedDependency, undefinedRef],
      [{ x: { rule: 'y' }, y: { rule: 'x' } }, SchemaLintCode.CycleDetected, cycle],
      [{ x: visibility('y'), y: { rule: 'x' } }, SchemaLintCode.CycleDetected, cycle],
      [
        { x: { value: 1, collection: { itemSchema: {} } } },
        SchemaLintCode.InvalidCollectionField,
        ErrorCode.CompileInvalidMetadata,
      ],
      [{ 'rows[01].amount': {} }, SchemaLintCode.InvalidPath, ErrorCode.CompileInvalidMetadata],
    ] as const)('agrees on %o at root and under an empty template', (fields, code, error) => {
      for (const schema of [fields, nested(fields)]) {
        const errors = lintSchema(schema).issues.filter((issue) => issue.severity === 'error');
        expect(errors).toHaveLength(1);
        expect(errors[0]?.code).toBe(code);
        expect(() => new WtEngine().compile(schema)).toThrow(expect.objectContaining({ code: error }));
      }
    });

    it('reports malformed visibility without an extra empty rule error', () => {
      const schema = { x: { visibility: true } } as unknown as WtSchema;
      expect(lintSchema(schema).issues).toMatchObject([
        { path: 'x', code: SchemaLintCode.InvalidVisibilityBehavior, severity: 'error' },
      ]);
    });

    it.each([{ rule: 'absent' }, visibility('absent > 0')])(
      'reports dependencies in %o only on declared template and override paths',
      (field) => {
        const schema = {
          ...nested({ amount: field }),
          'rows[1].amount': field,
          total: { rule: 'rows[0].amount + rows[1].amount' },
        };
        const errors = lintSchema(schema).issues.filter((issue) => issue.severity === 'error');
        expect(errors).toMatchObject([
          { path: 'rows[*].amount', code: SchemaLintCode.UndefinedDependency },
          { path: 'rows[1].amount', code: SchemaLintCode.UndefinedDependency },
        ]);
      },
    );

    it('permits late binding only for unresolved fields', () => {
      const options = { allowUnresolvedDependencies: true };
      const schema = nested({
        x: { rule: 'absent', ...visibility('absent > 0'), ...validation('value > absent') },
      });
      expect(lintSchema(schema).issues.filter((issue) => issue.severity === 'error')).toHaveLength(3);
      expect(lintSchema(schema, options).ok).toBe(true);
      new WtEngine().compile(schema, options);
      for (const field of [
        validation('$parent.bad'),
        visibility('$parent1.bad'),
        { rule: '$index' },
        { rule: 'x' },
        validation('value >'),
      ]) {
        expect(lintSchema({ x: field }, options).ok).toBe(false);
        expect(() => new WtEngine().compile({ x: field }, options)).toThrow();
      }
    });

    it('binds forward references, validation aliases and late validator names without feedback edges', () => {
      const schema = {
        first: { value: [10], ...validation('value[0] < second') },
        second: { rule: 'first[0] + 1', ...validation('lateValidator') },
        ...nested({ check: validation('value < later'), later: { rule: '$parent.second' } }),
      };
      expect(lintSchema(schema).ok).toBe(true);
      const engine = new WtEngine();
      const validations = new WtValidation(engine);
      engine.compile(schema);
      expect(validations.validateField('first').valid).toBe(true);
      expect(validations.validateField('second').valid).toBe(false);
      validations.registerValidator('lateValidator', () => true);
      expect(validations.validateField('second').valid).toBe(true);
      engine.destroy();
    });

    it.each(['rows[0].a', 'total'])(
      'detects a reference through an absent indexed field in %s without merging concrete rows',
      (rule) => {
        const schema = { ...nested({ a: { rule } }), total: { rule: 'rows[0].a' } };
        expect(lintSchema(schema).issues).toContainEqual(
          expect.objectContaining({ code: SchemaLintCode.CycleDetected }),
        );
        expect(() => new WtEngine().compile(schema)).toThrow(expect.objectContaining({ code: cycle }));
        const overridden = {
          ...schema,
          'rows[0].a': { value: 1 },
          'rows[1].a': { rule: 'rows[0].a' },
        };
        expect(lintSchema(overridden).ok).toBe(true);
        new WtEngine().compile(overridden);
      },
    );

    it('keeps symbolic sibling and indexed references separate from unrelated concrete overrides', () => {
      for (const schema of [
        { ...nested({ a: { value: 1 } }), 'rows[1].a': { rule: 'rows[0].a' } },
        {
          ...nested({ a: { rule: 'b' }, b: { value: 1 } }),
          'rows[1].a': { value: 2 },
          'rows[1].b': { rule: 'SUM(rows[*].a)' },
        },
        {
          ...nested({
            a: { rule: 'b + SUM(items[*].price)' },
            b: { value: 1 },
            items: { collection: { itemSchema: { price: { value: 1 } } } },
          }),
          'rows[1].a': { value: 2 },
          'rows[1].b': { rule: 'SUM(rows[*].a)' },
          'rows[1].items[0].price': { value: 3 },
        },
        {
          ...nested({
            items: {
              collection: {
                itemSchema: {
                  a: { rule: 'b + SUM(rows[0].items[*].b)' },
                  b: { value: 1 },
                },
              },
            },
          }),
          'rows[1].items[0].a': { value: 2 },
          'rows[1].items[0].b': { rule: 'SUM(rows[*].items[*].a)' },
        },
      ]) {
        expect(lintSchema(schema).ok).toBe(true);
        new WtEngine().compile(schema);
      }
    });

    it.each([{ rule: 'SUM(items[*].price)' }, visibility('SUM(items[*].price) > 0')])(
      'detects feedback from a concrete price through a relative aggregate in %o',
      (total) => {
        const itemSchema = {
          items: { collection: { itemSchema: { price: { value: 1 } } } },
          total,
        };
        const schema = {
          groups: { collection: { itemSchema } },
          'groups[0].items[0].price': { rule: 'groups[0].total + 1' },
        };
        expect(lintSchema(schema).issues).toContainEqual(
          expect.objectContaining({ code: SchemaLintCode.CycleDetected }),
        );
        expect(lintSchema({ ...schema, 'groups[0].total': { value: 2 } }).ok).toBe(true);
      },
    );

    it('keeps a relative aggregate in the indexed row that supplied its template', () => {
      const schema = {
        ...nested({
          total: { rule: 'SUM(items[*].price)' },
          items: { collection: { itemSchema: { price: { value: 1 } } } },
        }),
        'rows[0].items[0].price': { rule: 'rows[1].total + 1' },
      };
      expect(lintSchema(schema).ok).toBe(true);
      const engine = new WtEngine();
      engine.compile(schema);
      engine.importState({
        version: 1,
        values: { 'rows[0].items[0].price': 1, 'rows[1].items[0].price': 7 },
        errors: {},
      });
      expect(engine.exportState().values['rows[0].total']).toBe(8);
      engine.destroy();
    });

    it.each(['rows[0].a', 'SUM(rows[*].a)'])('detects sparse sibling feedback through %s', (rule) => {
      const schema = {
        ...nested({ a: { rule: 'b' }, b: { value: 1 } }),
        'rows[0].b': { rule },
      };
      expect(lintSchema(schema).issues).toContainEqual(expect.objectContaining({ code: SchemaLintCode.CycleDetected }));
      expect(() => new WtEngine().compile(schema)).toThrow(expect.objectContaining({ code: cycle }));
    });

    it('resolves a parent aggregate against its owning row even when a root column exists', () => {
      const items = { collection: { itemSchema: { price: { value: 1 } } } };
      const total = { rule: 'SUM($parent.items[*].price)' };
      const summaries = { collection: { itemSchema: { total } } };
      const schema = {
        items,
        ...nested({ items, summaries }),
        'rows[0].items[0].price': { rule: 'rows[0].summaries[0].total + 1' },
      };
      expect(lintSchema(schema).issues).toContainEqual(expect.objectContaining({ code: SchemaLintCode.CycleDetected }));
      expect(() => new WtEngine().compile(schema)).toThrow(expect.objectContaining({ code: cycle }));
    });

    it('rejects feedback through partially indexed wildcard aggregates before append', () => {
      const schema = {
        ...nested({ items: { collection: { itemSchema: { price: { rule: 'total' } } } } }),
        total: { rule: 'SUM(rows[3].items[*].price)' },
      };
      expect(lintSchema(schema).issues).toContainEqual(expect.objectContaining({ code: SchemaLintCode.CycleDetected }));
      expect(() => new WtEngine().compile(schema)).toThrow(expect.objectContaining({ code: cycle }));
    });
  });

  it.each([
    ['$index', 0],
    ['$item.index', 0],
    ['$parent.index', 1],
    ['$parent2.index', 2],
  ] as const)('checks row depth for %s in every expression kind', (binding, depth) => {
    const rule = `${binding} >= 0`;
    const field = {
      rule,
      visibility: { rule, onHide: HiddenValueBehavior.Preserve },
      validations: [{ rule, message: 'Index' }],
    };
    let schema: WtSchema = { x: field };
    for (let i = 0; i < depth; i += 1) schema = { rows: { collection: { itemSchema: schema } } };
    for (const [path, input] of [
      ['rows[*].'.repeat(depth) + 'x', schema],
      ['rows[2].'.repeat(depth) + 'x', { ['rows[2].'.repeat(depth) + 'x']: field }],
    ] as const) {
      const issues = lintSchema(input).issues.filter((issue) => issue.severity === 'error');
      expect(issues).toHaveLength(3);
      for (const issue of issues) expect(issue).toMatchObject({ path, code: SchemaLintCode.UndefinedDependency });
    }
    expect(lintSchema({ rows: { collection: { itemSchema: schema } } }).ok).toBe(true);
  });

  it.each(['$parent.base', '$parent2.base'])(
    'rejects root-level %s in rule, visibility and validation while allowing depth >= 1',
    (binding) => {
      const rule = `${binding} > 0`;
      const schema: WtSchema = {
        base: { value: 1 },
        bad: {
          rule,
          visibility: { rule, onHide: HiddenValueBehavior.Preserve },
          validations: [{ rule, message: 'Parent' }],
        },
      };
      const errors = lintSchema(schema).issues.filter((issue) => issue.severity === 'error');
      expect(errors).toHaveLength(3);
      for (const issue of errors) {
        expect(issue).toMatchObject({ path: 'bad', code: SchemaLintCode.UndefinedDependency });
      }
      expect(
        lintSchema({
          base: { value: 1 },
          rows: { collection: { itemSchema: { ok: { rule: '$parent.base > 0' } } } },
        }).ok,
      ).toBe(true);
    },
  );

  it('resolves indexed sibling arrays in the current item template before the root', () => {
    const schema = {
      nums: { value: [-1] },
      rows: {
        collection: {
          itemSchema: {
            nums: { value: [1] },
            first: { rule: 'nums[0]' },
          },
        },
      },
    };
    const engine = new WtEngine();
    engine.compile(schema);
    engine.appendItem('rows');
    expect(engine.getBlackboard().get('rows[0].first')).toEqual({ kind: 'value', value: 1 });
    expect(lintSchema({ rows: schema.rows }).ok).toBe(true);
    const cycle = lintSchema({
      nums: schema.nums,
      rows: {
        collection: {
          itemSchema: {
            nums: { rule: 'IF(first > 0, base, base)' },
            base: { value: [1] },
            first: schema.rows.collection.itemSchema.first,
          },
        },
      },
    });
    expect(cycle.issues).toContainEqual(expect.objectContaining({ code: SchemaLintCode.CycleDetected }));
  });

  it('counts a root array read through $parent in a top-level row validation', () => {
    const schema = {
      input: { value: [-1] },
      nums: { rule: 'input' },
      rows: {
        collection: {
          itemSchema: {
            nums: { value: [99] },
            check: {
              value: true,
              validations: [{ rule: '$parent.nums[0] > 0', message: 'Must be positive' }],
            },
          },
        },
      },
    };
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile(schema);
    engine.appendItem('rows');
    expect(validation.getValidationStatus().ready).toBe(false);
    engine.dispatch({ type: CommandType.SetValue, path: 'input', payload: [1] });
    expect(validation.getValidationStatus().ready).toBe(true);

    const result = lintSchema(schema);
    expect(result.ok).toBe(true);
    expect(result.issues).not.toContainEqual(
      expect.objectContaining({ code: SchemaLintCode.UnusedComputed, path: 'nums' }),
    );
  });

  it.each([false, true])(
    'counts indexed reads in validation rules as array references (collection=%s)',
    (collection) => {
      const check = {
        value: true,
        validations: [{ rule: 'nums[0] > 0', message: 'Must be positive' }],
      };
      const result = lintSchema({
        fallback: { value: [-1] },
        nums: { rule: 'fallback' },
        ...(collection ? { rows: { collection: { itemSchema: { check } } } } : { check }),
      });
      expect(result.ok).toBe(true);
      expect(result.issues).not.toContainEqual(
        expect.objectContaining({ code: SchemaLintCode.UnusedComputed, path: 'nums' }),
      );
    },
  );

  it('detects the same indexed-array cycle as the compiler', () => {
    const schema = {
      fallback: { value: [1] },
      nums: { rule: 'IF(first > 0, fallback, fallback)' },
      first: { rule: 'nums[0]' },
    };
    expect(lintSchema(schema).issues).toContainEqual(expect.objectContaining({ code: SchemaLintCode.CycleDetected }));
    expect(() => new WtEngine().compile(schema)).toThrow(ErrorCode.CompileCycleDetected);
  });

  it.each(['$parent0.index', '$parent1.index', '$parent0.price', '$parent1.price', '$parent02.price'])(
    'rejects noncanonical ancestor reference %s in rules and validations',
    (rule) => {
      for (const field of [{ rule }, { validations: [{ rule, message: 'Invalid alias' }] }]) {
        const result = lintSchema({
          price: { value: 1 },
          rows: { collection: { itemSchema: { price: { value: 2 }, check: field } } },
        });
        expect(result.issues).toContainEqual(expect.objectContaining({ code: SchemaLintCode.UndefinedDependency }));
      }
    },
  );

  it.each([ValidationRuleName.Required, ValidationRuleName.RequiredTrue, ValidationRuleName.Email])(
    'does not mark %s as used by a padded built-in validation name',
    (name) => {
      const result = lintSchema({
        [name]: { rule: '2 + 3' },
        check: { value: true, validations: [{ rule: `  ${name}  `, message: 'Required' }] },
      });
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: SchemaLintCode.UnusedComputed, path: name }),
      );
    },
  );

  it('accepts a valid schema', () => {
    const result = lintSchema({
      a: { value: 1 },
      b: { value: 2 },
      sum: { rule: 'a + b' },
    });
    expect(result.ok).toBe(true);
    expect(result.issues.filter((i) => i.severity === 'error')).toHaveLength(0);
  });

  it('flags empty rules', () => {
    const result = lintSchema({
      a: { value: 1 },
      bad: { rule: '   ' },
    });
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.code === 'EMPTY_RULE')).toBe(true);
  });

  it('flags undefined dependencies', () => {
    const result = lintSchema({
      total: { rule: 'missing * 2' },
    });
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.code === 'UNDEFINED_DEPENDENCY')).toBe(true);
  });

  it('flags invalid visibility syntax', () => {
    const result = lintSchema({
      a: { value: 1, visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'a >>>' } },
    });
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.code === 'INVALID_VISIBILITY_SYNTAX')).toBe(true);
  });

  it('flags empty string visibility rules', () => {
    const result = lintSchema({
      a: { value: 1, visibility: { onHide: HiddenValueBehavior.Preserve, rule: '' } },
    });
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.code === 'EMPTY_VISIBILITY')).toBe(true);
  });

  it('flags dependency cycles', () => {
    const result = lintSchema({
      a: { rule: 'b + 1' },
      b: { rule: 'a + 1' },
    });
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.code === 'CYCLE_DETECTED')).toBe(true);
  });

  it('flags collection itemSchema rule, visibility, and validation errors', () => {
    const result = lintSchema({
      items: {
        collection: {
          itemSchema: {
            emptyRule: { rule: '' },
            badRule: { rule: '1 +' },
            emptyVis: { value: 1, visibility: { onHide: HiddenValueBehavior.Preserve, rule: '' } },
            badVis: {
              value: 1,
              visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'x >>>' },
            },
            badVal: {
              value: 1,
              validations: [
                { rule: '', message: 'empty' },
                { rule: 'value >>>', message: 'bad' },
              ],
            },
          },
        },
      },
    });
    expect(result.ok).toBe(false);
    const codes = result.issues.map((i) => i.code);
    expect(codes).toContain('EMPTY_RULE');
    expect(codes).toContain('INVALID_RULE_SYNTAX');
    expect(codes).toContain('EMPTY_VISIBILITY');
    expect(codes).toContain('INVALID_VISIBILITY_SYNTAX');
    expect(codes).toContain('EMPTY_VALIDATION');
    expect(codes).toContain('INVALID_VALIDATION_SYNTAX');
  });

  it('rejects visibility and value feedback cycles', () => {
    const result = lintSchema({
      a: {
        value: true,
        visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'b > 0' },
      },
      b: { rule: 'a ? 1 : 0' },
    });
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === 'CYCLE_DETECTED')).toBe(true);
  });

  it('allows valid scoped bindings and rejects unknown $ identifiers or missing $parent fields', () => {
    const valid = lintSchema({
      values: { value: [1, 2, 3] },
      a: { value: 1, rule: 'SUM_IF(values, $item > 0)' },
      'groups[0].rate': { value: 2 },
      'groups[0].items[0].qty': { value: 3 },
      'groups[0].items[0].b': { rule: 'qty * $parent.rate + $index + $parent.index' },
    });
    expect(valid.issues.some((issue) => issue.code === SchemaLintCode.UndefinedDependency)).toBe(false);

    const bogus = lintSchema({
      a: { value: 1 },
      bad: { rule: '$bogus + a' },
    });
    expect(bogus.ok).toBe(false);
    expect(bogus.issues.some((issue) => issue.code === SchemaLintCode.UndefinedDependency)).toBe(true);

    const missingParent = lintSchema({
      'groups[0].rate': { value: 2 },
      'groups[0].items[0].bad': { rule: '$parent.missing + 1' },
    });
    expect(missingParent.ok).toBe(false);
    expect(missingParent.issues.some((issue) => issue.code === SchemaLintCode.UndefinedDependency)).toBe(true);
  });
});
