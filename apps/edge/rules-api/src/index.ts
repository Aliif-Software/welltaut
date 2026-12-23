import {
  CommandOrigin,
  CommandType,
  WtEngine,
  WtProtocolError,
  WtValidation,
  PrecisionMode,
  TimeZone,
  type ChangeSet,
  type EngineOptions,
  type EngineValue,
  type EvalError,
  type EvaluationTraceEvent,
  type ExportedEngineState,
  type FieldExplanation,
  type ValidationResult,
} from '@welltaut/core';
import { Hono } from 'hono';

import {
  type EvaluateRequestBody,
  ITEMS_COLLECTION_PATH,
  INVOICE_DATE_PATH,
  getTransformedInvoiceSchema,
  ApiErrorCode,
  HttpStatus,
  parseEvaluateBody,
  parseExplainBody,
  readBoundedJsonBody,
} from './request';

export { ApiErrorCode, HttpStatus, RequestLimit } from './request';

const DEFAULT_ID_PREFIX = 'edge-tx';
type ExecutionOutcome =
  | {
      readonly ok: true;
      readonly values: Record<string, EngineValue>;
      readonly errors: Record<string, EvalError>;
      readonly changeSet: ChangeSet;
      readonly state: ExportedEngineState;
      readonly explanation?: FieldExplanation;
      readonly trace: EvaluationTraceEvent | null;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly errorsByPath: Readonly<Record<string, readonly string[]>>;
      readonly details: readonly ValidationResult[];
      readonly evaluationErrors?: Readonly<Record<string, Readonly<EvalError>>>;
    };

function createSequentialIdGenerator(prefix: string): () => string {
  let sequence = 0;
  return () => {
    sequence += 1;
    return `${prefix}-${sequence}`;
  };
}

async function executeInvoiceRules(payload: EvaluateRequestBody, explainPath?: string): Promise<ExecutionOutcome> {
  const traces: EvaluationTraceEvent[] = [];
  const fixedClock = payload.clock;
  const options: EngineOptions = {
    defaultPrecision: PrecisionMode.Decimal,
    timeZone: payload.timeZone ?? TimeZone.Utc,
    idGenerator: createSequentialIdGenerator(payload.idPrefix ?? DEFAULT_ID_PREFIX),
    ...(fixedClock !== undefined ? { clock: () => fixedClock } : {}),
    ...(explainPath !== undefined
      ? {
          onTrace: (event: EvaluationTraceEvent) => {
            traces.push(event);
          },
        }
      : {}),
  };

  const engine = new WtEngine(options);
  const validation = new WtValidation(engine);
  try {
    const transformed = getTransformedInvoiceSchema();
    engine.compile(transformed.coreSchema, { schemaVersion: transformed.schemaVersion });

    const changeSet = engine.batch((dispatch) => {
      if (payload.invoiceDate !== undefined) {
        dispatch({
          type: CommandType.SetValue,
          path: INVOICE_DATE_PATH,
          payload: payload.invoiceDate,
          origin: CommandOrigin.User,
        });
      }
      if (payload.items !== undefined) {
        for (const item of payload.items) {
          dispatch({
            type: CommandType.AppendItem,
            path: ITEMS_COLLECTION_PATH,
            payload: item,
            origin: CommandOrigin.User,
          });
        }
      }
      if (payload.inputs !== undefined) {
        for (const [path, value] of Object.entries(payload.inputs)) {
          dispatch({
            type: CommandType.SetValue,
            path,
            payload: value,
            origin: CommandOrigin.User,
          });
        }
      }
    });

    const summary = await validation.getValidationSummary();
    if (!summary.valid) {
      return {
        ok: false,
        code: ApiErrorCode.ValidationFailed,
        message: 'Schema validation failed',
        errorsByPath: summary.errorsByPath,
        details: summary.results.filter((entry) => !entry.valid),
        ...(Object.keys(summary.evaluationErrors).length > 0 ? { evaluationErrors: summary.evaluationErrors } : {}),
      };
    }
    if (!summary.ready) {
      return {
        ok: false,
        code: ApiErrorCode.EvaluationFailed,
        message: 'Rule evaluation produced computation errors',
        errorsByPath: summary.errorsByPath,
        details: summary.results.filter((entry) => !entry.valid),
        evaluationErrors: summary.evaluationErrors,
      };
    }

    const snapshot = engine.getBlackboard().snapshot();
    const values: Record<string, EngineValue> = {};
    const errors: Record<string, EvalError> = {};
    for (const [fieldPath, node] of Object.entries(snapshot)) {
      if (node.kind === 'value') {
        values[fieldPath] = node.value;
      } else {
        errors[fieldPath] = node.error;
      }
    }

    return {
      ok: true,
      values,
      errors,
      changeSet,
      state: engine.exportState(),
      ...(explainPath !== undefined ? { explanation: engine.explain(explainPath) } : {}),
      trace: traces[traces.length - 1] ?? null,
    };
  } finally {
    validation.destroy();
    engine.destroy();
  }
}

