import {
  DecimalError,
  canonicalDecimal,
  PrecisionMode,
  SchemaTransform,
  type AuthoringField,
  type AuthoringSchema,
  type EngineValue,
} from '@welltaut/core';
import { type Context } from 'hono';

import { createInvoiceSchema } from '../../../shared/invoice-schema';

export const HttpStatus = {
  Ok: 200,
  BadRequest: 400,
  PayloadTooLarge: 413,
  UnsupportedMediaType: 415,
  InternalError: 500,
} as const;

export const ApiErrorCode = {
  InvalidJson: 'INVALID_JSON',
  InvalidPayload: 'INVALID_PAYLOAD',
  PayloadTooLarge: 'PAYLOAD_TOO_LARGE',
  UnsupportedMediaType: 'UNSUPPORTED_MEDIA_TYPE',
  ValidationFailed: 'VALIDATION_FAILED',
  EvaluationFailed: 'EVALUATION_FAILED',
  InternalError: 'INTERNAL_ERROR',
} as const;

export const RequestLimit = {
  MaxBodyBytes: 64 * 1024,
  MaxInputsKeys: 64,
  MaxItemsLength: 500,
  MaxItemKeys: 32,
  MaxStringLength: 1024,
  MaxArrayLength: 100,
  MaxArrayDepth: 8,
} as const;

export const ITEMS_COLLECTION_PATH = 'items';
export const INVOICE_DATE_PATH = 'invoiceDate';

let cachedInvoiceSchema: ReturnType<SchemaTransform['transform']> | null = null;

export function getTransformedInvoiceSchema(): ReturnType<SchemaTransform['transform']> {
  if (!cachedInvoiceSchema) {
    cachedInvoiceSchema = new SchemaTransform().transform(createInvoiceSchema());
  }
  return cachedInvoiceSchema;
}

export interface EvaluateRequestBody {
  readonly inputs?: Record<string, EngineValue>;
  readonly items?: readonly Record<string, EngineValue>[];
  readonly invoiceDate?: string;
  readonly clock?: number;
  readonly timeZone?: string;
  readonly idPrefix?: string;
}

interface ExplainRequestBody extends EvaluateRequestBody {
  readonly path: string;
}

type ParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly status:
        | typeof HttpStatus.BadRequest
        | typeof HttpStatus.PayloadTooLarge
        | typeof HttpStatus.UnsupportedMediaType;
      readonly code: string;
      readonly message: string;
    };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateEngineValue(value: unknown, fieldPath: string, depth = 0): ParseResult<EngineValue> {
  if (value === null || typeof value === 'boolean') {
    return { ok: true, value };
  }
  if (typeof value === 'string') {
    if (value.length > RequestLimit.MaxStringLength) {
      return {
        ok: false,
        status: HttpStatus.BadRequest,
        code: ApiErrorCode.InvalidPayload,
        message: `Field "${fieldPath}" exceeds maximum string length of ${RequestLimit.MaxStringLength}`,
      };
    }
    return { ok: true, value };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return {
        ok: false,
        status: HttpStatus.BadRequest,
        code: ApiErrorCode.InvalidPayload,
        message: `Field "${fieldPath}" must be a finite number`,
      };
    }
    return { ok: true, value };
  }
  if (Array.isArray(value)) {
    if (depth >= RequestLimit.MaxArrayDepth) {
      return {
        ok: false,
        status: HttpStatus.BadRequest,
        code: ApiErrorCode.InvalidPayload,
        message: `Field "${fieldPath}" exceeds maximum nesting depth of ${RequestLimit.MaxArrayDepth}`,
      };
    }
    if (value.length > RequestLimit.MaxArrayLength) {
      return {
        ok: false,
        status: HttpStatus.BadRequest,
        code: ApiErrorCode.InvalidPayload,
        message: `Field "${fieldPath}" exceeds maximum array length of ${RequestLimit.MaxArrayLength}`,
      };
    }
    for (let i = 0; i < value.length; i += 1) {
      const entry = validateEngineValue(value[i], `${fieldPath}[${i}]`, depth + 1);
      if (!entry.ok) return entry;
    }
    return { ok: true, value: value as EngineValue };
  }
  return {
    ok: false,
    status: HttpStatus.BadRequest,
    code: ApiErrorCode.InvalidPayload,
    message: `Field "${fieldPath}" must be a primitive or array EngineValue`,
  };
}

