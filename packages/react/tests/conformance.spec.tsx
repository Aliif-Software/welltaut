import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import {
  CommandOrigin,
  CommandType,
  PrecisionMode,
  type AuthoringSchema,
  type EngineOptions,
  type EngineValue,
  type ValidationSummary,
} from '@welltaut/core';
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { useWtEngine, type UseWtEngineResult } from '../src/use-wt-engine';

afterEach(cleanup);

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
    resolve(__dirname, '../../../apps/shared/invoice-conformance.fixture.json'),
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

async function runReactConformanceCase(fixture: ConformanceFixture, testCase: ConformanceCase) {
  let latest: UseWtEngineResult | undefined;
  const engineOptions: EngineOptions = {
    defaultPrecision: PrecisionMode.Decimal,
    clock: () => fixture.clockMs,
    timeZone: fixture.timeZone,
    idGenerator: createSequentialIdGenerator(fixture.idPrefix),
  };

  function Harness() {
    const api = useWtEngine(fixture.schema, { engineOptions });
    latest = api;
    return null;
  }

  const mounted = render(<Harness />);
  try {
    if (!latest) throw new Error('useWtEngine failed to initialize');
    const api = latest;

    act(() => {
      api.batch((dispatch) => {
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
    });

    const summary: ValidationSummary = await api.validation.getValidationSummary();
    const values: Record<string, EngineValue> = {};
    const snapshot = api.engine.getBlackboard().snapshot();
    for (const key of CONFORMANCE_KEY_FIELDS) {
      const node = snapshot[key];
      if (node?.kind === 'value') {
        values[key] = node.value;
      }
    }
    const evaluationErrorCodes: Record<string, string> = {};
    for (const [path, evalError] of Object.entries(summary.evaluationErrors)) {
      evaluationErrorCodes[path] = evalError.code;
    }
    return {
      valid: summary.valid,
      ready: summary.ready,
      discountRateVisible: Boolean(api.visibility['discountRate']),
      values,
      evaluationErrorCodes,
      errorsByPath: summary.errorsByPath,
    };
  } finally {
    mounted.unmount();
  }
}

describe('Cross-runtime invoice conformance (React useWtEngine)', () => {
  it('matches canonical conformance outputs across standard, overflow, and validation failure cases', async () => {
    const fixture = loadFixture();
    for (const testCase of fixture.cases) {
      const actual = await runReactConformanceCase(fixture, testCase);
      expect(actual).toEqual(testCase.expected);
    }
  });
});
