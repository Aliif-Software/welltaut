import type { ExportedEngineState } from '@welltaut/core';

import {
  SHARE_HASH_PREFIX,
  SHARE_MAX_COMPRESSED_BYTES,
  SHARE_MAX_DECOMPRESSED_BYTES,
  SHARE_PAYLOAD_VERSION,
  SchemaFormat,
  ShareMode,
} from './constants';
import { getPresetById, PLAYGROUND_PRESETS, type PlaygroundSchema } from './presets';

export interface InputsSharePayload {
  readonly v: typeof SHARE_PAYLOAD_VERSION;
  readonly mode: typeof ShareMode.Inputs;
  readonly schemaFormat?: SchemaFormat;
  readonly preset?: string;
  readonly schema?: PlaygroundSchema;
  readonly data: Record<string, unknown>;
}

export interface StateSharePayload {
  readonly v: typeof SHARE_PAYLOAD_VERSION;
  readonly mode: typeof ShareMode.State;
  readonly schemaFormat?: SchemaFormat;
  readonly preset?: string;
  readonly schema?: PlaygroundSchema;
  readonly state: ExportedEngineState;
}

export type SharePayload = InputsSharePayload | StateSharePayload;

export type ShareEncodeResult =
  | {
      readonly ok: true;
      readonly hash: string;
      readonly compressedBytes: number;
      readonly compressed: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: 'oversized' | 'encode_error';
      readonly message: string;
      readonly compressedBytes?: number;
    };

export type ShareDecodeResult =
  | { readonly ok: true; readonly payload: SharePayload }
  | {
      readonly ok: false;
      readonly reason: 'empty' | 'malformed' | 'oversized' | 'unsupported_version' | 'invalid';
      readonly message: string;
    };

const UNCOMPRESSED_TAG = 'u.';
const COMPRESSED_TAG = 'z.';
const EXPORTED_STATE_VERSION_LEGACY = 1;
const EXPORTED_STATE_VERSION_ORDERED = 2;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRowKeysRecord(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  for (const entries of Object.values(value)) {
    if (!Array.isArray(entries)) return false;
    for (const entry of entries) {
      if (
        !isPlainObject(entry) ||
        typeof entry.key !== 'string' ||
        typeof entry.index !== 'number' ||
        !Number.isSafeInteger(entry.index) ||
        entry.index < 0
      ) {
        return false;
      }
    }
  }
  return true;
}

function isOrderRecord(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  for (const entries of Object.values(value)) {
    if (!Array.isArray(entries) || !entries.every((key): key is string => typeof key === 'string')) {
      return false;
    }
  }
  return true;
}

function isExportedEngineState(value: unknown): value is ExportedEngineState {
  if (!isPlainObject(value)) return false;
  if (value.schemaVersion !== undefined && typeof value.schemaVersion !== 'string') return false;
  if (!isPlainObject(value.values) || !isPlainObject(value.errors)) return false;
  if (value.version === EXPORTED_STATE_VERSION_LEGACY) {
    return value.rowKeys === undefined || isRowKeysRecord(value.rowKeys);
  }
  if (value.version === EXPORTED_STATE_VERSION_ORDERED) {
    return (
      isRowKeysRecord(value.rowKeys) &&
      isOrderRecord(value.order) &&
      Array.isArray(value.presentContainers) &&
      value.presentContainers.every((entry): entry is string => typeof entry === 'string')
    );
  }
  return false;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i];
    if (byte !== undefined) binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  try {
    const binary = atob(padded + '='.repeat(padLen));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function readStreamWithLimit(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function compressDeflateRaw(raw: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const stream = new CompressionStream('deflate-raw');
    const writer = stream.writable.getWriter();
    const copy = new Uint8Array(raw);
    const writePromise = writer
      .write(copy)
      .then(() => writer.close())
      .catch(() => undefined);
    const result = await readStreamWithLimit(stream.readable, SHARE_MAX_DECOMPRESSED_BYTES);
    await writePromise;
    return result;
  } catch {
    return null;
  }
}

async function decompressDeflateRaw(compressed: Uint8Array, maxBytes: number): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === 'undefined') return null;
  try {
    const stream = new DecompressionStream('deflate-raw');
    const writer = stream.writable.getWriter();
    const copy = new Uint8Array(compressed);
    const writePromise = writer
      .write(copy)
      .then(() => writer.close())
      .catch(() => undefined);
    const result = await readStreamWithLimit(stream.readable, maxBytes);
    await writePromise;
    return result;
  } catch {
    return null;
  }
}

const TABLE_TAG = '$t';

