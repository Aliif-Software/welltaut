import { encodeCompactSchema, decodeExportBuffer, EXPORT_HEADER, type EncodedCompact } from './compact.mts';
import type { ValueNode } from './engine-options.mjs';
import type { Calculation, Mutation, OrderedSnapshot, Schema, Updates } from './protocol.mjs';
import { instantiate } from './wasm-instance.mts';

type ScalarExports = typeof import('./wasm-scalar-exports.mjs') & WebAssembly.Exports;

const SCRATCH_INITIAL = 4096;
const SCRATCH_MAX = 65536;
const BATCH_OUT_MAX = 131072;
const PATH_PREFIX = 256;
const emptyRecord: Readonly<Record<string, never>> = Object.freeze({});

export interface ScalarEditResult {
  result: Updates & { revision: number; canUndo: boolean; canRedo: boolean };
  effective: boolean;
}

export interface ScalarPromotion {
  compileBytes: Uint8Array;
  fieldCount: number;
  ruleCount: number;
  edits?: Mutation[];
}

export interface ScalarSession {
  readonly closed?: boolean;
  compile(schema: Schema, options: NonNullable<Calculation['options']>): boolean;
  edit(path: string, value: number | boolean, preview: boolean): ScalarEditResult | undefined;
  exportState(): OrderedSnapshot | undefined;
  readValue(path: string): ValueNode | null | undefined;
  isRule(path: string): boolean | undefined;
  buildPromotion(): ScalarPromotion | undefined;
  dispose(): void;
}

