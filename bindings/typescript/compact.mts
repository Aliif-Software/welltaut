import { plainRecord } from './delivery.mts';
import type { Calculation, OrderedSnapshot, Schema, Session } from './protocol.mjs';

type EngineExports = typeof import('./wasm-exports.mjs') & WebAssembly.Exports;

export const COMPACT_VERSION = 1;
export const COMPACT_HEADER = 32;
export const EXPORT_HEADER = 16;
const SCRATCH_INITIAL = 4096;
const SCRATCH_MAX = 65536;
const MAX_REPLY_BYTES = 128 * 1024 * 1024;
const MAX_U32 = 0xffff_ffff;

export interface EncodedCompact {
  total: number;
  entries: number;
  rules: number;
  write(out: Uint8Array, dv: DataView): void;
}

export interface CompactOps {
  compile(
    schema: Schema,
    options: NonNullable<Calculation['options']>,
    reserve?: (fields: number, rules: number) => void,
  ): boolean;
  compileBytes(data: Uint8Array): boolean;
  exportState(): OrderedSnapshot | undefined;
}

// Promotion creates a full session inside the first batch. Keep its
// transport on the session itself, outside the enumerable protocol shape.
const compactOps = Symbol('compactOps');

export function registerCompact(session: Session, ops: CompactOps) {
  Object.defineProperty(session, compactOps, { value: ops });
}

export function getCompact(session: Session): CompactOps | undefined {
  return (session as Session & { [compactOps]?: CompactOps })[compactOps];
}

function isFlatAsciiName(name: string): boolean {
  if (!name.length || name.length > 65535 || name === '__proto__' || name === 'constructor' || name === 'prototype')
    return false;
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c === 32 || (c >= 9 && c <= 13) || c >= 128 || c === 46 || c === 91 || c === 93) return false;
  }
  return name.trim().length > 0;
}

function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) >= 128) return false;
  return true;
}

function isPlainFlatOptions(options: NonNullable<Calculation['options']>, allowHistory: boolean): boolean {
  if (!allowHistory && options.retainHistory) return false;
  for (const key in options) {
    if (
      key !== 'maxReplyBytes' &&
      key !== 'maxCollectionRows' &&
      key !== 'maxTotalCollectionRows' &&
      key !== 'maxCollectionIndex' &&
      key !== 'maxHiddenResetPasses' &&
      key !== 'retainHistory'
    ) {
      if (options[key as keyof typeof options] !== undefined) return false;
    }
  }
  const { maxReplyBytes, maxCollectionRows, maxTotalCollectionRows, maxCollectionIndex, maxHiddenResetPasses } =
    options;
  return (
    typeof maxReplyBytes === 'number' &&
    Number.isInteger(maxReplyBytes) &&
    maxReplyBytes > 0 &&
    maxReplyBytes <= MAX_REPLY_BYTES &&
    typeof maxCollectionRows === 'number' &&
    Number.isInteger(maxCollectionRows) &&
    maxCollectionRows > 0 &&
    maxCollectionRows <= MAX_U32 &&
    typeof maxTotalCollectionRows === 'number' &&
    Number.isInteger(maxTotalCollectionRows) &&
    maxTotalCollectionRows > 0 &&
    maxTotalCollectionRows <= MAX_U32 &&
    typeof maxCollectionIndex === 'number' &&
    Number.isInteger(maxCollectionIndex) &&
    maxCollectionIndex > 0 &&
    maxCollectionIndex <= MAX_U32 &&
    typeof maxHiddenResetPasses === 'number' &&
    Number.isInteger(maxHiddenResetPasses) &&
    maxHiddenResetPasses > 0 &&
    maxHiddenResetPasses <= MAX_U32
  );
}

