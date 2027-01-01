import { withTrustedJson } from './array-transport.mts';
import { captureAction, encodeAction, isWrite } from './commands.mts';
import { plainRecord } from './delivery.mts';
import type { EngineEvents } from './engine-events.mjs';
import type { Action, ChangeSet, Limits, TransactionIdentity, ValueNode } from './engine-options.mjs';
import { fieldNode, previewView } from './engine-view.mts';
import type { Engine } from './engine.mjs';
import { WtProtocolError } from './errors.mts';
import type { PreviewView } from './plugins.mjs';
import type { Mutation, RestoreRequest, Session, Snapshot, StructuredImport, Updates } from './protocol.mjs';
import { accepted, request } from './request.mts';
import { RowIndex, type RowListings } from './rows.mts';
import { executeWrite, type CapturedWrite, type ScalarPublication } from './scalar.mts';
import { usesCalendar } from './schema-input.mts';
import { snapshotData } from './snapshot.mts';
import { Frame, assertSynchronous, emptyChange, stageReader, type SyncResult } from './stage.mts';

function writeRequest<C extends CapturedWrite>(session: Session, command: C) {
  return accepted(command, executeWrite(session, command));
}

export interface CommitOptions extends ScalarPublication {
  silent?: boolean;
  boardStaged?: boolean;
  frame?: Frame;
  imported?: boolean;
  actions?: readonly Action[];
}

interface TransactionContext {
  events: EngineEvents;
  limits: Limits;
  rows: RowListings;
  stageBoard?: (fields: Updates) => () => void;
  watchCalendar: () => void;
  resolvePatch: (action: Extract<Action, { type: 'PATCH_METADATA' }>) => void;
  callbacks: () => boolean;
  publish: (identity: TransactionIdentity, result: Updates, options?: CommitOptions) => ChangeSet;
}

/** Coordinate callback lifetimes, savepoints, plugin derivation and preview isolation. */
export class Transactions {
  readonly #owner: Engine;
  readonly #events: EngineEvents;
  readonly #limits: Limits;
  readonly #rows: RowListings;
  readonly #resolvePatch: TransactionContext['resolvePatch'];
  readonly #callbacks: TransactionContext['callbacks'];
  readonly #stageBoard: TransactionContext['stageBoard'];
  #publishingBoard = false;
  readonly #watchCalendar: () => void;
  readonly #publish: TransactionContext['publish'];
  positionBindings = false;
  #staged: Session;
  #frame?: Frame;
  #projecting = false;
  #projectingValidation = false;
  #deriving = false;
  #dispatchDepth = 0;

  constructor(owner: Engine, context: TransactionContext) {
    this.#owner = owner;
    this.#events = context.events;
    this.#limits = context.limits;
    this.#rows = context.rows;
    this.#stageBoard = context.stageBoard;
    this.#watchCalendar = context.watchCalendar;
    this.#callbacks = context.callbacks;
    this.#resolvePatch = context.resolvePatch;
    this.#publish = context.publish;
    this.#staged = stageReader(owner.session);
  }

  get frame() {
    return this.#frame;
  }

