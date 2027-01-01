import type { ExportedEngineState } from '@welltaut/core';

import {
  JSON_FILE_MAX_BYTES,
  SHARE_HASH_PREFIX,
  SHARE_MAX_COMPRESSED_BYTES,
  SHARE_MAX_DECOMPRESSED_BYTES,
  SHARE_PAYLOAD_VERSION,
  SchemaFormat,
  ShareMode,
} from './constants';
import { getPresetById, PLAYGROUND_PRESETS, type PlaygroundSchema } from './presets';
import {
  assertBoundedTree,
  assertFileTree,
  exceedsFileLimit,
  canonicalJson,
  compactTables,
  expandTables,
  isPlainObject,
  ShareTransformError,
} from './share-tables';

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

function compactSharePayload(payload: SharePayload): SharePayload {
  // Bound the original trees before comparing presets or serializing an uncompressed state.
  if (payload.schema) assertBoundedTree(payload.schema);
  if (payload.mode === ShareMode.State) assertBoundedTree(payload.state);
  else assertBoundedTree(payload.data, Infinity); // Column names are charged once by compactTables.
  let next: SharePayload = payload;
  if (payload.preset && payload.schema) {
    const matched = PLAYGROUND_PRESETS.find((preset) => preset.id === payload.preset);
    if (matched) {
      try {
        if (canonicalJson(matched.schema) === canonicalJson(payload.schema)) {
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

function describeTag(value: unknown): string {
  return value !== null && typeof value === 'object' ? (Array.isArray(value) ? 'array' : 'object') : String(value);
}

function validateSharePayload(value: unknown, source: 'link' | 'file'): ShareDecodeResult {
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
      message: `Unsupported share payload version: ${describeTag(value.v)}. Expected v: ${SHARE_PAYLOAD_VERSION}.`,
    };
  }
  if (value.schema !== undefined && !isPlainObject(value.schema)) {
    return {
      ok: false,
      reason: 'invalid',
      message: 'Shared payload schema must be a plain object.',
    };
  }
  const preset = typeof value.preset === 'string' ? value.preset : undefined;
  const matched = preset ? PLAYGROUND_PRESETS.find((entry) => entry.id === preset) : undefined;
  let schema: PlaygroundSchema | undefined;
  if (isPlainObject(value.schema)) {
    schema = value.schema;
  } else if (preset && matched) {
    if (value.schemaFormat !== undefined && value.schemaFormat !== matched.schemaFormat) {
      return {
        ok: false,
        reason: 'invalid',
        message: `Schema format "${describeTag(value.schemaFormat)}" does not match preset "${preset}".`,
      };
    }
    schema = getPresetById(preset).schema;
  }
  if (!schema) {
    return {
      ok: false,
      reason: 'invalid',
      message: 'Shared payload is missing a valid schema object or known preset id.',
    };
  }
  if (
    value.schemaFormat !== undefined &&
    value.schemaFormat !== SchemaFormat.WellTaut &&
    value.schemaFormat !== SchemaFormat.JsonSchema
  ) {
    return {
      ok: false,
      reason: 'invalid',
      message: `Invalid schema format: ${describeTag(value.schemaFormat)}.`,
    };
  }
  const schemaFormat: SchemaFormat =
    value.schemaFormat === SchemaFormat.WellTaut
      ? SchemaFormat.WellTaut
      : value.schemaFormat === SchemaFormat.JsonSchema
        ? SchemaFormat.JsonSchema
        : (matched?.schemaFormat ?? SchemaFormat.JsonSchema);

  try {
    if (source === 'file') assertFileTree(value);
    else assertBoundedTree(schema);
  } catch (error) {
    return {
      ok: false,
      reason: 'invalid',
      message: error instanceof Error ? error.message : 'Shared schema is invalid.',
    };
  }

  if (value.mode === ShareMode.Inputs) {
    if (!isPlainObject(value.data)) {
      return {
        ok: false,
        reason: 'invalid',
        message: 'Shared inputs payload is missing a valid data object.',
      };
    }
    let expandedData: Record<string, unknown>;
    try {
      // Downloaded JSON contains literal user data. Only links carry the table codec.
      if (source === 'link') {
        expandedData = expandTables(value.data) as Record<string, unknown>;
      } else {
        expandedData = value.data;
      }
    } catch (error) {
      return {
        ok: false,
        reason: 'invalid',
        message: error instanceof Error ? error.message : 'Shared inputs payload is invalid.',
      };
    }
    const payload: InputsSharePayload = {
      v: SHARE_PAYLOAD_VERSION,
      mode: ShareMode.Inputs,
      schemaFormat,
      ...(preset ? { preset } : {}),
      schema,
      data: expandedData,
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
    try {
      if (source === 'link') assertBoundedTree(value.state);
    } catch (error) {
      return {
        ok: false,
        reason: 'invalid',
        message: error instanceof Error ? error.message : 'Shared state is invalid.',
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
    message: `Invalid share mode: ${describeTag(value.mode)}. Expected "${ShareMode.Inputs}" or "${ShareMode.State}".`,
  };
}

export async function encodeSharePayload(payload: SharePayload): Promise<ShareEncodeResult> {
  let json: string;
  try {
    const compacted = compactSharePayload(payload);
    json = JSON.stringify(compacted);
  } catch (error) {
    if (error instanceof ShareTransformError) {
      return {
        ok: false,
        reason: error.reason === 'oversized' ? 'oversized' : 'encode_error',
        message: error.message,
      };
    }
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

  return validateSharePayload(parsed, 'link');
}

function fileTooLarge(): ShareDecodeResult {
  return { ok: false, reason: 'oversized', message: `Uploaded JSON exceeds the ${JSON_FILE_MAX_BYTES}-byte limit.` };
}

export async function readUploadedPayload(file: File): Promise<ShareDecodeResult> {
  if (file.size > JSON_FILE_MAX_BYTES) return fileTooLarge();
  try {
    return parseUploadedPayload(await file.text());
  } catch {
    return { ok: false, reason: 'malformed', message: 'Unable to read uploaded JSON.' };
  }
}

export function parseUploadedPayload(text: string): ShareDecodeResult {
  if (exceedsFileLimit(text)) return fileTooLarge();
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
  return validateSharePayload(parsed, 'file');
}