function parseEngineValueRecord(
  value: unknown,
  fieldName: string,
  maxKeys: number,
): ParseResult<Record<string, EngineValue>> {
  if (!isPlainRecord(value)) {
    return {
      ok: false,
      status: HttpStatus.BadRequest,
      code: ApiErrorCode.InvalidPayload,
      message: `Field "${fieldName}" must be a plain object`,
    };
  }
  const entries = Object.entries(value);
  if (entries.length > maxKeys) {
    return {
      ok: false,
      status: HttpStatus.BadRequest,
      code: ApiErrorCode.InvalidPayload,
      message: `Field "${fieldName}" exceeds maximum key count of ${maxKeys}`,
    };
  }
  const result: Record<string, EngineValue> = Object.create(null) as Record<string, EngineValue>;
  for (const [key, entry] of entries) {
    if (key === '__proto__') {
      return {
        ok: false,
        status: HttpStatus.BadRequest,
        code: ApiErrorCode.InvalidPayload,
        message: `Forbidden key "${key}" in "${fieldName}"`,
      };
    }
    if (key.length > RequestLimit.MaxStringLength) {
      return {
        ok: false,
        status: HttpStatus.BadRequest,
        code: ApiErrorCode.InvalidPayload,
        message: `Key in "${fieldName}" exceeds maximum length of ${RequestLimit.MaxStringLength}`,
      };
    }
    const parsedEntry = validateEngineValue(entry, `${fieldName}.${key}`);
    if (!parsedEntry.ok) return parsedEntry;
    result[key] = parsedEntry.value;
  }
  return { ok: true, value: result };
}

function validateBoundedString(rawValue: unknown, fieldName: string, allowEmpty = false): ParseResult<string> {
  if (typeof rawValue !== 'string' || (!allowEmpty && rawValue.trim() === '')) {
    return {
      ok: false,
      status: HttpStatus.BadRequest,
      code: ApiErrorCode.InvalidPayload,
      message: allowEmpty ? `Field "${fieldName}" must be a string` : `Field "${fieldName}" must be a non-empty string`,
    };
  }
  if (rawValue.length > RequestLimit.MaxStringLength) {
    return {
      ok: false,
      status: HttpStatus.BadRequest,
      code: ApiErrorCode.InvalidPayload,
      message: `Field "${fieldName}" exceeds maximum string length of ${RequestLimit.MaxStringLength}`,
    };
  }
  return { ok: true, value: rawValue };
}

export function resolveAuthoringField(
  fieldPath: string,
  rootFields: Readonly<Record<string, AuthoringField>>,
): AuthoringField | undefined {
  if (fieldPath.length === 0) return undefined;
  const segments = fieldPath.split('.');
  let currentFields: Readonly<Record<string, AuthoringField>> | undefined = rootFields;
  let current: AuthoringField | undefined;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (!segment || !currentFields) return undefined;
    const isLast = i === segments.length - 1;
    if (segment.includes('[') || segment.includes(']')) {
      if (isLast) return undefined;
      const match = /^([^[\]]+)\[(?:0|[1-9]\d*)\]$/.exec(segment);
      const collectionName = match?.[1];
      if (!collectionName || !Object.hasOwn(currentFields, collectionName)) return undefined;
      const itemSchema: AuthoringSchema | string | undefined = currentFields[collectionName]?.collection?.itemSchema;
      currentFields = itemSchema && typeof itemSchema === 'object' ? itemSchema.fields : undefined;
      current = undefined;
      continue;
    }
    if (!Object.hasOwn(currentFields, segment)) return undefined;
    current = currentFields[segment];
    if (!isLast) {
      currentFields = current?.collection ? undefined : current?.fields;
      current = undefined;
    }
  }
  return current;
}

