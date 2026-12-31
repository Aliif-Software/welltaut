import { isTrustedJson, withTrustedJson } from './array-transport.mts';
import type { Command, FunctionCommand, ReadCommand, Session, SessionResult } from './calculate.mjs';
import type { Action, ChangeSet, TransactionIdentity } from './engine-options.mjs';
import { WtProtocolError } from './errors.mts';
import { immutable } from './immutable.mts';
import type { RowMove, MoveDelta } from './lifecycle.mjs';
import { RowListings, type RowIndex } from './rows.mts';

export type SyncResult<T> = T & (Extract<T, PromiseLike<unknown>> extends never ? unknown : never);

/** Expose only staged queries through a borrowed session. Never own the underlying handle. */
export function stageReader(owner: Session): Session {
  return {
    execute<C extends Command | FunctionCommand>(command: C): SessionResult<C> {
      const envelope = { stage: { read: command as ReadCommand } };
      return (
        isTrustedJson(command) ? withTrustedJson(envelope, () => owner.execute(envelope)) : owner.execute(envelope)
      ) as SessionResult<C>;
    },
    onRevision: (fn) => owner.onRevision(fn),
    dispose() {
      throw new WtProtocolError('WT_INVALID_COMMAND');
    },
  };
}

export function assertSynchronous(value: unknown, reason: string): void {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return;
  const then = (value as PromiseLike<unknown>).then;
  if (typeof then !== 'function') return;
  // A foreign thenable can run user code in both its getter and its then method.
  // The dispatcher and projection must have expired before either is inspected.
  try {
    then.call(
      value,
      () => {},
      () => {},
    );
  } catch {
    /* Reject every thenable below. */
  }
  throw new WtProtocolError('WT_INVALID_COMMAND', '', 'A synchronous callback is required.', { reason });
}

export interface Effect {
  commit(): void;
  discard?(): void;
}

export class Frame {
  rows: RowListings;
  schemaEdits = 0;
  rowIndex?: RowIndex;
  readonly identity: TransactionIdentity;
  constructor(identity: TransactionIdentity, parent?: RowListings, rowIndex?: RowIndex) {
    this.identity = identity;
    this.rowIndex = rowIndex;
    this.rows = new RowListings(parent);
  }
  readonly started = performance.now();
  readonly effects: Effect[] = [];
  readonly commands: Action[] = [];
  readonly moves: RowMove[] = [];
  moveDelta?: MoveDelta;
  active = true;
  imported = false;
  structured = false;
  readonly written: string[] = [];
  derived = 0;
  failed?: { error: unknown };
  merge(child: Frame) {
    for (const effect of child.effects) this.effects.push(effect);
    for (const command of child.commands) this.commands.push(command);
    for (const move of child.moves) this.moves.push(move);
    this.rows = child.rows;
    this.rowIndex = child.rowIndex;
    this.schemaEdits = child.schemaEdits;
    this.imported ||= child.imported;
    this.structured ||= child.structured;
    for (const path of child.written) this.written.push(path);
    this.derived = child.derived;
  }
  check() {
    if (!this.active) throw new WtProtocolError('WT_NO_ACTIVE_TRANSACTION');
    if (this.failed) throw this.failed.error;
  }
}

export function emptyChange(identity: TransactionIdentity): ChangeSet {
  return immutable({
    ...identity,
    changes: {},
    errors: {},
    deletedPaths: [],
    visibilityChanges: {},
  });
}
