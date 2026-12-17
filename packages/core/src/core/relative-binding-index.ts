import type { WtSchema } from './model';
import { ROW_WILDCARD } from './path';

// Partial restores can affect whole scopes. Ordinary edits supply the
// declarations that appeared or disappeared.
export type BindingChange =
  | ((target: string) => boolean)
  | readonly string[]
  | { readonly declaredPath: string; readonly declarations: readonly string[] };

/**
 * Index the possible local spelling even while a reference resolves to the root. For
 * orders[0].total reading groups[0].lines[0].price, the lookup key is
 * orders[0].groups[0].lines[0].price. Declaring the local collection base can also switch this
 * binding before its first row exists.
 */
export class RelativeBindingIndex {
  private readonly targetsByLeaf = new Map<string, Set<string>>();
  private readonly leavesByTarget = new Map<string, Set<string>>();

  add(
    target: string,
    itemPrefix: string | undefined,
    names: readonly string[],
    schema: Readonly<WtSchema>,
  ): void {
    if (!itemPrefix) return;
    for (const name of names) {
      if (name.startsWith('$')) continue;
      const first = name.indexOf('[');
      const local = itemPrefix + '.' + name;
      if (first < 0) {
        // An unresolved local can fall back to a newly declared root. A
        // missing sibling can later shadow that root in just this row.
        if (Object.hasOwn(schema, local)) continue;
        if (!Object.hasOwn(schema, name)) this.watch(target, name);
        this.watch(target, local);
        continue;
      }
      const base = itemPrefix + '.' + name.slice(0, first);
      if (!Object.hasOwn(schema, base)) this.watch(target, base);
      if (!name.endsWith(']') && !name.includes(ROW_WILDCARD)) this.watch(target, local);
    }
  }

  watch(target: string, leaf: string): void {
    let readers = this.targetsByLeaf.get(leaf);
    if (!readers) this.targetsByLeaf.set(leaf, (readers = new Set()));
    readers.add(target);
    let keys = this.leavesByTarget.get(target);
    if (!keys) this.leavesByTarget.set(target, (keys = new Set()));
    keys.add(leaf);
  }

  delete(target: string): void {
    const keys = this.leavesByTarget.get(target);
    if (!keys) return;
    for (const leaf of keys) {
      const readers = this.targetsByLeaf.get(leaf);
      if (readers?.delete(target) && readers.size === 0) this.targetsByLeaf.delete(leaf);
    }
    this.leavesByTarget.delete(target);
  }

  clear(): void {
    this.targetsByLeaf.clear();
    this.leavesByTarget.clear();
  }

  *affected<T>(
    fields: ReadonlyMap<string, T>,
    change: BindingChange,
    readers: (path: string) => Iterable<string>,
  ): Iterable<[string, T]> {
    if (typeof change === 'function') {
      for (const entry of fields) if (change(entry[0])) yield entry;
      return;
    }
    const patch = 'declarations' in change;
    if (!patch && this.targetsByLeaf.size === 0) return;
    // A declaration may both change a local spelling and satisfy an exact
    // indexed read. Snapshot the union before any reader is rebound.
    const matches = new Set<string>();
    for (const path of patch ? change.declarations : change) {
      const local = this.targetsByLeaf.get(path);
      if (local) for (const target of local) matches.add(target);
      if (patch) for (const target of readers(path)) matches.add(target);
    }
    if (patch) matches.delete(change.declaredPath);
    for (const target of matches) {
      const field = fields.get(target);
      if (field !== undefined) yield [target, field];
    }
  }
}
