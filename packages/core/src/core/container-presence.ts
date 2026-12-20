import type { WtSchema } from './model';
import type { TransactionFrameSavepoint } from './transaction';

// Dotted prefixes denote objects. A bracketed row already exists by virtue
// of its key and never needs a separate presence flag.
export function eachParent(path: string, visit: (parent: string) => void): void {
  for (let end = path.indexOf('.'); end !== -1; end = path.indexOf('.', end + 1)) {
    if (path[end - 1] !== ']') visit(path.slice(0, end));
  }
}

export function inferContainers(
  schema: Readonly<WtSchema>,
  stored: (path: string) => boolean,
  roots: Iterable<string>,
): Set<string> {
  const paths = new Set<string>();
  for (const [path, field] of Object.entries(schema)) {
    if (field.collection) paths.add(path);
    else if (field.rule || field.group || !stored(path)) continue;
    eachParent(path, (parent) => paths.add(parent));
  }
  // A flat declaration can register child rows without declaring the
  // intermediate collection as a concrete field.
  for (const root of roots) {
    if (paths.has(root)) continue;
    paths.add(root);
    eachParent(root, (parent) => paths.add(parent));
  }
  return paths;
}

export class ContainerPresence {
  private readonly paths = new Set<string>();

  export(frames?: readonly TransactionFrameSavepoint[]): string[] {
    if (!frames?.length) return [...this.paths].sort();
    const committed = new Set(this.paths);
    for (let i = frames.length - 1; i >= 0; i--) {
      const before = frames[i]?.containers;
      if (!before) continue;
      for (const [path, present] of before) {
        if (present) committed.add(path);
        else committed.delete(path);
      }
    }
    return [...committed].sort();
  }

  has(path: string): boolean {
    return this.paths.has(path);
  }

  set(path: string, present: boolean, frame: TransactionFrameSavepoint | undefined): void {
    if (this.paths.has(path) === present) return;
    if (frame) {
      const before = (frame.containers ??= new Map());
      if (!before.has(path)) before.set(path, !present);
    }
    if (present) this.paths.add(path);
    else this.paths.delete(path);
  }

  include(path: string, frame: TransactionFrameSavepoint | undefined, collection = false): void {
    if (collection) this.set(path, true, frame);
    eachParent(path, (parent) => this.set(parent, true, frame));
  }

  removeRow(
    prefix: string,
    paths: readonly string[],
    frame: TransactionFrameSavepoint | undefined,
  ): void {
    for (const path of paths) {
      this.set(path, false, frame);
      eachParent(path, (parent) => {
        if (parent.startsWith(prefix)) this.set(parent, false, frame);
      });
    }
  }

  replace(next: ReadonlySet<string>, frame?: TransactionFrameSavepoint): void {
    for (const path of this.paths) if (!next.has(path)) this.set(path, false, frame);
    for (const path of next) this.set(path, true, frame);
  }

  changes(frame: TransactionFrameSavepoint): string[] {
    const changed: string[] = [];
    if (frame.containers) {
      for (const [path, initial] of frame.containers)
        if (this.paths.has(path) !== initial) changed.push(path);
    }
    return changed;
  }

  rollback(frame: TransactionFrameSavepoint): void {
    if (frame.containers) {
      for (const [path, initial] of frame.containers) this.set(path, initial, undefined);
    }
  }
}
