import type { BlackboardSink, ValueNode } from './engine-options.mjs';
import type { Engine } from './engine.mjs';
import { WtProtocolError } from './errors.mts';
import { immutable } from './immutable.mts';
import type { PreviewView } from './plugins.mjs';
import type { Fields, Session } from './protocol.mjs';
import { request } from './request.mts';

export function fieldNode(fields: Fields, path: string): ValueNode | undefined {
  if (Object.hasOwn(fields.values, path))
    return { kind: 'value', value: fields.values[path]!, ...(fields.decimals.includes(path) ? { decimal: true } : {}) };
  const error = fields.diagnostics?.[path];
  return error && Object.hasOwn(fields.errors, path) ? { kind: 'error', error } : undefined;
}

function readOnly(): never {
  throw new WtProtocolError('WT_READONLY_BLACKBOARD', '', 'Blackboard is read-only');
}

export const readScalarBoard = Symbol.for('welltaut.blood.readScalar.v1');

export class Board {
  readonly #engine: Engine;
  constructor(engine: Engine) {
    this.#engine = engine;
  }
  get(path: string): ValueNode | undefined {
    if (!this.#engine.isCompiled()) return undefined;
    const scalar = this.#engine[readScalarBoard](path);
    if (scalar !== undefined) return scalar === null ? undefined : immutable(scalar);
    const response = this.#engine.session.execute({ read: [path] });
    if (!response.ok) return undefined;
    return immutable(fieldNode(response, path));
  }
  has(path: string): boolean {
    return this.get(path) !== undefined;
  }
  snapshot(): Record<string, ValueNode> {
    if (!this.#engine.isCompiled()) return Object.freeze({});
    const fields = request(this.#engine.session, { read: null });
    return immutable(
      Object.fromEntries(
        [...Object.keys(fields.values), ...Object.keys(fields.errors)].map((path) => [path, fieldNode(fields, path)!]),
      ),
    );
  }
  set = readOnly;
  delete = readOnly;
  clear = readOnly;
  restore = readOnly;
}

export function syncBlackboard(sink: BlackboardSink, fields: Fields & { deletedPaths?: string[] }, replace: boolean) {
  for (const path of replace ? Object.keys(sink.snapshot()) : (fields.deletedPaths ?? [])) sink.delete(path);
  for (const path of [...Object.keys(fields.values), ...Object.keys(fields.errors)]) {
    const value = fieldNode(fields, path);
    if (value) sink.set(path, immutable(value));
  }
}

export function previewView(engine: Engine, check: () => void, staged?: Session): PreviewView {
  const source = () => {
    check();
    return staged ?? engine.readSession;
  };
  const explain = (path: string) => request(source(), { explain: path }).explanation;
  return Object.freeze({
    get isCompiled() {
      check();
      return engine.isCompiled();
    },
    getValue(path: string) {
      const current = source();
      if (!engine.isCompiled()) return undefined;
      const response = current.execute({ read: [path] });
      if (!response.ok) {
        if (response.code === 'WT_INVALID_COMMAND') return undefined;
        throw new WtProtocolError(response.code, response.path);
      }
      return fieldNode(response, path);
    },
    isFieldVisible(path: string) {
      return request(source(), { lookup: path }).field?.visible ?? true;
    },
    explain,
    getCollectionRows(path: string) {
      check();
      return engine.getCollectionRows(path);
    },
    getPresentationRows(path: string) {
      check();
      return engine.getPresentationRows(path);
    },
  });
}
