import { ErrorCode } from '../constants';
import { WtProtocolError } from './errors';
import type { CollectionRowEntry, WtSchema } from './model';

export function assertCollection(schema: WtSchema, path: string, operation: string): void {
  if (typeof path !== 'string' || !Object.hasOwn(schema, path) || !schema[path]?.collection) {
    throw new WtProtocolError(ErrorCode.InvalidCommand, 'Expected a concrete collection.', {
      operation,
      path,
      reason: 'collection',
    });
  }
}

// A key and its predecessor describe one link in the permutation. Recording only
// links that an edit can change makes an inverse move cheap to recognize.
export type RowLink = { readonly index: number; readonly previous: string | undefined };
export type RowBaseline = Map<string, RowLink | undefined>;

class RowNode {
  left: RowNode | undefined;
  right: RowNode | undefined;
  parent: RowNode | undefined;
  previous: string | undefined;
  size = 1;
  height = 1;
  readers = 0;
  observed = false;
  constructor(
    readonly key: string,
    readonly index: number,
  ) {}
}

const size = (node: RowNode | undefined) => node?.size ?? 0;
const height = (node: RowNode | undefined) => node?.height ?? 0;

function refresh(node: RowNode): RowNode {
  node.size = 1 + size(node.left) + size(node.right);
  node.height = 1 + Math.max(height(node.left), height(node.right));
  node.readers = Number(node.observed) + (node.left?.readers ?? 0) + (node.right?.readers ?? 0);
  if (node.left) node.left.parent = node;
  if (node.right) node.right.parent = node;
  return node;
}

function rotateLeft(root: RowNode, right: RowNode): RowNode {
  root.right = right.left;
  right.left = refresh(root);
  return refresh(right);
}

function rotateRight(root: RowNode, left: RowNode): RowNode {
  root.left = left.right;
  left.right = refresh(root);
  return refresh(left);
}

function balance(root: RowNode): RowNode {
  const { left, right } = root;
  const difference = height(left) - height(right);
  if (difference > 1 && left) {
    const next =
      left.right && height(left.right) > height(left.left) ? rotateLeft(left, left.right) : left;
    return rotateRight(root, next);
  }
  if (difference < -1 && right) {
    const next =
      right.left && height(right.left) > height(right.right)
        ? rotateRight(right, right.left)
        : right;
    return rotateLeft(root, next);
  }
  return refresh(root);
}

// Split the insertion path at the requested rank. Only ancestors on that
// path need balancing. No keys, slots or descendants are copied.
function insert(root: RowNode | undefined, node: RowNode, rank: number): RowNode {
  if (!root) return node;
  const left = size(root.left);
  if (rank <= left) root.left = insert(root.left, node, rank);
  else root.right = insert(root.right, node, rank - left - 1);
  return balance(root);
}

function remove(root: RowNode, rank: number): RowNode | undefined {
  const left = size(root.left);
  if (rank < left && root.left) root.left = remove(root.left, rank);
  else if (rank > left && root.right) root.right = remove(root.right, rank - left - 1);
  else {
    if (!root.left) return root.right;
    if (!root.right) return root.left;
    // Join the two sides around the first node of the right subtree.
    let pivot = root.right;
    while (pivot.left) pivot = pivot.left;
    pivot.right = remove(root.right, 0);
    pivot.left = root.left;
    return balance(pivot);
  }
  return balance(root);
}

function rankOf(node: RowNode): number {
  let rank = size(node.left);
  while (node.parent) {
    if (node.parent.right === node) rank += size(node.parent.left) + 1;
    node = node.parent;
  }
  return rank;
}

function remember(baseline: RowBaseline | undefined, node: RowNode | undefined): void {
  if (node && baseline && !baseline.has(node.key)) {
    baseline.set(node.key, { index: node.index, previous: node.previous });
  }
}

/** Implicit AVL tree. Subtree sizes give ranks, reader counts prune shifted ranges. */
export class RowOrder {
  private root: RowNode | undefined;
  private tail: string | undefined;
  private readonly nodes = new Map<string, RowNode>();