function compactTables(value: unknown): unknown {
  if (Array.isArray(value)) {
    if (value.length >= 2 && value.every((entry) => isPlainObject(entry))) {
      const first = value[0];
      if (isPlainObject(first)) {
        const cols = Object.keys(first).sort();
        const sameShape =
          cols.length > 0 &&
          value.every((entry) => {
            if (!isPlainObject(entry)) return false;
            const keys = Object.keys(entry);
            return keys.length === cols.length && cols.every((key) => Object.hasOwn(entry, key));
          });
        if (sameShape) {
          const rows = value.map((entry) => {
            const record = entry as Record<string, unknown>;
            return cols.map((col) => compactTables(record[col]));
          });
          return [TABLE_TAG, cols, rows];
        }
      }
    }
    return value.map(compactTables);
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = compactTables(entry);
    }
    return out;
  }
  return value;
}

function expandTables(value: unknown): unknown {
  if (Array.isArray(value)) {
    if (
      value.length === 3 &&
      value[0] === TABLE_TAG &&
      Array.isArray(value[1]) &&
      value[1].every((col): col is string => typeof col === 'string') &&
      Array.isArray(value[2])
    ) {
      const cols = value[1];
      const rows = value[2];
      return rows.map((row) => {
        if (!Array.isArray(row)) return row;
        const obj: Record<string, unknown> = {};
        for (let i = 0; i < cols.length; i += 1) {
          const col = cols[i];
          if (col !== undefined) {
            obj[col] = expandTables(row[i]);
          }
        }
        return obj;
      });
    }
    return value.map(expandTables);
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = expandTables(entry);
    }
    return out;
  }
  return value;
}

function compactSharePayload(payload: SharePayload): SharePayload {
  let next: SharePayload = payload;
  if (payload.preset && payload.schema) {
    const matched = PLAYGROUND_PRESETS.find((preset) => preset.id === payload.preset);
    if (matched) {
      try {
        if (JSON.stringify(matched.schema) === JSON.stringify(payload.schema)) {
          const { schema: _omitted, ...rest } = payload;
          next = rest as SharePayload;
        }
      } catch {
        /* keep full schema on comparison error */
      }
    }
  }
  if (next.mode === ShareMode.Inputs) {
    return {
      ...next,
      data: compactTables(next.data) as Record<string, unknown>,
    };
  }
  return next;
}

function validateSharePayload(value: unknown): ShareDecodeResult {
  if (!isPlainObject(value)) {
    return {
      ok: false,
      reason: 'invalid',
      message: 'Shared payload must be a JSON object.',
    };
  }
  if (value.v !== SHARE_PAYLOAD_VERSION) {
    return {
      ok: false,
      reason: 'unsupported_version',
      message: `Unsupported share payload version: ${String(value.v)}. Expected v: ${SHARE_PAYLOAD_VERSION}.`,
    };
  }
  const preset = typeof value.preset === 'string' ? value.preset : undefined;
  let schema: PlaygroundSchema | undefined;
  if (isPlainObject(value.schema)) {
    schema = value.schema;
  } else if (preset) {
    const matched = PLAYGROUND_PRESETS.find((entry) => entry.id === preset);
    if (matched) schema = getPresetById(preset).schema;
  }
  if (!schema) {
    return {
      ok: false,
      reason: 'invalid',
      message: 'Shared payload is missing a valid schema object or known preset id.',
    };
  }
  const schemaFormat: SchemaFormat =
    value.schemaFormat === SchemaFormat.WellTaut ? SchemaFormat.WellTaut : SchemaFormat.JsonSchema;

  if (value.mode === ShareMode.Inputs) {
    if (!isPlainObject(value.data)) {
      return {
        ok: false,
        reason: 'invalid',
        message: 'Shared inputs payload is missing a valid data object.',
      };
    }
    const payload: InputsSharePayload = {
      v: SHARE_PAYLOAD_VERSION,
      mode: ShareMode.Inputs,
      schemaFormat,
      ...(preset ? { preset } : {}),
      schema,
      data: expandTables(value.data) as Record<string, unknown>,
    };
    return { ok: true, payload };
  }

  if (value.mode === ShareMode.State) {
    if (!isExportedEngineState(value.state)) {
      return {
        ok: false,
        reason: 'invalid',
        message: 'Shared state payload is missing a valid exported state object.',
      };
    }
    const payload: StateSharePayload = {
      v: SHARE_PAYLOAD_VERSION,
      mode: ShareMode.State,
      schemaFormat,
      ...(preset ? { preset } : {}),
      schema,
      state: value.state,
    };
    return { ok: true, payload };
  }

  return {
    ok: false,
    reason: 'invalid',
    message: `Invalid share mode: ${String(value.mode)}. Expected "${ShareMode.Inputs}" or "${ShareMode.State}".`,
  };
}