export function encodeCompactSchema(
  schema: Schema,
  options: NonNullable<Calculation['options']>,
  allowHistory = true,
  allowDecimal = false,
): EncodedCompact | undefined {
  if (!plainRecord(schema) || !isPlainFlatOptions(options, allowHistory)) return undefined;
  const keys = Object.keys(schema);
  if (keys.length > 100000) return undefined;
  let total = COMPACT_HEADER;
  let rules = 0;
  const entries: { name: string; tag: number; num?: number; text?: string }[] = [];
  for (let i = 0; i < keys.length; i++) {
    const name = keys[i]!;
    if (!isFlatAsciiName(name)) return undefined;
    const field = schema[name];
    if (!plainRecord(field)) return undefined;
    let tag = 0;
    let num: number | undefined;
    let text: string | undefined;
    let decimal = false;
    let propCount = 0;
    const props = Object.entries(field);
    for (let p = 0; p < props.length; p++) {
      const [prop, v] = props[p]!;
      if (v === undefined) continue;
      if (allowDecimal && prop === 'precision' && v === 'DECIMAL') {
        decimal = true;
        continue;
      }
      propCount++;
      if (propCount > 1) return undefined;
      if (prop === 'value') {
        if (v === null) tag = 1;
        else if (v === false) tag = 2;
        else if (v === true) tag = 3;
        else if (typeof v === 'number') {
          if (!Number.isFinite(v)) return undefined;
          tag = 4;
          num = v === 0 ? 0 : v;
        } else if (typeof v === 'string') {
          if (!isAscii(v)) return undefined;
          tag = 5;
          text = v;
        } else return undefined;
      } else if (prop === 'rule') {
        if (typeof v !== 'string' || !isAscii(v) || /\bTODAY\b/i.test(v)) return undefined;
        tag = 6;
        text = v;
        rules++;
      } else return undefined;
    }
    if (decimal) {
      if (tag !== 5) return undefined;
      tag = 7;
    }
    entries.push({ name, tag, num, text });
    total += 3 + name.length + (tag === 4 ? 8 : tag >= 5 ? 4 + text!.length : 0);
  }
  return {
    total,
    entries: entries.length,
    rules,
    write(out, dv) {
      dv.setUint8(0, COMPACT_VERSION);
      dv.setUint8(1, options.retainHistory ? 1 : 0);
      dv.setUint16(2, 0, true);
      dv.setUint32(4, options.maxHiddenResetPasses!, true);
      dv.setUint32(8, options.maxCollectionRows!, true);
      dv.setUint32(12, options.maxTotalCollectionRows!, true);
      dv.setUint32(16, options.maxCollectionIndex!, true);
      dv.setUint32(20, options.maxReplyBytes!, true);
      dv.setUint32(24, entries.length, true);
      dv.setUint32(28, 0, true);
      let at = COMPACT_HEADER;
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        const { name, tag } = entry;
        dv.setUint16(at, name.length, true);
        at += 2;
        for (let j = 0; j < name.length; j++) out[at++] = name.charCodeAt(j);
        out[at++] = tag;
        if (tag === 4) {
          dv.setFloat64(at, entry.num!, true);
          at += 8;
        } else if (tag >= 5) {
          const str = entry.text!;
          dv.setUint32(at, str.length, true);
          at += 4;
          for (let j = 0; j < str.length; j++) out[at++] = str.charCodeAt(j);
        }
      }
    },
  };
}

export function decodeExportBuffer(raw: Uint8Array, length: number): OrderedSnapshot | undefined {
  if (length < EXPORT_HEADER || length > raw.byteLength) return undefined;
  const view = new DataView(raw.buffer, raw.byteOffset, length);
  const count = view.getUint32(8, true);
  const values: Record<string, string | number | boolean | null> = {};
  let at = EXPORT_HEADER;
  for (let i = 0; i < count; i++) {
    const nameLen = view.getUint16(at, true);
    at += 2;
    let name = '';
    for (let j = 0; j < nameLen; j++) name += String.fromCharCode(raw[at++]!);
    const tag = raw[at++]!;
    if (tag === 0) values[name] = null;
    else if (tag === 1) values[name] = false;
    else if (tag === 2) values[name] = true;
    else if (tag === 3) {
      values[name] = view.getFloat64(at, true);
      at += 8;
    } else if (tag === 4) {
      const len = view.getUint32(at, true);
      at += 4;
      let text = '';
      for (let j = 0; j < len; j++) text += String.fromCharCode(raw[at++]!);
      values[name] = text;
    } else return undefined;
  }
  return { version: 2, values, errors: {}, rowKeys: {}, order: {}, presentContainers: [] };
}

