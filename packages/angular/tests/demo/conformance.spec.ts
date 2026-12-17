import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import '@angular/compiler';
import {
  importStructuredData,
  toStructuredData,
  CommandOrigin,
  CommandType,
  migrateLegacyDecimalState,
  PrecisionMode,
  SchemaTransform,
  type AuthoringSchema,
  type EngineOptions,
  type EngineValue,
  type ExportedEngineState,
} from '@welltaut/core';
import { describe, expect, it } from 'vitest';

import { WT_ENGINE_OPTIONS } from '../../src/services/wt-engine.service';
import { createFormScope } from '../helpers/form-scope';

const CONFORMANCE_KEY_FIELDS = [
  'subtotal',
  'discountAmount',
  'taxableAmount',
  'taxAmount',
  'total',
] as const;

interface ConformanceCase {
  readonly id: string;
  readonly invoiceDate: string;
  readonly items: readonly Readonly<Record<string, EngineValue>>[];
  readonly inputs: Readonly<Record<string, EngineValue>>;
  readonly expected: {
    readonly valid: boolean;
    readonly ready: boolean;
    readonly discountRateVisible: boolean;
    readonly values: Readonly<Record<string, EngineValue>>;
    readonly evaluationErrorCodes: Readonly<Record<string, string>>;
    readonly errorsByPath: Readonly<Record<string, readonly string[]>>;
  };
}

interface ConformanceFixture {
  readonly clockMs: number;
  readonly timeZone: string;
  readonly idPrefix: string;
  readonly schema: AuthoringSchema;
  readonly cases: readonly ConformanceCase[];
}

function loadFixture(): ConformanceFixture {
  const raw = readFileSync(
    resolve(__dirname, '../../../../apps/shared/invoice-conformance.fixture.json'),
    'utf8',
  );
  return JSON.parse(raw) as ConformanceFixture;
}

function createSequentialIdGenerator(prefix: string): () => string {
  let seq = 0;
  return () => {
    seq += 1;
    return `${prefix}-${seq}`;
  };
}