function validateDomainFieldValue(
  field: AuthoringField,
  value: EngineValue,
  fieldPath: string,
): ParseResult<EngineValue> {
  switch (field.type) {
    case 'text':
    case 'email':
    case 'date':
    case 'textarea':
      if (typeof value !== 'string') {
        return {
          ok: false,
          status: HttpStatus.BadRequest,
          code: ApiErrorCode.InvalidPayload,
          message: `Field "${fieldPath}" must be a string`,
        };
      }
      return { ok: true, value };
    case 'number':
      if (value === null) {
        return { ok: true, value };
      }
      if (field.precision !== PrecisionMode.Standard) {
        if (typeof value === 'string') {
          try {
            return { ok: true, value: canonicalDecimal(value) };
          } catch (error) {
            if (!(error instanceof DecimalError)) throw error;
            return {
              ok: false,
              status: HttpStatus.BadRequest,
              code: ApiErrorCode.InvalidPayload,
              message: `Field "${fieldPath}" is invalid: ${error.message}`,
            };
          }
        }
        return {
          ok: false,
          status: HttpStatus.BadRequest,
          code: ApiErrorCode.InvalidPayload,
          message: `Field "${fieldPath}" must be a decimal string or null`,
        };
      }
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return {
          ok: false,
          status: HttpStatus.BadRequest,
          code: ApiErrorCode.InvalidPayload,
          message: `Field "${fieldPath}" must be a finite number or null`,
        };
      }
      return { ok: true, value };
    case 'checkbox':
      if (typeof value !== 'boolean') {
        return {
          ok: false,
          status: HttpStatus.BadRequest,
          code: ApiErrorCode.InvalidPayload,
          message: `Field "${fieldPath}" must be a boolean`,
        };
      }
      return { ok: true, value };
    case 'computed':
    case 'collection':
      return {
        ok: false,
        status: HttpStatus.BadRequest,
        code: ApiErrorCode.InvalidPayload,
        message: `Field "${fieldPath}" is not directly editable`,
      };
    default:
      return { ok: true, value };
  }
}

export function parseEvaluateBody(raw: unknown): ParseResult<EvaluateRequestBody> {
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      status: HttpStatus.BadRequest,
      code: ApiErrorCode.InvalidPayload,
      message: 'Request body must be a JSON object',
    };
  }

  const rootFields = getTransformedInvoiceSchema().uiSchema.fields;
  const itemsDef = rootFields[ITEMS_COLLECTION_PATH]?.collection?.itemSchema;
  const itemFields: Readonly<Record<string, AuthoringField>> =
    itemsDef && typeof itemsDef === 'object' ? itemsDef.fields : {};

  let inputs: Record<string, EngineValue> | undefined;
  if (raw['inputs'] !== undefined) {
    const parsedInputs = parseEngineValueRecord(raw['inputs'], 'inputs', RequestLimit.MaxInputsKeys);
    if (!parsedInputs.ok) return parsedInputs;
    for (const [key, entryValue] of Object.entries(parsedInputs.value)) {
      const field = resolveAuthoringField(key, rootFields);
      if (!field) {
        return {
          ok: false,
          status: HttpStatus.BadRequest,
          code: ApiErrorCode.InvalidPayload,
          message: `Unknown input field "${key}"`,
        };
      }
      const typedEntry = validateDomainFieldValue(field, entryValue, `inputs.${key}`);
      if (!typedEntry.ok) return typedEntry;
      parsedInputs.value[key] = typedEntry.value;
    }
    inputs = parsedInputs.value;
  }

  let items: Record<string, EngineValue>[] | undefined;
  if (raw['items'] !== undefined) {
    if (!Array.isArray(raw['items'])) {
      return {
        ok: false,
        status: HttpStatus.BadRequest,
        code: ApiErrorCode.InvalidPayload,
        message: 'Field "items" must be an array of item objects',
      };
    }
    if (raw['items'].length > RequestLimit.MaxItemsLength) {
      return {
        ok: false,
        status: HttpStatus.BadRequest,
        code: ApiErrorCode.InvalidPayload,
        message: `Field "items" exceeds maximum length of ${RequestLimit.MaxItemsLength}`,
      };
    }
    items = [];
    for (let i = 0; i < raw['items'].length; i += 1) {
      const parsedItem = parseEngineValueRecord(raw['items'][i], `items[${i}]`, RequestLimit.MaxItemKeys);
      if (!parsedItem.ok) return parsedItem;
      for (const [key, entryValue] of Object.entries(parsedItem.value)) {
        const field = Object.hasOwn(itemFields, key) ? itemFields[key] : undefined;
        if (!field) {
          return {
            ok: false,
            status: HttpStatus.BadRequest,
            code: ApiErrorCode.InvalidPayload,
            message: `Unknown item field "items[${i}].${key}"`,
          };
        }
        const typedEntry = validateDomainFieldValue(field, entryValue, `items[${i}].${key}`);
        if (!typedEntry.ok) return typedEntry;
        parsedItem.value[key] = typedEntry.value;
      }
      items.push(parsedItem.value);
    }
  }

  let invoiceDate: string | undefined;
  if (raw['invoiceDate'] !== undefined) {
    const parsedDate = validateBoundedString(raw['invoiceDate'], 'invoiceDate');
    if (!parsedDate.ok) return parsedDate;
    invoiceDate = parsedDate.value;
  }

  let clock: number | undefined;
  if (raw['clock'] !== undefined) {
    if (
      typeof raw['clock'] !== 'number' ||
      !Number.isFinite(raw['clock']) ||
      Math.abs(raw['clock']) > 8_640_000_000_000_000
    ) {
      return {
        ok: false,
        status: HttpStatus.BadRequest,
        code: ApiErrorCode.InvalidPayload,
        message: 'Field "clock" must be a finite epoch millisecond number within Date range',
      };
    }
    clock = raw['clock'];
  }

  let timeZone: string | undefined;
  if (raw['timeZone'] !== undefined) {
    const parsedTimeZone = validateBoundedString(raw['timeZone'], 'timeZone');
    if (!parsedTimeZone.ok) return parsedTimeZone;
    timeZone = parsedTimeZone.value;
  }

  let idPrefix: string | undefined;
  if (raw['idPrefix'] !== undefined) {
    const parsedPrefix = validateBoundedString(raw['idPrefix'], 'idPrefix');
    if (!parsedPrefix.ok) return parsedPrefix;
    idPrefix = parsedPrefix.value;
  }

  if (invoiceDate !== undefined && inputs !== undefined && Object.hasOwn(inputs, 'invoiceDate')) {
    return {
      ok: false,
      status: HttpStatus.BadRequest,
      code: ApiErrorCode.InvalidPayload,
      message: 'Specify "invoiceDate" either at the top level or inside "inputs", not both',
    };
  }

  return {
    ok: true,
    value: {
      inputs,
      items,
      invoiceDate,
      clock,
      timeZone,
      idPrefix,
    },
  };
}

