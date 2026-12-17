// V8 can link repeated deletions of the same key into a long hash chain.
// Keep ordinary inserts in native insertion order. After the first deletion,
// put new keys at the end using reusable lookup slots. At least half the
// slots must be dead before compaction, so copying is amortized over deletes.
export class RowMap<K, V> implements ReadonlyMap<K, V> {
  private readonly base = new Map<K, V>();
  private positions?: Map<K, number>;
  private rows: ([K, V] | undefined)[] = [];
  private first = 0;
  private live = 0;

  get size() {
    return this.base.size + this.live;
  }

  clear(): void {
    this.base.clear();
    this.positions?.clear();
    this.rows = [];
    this.first = this.live = 0;
  }

  get(key: K): V | undefined {
    const position = this.positions?.get(key);
    return position === undefined
      ? this.base.get(key)
      : position < 0
        ? undefined
        : this.rows[position]?.[1];
  }

  has(key: K): boolean {
    return this.base.has(key) || (this.positions?.get(key) ?? -1) >= 0;
  }

  set(key: K, value: V): void {
    if (!this.positions || this.base.has(key)) {
      this.base.set(key, value);
      return;
    }
    const position = this.positions.get(key);
    if (position !== undefined && position >= 0) {
      this.rows[position] = [key, value];
      return;
    }
    this.positions.set(key, this.rows.length);
    this.rows.push([key, value]);
    this.live++;
  }

  delete(key: K): boolean {
    if (this.base.delete(key)) {
      this.positions ??= new Map();
      return true;
    }
    if (!this.positions) return false;
    const position = this.positions.get(key);
    if (position === undefined || position < 0) return false;
    this.positions.set(key, -1);
    this.rows[position] = undefined;
    this.live--;
    while (this.first < this.rows.length && this.rows[this.first] === undefined) this.first++;
    if (this.rows.length >= this.live * 2) {
      const rows = this.rows;
      this.positions.clear();
      this.rows = [];
      this.first = this.live = 0;
      for (const row of rows) if (row) this.set(row[0], row[1]);
    }
    return true;
  }

  *entries(): MapIterator<[K, V]> {
    yield* this.base;
    for (let i = this.first; i < this.rows.length; i++) {
      const row = this.rows[i];
      if (row) yield row;
    }
  }

  [Symbol.iterator]() {
    return this.live ? this.entries() : this.base.entries();
  }

  keys(): MapIterator<K> {
    return this.live ? this.liveKeys() : this.base.keys();
  }

  private *liveKeys(): MapIterator<K> {
    for (const row of this) yield row[0];
  }

  *values(): MapIterator<V> {
    for (const row of this) yield row[1];
  }

  forEach(fn: (value: V, key: K, map: ReadonlyMap<K, V>) => void, receiver?: unknown): void {
    for (const [key, value] of this) fn.call(receiver, value, key, this);
  }
}
export class RowSet implements ReadonlySet<string> {
  private readonly items = new RowMap<string, string>();
  constructor(keys?: Iterable<string>) {
    if (keys) for (const key of keys) this.add(key);
  }
  get size() {
    return this.items.size;
  }
  add(key: string): void {
    this.items.set(key, key);
  }
  delete(key: string) {
    return this.items.delete(key);
  }
  has(key: string) {
    return this.items.has(key);
  }
  keys() {
    return this.items.keys();
  }
  values() {
    return this.keys();
  }
  entries() {
    return this.items.entries();
  }
  [Symbol.iterator]() {
    return this.keys();
  }
  forEach(
    fn: (value: string, key: string, set: ReadonlySet<string>) => void,
    receiver?: unknown,
  ): void {
    for (const key of this) fn.call(receiver, key, key, this);
  }
}
