import type { Row, Session, Updates } from './calculate.mjs';
import type { Action } from './engine.mjs';
import { WtProtocolError } from './errors.mts';
import { immutable } from './immutable.mts';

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
    const { numeric, presentation } = result.rows!;
    const current = immutable({ numeric: previous?.numeric ?? numeric, presentation });
    this.#cache.set(path, current);
    return current[mode];
  }
}