export async function encodeSharePayload(payload: SharePayload): Promise<ShareEncodeResult> {
  const compacted = compactSharePayload(payload);
  let json: string;
  try {
    json = JSON.stringify(compacted);
  } catch {
    return {
      ok: false,
      reason: 'encode_error',
      message: 'Failed to serialize share payload to JSON.',
    };
  }
  const rawBytes = new TextEncoder().encode(json);
  if (rawBytes.byteLength > SHARE_MAX_DECOMPRESSED_BYTES) {
    return {
      ok: false,
      reason: 'oversized',
      message: `Payload size (${rawBytes.byteLength} bytes) exceeds the ${SHARE_MAX_DECOMPRESSED_BYTES}-byte limit. Use Download JSON instead.`,
    };
  }

  const compressed = await compressDeflateRaw(rawBytes);
  const useCompressed = compressed !== null && compressed.byteLength <= rawBytes.byteLength;
  const finalBytes = useCompressed ? compressed : rawBytes;
  if (finalBytes.byteLength > SHARE_MAX_COMPRESSED_BYTES) {
    return {
      ok: false,
      reason: 'oversized',
      compressedBytes: finalBytes.byteLength,
      message: `Encoded link (${finalBytes.byteLength} bytes) exceeds the ${SHARE_MAX_COMPRESSED_BYTES}-byte URL ceiling. Use Download JSON instead.`,
    };
  }

  const tag = useCompressed ? COMPRESSED_TAG : UNCOMPRESSED_TAG;
  const encoded = bytesToBase64Url(finalBytes);
  return {
    ok: true,
    hash: `${SHARE_HASH_PREFIX}${tag}${encoded}`,
    compressedBytes: finalBytes.byteLength,
    compressed: useCompressed,
  };
}

export async function decodeShareHash(hash: string): Promise<ShareDecodeResult> {
  if (!hash || hash === '#' || !hash.startsWith(SHARE_HASH_PREFIX)) {
    return { ok: false, reason: 'empty', message: '' };
  }

  const body = hash.slice(SHARE_HASH_PREFIX.length);
  if (body.length === 0) {
    return { ok: false, reason: 'malformed', message: 'Share link hash is empty or truncated.' };
  }

  let isCompressed = false;
  let encoded = body;
  if (body.startsWith(COMPRESSED_TAG)) {
    isCompressed = true;
    encoded = body.slice(COMPRESSED_TAG.length);
  } else if (body.startsWith(UNCOMPRESSED_TAG)) {
    isCompressed = false;
    encoded = body.slice(UNCOMPRESSED_TAG.length);
  } else {
    return {
      ok: false,
      reason: 'malformed',
      message: 'Share link hash has an unrecognized encoding prefix.',
    };
  }

  // Rough upper bound check before decoding base64url into bytes.
  const maxEncodedChars = Math.ceil((SHARE_MAX_COMPRESSED_BYTES * 4) / 3) + 4;
  if (encoded.length > maxEncodedChars) {
    return {
      ok: false,
      reason: 'oversized',
      message: `Share link exceeds the ${SHARE_MAX_COMPRESSED_BYTES}-byte compressed ceiling.`,
    };
  }

  const bytes = base64UrlToBytes(encoded);
  if (!bytes) {
    return {
      ok: false,
      reason: 'malformed',
      message: 'Share link hash contains invalid base64url data.',
    };
  }

  if (bytes.byteLength > SHARE_MAX_COMPRESSED_BYTES) {
    return {
      ok: false,
      reason: 'oversized',
      message: `Share link (${bytes.byteLength} bytes) exceeds the ${SHARE_MAX_COMPRESSED_BYTES}-byte compressed ceiling.`,
    };
  }

  let rawBytes: Uint8Array | null = bytes;
  if (isCompressed) {
    rawBytes = await decompressDeflateRaw(bytes, SHARE_MAX_DECOMPRESSED_BYTES);
    if (!rawBytes) {
      return {
        ok: false,
        reason: 'oversized',
        message: 'Share link could not be decompressed or exceeds the decompressed size ceiling (128 KiB).',
      };
    }
  } else if (bytes.byteLength > SHARE_MAX_DECOMPRESSED_BYTES) {
    return {
      ok: false,
      reason: 'oversized',
      message: `Share link exceeds the ${SHARE_MAX_DECOMPRESSED_BYTES}-byte decompressed ceiling.`,
    };
  }

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
  } catch {
    return {
      ok: false,
      reason: 'malformed',
      message: 'Share link payload is not valid UTF-8 text.',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      reason: 'malformed',
      message: 'Share link payload is not valid JSON.',
    };
  }

  return validateSharePayload(parsed);
}

export function parseUploadedPayload(text: string): ShareDecodeResult {
  if (text.length > SHARE_MAX_DECOMPRESSED_BYTES) {
    return {
      ok: false,
      reason: 'oversized',
      message: `Uploaded JSON exceeds the ${SHARE_MAX_DECOMPRESSED_BYTES}-byte limit.`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      reason: 'malformed',
      message: 'Uploaded file is not valid JSON.',
    };
  }
  return validateSharePayload(parsed);
}