// One small reusable scratch buffer per runtime instance (4 KiB initial, grows
// up to 64 KiB on demand). Sessions share it synchronously across calls.
export function createCompactTransport(wasm: EngineExports) {
  const compileFn = wasm.wt_session_compile_v1;
  const exportFn = wasm.wt_session_export_v1;
  if (typeof compileFn !== 'function' || typeof exportFn !== 'function') return undefined;

  let scratchPtr = 0;
  let scratchCap = 0;
  let bytes: Uint8Array;
  let view: DataView;

  function ensure(size: number): { ptr: number; owned: boolean } | undefined {
    if (size <= SCRATCH_MAX) {
      if (size > scratchCap) {
        if (scratchPtr) wasm.blood_free(scratchPtr, scratchCap);
        scratchCap = Math.min(SCRATCH_MAX, Math.max(SCRATCH_INITIAL, size));
        scratchPtr = wasm.blood_alloc(scratchCap, 16) >>> 0;
        if (!scratchPtr) {
          scratchCap = 0;
          return undefined;
        }
        bytes = new Uint8Array(wasm.memory.buffer, scratchPtr, scratchCap);
        view = new DataView(bytes.buffer, scratchPtr, scratchCap);
      } else if (!bytes.byteLength) {
        bytes = new Uint8Array(wasm.memory.buffer, scratchPtr, scratchCap);
        view = new DataView(bytes.buffer, scratchPtr, scratchCap);
      }
      return { ptr: scratchPtr, owned: false };
    }
    const ptr = wasm.blood_alloc(size, 16) >>> 0;
    return ptr ? { ptr, owned: true } : undefined;
  }

  return (handle: bigint, onRevision: (revision: number) => void): CompactOps => ({
    compile(schema, options, reserve) {
      const encoded = encodeCompactSchema(schema, options, true);
      if (!encoded) return false;
      reserve?.(encoded.entries, encoded.rules);
      const { total } = encoded;
      const inBuf = ensure(total);
      if (!inBuf) return false;
      let outPtr = 0;
      try {
        const out = inBuf.owned ? new Uint8Array(wasm.memory.buffer, inBuf.ptr, total) : bytes;
        const dv = inBuf.owned ? new DataView(out.buffer, inBuf.ptr, total) : view;
        encoded.write(out, dv);
        let replyPtr: number;
        if (!inBuf.owned && total + 8 <= scratchCap) {
          replyPtr = inBuf.ptr + total;
        } else {
          outPtr = wasm.blood_alloc(8, 8) >>> 0;
          if (!outPtr) return false;
          replyPtr = outPtr;
        }
        const n = compileFn(handle, inBuf.ptr, total, replyPtr, 8);
        if (n <= 0) return false;
        const rdv = new DataView(wasm.memory.buffer, replyPtr, 8);
        onRevision(rdv.getUint32(0, true) + rdv.getUint32(4, true) * 4294967296);
        return true;
      } finally {
        if (outPtr) wasm.blood_free(outPtr, 8);
        if (inBuf.owned) wasm.blood_free(inBuf.ptr, total);
      }
    },

    compileBytes(data) {
      const total = data.byteLength;
      const inBuf = ensure(total);
      if (!inBuf) return false;
      let outPtr = 0;
      try {
        const out = inBuf.owned ? new Uint8Array(wasm.memory.buffer, inBuf.ptr, total) : bytes;
        out.set(data);
        let replyPtr: number;
        if (!inBuf.owned && total + 8 <= scratchCap) {
          replyPtr = inBuf.ptr + total;
        } else {
          outPtr = wasm.blood_alloc(8, 8) >>> 0;
          if (!outPtr) return false;
          replyPtr = outPtr;
        }
        const n = compileFn(handle, inBuf.ptr, total, replyPtr, 8);
        if (n <= 0) return false;
        const rdv = new DataView(wasm.memory.buffer, replyPtr, 8);
        onRevision(rdv.getUint32(0, true) + rdv.getUint32(4, true) * 4294967296);
        return true;
      } finally {
        if (outPtr) wasm.blood_free(outPtr, 8);
        if (inBuf.owned) wasm.blood_free(inBuf.ptr, total);
      }
    },

    exportState() {
      const buf = ensure(SCRATCH_INITIAL);
      if (!buf) return undefined;
      const n = exportFn(handle, buf.ptr, scratchCap);
      if (n <= 0) return undefined;
      if (!bytes.byteLength) {
        bytes = new Uint8Array(wasm.memory.buffer, scratchPtr, scratchCap);
        view = new DataView(bytes.buffer, scratchPtr, scratchCap);
      }
      return decodeExportBuffer(bytes, n);
    },
  });
}