  reopen() {
    this.#staged = stageReader(this.#owner.session);
  }
  get readSession() {
    return this.#frame ? this.#staged : this.#owner.session;
  }
  inPreview() {
    return this.#projecting;
  }
  isProjectingValidation() {
    return this.#projectingValidation;
  }
  beginValidationProjection() {
    if (!this.#projecting || !this.#frame || this.#projectingValidation)
      throw new WtProtocolError('WT_TRANSACTION_ALREADY_ACTIVE');
    this.#projectingValidation = true;
    const paths = new Set<string>();
    for (const command of this.#frame.commands) {
      if (['REMOVE_ITEM', 'APPEND_ITEM', 'MOVE_ITEM'].includes(command.type)) continue;
      paths.add(command.path);
      if (command.type === 'RESET' && command.payload?.scope === 'SUBTREE') {
        for (const path of Object.keys(this.#owner.getSchema()))
          if (path.startsWith(command.path + '.') || path.startsWith(command.path + '[')) paths.add(path);
      }
    }
    return paths;
  }
  assertWritable() {
    if (this.#publishingBoard) throw new WtProtocolError('REENTRANT_TRANSACTION');
    if (this.#projecting)
      throw new WtProtocolError('WT_INVALID_COMMAND', '', 'A preview is read-only.', { reason: 'previewMutation' });
  }
  stageEffect(commit: () => void, discard?: () => void) {
    this.assertWritable();
    if (this.#frame) this.#frame.effects.push({ commit, discard });
    else commit();
  }
  importDocument(input: StructuredImport, writtenPaths: string[]): ChangeSet {
    this.assertWritable();
    if (this.#events.emitting) throw new WtProtocolError('REENTRANT_TRANSACTION');
    if (!this.#frame && !this.#stageBoard && !this.#events.plugins.derives && !this.#events.trace)
      return this.#publish(this.#events.start(), {
        ...request(this.#owner.session, { structuredImport: input }),
        writtenPaths,
      });
    return this.batch(() => {
      const frame = this.#frame!;
      frame.structured = true;
      if (!this.#events.plugins.derives) {
        request(this.#owner.session, { stage: { structuredImport: input } });
        for (const path of writtenPaths) frame.written.push(path);
        frame.rows.clear();
        return;
      }
      request(this.#owner.session, { stage: { structuredBegin: input } });
      for (;;) {
        const { action } = request(this.#owner.session, { stage: { structuredNext: null } });
        if (!action) break;
        this.#apply(frame, { ...action, origin: 'SYSTEM' }, true);
      }
    });
  }

  importState(
    state: Snapshot,
    options: { applyDefaults?: boolean; allowSchemaVersionMismatch?: boolean } = {},
  ): ChangeSet {
    this.assertWritable();
    if (this.#events.emitting) throw new WtProtocolError('REENTRANT_TRANSACTION');
    this.#owner.assertCompiled();
    state = snapshotData(state);
    if (this.#frame || this.#events.plugins.derives || this.#stageBoard || this.#events.trace) {
      return this.batch((send) => {
        if (this.#events.plugins.derives) {
          const { removals } = request(this.#owner.session, { stage: { planImport: { state, options } } });
          for (const [path, indices] of Object.entries(removals)) {
            for (const index of indices) send({ type: 'REMOVE_ITEM', path, index, origin: 'SYSTEM' });
          }
        }
        const previous = this.#events.plugins.derives ? request(this.readSession, { read: null }) : undefined;
        request(this.#owner.session, { stage: { import: { state, options } } });
        this.#frame!.imported = true;
        this.#frame!.rows.clear();
        this.#frame!.rowIndex?.clear();
        if (!this.#events.plugins.derives) return;
        const schema = this.#owner.getSchema();
        const input = (path: string) => {
          const field = Object.hasOwn(schema, path) ? schema[path] : undefined;
          return field && !field.rule && !field.group && !field.collection;
        };
        for (const [path, payload] of Object.entries(state.values)) {
          if (input(path)) send({ type: 'SET_VALUE', path, payload, origin: 'SYSTEM' });
        }
        const defaults = options.applyDefaults ?? state.version === 1;
        for (const [path, field] of Object.entries(schema)) {
          if (!input(path) || Object.hasOwn(state.values, path)) continue;
          if (defaults && field.value !== undefined)
            send({ type: 'SET_VALUE', path, payload: field.value, origin: 'SYSTEM' });
          else if (previous && (Object.hasOwn(previous.values, path) || Object.hasOwn(previous.errors, path)))
            send({ type: 'DELETE', path, origin: 'SYSTEM' });
        }
      });
    }
    return this.#publish(this.#events.start(), request(this.#owner.session, { import: { state, options } }), {
      imported: true,
    });
  }
  #applyOne(frame: Frame, action: Action, alreadyApplied: boolean) {
    const isolated = captureAction(action);
    this.#trackDate(isolated);
    if (isolated.type === 'MOVE_ITEM' && this.#events.lifecycle.recordMoves) {
      const { path, rowKey, toPosition } = isolated;
      const { position: from } = request(this.readSession, { row: { path, rowKey } });
      if (from !== undefined && from !== toPosition)
        frame.moves.push({ collectionPath: path, rowKey, from, to: toPosition });
    }
    if (!alreadyApplied) {
      const mutation = encodeAction(isolated);
      const envelope = { stage: { apply: mutation } };
      if (
        'type' in mutation &&
        (mutation.type === 'REMOVE_ITEM' || (mutation.type === 'APPEND_ITEM' && !('payload' in mutation)))
      ) {
        withTrustedJson(envelope, () => writeRequest(this.#owner.session, envelope));
      } else {
        writeRequest(this.#owner.session, envelope);
      }
    }
    frame.rows.stage(isolated);
    if (['REMOVE_ITEM', 'APPEND_ITEM', 'PATCH_METADATA'].includes(isolated.type)) {
      frame.rowIndex?.clear();
      frame.schemaEdits++;
    }
    frame.commands.push(isolated);
    return isolated;
  }

  #derive(frame: Frame, command: Action, depth: number): Action[] {
    const priorDepth = this.#dispatchDepth;
    this.#dispatchDepth = depth;
    const next: Action[] = [];
    const prior = this.#deriving;
    this.#deriving = true;
    try {
      this.#events.plugins.derive(command, (derived) => {
        if (++frame.derived > this.#limits.maxDerivedCommands)
          throw new WtProtocolError('WT_MAX_DERIVED_COMMANDS_EXCEEDED');
        next.push(derived);
      });
    } finally {
      this.#dispatchDepth = priorDepth;
      this.#deriving = prior;
    }
    return next;
  }

  #apply(frame: Frame, command: Action, alreadyApplied = false) {
    if (frame !== this.#frame) throw new WtProtocolError('WT_NO_ACTIVE_TRANSACTION');
    frame.check();
    try {
      let current = this.#applyOne(frame, command, alreadyApplied);
      if (!this.#events.plugins.derives) return;
      // Keep public commands in the host for metadata removal and pre-move
      // history. Visit each subtree before its siblings, as stage.derive does.
      const pending: { action: Action; depth: number }[] = [];
      let depth = this.#dispatchDepth;
      for (;;) {
        const next = this.#derive(frame, current, depth);
        if (next.length && depth >= this.#limits.maxDerivationPasses)
          throw new WtProtocolError('MAX_DERIVATION_PASSES_EXCEEDED');
        for (let i = next.length - 1; i >= 0; i--) pending.push({ action: next[i], depth: depth + 1 });
        const child = pending.pop();
        if (!child) return;
        frame.check();
        depth = child.depth;
        current = this.#applyOne(frame, child.action, false);
      }
    } catch (error) {
      frame.failed ??= { error };
      throw error;
    }
  }

  #trackDate(command: Action) {
    if (command.type === 'PATCH_METADATA') this.#resolvePatch(command);
    if (command.type === 'PATCH_METADATA' && usesCalendar({ [command.path]: command.payload })) this.#watchCalendar();
  }

  dispatch(command: Action, prestarted?: TransactionIdentity): ChangeSet {
    this.assertWritable();
    this.#owner.assertCompiled();
    if (this.#events.emitting) {
      const identity = this.#events.start();
      this.#events.enqueue(command);
      return emptyChange(identity);
    }
    // Blood validates and reserves one append atomically. Without a plugin
    // that can derive more edits, a nested copy of the whole form is redundant.
    const frame = this.#frame;
    if (
      frame &&
      !this.#deriving &&
      !this.#events.plugins.derives &&
      plainRecord(command) &&
      'type' in command &&
      command.type === 'APPEND_ITEM'
    ) {
      frame.check();
      try {
        this.#apply(frame, command);
        return emptyChange(frame.identity);
      } catch (error) {
        frame.failed = undefined;
        this.#events.rollback();
        throw error;
      }
    }
    // Other imperative dispatches have their own savepoint so a caught
    // rejection does not poison the outer callback's dispatcher.
    if (this.#deriving && frame) return this.#nestedCommands(frame, [command]);
    if (frame) return this.batch((send) => send(command));
    const moving = this.#events.lifecycle.recordMoves && plainRecord(command) && command.type === 'MOVE_ITEM';
    if (
      this.#stageBoard ||
      this.#callbacks() ||
      this.#events.plugins.derives ||
      this.#events.trace ||
      (moving && this.positionBindings)
    )
      return this.batch((send) => send(command));

    // A single captured action is also its wire command unless a metadata
    // patch removes properties. Keep the original for update listeners.
    const identity = prestarted ?? this.#events.start();
    const action = captureAction(command);
    const actions = [action];
    const mutation = encodeAction(action);
    this.#trackDate(action);
    return this.#commit(identity, actions, mutation === action ? actions : [mutation], moving);
  }
  #nestedCommands(frame: Frame, commands: readonly Action[]): ChangeSet {
    if (commands.length > this.#limits.maxDerivedCommands - frame.derived)
      throw new WtProtocolError('WT_MAX_DERIVED_COMMANDS_EXCEEDED');
    if (this.#dispatchDepth >= this.#limits.maxDerivationPasses)
      throw new WtProtocolError('MAX_DERIVATION_PASSES_EXCEEDED');
    frame.derived += commands.length;
    this.#dispatchDepth++;
    this.#deriving = false;
    try {
      return this.batch((send) => {
        for (const command of commands) send(command);
      });
    } finally {
      this.#dispatchDepth--;
      this.#deriving = true;
    }
  }
  execute(commands: readonly Action[]): ChangeSet {
    this.assertWritable();
    if (!Array.isArray(commands)) throw new WtProtocolError('WT_INVALID_COMMAND');
    this.#owner.assertCompiled();
    if (this.#events.emitting) throw new WtProtocolError('REENTRANT_TRANSACTION');
    if (this.#deriving && this.#frame) return this.#nestedCommands(this.#frame, commands);
    const captureMoves =
      this.#events.lifecycle.recordMoves && commands.some((cmd) => plainRecord(cmd) && cmd.type === 'MOVE_ITEM');
    const singleMove = captureMoves && commands.length === 1 && !this.positionBindings;
    if (
      this.#frame ||
      this.#stageBoard ||
      this.#callbacks() ||
      this.#events.plugins.derives ||
      this.#events.trace ||
      (captureMoves && !singleMove)
    )
      return this.batch((send) => {
        for (const command of commands) send(command);
      });
    const identity = this.#events.start();
    const actions = commands.map(captureAction);
    const batch = actions.map(encodeAction);
    for (const command of actions) this.#trackDate(command);
    return this.#commit(identity, actions, batch, singleMove);
  }

  #commit(identity: TransactionIdentity, actions: Action[], batch: Mutation[], singleMove: boolean) {
    const move = batch[0];
    let history: Frame | undefined;
    if (singleMove && 'type' in move && move.type === 'MOVE_ITEM') {
      const { path, rowKey, toPosition: to } = move;
      const { position: from } = request(this.#owner.session, { row: { path, rowKey } });
      if (from !== undefined && from !== to) {
        history = new Frame(identity);
        history.moveDelta = { moves: [{ collectionPath: path, rowKey, from, to }], before: new Map() };
      }
    }
    const options: CommitOptions = { frame: history, actions };
    const command = { batch };
    const result = accepted(command, executeWrite(this.#owner.session, command, options));
    return this.#publish(identity, result, options);
  }

  preview(commands: readonly Action[]): ChangeSet {
    if (!Array.isArray(commands)) throw new WtProtocolError('WT_INVALID_COMMAND');
    this.#assertCanPreview();
    if (this.#events.plugins.derives) return this.withPreview(commands, (_, change) => change);
    const identity = this.#events.start(true);
    const actions = commands.map(captureAction);
    for (const action of actions) this.#trackDate(action);
    return this.#events.change(identity, writeRequest(this.#owner.session, { preview: actions.map(encodeAction) }));
  }
  #assertCanPreview() {
    this.#owner.assertCompiled();
    if (this.#projecting || this.#frame) throw new WtProtocolError('WT_TRANSACTION_ALREADY_ACTIVE');
    if (this.#events.emitting) throw new WtProtocolError('REENTRANT_TRANSACTION');
  }

  #preparePreview(frame: Frame, commands: readonly Action[]): Updates {
    if (!Array.isArray(commands)) throw new WtProtocolError('WT_INVALID_COMMAND');
    if (!this.#events.plugins.derives && !this.#events.trace && commands.every(isWrite)) {
      const project = commands.map((command) => {
        const copy = captureAction(command);
        frame.commands.push(copy);
        return copy;
      });
      const result = request(this.#owner.session, { stage: { project } });
      this.#frame = frame;
      return result;
    }
    this.#begin(frame);
    for (const command of commands) this.#apply(frame, command);
    return request(this.#owner.session, { stage: { seal: null } });
  }

  withPreview<T>(commands: readonly Action[], project: (view: PreviewView, change: ChangeSet) => SyncResult<T>): T {
    this.#assertCanPreview();
    const frame = this.#createFrame(true);
    let active = true;
    try {
      this.#projecting = true;
      const changes = this.#events.change(frame.identity, this.#preparePreview(frame, commands));
      const view = previewView(
        this.#owner,
        () => {
          if (!active) throw new WtProtocolError('WT_NO_ACTIVE_TRANSACTION');
        },
        this.#staged,
      );
      const value = project(view, changes);
      active = false;
      assertSynchronous(value, 'asyncProjection');
      return value;
    } finally {
      active = false;
      this.#projectingValidation = false;
      this.#projecting = false;
      this.#discard(frame);
    }
  }

  // Before a move is published, retain only the old values of affected
  // inputs. Rules are evaluated against the restored positions on replay.
  #recordMoves(frame: Frame, delta: Updates) {
    if (
      !frame.moves.length ||
      !delta.orderChangedPaths?.length ||
      delta.metadataChangedPaths?.length ||
      delta.presenceChangedPaths?.length ||
      delta.removedFields?.length ||
      frame.commands.some(
        (cmd) => cmd.type === 'REMOVE_ITEM' || cmd.type === 'APPEND_ITEM' || cmd.type === 'PATCH_METADATA',
      )
    )
      return;
    const paths = [...Object.keys(delta.values), ...(delta.deletedPaths ?? [])];
    const before = new Map<string, ValueNode | undefined>();
    if (paths.length) {
      const schema = request(this.#owner.session, { schema: paths }).schema;
      const fields = request(this.#owner.session, { read: paths });
      for (const path of paths) {
        if (schema[path]?.rule) continue;
        const original = fieldNode(fields, path);
        // DELETE is observable, but replaying it on an already absent field
        // would clear an unrelated draft written after the move.
        if (original !== undefined || Object.hasOwn(delta.values, path)) before.set(path, original);
      }
    }
    frame.moveDelta = { moves: frame.moves, before };
  }

  restoreHistory(operation: { restore: RestoreRequest } | { batch: Mutation[] }, silent = false) {
    const session = this.#owner.session;
    const identity = this.#events.start();
    const imported = 'restore' in operation;
    if (!this.#stageBoard) return this.#publish(identity, request(session, operation), { imported, silent });
    if (this.#frame) throw new WtProtocolError('WT_TRANSACTION_ALREADY_ACTIVE');
    request(session, { stage: { begin: null } });
    let result: Updates;
    try {
      if ('restore' in operation) request(session, { stage: operation });
      else for (const apply of operation.batch) request(session, { stage: { apply } });
      result = this.#finish(this.#createFrame());
    } catch (error) {
      request(session, { stage: { discard: null } });
      throw error;
    }
    return this.#publish(identity, result, { imported, silent, boardStaged: true });
  }

  #finish(frame: Frame): Updates {
    const session = this.#owner.session;
    if (!this.#stageBoard && !frame.moves.length) return writeRequest(session, { stage: { finish: null } });
    // Move history needs the old revision while the candidate is available.
    const prepared = request(session, { stage: { seal: null } });
    this.#recordMoves(frame, prepared);
    let undo: (() => void) | undefined;
    this.#publishingBoard = true;
    try {
      undo = this.#stageBoard?.(prepared);
      request(session, { stage: { publish: null } });
    } catch (error) {
      try {
        undo?.();
      } catch (rollback) {
        throw new AggregateError([error, rollback], 'Commit and blackboard rollback failed');
      }
      throw error;
    } finally {
      this.#publishingBoard = false;
    }
    return prepared;
  }

  #createFrame(preview = false) {
    const identity = this.#frame?.identity ?? this.#events.start(preview);
    return new Frame(identity, this.#frame?.rows ?? this.#rows, new RowIndex(() => this.#staged));
  }
  #begin(frame = this.#createFrame()) {
    frame.derived = this.#frame?.derived ?? 0;
    frame.schemaEdits = this.#frame?.schemaEdits ?? 0;
    writeRequest(this.#owner.session, { stage: { begin: !!this.#events.trace } });
    this.#frame = frame;
    return frame;
  }
  #discard(frame: Frame, parent?: Frame) {
    frame.active = false;
    if (this.#frame !== frame) return;
    this.#frame = parent;
    if (parent) parent.derived = frame.derived;
    request(this.#owner.session, { stage: { discard: null } });
    for (const effect of frame.effects) if (effect.discard) this.#events.deliver(effect.discard);
  }
  batch<T>(callback: (send: (action: Action) => void) => SyncResult<T>): ChangeSet {
    this.assertWritable();
    if (this.#events.emitting || (this.#deriving && !this.#frame?.structured))
      throw new WtProtocolError('REENTRANT_TRANSACTION');
    this.#owner.assertCompiled();
    const outer = this.#frame;
    const frame = this.#begin();
    let committed: Updates;
    try {
      const value = callback((command) => this.#apply(frame, command));
      frame.active = false;
      if (this.#frame !== frame) return emptyChange(this.#events.start());
      if (frame.failed) throw frame.failed.error;
      assertSynchronous(value, 'asyncBatch');
      if (outer) {
        request(this.#owner.session, { stage: { commit: null } });
        this.#frame = outer;
        outer.merge(frame);
        return emptyChange(frame.identity);
      }
      committed = this.#finish(frame);
      this.#frame = undefined;
      if (frame.written.length) committed = { ...committed, writtenPaths: frame.written };
    } catch (error) {
      const rollback = () => {
        this.#discard(frame, outer);
        this.#events.rollback();
      };
      if (outer) rollback();
      else this.#events.emit(() => this.#events.lifecycle.prepare(undefined, false, false, rollback));
      throw frame.failed?.error ?? error;
    }
    return this.#publish(frame.identity, committed, {
      frame,
      imported: frame.imported,
    });
  }

  close() {
    const frame = this.#frame;
    this.#frame = undefined;
    if (frame) {
      frame.active = false;
      for (const effect of frame.effects) if (effect.discard) this.#events.deliver(effect.discard);
    }
  }
}
