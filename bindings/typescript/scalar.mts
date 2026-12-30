import type { Command, FunctionCommand, Mutation, Session, SessionResult, Updates } from './protocol.mjs';

type EngineExports = typeof import('./wasm-exports.mjs') & WebAssembly.Exports;

// The engine submits captured commands synchronously. Only that exact
// envelope is eligible. Nested callbacks restore the enclosing scope and
// a retained command goes through JSON if resubmitted by the caller.
let captured: Command | undefined;
let publication: ScalarPublication | undefined;

// The receiving engine checks the exact reply object before using its
// compact shape. A wrapper that replaces a reply always gets full handling.
export interface ScalarPublication {
  scalar?: SessionResult;
  effective?: boolean;
}
export type CapturedWrite =
  | { batch: Mutation[] }
  | { preview: Mutation[] }
  | { stage: { apply: Mutation } | { begin: boolean } | { finish: null } };

export function executeWrite<C extends CapturedWrite>(
  session: Session,
  command: C,
  publish?: ScalarPublication,
): SessionResult<C> {
  const previous = captured;
  const outer = publication;
  captured = command;
  publication = publish;
  try {
    return session.execute(command);
  } finally {
    captured = previous;
    publication = outer;
  }
}

const capacity = 65536;
const prefix = 256;
export function scalarTransport(wasm: EngineExports) {
  const submit = wasm.wt_session_edit_v1;
  if (typeof submit !== 'function') return;
  // One reusable scratch allocation per instance. No user code runs between
  // copying the name and consuming the reply. Memory growth detaches views.
  let pointer = 0;
  let bytes: Uint8Array;
  let view: DataView;
  function refresh() {
    if (!pointer) {
      pointer = wasm.blood_alloc(prefix + capacity, 16) >>> 0;
      if (!pointer) throw new Error('WASM allocation failed');
    }
    bytes = new Uint8Array(wasm.memory.buffer, pointer, prefix + capacity);
    view = new DataView(bytes.buffer, pointer + prefix, capacity);
  }
  return (
    handle: bigint,
    command: Command | FunctionCommand,
    take: (size: number) => SessionResult,
  ): SessionResult | undefined => {
    if (command !== captured || !captured) return;
    captured = undefined;
    if ('preview' in command && command.preview.length !== 1) return;
    if ('batch' in command && command.batch.length > 1) {
      const n = submitNumbers(wasm, handle, command.batch);
      if (n < 0) throw new Error('Invalid numeric batch response');
      return n ? take(n) : undefined;
    }
    if ('stage' in command && ('begin' in command.stage || 'finish' in command.stage)) {
      if (typeof wasm.wt_session_stage_v1 !== 'function') return;
      const begin = 'begin' in command.stage;
      if ('begin' in command.stage && command.stage.begin !== false) return;
      if (!pointer || !bytes.byteLength) refresh();
      const n = wasm.wt_session_stage_v1(handle, begin ? 0 : 1, pointer + prefix, capacity);
      return readReply(n, begin ? 'begin' : 'finish', '', take);
    }
    const edit =
      'batch' in command
        ? command.batch[0]
        : 'preview' in command
          ? command.preview[0]
          : 'stage' in command && 'apply' in command.stage
            ? command.stage.apply
            : undefined;
    if (!edit || !('type' in edit)) return;
    const { path } = edit;
    if (path.length >= prefix) return;
    const op = 'batch' in command ? 0 : 'preview' in command ? 1 : 2;
    let mode: number;
    let value: number;
    let key = '';
    if (edit.type === 'SET_VALUE') {
      if (typeof edit.payload !== 'number' && typeof edit.payload !== 'boolean') return;
      value = Number(edit.payload);
      mode = op + (typeof edit.payload === 'boolean' ? 3 : 0);
    } else if (op === 2 && edit.type === 'APPEND_ITEM') {
      value = 0;
      mode = 6;
      if (edit.payload !== undefined) {
        const keys = Object.keys(edit.payload);
        if (keys.length !== 1) return;
        key = keys[0]!;
        const override = edit.payload[key];
        if (typeof override !== 'number' || path.length + key.length + 1 >= prefix) return;
        mode = 8;
        value = override;
      }
    } else if (op === 2 && edit.type === 'REMOVE_ITEM' && 'index' in edit) {
      value = edit.index;
      mode = 7;
    } else return;
    if (!pointer || !bytes.byteLength) refresh();
    let position = 0;
    if (mode === 8) bytes[position++] = path.length;
    for (let i = 0; i < path.length; i++) {
      const byte = path.charCodeAt(i);
      if (byte >= 128) return;
      bytes[position++] = byte;
    }
    for (let i = 0; i < key.length; i++) {
      const byte = key.charCodeAt(i);
      if (byte >= 128) return;
      bytes[position++] = byte;
    }
    const length = submit(handle, pointer, position, value, mode, pointer + prefix, capacity);
    const reply = readReply(length, op === 2 ? 'apply' : 'edit', path, take);
    // Only a positive compact commit has this shape. A pending JSON
    // response can contain diagnostics, decimal tags and structural changes.
    if (publication && op === 0 && length > 0) {
      publication.scalar = reply;
      publication.effective = length > 8;
    }
    return reply;
  };

  function readReply(
    length: number,
    op: 'edit' | 'apply' | 'begin' | 'finish',
    path: string,
    take: (size: number) => SessionResult,
  ): SessionResult | undefined {
    if (length === 0) return;
    if (length < -3) return take(-length);
    if (length < 8 || length > capacity) throw new Error('Invalid scalar response');
    if (!bytes.byteLength) refresh();
    const revision = view.getUint32(0, true) + view.getUint32(4, true) * 4294967296;
    if (op === 'apply') return { ok: true, revision, canUndo: false, canRedo: false };
    if (op === 'begin') {
      if (length !== 16) throw new Error('Invalid stage response');
      return { ok: true, maxDerivedCommands: view.getUint32(8, true), revision, canUndo: false, canRedo: false };
    }
    const values: Updates['values'] = {};
    const result: Updates & { revision: number; canUndo: boolean; canRedo: boolean } = {
      ok: true,
      values,
      errors: {},
      decimals: [],
      revision,
      canUndo: false,
      canRedo: false,
    };
    for (let i = 8; i < length;) {
      const tag = view.getUint8(i++);
      const size = view.getUint8(i++);
      let name = size ? '' : path;
      for (let j = 0; j < size; j++) name += String.fromCharCode(view.getUint8(i++));
      if (tag === 0) {
        values[name] = view.getFloat64(i, true);
        i += 8;
      } else if (tag <= 2) values[name] = tag === 2;
      else (result.visibilityChanges ??= {})[name] = tag === 4;
    }
    return result;
  }
}