export function parseExplainBody(raw: unknown): ParseResult<ExplainRequestBody> {
  const base = parseEvaluateBody(raw);
  if (!base.ok) return base;
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      status: HttpStatus.BadRequest,
      code: ApiErrorCode.InvalidPayload,
      message: 'Request body must be a JSON object',
    };
  }
  const parsedPath = validateBoundedString(raw['path'], 'path');
  if (!parsedPath.ok) return parsedPath;
  return {
    ok: true,
    value: {
      ...base.value,
      path: parsedPath.value,
    },
  };
}

function isJsonContentType(header: string | undefined): boolean {
  if (!header) return false;
  const mediaType = header.split(';', 1)[0]?.trim().toLowerCase();
  return mediaType === 'application/json';
}

export async function readBoundedJsonBody(c: Context): Promise<ParseResult<unknown>> {
  if (!isJsonContentType(c.req.header('content-type'))) {
    return {
      ok: false,
      status: HttpStatus.UnsupportedMediaType,
      code: ApiErrorCode.UnsupportedMediaType,
      message: 'Content-Type must be application/json',
    };
  }
  const contentLengthHeader = c.req.header('content-length');
  if (contentLengthHeader !== undefined) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > RequestLimit.MaxBodyBytes) {
      return {
        ok: false,
        status: HttpStatus.PayloadTooLarge,
        code: ApiErrorCode.PayloadTooLarge,
        message: `Request body exceeds maximum size of ${RequestLimit.MaxBodyBytes} bytes`,
      };
    }
  }

  const bodyStream = c.req.raw.body;
  if (bodyStream === null) {
    return {
      ok: false,
      status: HttpStatus.BadRequest,
      code: ApiErrorCode.InvalidJson,
      message: 'Request body must be valid JSON',
    };
  }

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = bodyStream.getReader();
  } catch {
    return {
      ok: false,
      status: HttpStatus.BadRequest,
      code: ApiErrorCode.InvalidJson,
      message: 'Request body must be valid JSON',
    };
  }

  let totalBytes = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const parts: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      totalBytes += value.byteLength;
      if (totalBytes > RequestLimit.MaxBodyBytes) {
        await reader.cancel().catch(() => {});
        return {
          ok: false,
          status: HttpStatus.PayloadTooLarge,
          code: ApiErrorCode.PayloadTooLarge,
          message: `Request body exceeds maximum size of ${RequestLimit.MaxBodyBytes} bytes`,
        };
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
  } catch {
    await reader.cancel().catch(() => {});
    return {
      ok: false,
      status: HttpStatus.BadRequest,
      code: ApiErrorCode.InvalidJson,
      message: 'Request body must be valid JSON',
    };
  } finally {
    reader.releaseLock();
  }

  const rawText = parts.join('');
  try {
    return { ok: true, value: JSON.parse(rawText) as unknown };
  } catch {
    return {
      ok: false,
      status: HttpStatus.BadRequest,
      code: ApiErrorCode.InvalidJson,
      message: 'Request body must be valid JSON',
    };
  }
}
