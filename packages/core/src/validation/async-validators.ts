import { EngineLimit } from '../constants';
import type { EngineValue } from '../core/model';
import { isLargeSparseArray, markPairSeen, ownArrayIndices, valuesEqual } from '../core/transaction-values';
import type { AsyncValidator } from './async-validation';

const MAX_TIMER_DELAY_MS = 2_147_483_647;
const JSON_STRING_CHUNK_SIZE = 4096;
const REMOTE_BODY_LIMIT_MESSAGE = 'Validation request payload exceeds size limit';

class RemoteBodySizeError extends Error {}

export function assertTimerDelay(name: string, value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_TIMER_DELAY_MS) {
    throw new RangeError(`${name} must be a finite number between 0 and ${MAX_TIMER_DELAY_MS}`);
  }
  return value;
}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function foldUnicodeCase(text: string): string {
  return text
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .replace(/i\u0307/g, 'i')
    .replace(/ς/g, 'σ');
}

function stringifyValidationBody(path: string, value: EngineValue, maxBytes: number): string {
  const parts: string[] = [];
  let pending = '';
  let bytes = 0;
  const flush = (): void => {
    if (!pending) return;
    parts.push(pending);
    pending = '';
  };
  const append = (chunk: string): void => {
    if (bytes + chunk.length > maxBytes) throw new RemoteBodySizeError(REMOTE_BODY_LIMIT_MESSAGE);
    const size = utf8ByteLength(chunk);
    if (bytes + size > maxBytes) throw new RemoteBodySizeError(REMOTE_BODY_LIMIT_MESSAGE);
    bytes += size;
    if (chunk.length >= JSON_STRING_CHUNK_SIZE) {
      flush();
      parts.push(chunk);
      return;
    }
    pending += chunk;
    if (pending.length >= JSON_STRING_CHUNK_SIZE) flush();
  };
  const appendJsonString = (text: string): void => {
    if (bytes + text.length + 2 > maxBytes) throw new RemoteBodySizeError(REMOTE_BODY_LIMIT_MESSAGE);
    append('"');
    for (let i = 0; i < text.length; i += JSON_STRING_CHUNK_SIZE) {
      let end = Math.min(text.length, i + JSON_STRING_CHUNK_SIZE);
      if (end < text.length) {
        const prev = text.charCodeAt(end - 1);
        const next = text.charCodeAt(end);
        if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
      }
      const escaped = JSON.stringify(text.slice(i, end)).slice(1, -1);
      append(escaped);
      if (end < i + JSON_STRING_CHUNK_SIZE) i -= 1;
    }
    append('"');
  };
  append('{"path":');
  appendJsonString(path);
  append(',"value":');
  const active = new Set<object>();
  type Frame =
    | { readonly kind: 'array'; readonly array: readonly unknown[]; index: number }
    | {
        readonly kind: 'object';
        readonly record: Record<string, unknown>;
        readonly keys: readonly string[];
        index: number;
        wrote: boolean;
      }
    | { readonly kind: 'value'; readonly value: unknown };
  const stack: Frame[] = [{ kind: 'value', value }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    if (frame.kind === 'value') {
      stack.pop();
      const val = frame.value;
      if (typeof val === 'string') {
        appendJsonString(val);
        continue;
      }
      if (val === null || val === undefined || typeof val === 'function' || typeof val === 'symbol') {
        append('null');
        continue;
      }
      if (typeof val === 'number') {
        append(Number.isFinite(val) ? String(val) : 'null');
        continue;
      }
      if (typeof val === 'boolean') {
        append(val ? 'true' : 'false');
        continue;
      }
      if (typeof val === 'bigint') {
        throw new TypeError('Do not know how to serialize a BigInt');
      }
      if (typeof val !== 'object') {
        append(JSON.stringify(val) ?? 'null');
        continue;
      }
      if (active.has(val)) throw new TypeError('Converting circular structure to JSON');
      if (Array.isArray(val)) {
        active.add(val);
        append('[');
        stack.push({ kind: 'array', array: val, index: 0 });
        continue;
      }
      if (val instanceof Date) {
        const json = val.toJSON();
        if (typeof json === 'string') appendJsonString(json);
        else append('null');
        continue;
      }
      const proto: unknown = Object.getPrototypeOf(val);
      if (proto !== Object.prototype && proto !== null) {
        throw new TypeError('Unsupported object in validation payload');
      }
      active.add(val);
      append('{');
      stack.push({
        kind: 'object',
        record: val as Record<string, unknown>,
        keys: Object.keys(val),
        index: 0,
        wrote: false,
      });
      continue;
    }
    if (frame.kind === 'array') {
      if (frame.index >= frame.array.length) {
        active.delete(frame.array);
        stack.pop();
        append(']');
        continue;
      }
      const i = frame.index++;
      if (i > 0) append(',');
      stack.push({ kind: 'value', value: frame.array[i] });
      continue;
    }
    if (frame.index >= frame.keys.length) {
      active.delete(frame.record);
      stack.pop();
      append('}');
      continue;
    }
    const key = frame.keys[frame.index++];
    if (key === undefined) continue;
    const entry = frame.record[key];
    if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue;
    if (frame.wrote) append(',');
    frame.wrote = true;
    appendJsonString(key);
    append(':');
    stack.push({ kind: 'value', value: entry });
  }
  append('}');
  flush();
  return parts.join('');
}