// The public dispatcher has already captured and validated every edit.
// A bounded packed request also fits the JSON limit in the worst case.
function submitNumbers(wasm: EngineExports, handle: bigint, edits: readonly Mutation[]) {
  if (typeof wasm.wt_session_numbers_v1 !== 'function') return 0;
  let size = 0;
  for (const edit of edits) {
    if (
      !edit ||
      !('type' in edit) ||
      edit.type !== 'SET_VALUE' ||
      typeof edit.payload !== 'number' ||
      edit.path.length >= 256
    )
      return 0;
    size += edit.path.length + 9;
    if (size > 1_048_576) return 0;
  }
  const ptr = wasm.blood_alloc(size, 16) >>> 0;
  if (!ptr) return 0;
  try {
    const data = new DataView(wasm.memory.buffer, ptr, size);
    let at = 0;
    for (const edit of edits as readonly Extract<Mutation, { type: 'SET_VALUE' }>[]) {
      data.setUint8(at++, edit.path.length);
      for (let i = 0; i < edit.path.length; i++) {
        const byte = edit.path.charCodeAt(i);
        if (byte >= 128) return 0;
        data.setUint8(at++, byte);
      }
      data.setFloat64(at, edit.payload as number, true);
      at += 8;
    }
    return wasm.wt_session_numbers_v1(handle, ptr, size);
  } finally {
    wasm.blood_free(ptr, size);
  }
}