describe('Cross-runtime invoice conformance (Angular WtEngineService + WtFormService)', () => {
  it('preserves canonical amounts after structured replacement, patch, move and V2 restore', async () => {
    const fixture = loadFixture();
    const testCase = fixture.cases[0];
    if (!testCase) throw new Error('Missing invoice fixture');
    const scope = createFormScope([
      { provide: WT_ENGINE_OPTIONS, useValue: { defaultPrecision: PrecisionMode.Decimal } },
    ]);
    try {
      scope.formService.createForm(fixture.schema);
      const engine = scope.engineService.getEngine();
      if (!engine) throw new Error('Expected Angular engine');

      importStructuredData(
        engine,
        { invoiceDate: testCase.invoiceDate, items: testCase.items },
        { mode: 'replace', applyDefaults: true },
      );
      const last = engine.getPresentationRows('items').at(-1);
      if (!last) throw new Error('Expected invoice lines');
      importStructuredData(engine, testCase.inputs, { mode: 'patch' });
      engine.moveItemByKey('items', last.key, 0);
      const saved = engine.exportState();
      importStructuredData(engine, { items: [] }, { mode: 'patch' });
      scope.engineService.importState(saved);

      const moved = [testCase.items.at(-1), ...testCase.items.slice(0, -1)];
      expect(toStructuredData(engine, { includeComputed: false })).toMatchObject({
        items: moved,
        ...testCase.inputs,
      });
      expect(toStructuredData(engine)).toMatchObject(testCase.expected.values);
      expect(scope.formService.getField('items[2].unitPrice')?.().value()).toBe('0.2');
      expect(scope.engineService.getValue('items[2].lineTotal')).toBe('0.2');
      expect(scope.engineService.getValue('total')).toBe(testCase.expected.values.total);
      expect((await scope.engineService.getValidationSummary())?.ready).toBe(true);
    } finally {
      scope.destroy();
    }
  });

  it('rehydrates migrated decimal values and sparse row keys in the Angular form', async () => {
    const { legacy, schema, expectedValues, expectedV2 } = JSON.parse(
      readFileSync(
        resolve(__dirname, '../../../../apps/shared/legacy-invoice-state.fixture.json'),
        'utf8',
      ),
    ) as {
      legacy: ExportedEngineState;
      schema: AuthoringSchema;
      expectedValues: ExportedEngineState['values'];
      expectedV2: Pick<
        Extract<ExportedEngineState, { version: 2 }>,
        'version' | 'order' | 'presentContainers'
      >;
    };
    const engineOptions = { defaultPrecision: PrecisionMode.Decimal };
    const { coreSchema, schemaVersion } = new SchemaTransform().transform(schema);
    const state = migrateLegacyDecimalState(legacy, coreSchema, engineOptions);
    const scope = createFormScope([{ provide: WT_ENGINE_OPTIONS, useValue: engineOptions }]);
    try {
      scope.formService.createForm(schema);
      scope.engineService.importState({ ...state, schemaVersion });

      expect(scope.engineService.exportState()).toEqual({
        ...legacy,
        ...expectedV2,
        schemaVersion,
        values: expectedValues,
      });
      expect(scope.formService.getField('items[2].adjustments[1].amount')?.().value()).toBe('10.5');
      expect(scope.engineService.getValue('adjustmentsTotal')).toBe('12.5');
      for (const key of CONFORMANCE_KEY_FIELDS) {
        expect(scope.engineService.getValue(key)).toBe(String(legacy.values[key]));
      }
      expect((await scope.engineService.getValidationSummary())?.ready).toBe(true);
    } finally {
      scope.destroy();
    }
  });

  it('matches canonical conformance outputs across standard, overflow, and validation failure cases', async () => {
    const fixture = loadFixture();
    for (const testCase of fixture.cases) {
      const engineOptions: EngineOptions = {
        defaultPrecision: PrecisionMode.Decimal,
        clock: () => fixture.clockMs,
        timeZone: fixture.timeZone,
        idGenerator: createSequentialIdGenerator(fixture.idPrefix),
      };
      const scope = createFormScope([{ provide: WT_ENGINE_OPTIONS, useValue: engineOptions }]);
      try {
        scope.formService.createForm(fixture.schema);
        scope.engineService.batch((dispatch) => {
          dispatch({
            type: CommandType.SetValue,
            path: 'invoiceDate',
            payload: testCase.invoiceDate,
            origin: CommandOrigin.User,
          });
          for (const item of testCase.items) {
            dispatch({
              type: CommandType.AppendItem,
              path: 'items',
              payload: { ...item },
              origin: CommandOrigin.User,
            });
          }
          for (const [path, value] of Object.entries(testCase.inputs)) {
            dispatch({
              type: CommandType.SetValue,
              path,
              payload: value,
              origin: CommandOrigin.User,
            });
          }
        });

        const summary = await scope.engineService.getValidationSummary();
        expect(summary).not.toBeNull();
        if (!summary) continue;

        const blackboard = scope.engineService.getBlackboard();
        const values: Record<string, EngineValue> = {};
        if (blackboard) {
          const snapshot = blackboard.snapshot();
          for (const key of CONFORMANCE_KEY_FIELDS) {
            const node = snapshot[key];
            if (node?.kind === 'value') {
              values[key] = node.value;
            }
          }
        }
        const evaluationErrorCodes: Record<string, string> = {};
        for (const [path, evalError] of Object.entries(summary.evaluationErrors)) {
          evaluationErrorCodes[path] = evalError.code;
        }

        expect({
          valid: summary.valid,
          ready: summary.ready,
          discountRateVisible: scope.engineService.isFieldVisible('discountRate'),
          values,
          evaluationErrorCodes,
          errorsByPath: summary.errorsByPath,
        }).toEqual(testCase.expected);
      } finally {
        scope.destroy();
      }
    }
  });
});