function engineValuesEqualIgnoreCase(left: unknown, right: unknown): boolean {
  if (Object.is(left, right) || (left === 0 && right === 0)) return true;
  if (typeof left === 'string' && typeof right === 'string') return foldUnicodeCase(left) === foldUnicodeCase(right);
  if (!Array.isArray(left) || !Array.isArray(right)) return valuesEqual(left, right);
  const seen = new WeakMap<object, WeakSet<object>>();
  const stack: [readonly unknown[], readonly unknown[]][] = [[left, right]];
  while (stack.length > 0) {
    const pair = stack.pop();
    if (!pair) break;
    const [a, b] = pair;
    if (a === b || markPairSeen(seen, a, b)) continue;
    if (a.length !== b.length) return false;
    const indices = isLargeSparseArray(a) || isLargeSparseArray(b) ? ownArrayIndices(a) : undefined;
    if (indices && indices.length !== ownArrayIndices(b).length) return false;
    for (let j = 0; j < (indices?.length ?? a.length); j += 1) {
      const i = indices?.[j] ?? j;
      if (Object.hasOwn(a, i) !== Object.hasOwn(b, i)) return false;
      const ai: unknown = a[i];
      const bi: unknown = b[i];
      if (Object.is(ai, bi) || (ai === 0 && bi === 0)) continue;
      if (typeof ai === 'string' && typeof bi === 'string') {
        if (foldUnicodeCase(ai) !== foldUnicodeCase(bi)) return false;
        continue;
      }
      if (!Array.isArray(ai) || !Array.isArray(bi)) {
        if (!valuesEqual(ai, bi)) return false;
        continue;
      }
      stack.push([ai, bi]);
    }
  }
  return true;
}

export const createRemoteValidator = (
  apiUrl: string,
  options: { timeoutMs?: number; maxBodyBytes?: number } = {},
): AsyncValidator => {
  const timeoutMs = assertTimerDelay('timeoutMs', options.timeoutMs ?? EngineLimit.AsyncValidationTimeoutMs);
  const maxBodyBytes = options.maxBodyBytes ?? EngineLimit.MaxRemoteValidationBodyBytes;
  if (typeof maxBodyBytes !== 'number' || !Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new RangeError('maxBodyBytes must be a positive safe integer');
  }

  return async ({ path, value, signal }) => {
    let body: string;
    try {
      body = stringifyValidationBody(path, value, maxBodyBytes);
    } catch (error) {
      if (error instanceof RemoteBodySizeError) {
        return { path, valid: false, message: error.message };
      }
      return { path, valid: false, message: 'Failed to serialize validation payload' };
    }

    const controller = new AbortController();
    const timeoutId = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
    let combinedController: AbortController | null = null;
    let onExternalAbort: (() => void) | null = null;
    let onTimeoutAbort: (() => void) | null = null;
    let requestSignal: AbortSignal;

    if (typeof AbortSignal.any === 'function') {
      requestSignal = AbortSignal.any([signal, controller.signal]);
    } else {
      combinedController = new AbortController();
      const abortCombined = () => combinedController?.abort();
      onExternalAbort = abortCombined;
      onTimeoutAbort = abortCombined;
      if (signal.aborted || controller.signal.aborted) {
        combinedController.abort();
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
        controller.signal.addEventListener('abort', onTimeoutAbort, { once: true });
      }
      requestSignal = combinedController.signal;
    }

    try {
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: requestSignal,
      });

      if (!response.ok) {
        return { path, valid: false, message: 'Remote validation failed' };
      }

      let raw: unknown;
      try {
        raw = await response.json();
      } catch (error) {
        if (requestSignal.aborted) throw error;
        return { path, valid: false, message: 'Remote validation failed' };
      }
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return { path, valid: false, message: 'Remote validation failed' };
      }
      const result = raw as { valid?: unknown; message?: unknown };
      if (typeof result.valid !== 'boolean') {
        return { path, valid: false, message: 'Remote validation failed' };
      }
      return {
        path,
        valid: result.valid,
        ...(typeof result.message === 'string' ? { message: result.message } : {}),
      };
    } catch (error) {
      if (signal.aborted) {
        throw new Error('Validation aborted');
      }
      if (controller.signal.aborted) {
        return { path, valid: false, message: 'Remote validation timed out' };
      }
      return { path, valid: false, message: `Network error: ${error}` };
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      if (onExternalAbort) {
        signal.removeEventListener('abort', onExternalAbort);
      }
      if (onTimeoutAbort) {
        controller.signal.removeEventListener('abort', onTimeoutAbort);
      }
    }
  };
};

export const createUniqueValidator = (
  existingValues: Set<EngineValue>,
  options: { caseSensitive?: boolean } = {},
): AsyncValidator => {
  return async ({ path, value }) => {
    for (const existing of existingValues) {
      const duplicate = options.caseSensitive
        ? valuesEqual(existing, value)
        : engineValuesEqualIgnoreCase(existing, value);
      if (duplicate) {
        return { path, valid: false, message: 'Value must be unique' };
      }
    }

    return { path, valid: true };
  };
};
