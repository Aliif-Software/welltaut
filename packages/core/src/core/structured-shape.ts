import type { WtField, WtSchema } from './model';
import { ROW_WILDCARD, parseFieldPath, type RowScope } from './path';
import { RowMap } from './row-index';

/**
 * A concrete branch contains only actual declarations. The item branch is independent of them, including when an old
 * slot is about to be reused.
 */
export interface Shape {
  field?: WtField;
  children?: Map<string, Shape>;
  names?: readonly string[];
  rows?: RowMap<number, Shape>;
  item?: Shape;
  invalid?: string;
}

export function validKey(name: string): boolean {
  return (
    name !== 'constructor' &&
    name !== 'prototype' &&
    name !== '__proto__' &&
    name !== '' &&
    !/\s/.test(name) &&
    !/[.[\]]/.test(name)
  );
}

function kind(shape: Shape) {
  if (shape.item || shape.field?.collection) return 'collection';
  return !shape.field || shape.field.group ? 'object' : 'leaf';
}

function child(parent: Shape, name: string): Shape {
  const children = (parent.children ??= new Map());
  let next = children.get(name);
  if (!next) {
    delete parent.names;
    children.set(name, (next = {}));
  }
  return next;
}

/**
 * Maintained alongside compiled fields, including structural undo. An incompatible flat declaration only prevents using
 * structured I/O.
 */
export class StructuredShape {
  root: Shape = {};
  private readonly issues = new Map<Shape, string>();
  private readonly templates = new WeakMap<WtSchema, Shape>();

  clear(): void {
    this.root = {};
    this.issues.clear();
  }

  issue(): string | undefined {
    return this.issues.values().next().value;
  }

  private template(fields: WtSchema): Shape {
    let shape = this.templates.get(fields);
    if (shape) return shape;
    shape = {};
    this.templates.set(fields, shape);
    for (const [name, field] of Object.entries(fields)) this.insert(shape, name, field, fields);
    return shape;
  }

  add(path: string, field: WtField, schema: WtSchema, scope?: RowScope): void {
    // Flat names have already passed the declaration grammar. Avoid allocating
    // a segment list for each leaf of a large graph.
    if (!path.includes('.') && !field.collection && !field.group && validKey(path)) {
      const fields = (this.root.children ??= new Map());
      if (!fields.has(path)) {
        delete this.root.names;
        fields.set(path, { field });
        return;
      }
    }
    // Direct appends have a validated template and a shared, parsed scope.
    // Recompilation, overrides and partial rows still use the general path.
    const owner = scope?.indices[0];
    if (owner && scope.indices.length === 1 && !this.issues.size) {
      const collection = this.root.children?.get(owner.collectionPath);
      if (collection?.item) {
        const name = path.slice(owner.end + 1);
        const expected = collection.item.children?.get(name);
        if (expected) {
          const rows = (collection.rows ??= new RowMap());
          let row = rows.get(owner.index);
          if (!row) rows.set(owner.index, (row = {}));
          const fields = (row.children ??= new Map());
          if (!fields.has(name)) {
            delete row.names;
            fields.set(name, expected.item ? { field, item: expected.item } : { field });
            return;
          }
        }
      }
    }
    this.insert(this.root, path, field, schema);
  }

  private insert(root: Shape, path: string, field: WtField, schema: WtSchema): void {
    let node = root;
    let expected: Shape | undefined;
    let end = 0;
    const parts = parseFieldPath(path);
    if (!parts) return; // The schema validator already checked the path grammar.
    for (const [i, part] of parts.entries()) {
      if (part.kind === 'index') {
        expected = node.item;
        const rows = (node.rows ??= new RowMap());
        let row = rows.get(part.index);
        if (!row) rows.set(part.index, (row = {}));
        node = row;
        end += String(part.index).length + 2;
        continue;
      }
      if (part.kind !== 'field') continue;
      const name = part.name;
      end += name.length + (end ? 1 : 0);
      node = child(node, name);
      expected = expected?.children?.get(name);
      const last = i === parts.length - 1;
      const indexed = parts[i + 1]?.kind === 'index';
      if (last) node.field = field;
      // Flat schemas can declare a child before its collection, or omit a
      // concrete nested collection that has a real ancestor template.
      if ((indexed && !node.item) || (last && field.collection)) {
        const ownerPath = path.slice(0, end);
        const owner = indexed ? (Object.hasOwn(schema, ownerPath) ? schema[ownerPath] : undefined) : field;
        if (owner?.collection) node.item = this.template(owner.collection.itemSchema);
        else if (indexed && !owner && expected?.item) node.item = expected.item;
      }
      const actual = kind(node);
      const intrinsic = !validKey(name) || node.item?.invalid !== undefined || (expected && actual !== kind(expected));
      if (intrinsic) this.intrinsic.add(node);
      else this.intrinsic.delete(node);
      const incompatible =
        intrinsic ||
        (indexed && (!node.item || (node.field && !node.field.collection))) ||
        (!last && !indexed && actual !== 'object') ||
        (node.children?.size && actual !== 'object') ||
        (node.rows?.size && !node.field?.collection && !node.item);
      if (incompatible) {
        const prefix = path.slice(0, end);
        const invalid = node.item?.invalid ? prefix + ROW_WILDCARD + '.' + node.item.invalid : prefix;
        if (root === this.root) this.issues.set(node, invalid);
        else root.invalid ??= invalid;
      } else if (this.issues.size) this.issues.delete(node);
    }
  }

  private concreteNode(path: string): Shape | undefined {
    if (!path.includes('.') && !path.includes('[')) return this.root.children?.get(path);
    let node: Shape = this.root;
    const parts = parseFieldPath(path);
    if (!parts) return undefined;
    for (const part of parts) {
      if (part.kind === 'wildcard') return undefined;
      const next = part.kind === 'field' ? node.children?.get(part.name) : node.rows?.get(part.index);
      if (!next) return undefined;
      node = next;
    }
    return node;
  }

  private readonly intrinsic = new WeakSet<Shape>();
  hasDeclaredChildren(path: string): boolean {
    const node = this.concreteNode(path);
    return !!(node?.children?.size || node?.rows?.size);
  }

  removeRow(path: string, index: number, paths: readonly string[], wholeRow = true): void {
    // Retiring a whole row discards its entire concrete subtree. Partial
    // materialization undo must retain the declarations that already existed.
    if (wholeRow && !this.issues.size) {
      const node = this.concreteNode(path);
      if (node?.field?.collection) {
        node.rows?.delete(index);
        return;
      }
    }
    for (const entry of paths) this.remove(entry);
  }

  private remove(path: string): void {
    const stack: [Shape, string | number][] = [];
    let node = this.root;
    for (const part of parseFieldPath(path) ?? []) {
      if (part.kind === 'wildcard') return;
      const next = part.kind === 'field' ? node.children?.get(part.name) : node.rows?.get(part.index);
      if (!next) return;
      stack.push([node, part.kind === 'field' ? part.name : part.index]);
      node = next;
    }
    delete node.field;
    while (!node.field && !node.children?.size && !node.rows?.size) {
      const edge = stack.pop();
      if (!edge) return;
      this.issues.delete(node);
      const [parent, key] = edge;
      if (typeof key === 'string') {
        delete parent.names;
        parent.children?.delete(key);
      } else parent.rows?.delete(key);
      if (this.issues.has(parent) && !this.intrinsic.has(parent) && !parent.children?.size && !parent.rows?.size)
        this.issues.delete(parent);
      node = parent;
    }
  }
}
