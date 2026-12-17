import type { WtSchema } from './model';
import { RowMap } from './row-index';

/**
 * Count distinct readers of the original spelling, including concrete references that can become
 * unresolved on removal. Only missing paths need sampling.
 */
export class IndexedDependencies {
  private readonly readers = new RowMap<string, number>();
  readonly pending = new Set<string>();

  clear(): void {
    this.readers.clear();
    this.pending.clear();
  }

  materialize(path: string): void {
    this.pending.delete(path);
  }

  dematerialize(path: string): void {
    if (this.readers.has(path)) this.pending.add(path);
  }

  add(deps: Iterable<string>, schema: Readonly<WtSchema>): void {
    for (const dep of deps) {
      if (!dep.includes('[')) continue;
      const count = this.readers.get(dep) ?? 0;
      this.readers.set(dep, count + 1);
      if (!count && !Object.hasOwn(schema, dep)) this.pending.add(dep);
    }
  }

  remove(deps: Iterable<string>): void {
    for (const dep of deps) {
      const count = this.readers.get(dep);
      if (!count) continue;
      if (count > 1) this.readers.set(dep, count - 1);
      else {
        this.readers.delete(dep);
        this.pending.delete(dep);
      }
    }
  }
}
