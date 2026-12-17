import {
  importStructuredData,
  toStructuredData,
  CommandOrigin,
  CommandType,
  WtEngine,
  WtValidation,
  SchemaTransform,
  type AuthoringSchema,
  type EngineValue,
  type EvalError,
  type ExportedEngineState,
} from '@welltaut/core';
import { describe, expect, it } from 'vitest';

import {
  CONFORMANCE_CLOCK_MS,
  CONFORMANCE_ID_PREFIX,
  CONFORMANCE_TIME_ZONE,
  INVOICE_CONFORMANCE_CASES,
  createConformanceEngineOptions,
  extractEvaluationErrorCodes,
  loadInvoiceConformanceFixture,
  loadMigratedInvoiceFixture,
  normalizeConformanceResult,
  pickConformanceValues,
  type InvoiceConformanceCase,
} from '../../../shared/invoice-conformance.fixture';
import { createInvoiceSchema } from '../../../shared/invoice-schema';
import { ApiErrorCode, HttpStatus, app } from '../src/index';

async function evaluateWithCore(testCase: InvoiceConformanceCase) {
  const engine = new WtEngine(createConformanceEngineOptions());
  const validation = new WtValidation(engine);
  try {
    const transformed = new SchemaTransform().transform(createInvoiceSchema(testCase.invoiceDate));
    engine.compile(transformed.coreSchema, { schemaVersion: transformed.schemaVersion });

    const changeSet = engine.batch((dispatch) => {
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

    const summary = await validation.getValidationSummary();
    const values: Record<string, EngineValue> = {};
    for (const [path, node] of Object.entries(engine.getBlackboard().snapshot())) {
      if (node.kind === 'value') {
        values[path] = node.value;
      }
    }
    return {
      changeSet,
      normalized: normalizeConformanceResult({
        summary,
        discountRateVisible: engine.isFieldVisible('discountRate'),
        values,
      }),
    };
  } finally {
    validation.destroy();
    engine.destroy();
  }
}

describe('Cross-runtime invoice conformance (Core & Edge API)', () => {
  it('accepts the dense projection of a reordered, restored invoice', async () => {
    const fixture = loadInvoiceConformanceFixture();
    const testCase = fixture.cases[0];
    if (!testCase) throw new Error('Missing invoice fixture');
    const engine = new WtEngine(createConformanceEngineOptions());
    const copy = new WtEngine(createConformanceEngineOptions());
    try {
      const schema = createInvoiceSchema(testCase.invoiceDate);
      engine.compile(schema);
      copy.compile(schema);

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
      engine.importState(saved);

      const moved = [testCase.items.at(-1), ...testCase.items.slice(0, -1)];
      expect(toStructuredData(engine, { includeComputed: false })).toMatchObject({
        items: moved,
        ...testCase.inputs,
      });
      expect(toStructuredData(engine)).toMatchObject(testCase.expected.values);
      const { items, invoiceDate, ...inputs } = toStructuredData(engine, {
        includeComputed: false,
      });
      const response = await app.request('/evaluate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ invoiceDate, items, inputs, clock: CONFORMANCE_CLOCK_MS }),
      });
      expect(response.status).toBe(HttpStatus.Ok);
      const body = (await response.json()) as {
        state: ExportedEngineState;
        values: Record<string, EngineValue>;
      };
      expect(pickConformanceValues(body.values)).toEqual(testCase.expected.values);
      copy.importState(body.state);
      expect(toStructuredData(copy)).toStrictEqual(toStructuredData(engine));
    } finally {
      engine.destroy();
      copy.destroy();
    }
  });

  it('evaluates monetary inputs from a migrated sparse v0.1.0 snapshot', async () => {
    const { legacy, schema, migrated, invoiceDate, expectedValues, expectedV2 } =
      loadMigratedInvoiceFixture();
    const engine = new WtEngine(createConformanceEngineOptions());
    const validation = new WtValidation(engine);
    try {
      engine.compile(schema);
      engine.importState(migrated);
      const restored = engine.exportState();
      expect(restored).toEqual({
        ...legacy,
        ...expectedV2,
        schemaVersion: schema.version,
        values: expectedValues,
      });
      expect(restored.values['items[2].adjustments[1].amount']).toBe('10.5');
      expect(restored.values['adjustmentsTotal']).toBe('12.5');
      expect((await validation.getValidationSummary()).ready).toBe(true);

      const items = engine.getCollectionRows('items').map(({ index }) => ({
        description: restored.values[`items[${index}].description`],
        quantity: restored.values[`items[${index}].quantity`],
        unitPrice: restored.values[`items[${index}].unitPrice`],
      }));
      const response = await app.request('/evaluate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          invoiceDate,
          items,
          inputs: {
            discountRate: restored.values['discountRate'],
            taxRate: restored.values['taxRate'],
          },
          clock: CONFORMANCE_CLOCK_MS,
        }),
      });
      expect(response.status).toBe(HttpStatus.Ok);
      const body = (await response.json()) as {
        values: Record<string, EngineValue>;
        state: ExportedEngineState;
      };
      expect(body.state.values).toEqual(body.values);
      expect(body.state.errors).toEqual({});
      expect(pickConformanceValues(body.values)).toEqual(pickConformanceValues(expectedValues));
      // The stateless endpoint allocates dense rows in request order.
      const rows = engine.getCollectionRows('items');
      if (body.state.version !== 2) throw new Error('Expected a V2 response');
      expect(body.state.presentContainers).toEqual(['items']);
      expect(body.state.order.items).toEqual(body.state.rowKeys.items?.map(({ key }) => key));
      expect(body.state.rowKeys.items).toHaveLength(rows.length);
      for (const [position, row] of rows.entries()) {
        expect(body.state.rowKeys.items?.[position]?.index).toBe(position);
        for (const field of ['quantity', 'unitPrice', 'lineTotal']) {
          expect(body.values[`items[${position}].${field}`]).toBe(
            expectedValues[`items[${row.index}].${field}`],
          );
        }
      }
    } finally {
      validation.destroy();
      engine.destroy();
    }
  });

  it('keeps the JSON conformance fixture synchronized with createInvoiceSchema()', () => {
    const fixture = loadInvoiceConformanceFixture();
    expect(fixture.clockMs).toBe(CONFORMANCE_CLOCK_MS);
    expect(fixture.timeZone).toBe(CONFORMANCE_TIME_ZONE);
    expect(fixture.idPrefix).toBe(CONFORMANCE_ID_PREFIX);
    expect(fixture.schema as AuthoringSchema).toEqual(createInvoiceSchema());
    expect(fixture.cases).toEqual(INVOICE_CONFORMANCE_CASES);
  });

  it('produces identical normalized outputs across Core and Edge API for all conformance cases', async () => {
    for (const testCase of INVOICE_CONFORMANCE_CASES) {
      const coreResult = await evaluateWithCore(testCase);

      expect(coreResult.normalized).toEqual(testCase.expected);

      const response = await app.request('/evaluate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          invoiceDate: testCase.invoiceDate,
          items: testCase.items,
          inputs: testCase.inputs,
          clock: CONFORMANCE_CLOCK_MS,
          timeZone: CONFORMANCE_TIME_ZONE,
          idPrefix: CONFORMANCE_ID_PREFIX,
        }),
      });

      if (testCase.expected.valid && testCase.expected.ready) {
        expect(response.status).toBe(HttpStatus.Ok);
        const body = (await response.json()) as {
          values: Record<string, EngineValue>;
          errors: Record<string, EvalError>;
          changeSet: { transactionId: string; timestamp: number };
        };
        expect(body.errors).toEqual({});
        expect(body.changeSet.transactionId).toBe(coreResult.changeSet.transactionId);
        expect(body.changeSet.timestamp).toBe(coreResult.changeSet.timestamp);
        expect(pickConformanceValues(body.values)).toEqual(coreResult.normalized.values);
      } else if (testCase.expected.valid) {
        expect(response.status).toBe(HttpStatus.BadRequest);
        const body = (await response.json()) as {
          error: {
            code: string;
            errorsByPath: Record<string, string[]>;
            evaluationErrors?: Record<string, EvalError>;
          };
        };
        expect(body.error.code).toBe(ApiErrorCode.EvaluationFailed);
        expect(body.error.errorsByPath).toEqual(coreResult.normalized.errorsByPath);
        expect(extractEvaluationErrorCodes(body.error.evaluationErrors)).toEqual(
          coreResult.normalized.evaluationErrorCodes,
        );
      } else {
        expect(response.status).toBe(HttpStatus.BadRequest);
        const body = (await response.json()) as {
          error: {
            code: string;
            errorsByPath: Record<string, string[]>;
          };
        };
        expect(body.error.code).toBe(ApiErrorCode.ValidationFailed);
        expect(body.error.errorsByPath).toEqual(coreResult.normalized.errorsByPath);
      }
    }
  });

  it('rejects non-string and whitespace-only text values directly in the shared invoice schema', async () => {
    const engine = new WtEngine(createConformanceEngineOptions());
    const validation = new WtValidation(engine);
    try {
      const transformed = new SchemaTransform().transform(createInvoiceSchema('2026-03-15'));
      engine.compile(transformed.coreSchema, { schemaVersion: transformed.schemaVersion });
      engine.appendItem('items', { description: 'Initial', quantity: 1, unitPrice: '10' });

      for (const badText of [true, false, ['array'], [], 42, '   ', '']) {
        engine.dispatch({
          type: CommandType.SetValue,
          path: 'items[0].description',
          payload: badText,
          origin: CommandOrigin.User,
        });
        engine.dispatch({
          type: CommandType.SetValue,
          path: 'customerName',
          payload: badText,
          origin: CommandOrigin.User,
        });
        const summary = await validation.getValidationSummary();
        expect(summary.valid).toBe(false);
        expect(summary.ready).toBe(false);
        expect(summary.errorsByPath['items[0].description']).toContain(
          'Description must be non-empty text',
        );
        expect(summary.errorsByPath['customerName']).toContain(
          'Customer name must be non-empty text',
        );
      }
    } finally {
      validation.destroy();
      engine.destroy();
    }
  });
});
