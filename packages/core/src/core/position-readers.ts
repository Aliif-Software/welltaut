import type { CollectionRowRegistry } from './collection-runtime';
import type { RowSegment } from './path';
import type { PositionBinding } from './schema-analyzer';
import type { CompiledField } from './visibility-runtime';

export const PositionSite = { Rule: 1, Visibility: 2, Validation: 4 } as const;

export type PositionReader = (path: string, sites: number, owner: RowSegment, before: number | undefined) => void;

interface ObservedRow {
  readonly owner: RowSegment;
  position: number | undefined;
  readonly paths: Map<string, number>;
}

// Index by the row whose rank is read. A child can belong to several buckets.
// Cache only observed ranks so a move never rewrites an unobserved suffix.
export class PositionReaders {
  private readonly owners = new Map<string, Map<number, ObservedRow>>();
  constructor(private readonly rows: CollectionRowRegistry) {}

  clear(): void {
    this.owners.clear();
  }

  position({ collectionPath, index }: RowSegment): number | undefined {
    return this.owners.get(collectionPath)?.get(index)?.position;
  }

  index(field: CompiledField, remove = false): void {
    this.update(field.path, field.ruleBindings?.positions, PositionSite.Rule, remove);
    this.update(field.path, field.visibilityBindings?.positions, PositionSite.Visibility, remove);
    this.update(field.path, field.validationPositions, PositionSite.Validation, remove);
  }

  private update(path: string, bindings: readonly PositionBinding[] | undefined, site: number, remove: boolean): void {
    if (!bindings) return;
    for (const { owner } of bindings) {
      const { collectionPath, index } = owner;
      let group = this.owners.get(collectionPath);
      let row = group?.get(index);
      if (remove) {
        if (!row || !group) continue;
        row.paths.delete(path);
        if (row.paths.size) continue;
        group.delete(index);
        if (!group.size) this.owners.delete(collectionPath);
        const key = this.rows.getRowKey(collectionPath, index);
        if (key !== undefined) this.rows.order(collectionPath)?.observe(key, false);
        continue;
      }
      if (!group) this.owners.set(collectionPath, (group = new Map()));
      if (!row) {
        group.set(index, (row = { owner, position: undefined, paths: new Map() }));
        this.attach(collectionPath, index);
      }
      row.paths.set(path, (row.paths.get(path) ?? 0) | site);
    }
  }

  // New rows compile before receiving their keys.
  attach(path: string, index: number): void {
    const row = this.owners.get(path)?.get(index);
    const order = this.rows.order(path);
    const key = this.rows.getRowKey(path, index);
    if (row && order && key !== undefined) {
      order.observe(key, true);
      row.position = order.rank(key);
    }
  }

  private assign(row: ObservedRow, rank: number, visit?: PositionReader): void {
    const before = row.position;
    if (before === rank) return;
    row.position = rank;
    if (visit) for (const [path, sites] of row.paths) visit(path, sites, row.owner, before);
  }

  // Validation observes committed positions. Resolve against the live index,
  // including after a nested rollback that rebuilt the reader objects.
  validations(baseline: ReadonlyMap<string, { owner: RowSegment; before: number | undefined }>): Set<string> {
    const paths = new Set<string>();
    for (const {
      owner: { collectionPath, index },
      before,
    } of baseline.values()) {
      const row = this.owners.get(collectionPath)?.get(index);
      if (!row || row.position === before) continue;
      for (const [path, sites] of row.paths) if (sites & PositionSite.Validation) paths.add(path);
    }
    return paths;
  }

  shift(path: string, start: number, end: number, visit?: PositionReader): void {
    const group = this.owners.get(path);
    if (!group) return;
    this.rows.order(path)?.visitReaders(start, end, (index, rank) => {
      const row = group.get(index);
      if (row) this.assign(row, rank, visit);
    });
  }

  rebuild(visit?: PositionReader): void {
    for (const [path, group] of this.owners) {
      this.rows.order(path)?.rebind((index, rank) => {
        const row = group.get(index);
        if (!row) return false;
        this.assign(row, rank, visit);
        return true;
      });
    }
  }
}