  constructor(rows?: ReadonlyMap<string, number>) {
    if (!rows?.size) return;
    const ordered = Array.from(rows, ([key, index]) => {
      const node = new RowNode(key, index);
      this.nodes.set(key, node);
      node.previous = this.tail;
      this.tail = key;
      return node;
    });
    const build = (start: number, end: number): RowNode | undefined => {
      if (start >= end) return undefined;
      const middle = Math.floor((start + end) / 2);
      const node = ordered[middle];
      if (!node) return undefined;
      node.left = build(start, middle);
      node.right = build(middle + 1, end);
      return refresh(node);
    };
    this.root = build(0, ordered.length);
  }

  private at(rank: number): RowNode | undefined {
    let node = this.root;
    while (node) {
      const left = size(node.left);
      if (rank === left) return node;
      if (rank < left) node = node.left;
      else {
        rank -= left + 1;
        node = node.right;
      }
    }
    return undefined;
  }

  rank(key: string): number | undefined {
    const node = this.nodes.get(key);
    return node && rankOf(node);
  }

  previous(key: string): string | undefined {
    return this.nodes.get(key)?.previous;
  }

  observe(key: string, observed: boolean): void {
    let node = this.nodes.get(key);
    if (!node || node.observed === observed) return;
    node.observed = observed;
    while (node) {
      refresh(node);
      node = node.parent;
    }
  }

  rebind(observe: (index: number, rank: number) => boolean): void {
    let rank = 0;
    const walk = (node: RowNode) => {
      if (node.left) walk(node.left);
      node.observed = observe(node.index, rank++);
      if (node.right) walk(node.right);
      refresh(node);
    };
    if (this.root) walk(this.root);
  }

  visitReaders(start: number, end: number, visit: (index: number, rank: number) => void): void {
    if (!this.root?.readers || start > end) return;
    const walk = (node: RowNode, offset: number) => {
      const rank = offset + size(node.left);
      if (rank > start && node.left?.readers) walk(node.left, offset);
      if (node.observed && rank >= start && rank <= end) visit(node.index, rank);
      if (rank < end && node.right?.readers) walk(node.right, rank + 1);
    };
    walk(this.root, 0);
  }

  add(key: string, index: number, rank = this.nodes.size): void {
    const node = new RowNode(key, index);
    this.nodes.set(key, node);
    this.insertAt(node, rank);
  }

  private insertAt(node: RowNode, rank: number, baseline?: RowBaseline): void {
    const next = rank < size(this.root) ? this.at(rank) : undefined;
    remember(baseline, next);
    node.previous = next ? next.previous : this.tail;
    if (next) next.previous = node.key;
    else this.tail = node.key;
    this.root = insert(this.root, node, rank);
    this.root.parent = undefined;
  }

  private detach(node: RowNode, rank: number, baseline?: RowBaseline): void {
    if (!this.root) return;
    const next = node.key === this.tail ? undefined : this.at(rank + 1);
    remember(baseline, node);
    remember(baseline, next);
    if (next) next.previous = node.previous;
    else this.tail = node.previous;
    this.root = remove(this.root, rank);
    if (this.root) this.root.parent = undefined;
    node.parent = node.left = node.right = undefined;
    refresh(node);
  }

  delete(key: string, baseline?: RowBaseline): number | undefined {
    const node = this.nodes.get(key);
    if (!node) return;
    const rank = rankOf(node);
    this.detach(node, rank, baseline);
    this.nodes.delete(key);
    return rank;
  }

  move(key: string, to: number, baseline?: RowBaseline): number | undefined {
    const node = this.nodes.get(key);
    if (!node) return;
    const from = rankOf(node);
    if (from !== to) {
      this.detach(node, from, baseline);
      this.insertAt(node, to, baseline);
    }
    return from;
  }

  forEach(visit: (key: string, index: number) => void): void {
    const walk = (node: RowNode) => {
      if (node.left) walk(node.left);
      visit(node.key, node.index);
      if (node.right) walk(node.right);
    };
    if (this.root) walk(this.root);
  }

  rows(): readonly CollectionRowEntry[] {
    const rows: CollectionRowEntry[] = [];
    this.forEach((key, index) => rows.push(Object.freeze({ key, index })));
    return Object.freeze(rows);
  }
}
