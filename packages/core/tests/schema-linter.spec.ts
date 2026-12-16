import { describe, it, expect } from 'vitest';

import { CommandType, ErrorCode, SchemaLintCode, ValidationRuleName } from '../src/constants';
import { allBuiltins } from '../src/core/builtins';
import { WtEngine } from '../src/core/engine';
import {
  ArityKind,
  FunctionName,
  HiddenValueBehavior,
  PrecisionMode,
  type WtSchema,
} from '../src/core/model';
import { FunctionRegistry } from '../src/core/registry';
import { lintSchema } from '../src/validation/schema-linter';
import { WtValidation } from '../src/validation/wt-validation';

describe('lintSchema', () => {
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
        expect(() => new WtEngine().compile(schema)).toThrow(
          expect.objectContaining({ code: error }),
        );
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
      expect(lintSchema(schema).issues.filter((issue) => issue.severity === 'error')).toHaveLength(
        3,
      );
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
        expect(() => new WtEngine().compile(schema)).toThrow(
          expect.objectContaining({ code: cycle }),
        );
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

    it.each(['rows[0].a', 'SUM(rows[*].a)'])(
      'detects sparse sibling feedback through %s',
      (rule) => {
        const schema = {
          ...nested({ a: { rule: 'b' }, b: { value: 1 } }),
          'rows[0].b': { rule },
        };
        expect(lintSchema(schema).issues).toContainEqual(
          expect.objectContaining({ code: SchemaLintCode.CycleDetected }),
        );
        expect(() => new WtEngine().compile(schema)).toThrow(
          expect.objectContaining({ code: cycle }),
        );
      },
    );

    it('resolves a parent aggregate against its owning row even when a root column exists', () => {
      const items = { collection: { itemSchema: { price: { value: 1 } } } };
      const total = { rule: 'SUM($parent.items[*].price)' };
      const summaries = { collection: { itemSchema: { total } } };
      const schema = {
        items,
        ...nested({ items, summaries }),
        'rows[0].items[0].price': { rule: 'rows[0].summaries[0].total + 1' },
      };
      expect(lintSchema(schema).issues).toContainEqual(
        expect.objectContaining({ code: SchemaLintCode.CycleDetected }),
      );
      expect(() => new WtEngine().compile(schema)).toThrow(
        expect.objectContaining({ code: cycle }),
      );
    });

    it('rejects feedback through partially indexed wildcard aggregates before append', () => {
      const schema = {
        ...nested({ items: { collection: { itemSchema: { price: { rule: 'total' } } } } }),
        total: { rule: 'SUM(rows[3].items[*].price)' },
      };
      expect(lintSchema(schema).issues).toContainEqual(
        expect.objectContaining({ code: SchemaLintCode.CycleDetected }),
      );
      expect(() => new WtEngine().compile(schema)).toThrow(
        expect.objectContaining({ code: cycle }),
      );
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
      for (const issue of issues)
        expect(issue).toMatchObject({ path, code: SchemaLintCode.UndefinedDependency });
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
    expect(cycle.issues).toContainEqual(
      expect.objectContaining({ code: SchemaLintCode.CycleDetected }),
    );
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
    expect(lintSchema(schema).issues).toContainEqual(
      expect.objectContaining({ code: SchemaLintCode.CycleDetected }),
    );
    expect(() => new WtEngine().compile(schema)).toThrow(ErrorCode.CompileCycleDetected);
  });

  it.each([
    '$parent0.index',
    '$parent1.index',
    '$parent0.price',
    '$parent1.price',
    '$parent02.price',
  ])('rejects noncanonical ancestor reference %s in rules and validations', (rule) => {
    for (const field of [{ rule }, { validations: [{ rule, message: 'Invalid alias' }] }]) {
      const result = lintSchema({
        price: { value: 1 },
        rows: { collection: { itemSchema: { price: { value: 2 }, check: field } } },
      });
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code: SchemaLintCode.UndefinedDependency }),
      );
    }
  });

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
    expect(valid.issues.some((issue) => issue.code === SchemaLintCode.UndefinedDependency)).toBe(
      false,
    );

    const bogus = lintSchema({
      a: { value: 1 },
      bad: { rule: '$bogus + a' },
    });
    expect(bogus.ok).toBe(false);
    expect(bogus.issues.some((issue) => issue.code === SchemaLintCode.UndefinedDependency)).toBe(
      true,
    );

    const missingParent = lintSchema({
      'groups[0].rate': { value: 2 },
      'groups[0].items[0].bad': { rule: '$parent.missing + 1' },
    });
    expect(missingParent.ok).toBe(false);
    expect(
      missingParent.issues.some((issue) => issue.code === SchemaLintCode.UndefinedDependency),
    ).toBe(true);
  });

  describe('static purity checks', () => {
    it('flags TODAY() across rules, visibility, validations, untaken lazy branches, and nested collection items', () => {
      const result = lintSchema({
        dueDate: {
          value: '2026-06-01',
          validations: [
            { rule: 'DATE_DIFF(value, TODAY()) >= 0', message: 'Date cannot be in the past' },
          ],
        },
        asOf: { rule: 'TODAY()' },
        lazyBranch: { rule: "IF(false, TODAY(), '2026-01-01')" },
        overdueBanner: {
          value: 'Overdue',
          visibility: {
            rule: 'DATE_DIFF(TODAY(), dueDate) > 0',
            onHide: HiddenValueBehavior.Omit,
          },
        },
        groups: {
          collection: {
            itemSchema: {
              items: {
                collection: {
                  itemSchema: {
                    recordedOn: { rule: 'TODAY()' },
                  },
                },
              },
            },
          },
        },
      });

      expect(result.ok).toBe(true);
      const impureWarnings = result.issues.filter(
        (issue) => issue.code === SchemaLintCode.ImpureFunctionCall,
      );
      expect(impureWarnings).toHaveLength(5);
      for (const warning of impureWarnings) {
        expect(warning.severity).toBe('warning');
        expect(warning.message).toContain(FunctionName.Today);
      }
      expect(impureWarnings.map((w) => w.path).sort()).toEqual([
        'asOf',
        'dueDate',
        'groups[*].items[*].recordedOn',
        'lazyBranch',
        'overdueBanner',
      ]);
    });

    it('deduplicates repeated calls to the same impure function within one expression', () => {
      const result = lintSchema({
        zeroDays: { rule: 'DATE_DIFF(TODAY(), TODAY())' },
        otherDate: { rule: 'TODAY()' },
      });

      const impureWarnings = result.issues.filter(
        (issue) => issue.code === SchemaLintCode.ImpureFunctionCall,
      );
      expect(impureWarnings).toHaveLength(2);
      expect(impureWarnings.map((w) => w.path).sort()).toEqual(['otherDate', 'zeroDays']);
    });

    it('treats custom functions without pure as pure and warns only for pure: false via options.registry', () => {
      const registry = FunctionRegistry.createWithBuiltins();
      registry.registerFunction('PURE_FN', { kind: ArityKind.Exact, count: 1 }, ([x]) => x ?? null);
      registry.registerFunction('IMPURE_FN', { kind: ArityKind.Exact, count: 0 }, () => 42, {
        pure: false,
      });

      const pureResult = lintSchema(
        {
          x: { value: 1 },
          y: { rule: 'PURE_FN(x)' },
        },
        { registry },
      );
      expect(pureResult.issues.filter((i) => i.code === SchemaLintCode.ImpureFunctionCall)).toEqual(
        [],
      );

      const impureResult = lintSchema(
        {
          x: { value: 1 },
          y: { rule: 'PURE_FN(x) + IMPURE_FN()' },
        },
        { registry },
      );
      expect(impureResult.ok).toBe(true);
      const warnings = impureResult.issues.filter(
        (i) => i.code === SchemaLintCode.ImpureFunctionCall,
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.path).toBe('y');
      expect(warnings[0]?.message).toContain('IMPURE_FN');
    });

    it('resolves built-in purity metadata when options.registry is omitted', () => {
      const result = lintSchema({
        stamp: { rule: 'TODAY()' },
      });
      expect(result.ok).toBe(true);
      expect(
        result.issues.filter((i) => i.code === SchemaLintCode.ImpureFunctionCall),
      ).toHaveLength(1);
    });

    it('numbers validation rule impure-call diagnostics with 1-based validation indices', () => {
      const result = lintSchema({
        effectiveDate: {
          value: '2026-06-01',
          validations: [
            { rule: 'DATE_DIFF(value, TODAY()) >= 0', message: 'Cannot be in the past' },
            { rule: 'DATE_DIFF(value, TODAY()) <= 30', message: 'Must be within 30 days' },
          ],
        },
      });

      expect(result.ok).toBe(true);
      const warnings = result.issues.filter((i) => i.code === SchemaLintCode.ImpureFunctionCall);
      expect(warnings).toHaveLength(2);
      expect(warnings[0]?.message).toBe(
        `Validation rule #1 at "effectiveDate" calls impure function "${FunctionName.Today}"`,
      );
      expect(warnings[1]?.message).toBe(
        `Validation rule #2 at "effectiveDate" calls impure function "${FunctionName.Today}"`,
      );
    });
  });

  describe('precision safeguards', () => {
    const quotient = '1 / 3';

    function registryWithOverride(name: FunctionName): FunctionRegistry {
      const registry = new FunctionRegistry();
      for (const definition of allBuiltins) {
        if (definition.name === name) registry.registerFunction(name, definition.arity, () => 0);
        else registry.register(definition);
      }
      return registry;
    }

    function warnsAboutDivision(rule: string, registry = FunctionRegistry.createWithBuiltins()) {
      const result = lintSchema(
        { values: { value: [1, 2] }, output: { rule, precision: PrecisionMode.Decimal } },
        { registry },
      );
      expect(result.ok).toBe(true);
      return result.issues.some(({ code }) => code === SchemaLintCode.UnroundedDecimalDivision);
    }

    it.each([
      [FunctionName.Power, '2, -1'],
      [FunctionName.Sqrt, '2'],
      [FunctionName.Avg, '1, 2'],
    ] as const)('only warns about implicit division in the built-in %s', (name, args) => {
      const rule = `${name}(${args})`;
      expect(warnsAboutDivision(rule)).toBe(true);
      expect(warnsAboutDivision(rule, registryWithOverride(name))).toBe(false);
    });

    it.each([
      [FunctionName.Round, `${quotient}, 2`],
      [FunctionName.Floor, quotient],
      [FunctionName.Ceil, quotient],
      [FunctionName.IsNull, quotient],
      [FunctionName.Contains, `values, ${quotient}`],
    ] as const)('checks the callback before suppressing a quotient inside %s', (name, args) => {
      const rule = `${name}(${args})`;
      expect(warnsAboutDivision(rule)).toBe(false);
      expect(warnsAboutDivision(rule, registryWithOverride(name))).toBe(true);
    });

    it('keeps rounding diagnostics at custom function boundaries inside a built-in call', () => {
      for (const name of [FunctionName.Sqrt, FunctionName.Sum]) {
        const rule = `${FunctionName.Round}(${name}(${quotient}), 2)`;
        expect(warnsAboutDivision(rule)).toBe(false);
        expect(warnsAboutDivision(rule, registryWithOverride(name))).toBe(true);
      }
    });

    it('preserves nested rounding warnings in exact boolean checks', () => {
      expect(warnsAboutDivision(`${FunctionName.IsNull}(${FunctionName.Sqrt}(2))`)).toBe(true);
      expect(warnsAboutDivision(`${FunctionName.IsNull}(${FunctionName.Avg}(1, 3))`)).toBe(false);
    });

    it('skips the Standard rounding warning for a custom rounding callback', () => {
      const result = lintSchema(
        { output: { rule: `${FunctionName.Round}(1.005, 2)` } },
        { registry: registryWithOverride(FunctionName.Round) },
      );
      expect(result.issues).not.toContainEqual(
        expect.objectContaining({ code: SchemaLintCode.NonDecimalRound }),
      );
    });

    it('uses promoted precision for direct, transitive, and unmaterialized collection rules', () => {
      const result = lintSchema({
        price: { precision: PrecisionMode.Decimal, value: '10' },
        direct: { rule: 'price / 3' },
        transitive: { rule: 'direct / 2' },
        rounded: { rule: 'ROUND(direct / 2, 2)' },
        standard: { precision: PrecisionMode.Standard, rule: 'ROUND(TO_NUMBER(price), 2)' },
        items: {
          collection: {
            itemSchema: {
              cost: { precision: PrecisionMode.Decimal, value: '10' },
              line: { rule: 'cost / 3' },
            },
          },
        },
        total: { rule: 'SUM(items[*].line) / 3' },
      });

      expect(
        result.issues
          .filter(({ code }) => code === SchemaLintCode.UnroundedDecimalDivision)
          .map(({ path }) => path),
      ).toEqual(['direct', 'transitive', 'items[*].line', 'total']);
      expect(
        result.issues
          .filter(({ code }) => code === SchemaLintCode.NonDecimalRound)
          .map(({ path }) => path),
      ).toEqual(['standard']);
    });

    it('honors concrete row overrides and partially indexed wildcard scopes', () => {
      const result = lintSchema({
        groups: {
          collection: {
            itemSchema: {
              items: {
                collection: {
                  itemSchema: {
                    amount: { precision: PrecisionMode.Decimal, value: '5' },
                  },
                },
              },
            },
          },
        },
        'groups[0].items[0].amount': { precision: PrecisionMode.Standard, value: 5 },
        'groups[1].items[0].amount': { precision: PrecisionMode.Decimal, value: '5' },
        first: { rule: 'SUM(groups[0].items[*].amount) / 3' },
        second: { rule: 'SUM(groups[1].items[*].amount) / 3' },
        combined: { rule: 'SUM(groups[*].items[*].amount) / 3' },
      });

      expect(
        result.issues
          .filter(({ code }) => code === SchemaLintCode.UnroundedDecimalDivision)
          .map(({ path }) => path),
      ).toEqual(['second', 'combined']);
    });

    it('warns when ROUND is used on non-decimal rules and suppresses warning when decimal precision is configured', () => {
      const schema = {
        amount: { value: 1.005 },
        rounded: { rule: 'ROUND(amount, 2)' },
        items: {
          collection: {
            itemSchema: {
              price: { value: 1.005 },
              roundedLine: { rule: 'ROUND(price, 2)' },
            },
          },
        },
      };

      const defaultResult = lintSchema(schema);
      expect(defaultResult.ok).toBe(true);
      const roundWarnings = defaultResult.issues.filter(
        (i) => i.code === SchemaLintCode.NonDecimalRound,
      );
      expect(roundWarnings.map((w) => w.path).sort()).toEqual(['items[*].roundedLine', 'rounded']);

      const engineDefaultDecimal = lintSchema(schema, { defaultPrecision: PrecisionMode.Decimal });
      expect(
        engineDefaultDecimal.issues.filter((i) => i.code === SchemaLintCode.NonDecimalRound),
      ).toEqual([]);

      const explicitOverride = lintSchema(
        {
          amount: { value: 1.005 },
          decimalRounded: { rule: 'ROUND(amount, 2)', precision: PrecisionMode.Decimal },
          explicitStandard: { rule: 'ROUND(amount, 2)', precision: PrecisionMode.Standard },
        },
        { defaultPrecision: PrecisionMode.Decimal },
      );
      const overrideWarnings = explicitOverride.issues.filter(
        (i) => i.code === SchemaLintCode.NonDecimalRound,
      );
      expect(overrideWarnings).toHaveLength(1);
      expect(overrideWarnings[0]?.path).toBe('explicitStandard');
    });
  });

  describe('field structure checks', () => {
    it.each([
      ['section', { group: true, value: null }, SchemaLintCode.InvalidGroupField],
      ['section', { group: true, rule: '1' }, SchemaLintCode.InvalidGroupField],
      ['__proto__', { value: 1 }, SchemaLintCode.ForbiddenProtoSegment],
      ['profile.__proto__[0].name', { value: 'a' }, SchemaLintCode.ForbiddenProtoSegment],
    ] as const)(
      'rejects %s with %o at the root and in collection templates',
      (key, field, code) => {
        const fields = { [key]: field };
        for (const [path, schema] of [
          [key, fields],
          [`rows[*].${key}`, { rows: { collection: { itemSchema: fields } } }],
        ] as const) {
          const result = lintSchema(schema);
          expect(result.ok).toBe(false);
          expect(result.issues).toContainEqual(
            expect.objectContaining({ severity: 'error', code, path }),
          );
          expect(() => new WtEngine().compile(schema)).toThrow(
            expect.objectContaining({ code: ErrorCode.CompileInvalidMetadata }),
          );
        }
      },
    );

    it('allows a group without a scalar definition and ordinary names containing proto text', () => {
      expect(
        lintSchema({ section: { group: true }, 'section.__proto__label': { value: 1 } }).ok,
      ).toBe(true);
    });

    it('reports errors when collection fields define value or rule', () => {
      const topValueResult = lintSchema({
        items: {
          value: [],
          collection: { itemSchema: { qty: { value: 1 } } },
        },
      });
      expect(topValueResult.ok).toBe(false);
      expect(topValueResult.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            severity: 'error',
            code: SchemaLintCode.InvalidCollectionField,
            path: 'items',
          }),
        ]),
      );

      const nestedRuleResult = lintSchema({
        groups: {
          collection: {
            itemSchema: {
              items: {
                rule: '1',
                collection: { itemSchema: { qty: { value: 1 } } },
              },
            },
          },
        },
      });
      expect(nestedRuleResult.ok).toBe(false);
      expect(nestedRuleResult.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            severity: 'error',
            code: SchemaLintCode.InvalidCollectionField,
            path: 'groups[*].items',
          }),
        ]),
      );
    });

    it('emits RedundantFieldValue warnings when a field defines both value and rule', () => {
      const result = lintSchema({
        a: { value: 2 },
        b: { value: 99, rule: 'a * 3' },
        items: {
          collection: {
            itemSchema: {
              qty: { value: 1 },
              lineTotal: { value: 0, rule: 'qty * 5' },
            },
          },
        },
      });

      expect(result.ok).toBe(true);
      const warnings = result.issues.filter((i) => i.code === SchemaLintCode.RedundantFieldValue);
      expect(warnings.map((w) => w.path).sort()).toEqual(['b', 'items[*].lineTotal']);
    });
  });
});