export const app = new Hono();

app.onError((_error, c) =>
  c.json(
    {
      error: {
        code: ApiErrorCode.InternalError,
        message: 'Internal server error',
      },
    },
    HttpStatus.InternalError,
  ),
);

app.get('/health', (c) => c.json({ status: 'ok' }, HttpStatus.Ok));

app.post('/evaluate', async (c) => {
  const jsonResult = await readBoundedJsonBody(c);
  if (!jsonResult.ok) {
    return c.json({ error: { code: jsonResult.code, message: jsonResult.message } }, jsonResult.status);
  }

  const parsed = parseEvaluateBody(jsonResult.value);
  if (!parsed.ok) {
    return c.json({ error: { code: parsed.code, message: parsed.message } }, parsed.status);
  }

  try {
    const result = await executeInvoiceRules(parsed.value);
    if (!result.ok) {
      return c.json(
        {
          error: {
            code: result.code,
            message: result.message,
            errorsByPath: result.errorsByPath,
            details: result.details,
            ...(result.evaluationErrors !== undefined ? { evaluationErrors: result.evaluationErrors } : {}),
          },
        },
        HttpStatus.BadRequest,
      );
    }
    return c.json(
      {
        values: result.values,
        errors: result.errors,
        changeSet: result.changeSet,
        state: result.state,
      },
      HttpStatus.Ok,
    );
  } catch (error) {
    if (error instanceof WtProtocolError) {
      return c.json({ error: { code: error.code, message: error.message } }, HttpStatus.BadRequest);
    }
    throw error;
  }
});

app.post('/explain', async (c) => {
  const jsonResult = await readBoundedJsonBody(c);
  if (!jsonResult.ok) {
    return c.json({ error: { code: jsonResult.code, message: jsonResult.message } }, jsonResult.status);
  }

  const parsed = parseExplainBody(jsonResult.value);
  if (!parsed.ok) {
    return c.json({ error: { code: parsed.code, message: parsed.message } }, parsed.status);
  }

  try {
    const result = await executeInvoiceRules(parsed.value, parsed.value.path);
    if (!result.ok) {
      return c.json(
        {
          error: {
            code: result.code,
            message: result.message,
            errorsByPath: result.errorsByPath,
            details: result.details,
            ...(result.evaluationErrors !== undefined ? { evaluationErrors: result.evaluationErrors } : {}),
          },
        },
        HttpStatus.BadRequest,
      );
    }
    return c.json(
      {
        explanation: result.explanation,
        trace: result.trace,
      },
      HttpStatus.Ok,
    );
  } catch (error) {
    if (error instanceof WtProtocolError) {
      return c.json({ error: { code: error.code, message: error.message } }, HttpStatus.BadRequest);
    }
    throw error;
  }
});

export default app;
