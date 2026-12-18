import type { ExportedEngineState } from '@welltaut/core';

import {
  SHARE_HASH_PREFIX,
  SHARE_MAX_COMPRESSED_BYTES,
  SHARE_MAX_DECOMPRESSED_BYTES,
  SHARE_PAYLOAD_VERSION,
  SchemaFormat,
  ShareMode,
} from './constants';

export interface InputsSharePayload {
  readonly v: typeof SHARE_PAYLOAD_VERSION;
  readonly mode: typeof ShareMode.Inputs;
  readonly schemaFormat?: SchemaFormat;
  readonly preset?: string;
  readonly schema: Record<string, unknown>;
  readonly data: Record<string, unknown>;
}

export interface StateSharePayload {
  readonly v: typeof SHARE_PAYLOAD_VERSION;
  readonly mode: typeof ShareMode.State;
  readonly schemaFormat?: SchemaFormat;
  readonly preset?: string;
  readonly schema: Record<string, unknown>;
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

async function readStreamWithLimit(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array | null> {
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
    await writer.write(copy);
    await writer.close();
    return await readStreamWithLimit(stream.readable, SHARE_MAX_DECOMPRESSED_BYTES);
  } catch {
    return null;
  }
}

async function decompressDeflateRaw(
  compressed: Uint8Array,
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === 'undefined') return null;
  try {
    const stream = new DecompressionStream('deflate-raw');
    const writer = stream.writable.getWriter();
    const copy = new Uint8Array(compressed);
    void writer.write(copy).then(() => writer.close());
    return await readStreamWithLimit(stream.readable, maxBytes);
  } catch {
    return null;
  }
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
  if (!isPlainObject(value.schema)) {
    return {
      ok: false,
      reason: 'invalid',
      message: 'Shared payload is missing a valid schema object.',
    };
  }
  const preset = typeof value.preset === 'string' ? value.preset : undefined;
  const schemaFormat: SchemaFormat =
    value.schemaFormat === SchemaFormat.WellTaut
      ? SchemaFormat.WellTaut
      : SchemaFormat.JsonSchema;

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
      schema: value.schema,
      data: value.data,
    };
    return { ok: true, payload };
  }

  if (value.mode === ShareMode.State) {
    if (!isPlainObject(value.state)) {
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
      schema: value.schema,
      state: value.state as unknown as ExportedEngineState,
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
  let json: string;
  try {
    json = JSON.stringify(payload);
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
        message:
          'Share link could not be decompressed or exceeds the decompressed size ceiling (128 KiB).',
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