export function createScalarRuntime(
  module: WebAssembly.Module,
  release?: (bytes: number) => void,
  retire?: () => void,
): { createSession(): ScalarSession } {
  const { wasm, retired } = instantiate<ScalarExports>(module, retire);
  for (const name of [
    'blood_alloc',
    'blood_free',
    'wt_scalar_create_v1',
    'wt_scalar_compile_v1',
    'wt_scalar_edit_v1',
    'wt_scalar_export_v1',
    'wt_scalar_read_v1',
    'wt_scalar_is_rule_v1',
    'wt_scalar_dispose_v1',
  ]) {
    if (typeof wasm[name] !== 'function') throw new TypeError('Missing scalar WASM export ' + name);
  }
  wasm.__wasm_call_ctors?.();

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

  function decodeBytes(ptr: number, length: number): Uint8Array {
    return new Uint8Array(wasm.memory.buffer, ptr, length);
  }

  const cleanup =
    typeof FinalizationRegistry === 'function'
      ? new FinalizationRegistry<bigint>((handle) => {
          if (retired()) return;
          wasm.wt_scalar_dispose_v1(handle);
          release?.(wasm.memory.buffer.byteLength);
        })
      : undefined;

  function createSession(): ScalarSession {
    const handle = wasm.wt_scalar_create_v1();
    if (!handle) throw new Error('Cannot allocate scalar session');
    let disposed = false;
    let savedCompile: Uint8Array | undefined;
    let fieldCount = 0;
    let ruleCount = 0;
    const dirtyValues = new Map<string, number | boolean>();

    function readExport(): OrderedSnapshot | undefined {
      if (disposed || !savedCompile) return undefined;
      // Numeric values need up to 8 extra bytes. A short rule can expand to
      // a signed decimal with up to 15 fractional digits (18 ASCII bytes).
      const cap = Math.max(SCRATCH_INITIAL, savedCompile.length + EXPORT_HEADER + 8 * fieldCount + 10 * ruleCount);
      const buf = ensure(cap);
      if (!buf) return undefined;
      try {
        const actualCap = buf.owned ? cap : scratchCap;
        const n = wasm.wt_scalar_export_v1(handle, buf.ptr, actualCap);
        if (n < EXPORT_HEADER || n > actualCap) return undefined;
        return decodeExportBuffer(decodeBytes(buf.ptr, n), n);
      } finally {
        if (buf.owned) wasm.blood_free(buf.ptr, cap);
      }
    }

    const session: ScalarSession = {
      get closed() {
        return disposed || retired();
      },
      compile(schema, options) {
        if (disposed || options.retainHistory) return false;
        const encoded: EncodedCompact | undefined = encodeCompactSchema(schema, options, false, true);
        if (!encoded) return false;
        const { total, entries, rules } = encoded;
        const inBuf = ensure(total);
        if (!inBuf) return false;
        let outPtr = 0;
        try {
          const out = inBuf.owned ? decodeBytes(inBuf.ptr, total) : bytes;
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
          const n = wasm.wt_scalar_compile_v1(handle, inBuf.ptr, total, replyPtr, 8);
          if (n <= 0) return false;
          savedCompile = decodeBytes(inBuf.ptr, total).slice();
          fieldCount = entries;
          ruleCount = rules;
          dirtyValues.clear();
          return true;
        } finally {
          if (outPtr) wasm.blood_free(outPtr, 8);
          if (inBuf.owned) wasm.blood_free(inBuf.ptr, total);
        }
      },

      edit(path, value, preview) {
        if (disposed || !path.length || path.length >= PATH_PREFIX || !Number.isFinite(Number(value))) return undefined;
        const wantOut = fieldCount <= 200 ? SCRATCH_INITIAL : fieldCount <= 3000 ? SCRATCH_MAX : BATCH_OUT_MAX;
        const need = PATH_PREFIX + wantOut;
        const buf = ensure(need);
        if (!buf) return undefined;
        try {
          const out = buf.owned ? decodeBytes(buf.ptr, need) : bytes;
          for (let i = 0; i < path.length; i++) {
            const byte = path.charCodeAt(i);
            if (byte >= 128) return undefined;
            out[i] = byte;
          }
          const isBool = typeof value === 'boolean';
          const num = isBool ? Number(value) : value === 0 ? 0 : value;
          const mode = (preview ? 1 : 0) + (isBool ? 3 : 0);
          const length = wasm.wt_scalar_edit_v1(
            handle,
            buf.ptr,
            path.length,
            num,
            mode,
            buf.ptr + PATH_PREFIX,
            wantOut,
          );
          if (length < 8 || length > wantOut) return undefined;
          const rBytes = decodeBytes(buf.ptr + PATH_PREFIX, length);
          const rView = new DataView(rBytes.buffer, rBytes.byteOffset, length);
          const nextRev = rView.getUint32(0, true) + rView.getUint32(4, true) * 4294967296;
          const values: Updates['values'] = {};
          const decimals: string[] = [];
          for (let i = 8; i < length;) {
            const tag = rView.getUint8(i++);
            const size = rView.getUint8(i++);
            let name = size ? '' : path;
            for (let j = 0; j < size; j++) name += String.fromCharCode(rBytes[i++]!);
            if (tag === 0) {
              values[name] = rView.getFloat64(i, true);
              i += 8;
            } else if (tag <= 2) values[name] = tag === 2;
            else if (tag === 5) {
              const len = rView.getUint16(i, true);
              i += 2;
              let text = '';
              for (let j = 0; j < len; j++) text += String.fromCharCode(rBytes[i++]!);
              values[name] = text;
              decimals.push(name);
            } else return undefined;
          }
          if (!preview && length > 8) dirtyValues.set(path, isBool ? value : num);
          return {
            result: {
              ok: true as const,
              values,
              errors: emptyRecord,
              decimals,
              revision: nextRev,
              canUndo: false,
              canRedo: false,
            },
            effective: length > 8,
          };
        } finally {
          if (buf.owned) wasm.blood_free(buf.ptr, need);
        }
      },

      exportState() {
        return readExport();
      },

      readValue(path) {
        if (disposed || !savedCompile || !path.length || path.length >= 65535) return undefined;
        const pathLen = path.length;
        const outCap = Math.max(SCRATCH_INITIAL, Math.min(SCRATCH_MAX, pathLen + SCRATCH_INITIAL) - pathLen);
        const cap = pathLen + outCap;
        const buf = ensure(cap);
        if (!buf) return undefined;
        try {
          const out = buf.owned ? decodeBytes(buf.ptr, cap) : bytes;
          for (let i = 0; i < pathLen; i++) {
            const byte = path.charCodeAt(i);
            if (byte >= 128) return undefined;
            out[i] = byte;
          }
          const outPtr = buf.ptr + pathLen;
          const actualCap = (buf.owned ? cap : scratchCap) - pathLen;
          const n = wasm.wt_scalar_read_v1(handle, buf.ptr, pathLen, outPtr, actualCap);
          if (n <= 0) return undefined;
          const rBytes = decodeBytes(outPtr, n);
          const tag = rBytes[0]!;
          if (tag === 0) return null;
          if (tag === 1) return { kind: 'value', value: null };
          if (tag === 2) return { kind: 'value', value: false };
          if (tag === 3) return { kind: 'value', value: true };
          if (tag === 4 && n === 9) {
            const dv = new DataView(rBytes.buffer, rBytes.byteOffset, 9);
            return { kind: 'value', value: dv.getFloat64(1, true) };
          }
          if ((tag === 5 || tag === 6) && n >= 5) {
            const dv = new DataView(rBytes.buffer, rBytes.byteOffset, n);
            const len = dv.getUint32(1, true);
            if (5 + len !== n) return undefined;
            let text = '';
            for (let j = 0; j < len; j++) text += String.fromCharCode(rBytes[5 + j]!);
            return tag === 6 ? { kind: 'value', value: text, decimal: true } : { kind: 'value', value: text };
          }
          return undefined;
        } finally {
          if (buf.owned) wasm.blood_free(buf.ptr, cap);
        }
      },

      isRule(path) {
        if (disposed || !savedCompile || !path.length || path.length >= 65535) return undefined;
        const pathLen = path.length;
        const buf = ensure(pathLen);
        if (!buf) return undefined;
        try {
          const out = buf.owned ? decodeBytes(buf.ptr, pathLen) : bytes;
          for (let i = 0; i < pathLen; i++) {
            const byte = path.charCodeAt(i);
            if (byte >= 128) return undefined;
            out[i] = byte;
          }
          const result = wasm.wt_scalar_is_rule_v1(handle, buf.ptr, pathLen);
          return result === 1 ? true : result === 0 ? false : undefined;
        } finally {
          if (buf.owned) wasm.blood_free(buf.ptr, pathLen);
        }
      },

      buildPromotion() {
        if (!savedCompile) return undefined;
        const edits = dirtyValues.size
          ? Array.from(dirtyValues, ([path, payload]) => ({
              type: 'SET_VALUE' as const,
              origin: 'USER' as const,
              path,
              payload,
            }))
          : undefined;
        return { compileBytes: savedCompile, fieldCount, ruleCount, edits };
      },

      dispose() {
        if (disposed) return;
        disposed = true;
        savedCompile = undefined;
        dirtyValues.clear();
        cleanup?.unregister(session);
        if (retired()) return;
        wasm.wt_scalar_dispose_v1(handle);
        release?.(wasm.memory.buffer.byteLength);
      },
    };

    cleanup?.register(session, handle, session);
    return session;
  }

  return { createSession };
}
