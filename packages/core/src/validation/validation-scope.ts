import { ErrorCode } from '../constants';
import type { ValidationIndex } from '../core/engine-internal';
import { WtProtocolError } from '../core/errors';
import { isPlainRecord } from '../core/field-guards';
import type { WtField } from '../core/model';
import { parseFieldPath, parseTemplatePath, type PathSegment } from '../core/path';
import type { Shape } from '../core/structured-shape';

export type ValidationScope =
  | { readonly kind: 'field'; readonly path: string }
  | { readonly kind: 'object'; readonly path: string }
  | { readonly kind: 'collection'; readonly path: string }
  | { readonly kind: 'row'; readonly path: string; readonly rowKey: string };

export interface ValidationQuery {
  readonly scopes?: readonly ValidationScope[];
}

export interface SelectedDeclaration {
  readonly path: string;
  readonly field?: WtField;
  /** A missing row has no concrete path to look up later. */
  readonly rowKey?: string;
}

function invalid(offset: number): never {
  throw new WtProtocolError(ErrorCode.InvalidCommand, 'Invalid validation scope.', {
    operation: 'getValidationStatus',
    reason: 'scope',
    offset,
  });
}

function own(target: object, key: string | number, offset: number): unknown {
  const property = Object.getOwnPropertyDescriptor(target, key);
  if (!property?.enumerable || !Object.hasOwn(property, 'value')) invalid(offset);
  return property.value;
}

function entries(list: unknown, read: (value: unknown, offset: number) => void): void {
  if (!Array.isArray(list) || Object.getPrototypeOf(list) !== Array.prototype) invalid(0);
  for (let i = 0; i < list.length; i++) read(own(list, i, i), i);
  if (Reflect.ownKeys(list).length !== list.length + 1) invalid(0);
}

export function exactPaths(list: readonly string[]): Set<string> {
  const paths = new Set<string>();
  entries(list, (value, offset) => {
    if (typeof value !== 'string') invalid(offset);
    paths.add(value);
  });
  return paths;
}

function lookup(root: Shape, parts: readonly PathSegment[]): Shape | undefined {
  let node: Shape | undefined = root;
  for (const part of parts) {
    if (part.kind === 'wildcard') return undefined;
    node = part.kind === 'field' ? node.children?.get(part.name) : node.rows?.get(part.index);
    if (!node) break;
  }
  return node;
}

/** Each concrete branch is expanded once, even for repeated and nested selectors. */
class Selection {
  readonly declarations: SelectedDeclaration[] = [];
  private readonly selected = new Set<string>();
  private readonly expanded = new Set<Shape>();
  private readonly missing = new Set<string>();

  constructor(
    private readonly index: ValidationIndex,
    private readonly cacheNames: boolean,
  ) {}

  private add(path: string, field: WtField): void {
    if (this.selected.has(path)) return;
    this.selected.add(path);
    this.declarations.push({ path, field });
  }

  private unavailable(kind: string, path: string, rowKey?: string): void {
    const id = JSON.stringify([kind, path, rowKey]);
    if (this.missing.has(id)) return;
    this.missing.add(id);
    this.declarations.push(rowKey === undefined ? { path } : { path, rowKey });
  }

  select(value: unknown, offset: number): void {
    if (!isPlainRecord(value)) invalid(offset);
    const kind = own(value, 'kind', offset);
    const path = own(value, 'path', offset);
    if (
      (kind !== 'field' && kind !== 'object' && kind !== 'collection' && kind !== 'row') ||
      typeof path !== 'string' ||
      Reflect.ownKeys(value).length !== (kind === 'row' ? 3 : 2)
    )
      invalid(offset);
    const parts = parseFieldPath(path);
    if (!parts) invalid(offset);
    const node = lookup(this.index.shape.root, parts);
    const collection = node?.field?.collection || node?.item;
    if (kind === 'row') {
      const key = own(value, 'rowKey', offset);
      if (typeof key !== 'string' || !key.trim() || (node && !collection)) invalid(offset);
      const slot = this.index.rows.getConcreteIndex(path, key);
      if (slot === undefined || !node) return this.unavailable(kind, path, key);
      const row = node.rows?.get(slot);
      if (row) this.walk(path + '[' + slot + ']', row);
      return;
    }
    if (!node) return this.unavailable(kind, path);
    if (kind === 'field') {
      if (!node.field) invalid(offset);
      this.add(path, node.field);
      return;
    }
    // A flat schema can declare both a scalar and its descendants. Select the
    // complete dotted prefix for an object, retaining the scalar's diagnostics.
    if (
      kind === 'collection'
        ? !collection
        : collection || (!node.children?.size && !node.field?.group)
    )
      invalid(offset);
    this.walk(path, node);
  }

  walk(prefix: string, root: Shape): void {
    const stack: [string, Shape][] = [[prefix, root]];
    while (stack.length) {
      const entry = stack.pop();
      if (!entry) break;
      const [path, node] = entry;
      if (this.expanded.has(node)) continue;
      this.expanded.add(node);
      if (node.field) this.add(path, node.field);
      if (node.rows?.size) {
        const ordered: [string, Shape][] = [];
        this.index.rows.order(path)?.forEach((_, index) => {
          const row = node.rows?.get(index);
          if (row) ordered.push([`${path}[${index}]`, row]);
        });
        // Flat indexed declarations can lack a collection owner. They still
        // belong to the containing prefix and to an all-declarations query.
        if (ordered.length < node.rows.size && this.index.shape.issue() !== undefined) {
          for (const [index, row] of node.rows)
            if (this.index.rows.getRowKey(path, index) === undefined)
              ordered.push([`${path}[${index}]`, row]);
        }
        for (const entry of ordered.reverse()) stack.push(entry);
      }
      if (!node.children?.size) continue;
      const names = node.names ?? [...node.children.keys()].sort();
      if (!node.names && this.cacheNames) node.names = names;
      for (let i = names.length - 1; i >= 0; i--) {
        const name = names[i];
        if (name === undefined) continue;
        const child = node.children.get(name);
        if (child) stack.push([path ? path + '.' + name : name, child]);
      }
    }
  }
}

export function selectDeclarations(
  index: ValidationIndex,
  query: ValidationQuery,
  cacheNames: boolean,
): SelectedDeclaration[] {
  if (!isPlainRecord(query)) invalid(0);
  const keys = Reflect.ownKeys(query);
  const selection = new Selection(index, cacheNames);
  if (keys.length === 0) selection.walk('', index.shape.root);
  else {
    if (keys.length !== 1 || keys[0] !== 'scopes') invalid(0);
    entries(own(query, 'scopes', 0), (value, offset) => selection.select(value, offset));
  }
  return selection.declarations;
}

export function subtree(index: ValidationIndex, path: string): SelectedDeclaration[] {
  const parts = parseTemplatePath(path);
  const node = parts && lookup(index.shape.root, parts);
  if (!node) return [];
  const selection = new Selection(index, false);
  selection.walk(path, node);
  return selection.declarations;
}
