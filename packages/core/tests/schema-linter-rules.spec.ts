import { describe, it, expect } from 'vitest';

import { ErrorCode, SchemaLintCode } from '../src/constants';
import { allBuiltins } from '../src/core/builtins';
import { WtEngine } from '../src/core/engine';
import { ArityKind, FunctionName, HiddenValueBehavior, PrecisionMode } from '../src/core/model';
import { FunctionRegistry } from '../src/core/registry';
import { lintSchema } from '../src/validation/schema-linter';

describe('lintSchema', () => {
  it.each([
    'POWER(2, -9223372036854775808)',
    'POWER(1 / 3, 2)',
    'POWER(SQRT(2), 0)',
    'POWER(AVG(xs), 2)',
    'POWER(x, 37)',
    'POWER(DECIMAL(" 2 "), -1)',
  ])('checks rounding inside %s', (rule) => {
    const result = lintSchema({
      x: { value: '0.1', precision: PrecisionMode.Decimal },
      xs: { value: [1, 2] },
      p: { precision: PrecisionMode.Decimal, rule },
    });
    expect(
      result.issues.some((issue) => issue.path === 'p' && issue.code === SchemaLintCode.UnroundedDecimalDivision),
    ).toBe(true);
  });
  describe('static purity checks', () => {
    it('flags TODAY() across rules, visibility, validations, untaken lazy branches, and nested collection items', () => {
      const result = lintSchema({
        dueDate: {
          value: '2026-06-01',
          validations: [{ rule: 'DATE_DIFF(value, TODAY()) >= 0', message: 'Date cannot be in the past' }],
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
      const impureWarnings = result.issues.filter((issue) => issue.code === SchemaLintCode.ImpureFunctionCall);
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

      const impureWarnings = result.issues.filter((issue) => issue.code === SchemaLintCode.ImpureFunctionCall);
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
      expect(pureResult.issues.filter((i) => i.code === SchemaLintCode.ImpureFunctionCall)).toEqual([]);

      const impureResult = lintSchema(
        {
          x: { value: 1 },
          y: { rule: 'PURE_FN(x) + IMPURE_FN()' },
        },
        { registry },
      );
      expect(impureResult.ok).toBe(true);
      const warnings = impureResult.issues.filter((i) => i.code === SchemaLintCode.ImpureFunctionCall);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.path).toBe('y');
      expect(warnings[0]?.message).toContain('IMPURE_FN');
    });

    it('resolves built-in purity metadata when options.registry is omitted', () => {
      const result = lintSchema({
        stamp: { rule: 'TODAY()' },
      });
      expect(result.ok).toBe(true);
      expect(result.issues.filter((i) => i.code === SchemaLintCode.ImpureFunctionCall)).toHaveLength(1);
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
      [FunctionName.Power, '3, -1'],
      [FunctionName.Sqrt, '2'],
      [FunctionName.Avg, '1, 2'],
    ] as const)('only warns about implicit division in the built-in %s', (name, args) => {
      const rule = `${name}(${args})`;
      expect(warnsAboutDivision(rule)).toBe(true);
      expect(warnsAboutDivision(rule, registryWithOverride(name))).toBe(false);
    });

    it('skips warnings for terminating negative powers and warns for wrapped decimal power overflow', () => {
      expect(warnsAboutDivision(`${FunctionName.Power}(2, -1)`)).toBe(false);
      expect(warnsAboutDivision(`${FunctionName.Power}(0.5, -1)`)).toBe(false);
      expect(warnsAboutDivision(`${FunctionName.Power}(${FunctionName.Decimal}('0.1'), 37)`)).toBe(true);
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
      expect(result.issues).not.toContainEqual(expect.objectContaining({ code: SchemaLintCode.NonDecimalRound }));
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
        result.issues.filter(({ code }) => code === SchemaLintCode.UnroundedDecimalDivision).map(({ path }) => path),
      ).toEqual(['direct', 'transitive', 'items[*].line', 'total']);
      expect(
        result.issues.filter(({ code }) => code === SchemaLintCode.NonDecimalRound).map(({ path }) => path),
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
        result.issues.filter(({ code }) => code === SchemaLintCode.UnroundedDecimalDivision).map(({ path }) => path),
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
      const roundWarnings = defaultResult.issues.filter((i) => i.code === SchemaLintCode.NonDecimalRound);
      expect(roundWarnings.map((w) => w.path).sort()).toEqual(['items[*].roundedLine', 'rounded']);

      const engineDefaultDecimal = lintSchema(schema, { defaultPrecision: PrecisionMode.Decimal });
      expect(engineDefaultDecimal.issues.filter((i) => i.code === SchemaLintCode.NonDecimalRound)).toEqual([]);

      const explicitOverride = lintSchema(
        {
          amount: { value: 1.005 },
          decimalRounded: { rule: 'ROUND(amount, 2)', precision: PrecisionMode.Decimal },
          explicitStandard: { rule: 'ROUND(amount, 2)', precision: PrecisionMode.Standard },
        },
        { defaultPrecision: PrecisionMode.Decimal },
      );
      const overrideWarnings = explicitOverride.issues.filter((i) => i.code === SchemaLintCode.NonDecimalRound);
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
    ] as const)('rejects %s with %o at the root and in collection templates', (key, field, code) => {
      const fields = { [key]: field };
      for (const [path, schema] of [
        [key, fields],
        [`rows[*].${key}`, { rows: { collection: { itemSchema: fields } } }],
      ] as const) {
        const result = lintSchema(schema);
        expect(result.ok).toBe(false);
        expect(result.issues).toContainEqual(expect.objectContaining({ severity: 'error', code, path }));
        expect(() => new WtEngine().compile(schema)).toThrow(
          expect.objectContaining({ code: ErrorCode.CompileInvalidMetadata }),
        );
      }
    });

    it('allows a group without a scalar definition and ordinary names containing proto text', () => {
      expect(lintSchema({ section: { group: true }, 'section.__proto__label': { value: 1 } }).ok).toBe(true);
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

    it('checks visibility and validations for precision issues and validates Decimal default values', () => {
      const result = lintSchema({
        qty: { value: 1 },
        price: { precision: PrecisionMode.Decimal, value: '10.00' },
        badDefault: { precision: PrecisionMode.Decimal, value: 10 },
        badTextDefault: { precision: PrecisionMode.Decimal, value: 'not-a-number' },
        stdFlag: {
          value: true,
          visibility: { rule: 'ROUND(qty, 2) > 0', onHide: HiddenValueBehavior.Preserve },
          validations: [{ rule: 'SQRT(price) > 0', message: 'Check root' }],
        },
        decVis: {
          value: true,
          visibility: { rule: 'SQRT(price) > 0', onHide: HiddenValueBehavior.Preserve },
        },
      });

      expect(result.ok).toBe(false);
      expect(result.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ severity: 'error', code: SchemaLintCode.InvalidDefaultValue, path: 'badDefault' }),
          expect.objectContaining({
            severity: 'error',
            code: SchemaLintCode.InvalidDefaultValue,
            path: 'badTextDefault',
          }),
          expect.objectContaining({ severity: 'warning', code: SchemaLintCode.NonDecimalRound, path: 'stdFlag' }),
          expect.objectContaining({
            severity: 'warning',
            code: SchemaLintCode.UnroundedDecimalDivision,
            path: 'stdFlag',
          }),
          expect.objectContaining({
            severity: 'warning',
            code: SchemaLintCode.UnroundedDecimalDivision,
            path: 'decVis',
          }),
        ]),
      );
    });
  });
});
