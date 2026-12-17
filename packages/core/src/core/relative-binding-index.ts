import { ROW_WILDCARD } from './path';

// A metadata patch or partial restore can change a whole scope. Ordinary row
// mutations supply the exact declarations that appeared or disappeared.
export type BindingChange =
  | ((target: string) => boolean)
  | readonly string[]
  | {
      readonly targets: readonly string[];
      readonly rowPrefix: string;
      readonly declarations: readonly string[];
    };

/**
 * Index the possible local spelling even while a reference resolves to the root. For
 * orders[0].total reading groups[0].lines[0].price, the lookup key is
 * orders[0].groups[0].lines[0].price. Only that leaf can switch this binding.
 */
export class RelativeBindingIndex {
  private readonly targetsByLeaf = new Map<string, Set<string>>();
  private readonly leavesByTarget = new Map<string, Set<string>>();

  add(target: string, itemPrefix: string | undefined, names: readonly string[]): void {
    if (!itemPrefix) return;
    for (const name of names) {
      // One index implies an explicit collection base, which shadows the root
      // even when empty. Wildcard membership is managed by the dependency graph.
      const first = name.indexOf('[');
      if (
        first < 0 ||
        first === name.lastIndexOf('[') ||
        name.startsWith('$') ||
        name.includes(ROW_WILDCARD)
      ) {
        continue;
      }
      const leaf = itemPrefix + '.' + name;
      let readers = this.targetsByLeaf.get(leaf);
      if (!readers) {
        readers = new Set();
        this.targetsByLeaf.set(leaf, readers);
      }
      readers.add(target);
      let keys = this.leavesByTarget.get(target);
      if (!keys) {
        keys = new Set();
        this.leavesByTarget.set(target, keys);
      }
      keys.add(leaf);
    }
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
    if ('targets' in change) {
      const targets = new Set(change.targets);
      for (const path of change.declarations) {
        for (const reader of readers(path)) {
          if (reader.startsWith(change.rowPrefix)) targets.add(reader);
        }
      }
      for (const path of targets) {
        const field = fields.get(path);
        if (field !== undefined) yield [path, field];
      }
      return;
    }
    if (this.targetsByLeaf.size === 0) return;
    // One expression can read multiple leaves changed by the same row operation.
    let matches: Set<string> | undefined;
    for (const path of change) {
      const readers = this.targetsByLeaf.get(path);
      if (!readers) continue;
      matches ??= new Set();
      for (const target of readers) matches.add(target);
    }
    if (!matches) return;
    for (const target of matches) {
      const field = fields.get(target);
      if (field !== undefined) yield [target, field];
    }
  }
}
