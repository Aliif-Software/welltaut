import { type AuthoringField, WtEngine, ErrorCode, PrecisionMode, TimeZone } from '@welltaut/core';
import { describe, expect, it, vi } from 'vitest';

import { ApiErrorCode, HttpStatus, RequestLimit, app } from '../src/index';
import { resolveAuthoringField } from '../src/request';

const FIXED_CLOCK_MS = Date.UTC(2026, 2, 15, 12, 0, 0);
async function postJson(path: string, body: unknown): Promise<Response> {
  return app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('Cloudflare Workers Hono rules API', () => {
  it('evaluates the shared invoice schema and applies discount when subtotal > 1000', async () => {
    const response = await postJson('/evaluate', {
      items: [
        { description: 'Architecture Review', quantity: 10, unitPrice: '150' },
        { description: 'Implementation', quantity: 5, unitPrice: '100' },
      ],
      inputs: {
        discountRate: '0.1',
      },
      clock: FIXED_CLOCK_MS,
      timeZone: TimeZone.Utc,
      idPrefix: 'invoice-req',
    });

    expect(response.status).toBe(HttpStatus.Ok);
    const body = (await response.json()) as {
      values: Record<string, unknown>;
      errors: Record<string, unknown>;
      changeSet: { transactionId: string; timestamp: number };
      state: { schemaVersion: string };
    };

    expect(body.values['itemCount']).toBe(2);
    expect(body.values['subtotal']).toBe('2000');
    expect(body.values['discountAmount']).toBe('200');
    expect(body.values['taxableAmount']).toBe('1800');
    expect(body.values['taxAmount']).toBe('144');
    expect(body.values['total']).toBe('1944');
    expect(body.errors).toEqual({});
    expect(body.changeSet.transactionId).toBe('invoice-req-1');
    expect(body.changeSet.timestamp).toBe(FIXED_CLOCK_MS);
    expect(body.state.schemaVersion).toBe('3.0');
    expect('deterministic' in body).toBe(false);
  });

  it('keeps discountAmount at 0 when subtotal is at or below 1000', async () => {
    const response = await postJson('/evaluate', {
      items: [{ description: 'Advisory', quantity: 10, unitPrice: '100' }],
      inputs: {
        discountRate: '0.2',
      },
      clock: FIXED_CLOCK_MS,
    });

    expect(response.status).toBe(HttpStatus.Ok);
    const body = (await response.json()) as { values: Record<string, unknown> };
    expect(body.values['subtotal']).toBe('1000');
    expect(body.values['discountAmount']).toBe('0');
    expect(body.values['taxableAmount']).toBe('1000');
    expect(body.values['taxAmount']).toBe('80');
    expect(body.values['total']).toBe('1080');
  });

  it('produces identical replay payloads for identical clock, timeZone, and idPrefix', async () => {
    const payload = {
      items: [{ description: 'Audit', quantity: 4, unitPrice: '300' }],
      inputs: { discountRate: '0.15', taxRate: '0.1' },
      clock: FIXED_CLOCK_MS,
      timeZone: TimeZone.Utc,
      idPrefix: 'replay',
    };

    const first = await postJson('/evaluate', payload);
    const second = await postJson('/evaluate', payload);

    expect(first.status).toBe(HttpStatus.Ok);
    expect(second.status).toBe(HttpStatus.Ok);
    expect(await first.json()).toEqual(await second.json());
  });

  it('returns HTTP 400 with ErrorCode.InvalidTimeZone for invalid IANA time zones', async () => {
    const response = await postJson('/evaluate', {
      items: [{ description: 'Service', quantity: 1, unitPrice: '100' }],
      timeZone: 'Mars/Olympus_Mons',
    });

    expect(response.status).toBe(HttpStatus.BadRequest);
    const body = (await response.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe(ErrorCode.InvalidTimeZone);
  });

  it('returns HTTP 400 on malformed JSON or invalid payloads', async () => {
    const badJson = await app.request('/evaluate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid-json',
    });
    expect(badJson.status).toBe(HttpStatus.BadRequest);
    const badJsonBody = (await badJson.json()) as { error: { code: string } };
    expect(badJsonBody.error.code).toBe(ApiErrorCode.InvalidJson);

    const missingPath = await postJson('/explain', {
      items: [{ description: 'Service', quantity: 1, unitPrice: '100' }],
    });
    expect(missingPath.status).toBe(HttpStatus.BadRequest);
    const missingPathBody = (await missingPath.json()) as { error: { code: string } };
    expect(missingPathBody.error.code).toBe(ApiErrorCode.InvalidPayload);
  });

  it('rejects nested plain objects inside inputs or items values with HTTP 400', async () => {
    const nestedInputResponse = await postJson('/evaluate', {
      inputs: {
        customerName: { nested: 'not-an-engine-value' },
      },
    });
    expect(nestedInputResponse.status).toBe(HttpStatus.BadRequest);
    const nestedInputBody = (await nestedInputResponse.json()) as { error: { code: string } };
    expect(nestedInputBody.error.code).toBe(ApiErrorCode.InvalidPayload);

    const nestedItemResponse = await postJson('/evaluate', {
      items: [{ description: { text: 'not-an-engine-value' }, quantity: 1, unitPrice: '10' }],
    });
    expect(nestedItemResponse.status).toBe(HttpStatus.BadRequest);
    const nestedItemBody = (await nestedItemResponse.json()) as { error: { code: string } };
    expect(nestedItemBody.error.code).toBe(ApiErrorCode.InvalidPayload);
  });

  it('explains a computed field and attaches an EvaluationTraceEvent on POST /explain', async () => {
    const response = await postJson('/explain', {
      path: 'total',
      items: [{ description: 'License', quantity: 2, unitPrice: '600' }],
      inputs: { discountRate: '0.1' },
      clock: FIXED_CLOCK_MS,
      timeZone: TimeZone.Utc,
      idPrefix: 'explain-tx',
    });

    expect(response.status).toBe(HttpStatus.Ok);
    const body = (await response.json()) as {
      explanation: {
        path: string;
        value: unknown;
        rule: string;
        dependencies: string[];
        dependents: string[];
        visible: boolean;
      };
      trace: {
        transactionId: string;
        triggeredPaths: string[];
        executionPlan: string[];
        evaluatedPaths: string[];
        durationMs: number;
      };
    };

    expect(body.explanation.path).toBe('total');
    expect(body.explanation.value).toBe('1166.4');
    expect(body.explanation.rule).toBe('taxableAmount + taxAmount');
    expect(body.explanation.dependencies).toEqual(['taxableAmount', 'taxAmount']);
    expect(body.explanation.visible).toBe(true);
    expect(body.trace.transactionId).toBe('explain-tx-1');
    expect(body.trace.evaluatedPaths).toContain('subtotal');
    expect(body.trace.evaluatedPaths).toContain('total');
    expect(body.trace.durationMs).toBeGreaterThanOrEqual(0);
    expect('deterministic' in body).toBe(false);
  });

  it('rejects schema validation failures with HTTP 400 and structured errors', async () => {
    const invalidEmail = await postJson('/evaluate', {
      items: [{ description: 'Consulting', quantity: 1, unitPrice: '100' }],
      inputs: { customerEmail: 'not-an-email' },
    });
    expect(invalidEmail.status).toBe(HttpStatus.BadRequest);
    const emailBody = (await invalidEmail.json()) as {
      error: { code: string; errorsByPath: Record<string, string[]> };
    };
    expect(emailBody.error.code).toBe(ApiErrorCode.ValidationFailed);
    expect(emailBody.error.errorsByPath['customerEmail']).toContain('Invalid email address');

    const negativeQty = await postJson('/evaluate', {
      items: [{ description: 'Consulting', quantity: -2, unitPrice: '100' }],
    });
    expect(negativeQty.status).toBe(HttpStatus.BadRequest);
    const qtyBody = (await negativeQty.json()) as {
      error: { code: string; errorsByPath: Record<string, string[]> };
    };
    expect(qtyBody.error.code).toBe(ApiErrorCode.ValidationFailed);
    expect(qtyBody.error.errorsByPath['items[0].quantity']).toContain('Quantity must be greater than 0');

    const missingDescription = await postJson('/evaluate', {
      items: [{ quantity: 1, unitPrice: '100' }],
    });
    expect(missingDescription.status).toBe(HttpStatus.BadRequest);
    const descBody = (await missingDescription.json()) as {
      error: { code: string; errorsByPath: Record<string, string[]> };
    };
    expect(descBody.error.code).toBe(ApiErrorCode.ValidationFailed);
    expect(descBody.error.errorsByPath['items[0].description']).toContain('Description is required');

    const excessiveDiscount = await postJson('/evaluate', {
      items: [{ description: 'Enterprise', quantity: 2, unitPrice: '600' }],
      inputs: { discountRate: '0.6' },
    });
    expect(excessiveDiscount.status).toBe(HttpStatus.BadRequest);
    const discountBody = (await excessiveDiscount.json()) as {
      error: { code: string; errorsByPath: Record<string, string[]> };
    };
    expect(discountBody.error.code).toBe(ApiErrorCode.ValidationFailed);
    expect(discountBody.error.errorsByPath['discountRate']).toContain('Maximum discount is 50%');

    const numericOverflow = await postJson('/evaluate', {
      items: [
        {
          description: 'Enterprise',
          quantity: Number.MAX_SAFE_INTEGER + 1,
          unitPrice: '600000000',
        },
      ],
    });
    expect(numericOverflow.status).toBe(HttpStatus.BadRequest);
    const overflowBody = (await numericOverflow.json()) as {
      error: { code: string; evaluationErrors: Record<string, { code: string }> };
    };
    expect(overflowBody.error.code).toBe(ApiErrorCode.EvaluationFailed);
    expect(overflowBody.error.evaluationErrors['items[0].lineTotal']?.code).toBe(ErrorCode.EvalNumericOverflow);

    const invalidDateAndTaxAndEmptyItems = await postJson('/evaluate', {
      invoiceDate: '01/15/2026',
      items: [],
      inputs: { taxRate: '1.5' },
    });
    expect(invalidDateAndTaxAndEmptyItems.status).toBe(HttpStatus.BadRequest);
    const multiBody = (await invalidDateAndTaxAndEmptyItems.json()) as {
      error: { code: string; errorsByPath: Record<string, string[]> };
    };
    expect(multiBody.error.code).toBe(ApiErrorCode.ValidationFailed);
    expect(multiBody.error.errorsByPath['invoiceDate']).toContain('Invoice date must be a valid YYYY-MM-DD date');
    expect(multiBody.error.errorsByPath['itemCount']).toContain('At least one line item is required');
    expect(multiBody.error.errorsByPath['taxRate']).toContain('Tax rate cannot exceed 100%');

    const impossibleDate = await postJson('/evaluate', {
      invoiceDate: '2026-02-31',
      items: [{ description: 'Advisory', quantity: 1, unitPrice: '100' }],
    });
    expect(impossibleDate.status).toBe(HttpStatus.BadRequest);
    const impossibleBody = (await impossibleDate.json()) as {
      error: { code: string; errorsByPath: Record<string, string[]> };
    };
    expect(impossibleBody.error.code).toBe(ApiErrorCode.ValidationFailed);
    expect(impossibleBody.error.errorsByPath['invoiceDate']).toContain('Invoice date must be a valid YYYY-MM-DD date');

    const nonLeapYearDate = await postJson('/evaluate', {
      invoiceDate: '2026-02-29',
      items: [{ description: 'Advisory', quantity: 1, unitPrice: '100' }],
    });
    expect(nonLeapYearDate.status).toBe(HttpStatus.BadRequest);
    const nonLeapBody = (await nonLeapYearDate.json()) as {
      error: { code: string; errorsByPath: Record<string, string[]> };
    };
    expect(nonLeapBody.error.code).toBe(ApiErrorCode.ValidationFailed);
    expect(nonLeapBody.error.errorsByPath['invoiceDate']).toContain('Invoice date must be a valid YYYY-MM-DD date');

    const leapYearDate = await postJson('/evaluate', {
      invoiceDate: '2024-02-29',
      items: [{ description: 'Advisory', quantity: 1, unitPrice: '100' }],
    });
    expect(leapYearDate.status).toBe(HttpStatus.Ok);
    const leapBody = (await leapYearDate.json()) as { values: Record<string, unknown> };
    expect(leapBody.values['invoiceDate']).toBe('2024-02-29');
  });

  it('uses PrecisionMode.Decimal and applies invoiceDate cleanly per request without stale caching', async () => {
    const first = await postJson('/evaluate', {
      invoiceDate: '2026-01-15',
      items: [{ description: 'Micro', quantity: 3, unitPrice: '0.1' }],
    });
    expect(first.status).toBe(HttpStatus.Ok);
    const firstBody = (await first.json()) as { values: Record<string, unknown> };
    expect(firstBody.values['invoiceDate']).toBe('2026-01-15');
    expect(firstBody.values['items[0].lineTotal']).toBe('0.3');
    expect(firstBody.values['subtotal']).toBe('0.3');
    expect(firstBody.values['taxRate']).toBe('0.08');
    expect(firstBody.values['taxAmount']).toBe('0.02');
    expect(firstBody.values['total']).toBe('0.32');

    const tieCase = await postJson('/evaluate', {
      invoiceDate: '2026-01-15',
      items: [
        { description: 'Half-cent item', quantity: 1, unitPrice: '1.005' },
        { description: 'Base item', quantity: 1, unitPrice: '9.04' },
      ],
      inputs: { taxRate: '0.1' },
    });
    expect(tieCase.status).toBe(HttpStatus.Ok);
    const tieBody = (await tieCase.json()) as { values: Record<string, unknown> };
    expect(tieBody.values['items[0].lineTotal']).toBe('1.01');
    expect(tieBody.values['subtotal']).toBe('10.05');
    expect(tieBody.values['taxAmount']).toBe('1.01');
    expect(tieBody.values['total']).toBe('11.06');

    const second = await postJson('/evaluate', {
      invoiceDate: '2026-02-20',
      items: [{ description: 'Micro', quantity: 1, unitPrice: '10' }],
    });
    expect(second.status).toBe(HttpStatus.Ok);
    const secondBody = (await second.json()) as { values: Record<string, unknown> };
    expect(secondBody.values['invoiceDate']).toBe('2026-02-20');
    expect(secondBody.values['subtotal']).toBe('10');

    expect(PrecisionMode.Decimal).toBe('DECIMAL');
  });

  it('enforces payload size and array/string limits with HTTP 413 and HTTP 400', async () => {
    const oversizedBody = JSON.stringify({
      inputs: { customerName: 'A'.repeat(RequestLimit.MaxBodyBytes + 1024) },
    });
    const tooLargeRes = await app.request('/evaluate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: oversizedBody,
    });
    expect(tooLargeRes.status).toBe(HttpStatus.PayloadTooLarge);
    const tooLargeBody = (await tooLargeRes.json()) as { error: { code: string } };
    expect(tooLargeBody.error.code).toBe(ApiErrorCode.PayloadTooLarge);

    const tooManyItems = Array.from({ length: RequestLimit.MaxItemsLength + 1 }, (_, i) => ({
      description: `Item ${i}`,
      quantity: 1,
      unitPrice: '1',
    }));
    const itemsLimitRes = await postJson('/evaluate', { items: tooManyItems });
    expect(itemsLimitRes.status).toBe(HttpStatus.BadRequest);
    const itemsLimitBody = (await itemsLimitRes.json()) as { error: { code: string } };
    expect(itemsLimitBody.error.code).toBe(ApiErrorCode.InvalidPayload);

    const tooManyInputs: Record<string, number> = {};
    for (let i = 0; i <= RequestLimit.MaxInputsKeys; i += 1) {
      tooManyInputs[`k${i}`] = i;
    }
    const inputsLimitRes = await postJson('/evaluate', { inputs: tooManyInputs });
    expect(inputsLimitRes.status).toBe(HttpStatus.BadRequest);
    const inputsLimitBody = (await inputsLimitRes.json()) as { error: { code: string } };
    expect(inputsLimitBody.error.code).toBe(ApiErrorCode.InvalidPayload);
  });

  it('rejects wrong domain input types, unknown keys, computed keys, and whitespace-only text', async () => {
    for (const invalidPayload of [
      { items: [{ description: true, quantity: 1, unitPrice: '10' }] },
      { items: [{ description: false, quantity: 1, unitPrice: '10' }] },
      { items: [{ description: ['array-text'], quantity: 1, unitPrice: '10' }] },
      { items: [{ description: 123, quantity: 1, unitPrice: '10' }] },
      { items: [{ description: null, quantity: 1, unitPrice: '10' }] },
      { items: [{ description: 'Valid', quantity: true, unitPrice: '10' }] },
      { items: [{ description: 'Valid', quantity: 1, unitPrice: 10 }] },
      { items: [{ description: 'Valid', quantity: 1, unitPrice: '1e50000' }] },
      { items: [{ description: 'Valid', quantity: 1, unitPrice: '10', extra: 'nope' }] },
      { items: [{ description: 'Valid', quantity: 1, unitPrice: '10', lineTotal: 999 }] },
      {
        items: [{ description: 'Valid', quantity: 1, unitPrice: '10' }],
        inputs: { customerName: ['Acme'] },
      },
      {
        items: [{ description: 'Valid', quantity: 1, unitPrice: '10' }],
        inputs: { 'items[0].description': true },
      },
      {
        items: [{ description: 'Valid', quantity: 1, unitPrice: '10' }],
        inputs: { taxRate: 0.08 },
      },
      {
        items: [{ description: 'Valid', quantity: 1, unitPrice: '10' }],
        inputs: { subtotal: 500 },
      },
      {
        items: [{ description: 'Valid', quantity: 1, unitPrice: '10' }],
        inputs: { unknownField: 'x' },
      },
    ]) {
      const res = await postJson('/evaluate', invalidPayload);
      expect(res.status).toBe(HttpStatus.BadRequest);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe(ApiErrorCode.InvalidPayload);
    }

    const blankDescRes = await postJson('/evaluate', {
      items: [{ description: '   ', quantity: 1, unitPrice: '10' }],
      inputs: { customerName: '  \t ' },
    });
    expect(blankDescRes.status).toBe(HttpStatus.BadRequest);
    const blankBody = (await blankDescRes.json()) as {
      error: { code: string; errorsByPath: Record<string, string[]> };
    };
    expect(blankBody.error.code).toBe(ApiErrorCode.ValidationFailed);
    expect(blankBody.error.errorsByPath['items[0].description']).toContain('Description must be non-empty text');
    expect(blankBody.error.errorsByPath['customerName']).toContain('Customer name must be non-empty text');
  });

  it('aborts streaming requests once cumulative bytes exceed MaxBodyBytes without buffering the rest', async () => {
    const chunkSize = 16 * 1024;
    const totalChunks = 20;
    let pulledChunks = 0;
    let cancelled = false;
    const encoder = new TextEncoder();

    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulledChunks >= totalChunks) {
          controller.close();
          return;
        }
        pulledChunks += 1;
        controller.enqueue(encoder.encode('x'.repeat(chunkSize)));
      },
      cancel() {
        cancelled = true;
      },
    });

    const req = new Request('http://localhost/evaluate', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': '10',
      },
      body: oversizedStream,
      duplex: 'half',
    } as RequestInit);

    const res = await app.request(req);
    expect(res.status).toBe(HttpStatus.PayloadTooLarge);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe(ApiErrorCode.PayloadTooLarge);
    expect(cancelled).toBe(true);
    expect(pulledChunks).toBeLessThanOrEqual(Math.floor(RequestLimit.MaxBodyBytes / chunkSize) + 1);

    // Split multi-byte UTF-8 sequence across chunks inside the byte limit decodes cleanly.
    const validBytes = encoder.encode(
      JSON.stringify({
        items: [{ description: 'Café \u{1F4C4}', quantity: 1, unitPrice: '10' }],
      }),
    );
    const splitAt = validBytes.indexOf(0xf0) + 2;
    const splitStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(validBytes.subarray(0, splitAt));
        controller.enqueue(validBytes.subarray(splitAt));
        controller.close();
      },
    });
    const splitReq = new Request('http://localhost/evaluate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: splitStream,
      duplex: 'half',
    } as RequestInit);
    const splitRes = await app.request(splitReq);
    expect(splitRes.status).toBe(HttpStatus.Ok);
    const splitBody = (await splitRes.json()) as { values: Record<string, unknown> };
    expect(splitBody.values['items[0].description']).toBe('Café \u{1F4C4}');
  });

  it('evaluates multi-item invoices inside a single flat engine transaction', async () => {
    const dispatchSpy = vi.spyOn(WtEngine.prototype, 'dispatch');
    try {
      const items = Array.from({ length: 50 }, (_, index) => ({
        description: `Line ${index + 1}`,
        quantity: 1,
        unitPrice: '10.01',
      }));
      const response = await postJson('/evaluate', {
        invoiceDate: '2026-03-15',
        items,
        inputs: { taxRate: '0.08' },
      });
      expect(response.status).toBe(HttpStatus.Ok);
      expect(dispatchSpy).not.toHaveBeenCalled();
      const body = (await response.json()) as {
        changeSet: { transactionId: string };
        values: Record<string, unknown>;
      };
      expect(body.changeSet.transactionId).toMatch(/-1$/);
      expect(body.values['itemCount']).toBe(50);
      expect(body.values['subtotal']).toBe('500.5');
      expect(body.values['taxAmount']).toBe('40.04');
      expect(body.values['total']).toBe('540.54');
    } finally {
      dispatchSpy.mockRestore();
    }
  });

  it('returns a sanitized JSON HTTP 500 envelope on unexpected runtime errors', async () => {
    const compileSpy = vi.spyOn(WtEngine.prototype, 'compile').mockImplementationOnce(() => {
      throw new Error('secret-internal-failure-detail');
    });
    try {
      const response = await postJson('/evaluate', {
        items: [{ description: 'Item', quantity: 1, unitPrice: '10' }],
      });
      expect(response.status).toBe(HttpStatus.InternalError);
      const body = (await response.json()) as { error: { code: string; message: string } };
      expect(body).toEqual({
        error: {
          code: ApiErrorCode.InternalError,
          message: 'Internal server error',
        },
      });
    } finally {
      compileSpy.mockRestore();
    }
  });

  it('rejects __proto__ keys in inputs and items, requires application/json Content-Type, reports explain(toString) as absent, and accepts null cleared numeric inputs', async () => {
    const protoInputRes = await app.request('/evaluate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"inputs":{"__proto__":[1,2]},"items":[{"description":"Item","quantity":1,"unitPrice":10}]}',
    });
    expect(protoInputRes.status).toBe(HttpStatus.BadRequest);
    const protoInputBody = (await protoInputRes.json()) as { error: { code: string } };
    expect(protoInputBody.error.code).toBe(ApiErrorCode.InvalidPayload);

    const protoItemRes = await app.request('/evaluate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"items":[{"__proto__":[1],"description":"Item","quantity":1,"unitPrice":10}]}',
    });
    expect(protoItemRes.status).toBe(HttpStatus.BadRequest);

    const wrongTypeRes = await app.request('/evaluate', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{"items":[{"description":"Item","quantity":1,"unitPrice":10}]}',
    });
    expect(wrongTypeRes.status).toBe(HttpStatus.UnsupportedMediaType);
    const wrongTypeBody = (await wrongTypeRes.json()) as { error: { code: string } };
    expect(wrongTypeBody.error.code).toBe(ApiErrorCode.UnsupportedMediaType);

    const charsetRes = await app.request('/evaluate', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        inputs: { discountRate: null },
        items: [{ description: 'Item', quantity: 1, unitPrice: '100' }],
        clock: FIXED_CLOCK_MS,
      }),
    });
    expect(charsetRes.status).toBe(HttpStatus.Ok);

    const explainProtoRes = await postJson('/explain', {
      path: 'toString',
      items: [{ description: 'Item', quantity: 1, unitPrice: '10' }],
      clock: FIXED_CLOCK_MS,
    });
    expect(explainProtoRes.status).toBe(HttpStatus.Ok);
    const explainBody = (await explainProtoRes.json()) as {
      explanation: { exists: boolean; path: string };
    };
    expect(explainBody.explanation.exists).toBe(false);
  });

  it('reports specific DecimalError messages on out-of-range decimal inputs', async () => {
    const response = await postJson('/evaluate', {
      items: [{ description: 'Huge', quantity: 1, unitPrice: '1'.repeat(200) }],
      clock: FIXED_CLOCK_MS,
    });
    expect(response.status).toBe(HttpStatus.BadRequest);
    const body = (await response.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe(ApiErrorCode.InvalidPayload);
    expect(body.error.message).toContain('is invalid:');
  });

  it('omits evaluationErrors when validation fails with zero evaluation errors and rejects out-of-range clock', async () => {
    const invalidRes = await postJson('/evaluate', {
      items: [{ description: 'Item', quantity: 1, unitPrice: '10' }],
      inputs: { customerEmail: 'not-an-email' },
      clock: FIXED_CLOCK_MS,
    });
    expect(invalidRes.status).toBe(HttpStatus.BadRequest);
    const invalidBody = (await invalidRes.json()) as { error: Record<string, unknown> };
    expect('evaluationErrors' in invalidBody.error).toBe(false);

    const clockRes = await postJson('/evaluate', {
      items: [{ description: 'Item', quantity: 1, unitPrice: '10' }],
      clock: 1e20,
    });
    expect(clockRes.status).toBe(HttpStatus.BadRequest);
  });

  it('resolves nested object groups and collections while rejecting malformed paths', () => {
    const fields: Record<string, AuthoringField> = {
      billing: {
        type: 'object',
        fields: {
          address: {
            type: 'object',
            fields: {
              city: { type: 'text' },
            },
          },
        },
      },
      orders: {
        type: 'collection',
        collection: {
          itemSchema: {
            version: '1.0',
            fields: {
              meta: {
                type: 'object',
                fields: {
                  note: { type: 'text' },
                },
              },
              lines: {
                type: 'collection',
                collection: {
                  itemSchema: {
                    version: '1.0',
                    fields: {
                      amount: { type: 'number' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };

    expect(resolveAuthoringField('billing.address.city', fields)).toEqual({ type: 'text' });
    expect(resolveAuthoringField('orders[0].meta.note', fields)).toEqual({ type: 'text' });
    expect(resolveAuthoringField('orders[0].lines[2].amount', fields)).toEqual({ type: 'number' });

    expect(resolveAuthoringField('', fields)).toBeUndefined();
    expect(resolveAuthoringField('billing..address.city', fields)).toBeUndefined();
    expect(resolveAuthoringField('.billing.address.city', fields)).toBeUndefined();
    expect(resolveAuthoringField('billing.address.city.', fields)).toBeUndefined();
    expect(resolveAuthoringField('orders[0]', fields)).toBeUndefined();
    expect(resolveAuthoringField('orders[01].meta.note', fields)).toBeUndefined();
    expect(resolveAuthoringField('orders[*].meta.note', fields)).toBeUndefined();
    expect(resolveAuthoringField('orders[-1].meta.note', fields)).toBeUndefined();
    expect(resolveAuthoringField('orders[0][1].meta.note', fields)).toBeUndefined();
    expect(resolveAuthoringField('orders.meta.note', fields)).toBeUndefined();
    expect(resolveAuthoringField('billing[0].address.city', fields)).toBeUndefined();
    expect(resolveAuthoringField('__proto__.toString', fields)).toBeUndefined();
  });
});
