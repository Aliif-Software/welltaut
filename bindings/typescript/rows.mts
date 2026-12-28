import type { Row, Session, Updates } from './calculate.mjs';
import type { Action } from './engine-options.mjs';
import { WtProtocolError } from './errors.mts';
import { immutable } from './immutable.mts';

// Field lookups already carry the identities of their row ancestors. Retain
// the latest one so focus and path resolution can share it. A cache miss is
// one point query, independent of the number of rows in the collection.
export class RowIndex {
  #last?: { path: string; row: Row };
  readonly #session: () => Session;
  constructor(session: () => Session) {
    this.#session = session;
  }
  clear() {
    this.#last = undefined;
  }
  getRowKey(path: string, index: number, ancestor?: Row) {
    if (!Number.isSafeInteger(index) || index < 0) return undefined;
    if (ancestor) this.#last = { path, row: ancestor };
    if (this.#last?.path === path && this.#last.row.index === index) return this.#last.row.key;
    return this.#find(path, { index })?.key;
  }
  getIndex(path: string, rowKey: string) {
    if (!rowKey) return undefined;
    if (this.#last?.path === path && this.#last.row.key === rowKey) return this.#last.row.index;
    return this.#find(path, { rowKey })?.index;
  }
  #find(path: string, selector: { index: number } | { rowKey: string }) {
    const result = this.#session().execute({ row: { path, ...selector } });
    if (!result.ok || !result.row) return undefined;
    this.#last = { path, row: result.row };
    return result.row;
  }
}

type Listing = { numeric: Row[]; presentation?: Row[] };
const empty = immutable<Row[]>([]);

/** Each savepoint has a private index. Only immutable row lists are shared. */
export class RowListings {
  readonly #cache: Map<string, Listing>;
  constructor(parent?: RowListings) {
    this.#cache = parent ? new Map(parent.#cache) : new Map();
  }
  clear() {
    this.#cache.clear();
  }
  #move(path: string) {
    const cached = this.#cache.get(path);
    if (cached?.presentation) this.#cache.set(path, { numeric: cached.numeric });
  }
  stage(action: Action) {
    if (!('type' in action)) return;
    const { path, type } = action;
    if (type === 'MOVE_ITEM') this.#move(path);
    else if (type === 'REMOVE_ITEM' || type === 'APPEND_ITEM' || type === 'PATCH_METADATA') {
      for (const name of this.#cache.keys())
        if (name === path || path.startsWith(name + '[') || name.startsWith(path + '[')) this.#cache.delete(name);
    }
  }
  publish(change: Updates) {
    for (const path of change.orderChangedPaths ?? []) this.#move(path);
    for (const path of change.membershipChangedPaths ?? []) this.#cache.delete(path);
    for (const path of change.removedFields ?? []) this.#cache.delete(path);
  }
  read(session: Session, path: string, mode: keyof Listing): Row[] {
    const previous = this.#cache.get(path);
    const known = previous?.[mode];
    if (known) return known;
    const result = session.execute({ rows: path });
    if (!result.ok) {
      if (mode === 'numeric' && (result.code === 'WT_INVALID_COMMAND' || result.code === 'WT_ENGINE_NOT_COMPILED'))
        return empty;
      throw new WtProtocolError(result.code, path, result.code, { path, reason: 'collection' });
    }
    const { numeric, presentation } = result.rows;
    const current = immutable({ numeric: previous?.numeric ?? numeric, presentation });
    this.#cache.set(path, current);
    return current[mode];
  }
}
