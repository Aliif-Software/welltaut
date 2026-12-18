import type { AdapterEvent, AdapterSnapshot, FieldDraftChange } from '../adapter';
import { ErrorCode } from '../constants';
import type { WtValidation } from '../validation/wt-validation';
import { assertNotPreview, WtProtocolError } from './errors';
import type { ChangeSet } from './model';

type Listener = (event: AdapterEvent) => void;
type DeclarationPaths = ReadonlySet<string> | 'all';

class Channel {
  validation = 0;
  draft = 0;
  last?: AdapterSnapshot;
  disposed = false;
  readonly listeners = new Set<Registration>();
}

interface Registration {
  readonly channel: Channel;
  readonly listener: Listener;
  readonly detach: () => void;
}

interface Notice {
  readonly status: boolean;
  readonly draft: FieldDraftChange | undefined;
  readonly draftUpdated?: boolean;
  readonly paths: Iterable<string> | undefined;
  readonly notify: () => void;
}

interface Publication {
  readonly notices: Map<Channel, Notice>;
  readonly deferred: (() => void)[];
}

// Private, immutable selector hint shared by both module formats. Missing means
// refresh every selected field (compile, complete restore or an opaque source).
const fields = Symbol.for('welltaut.adapter.fields.v1');

function invalid(reason: 'listener' | 'owner' | 'disposed'): never {
  throw new WtProtocolError(ErrorCode.InvalidCommand, 'Invalid adapter subscription or source.', {
    reason,
  });
}

// Freezing a native Set leaves its mutator methods usable. Keep the underlying
// set private, including the third argument to forEach.
function readonlyPaths(paths: ReadonlySet<string>): ReadonlySet<string> {
  const view: ReadonlySet<string> = {
    get size() {
      return paths.size;
    },
    has: (path) => paths.has(path),
    keys: () => paths.keys(),
    values: () => paths.values(),
    entries: () => paths.entries(),
    [Symbol.iterator]: () => paths[Symbol.iterator](),
    forEach: (visit, context) => paths.forEach((path) => visit.call(context, path, path, view)),
  };
  return Object.freeze(view);
}

function freezeDraft(change: FieldDraftChange): FieldDraftChange {
  if (change.kind === 'edit') return Object.freeze(change);
  return Object.freeze({
    ...change,
    ...(change.paths ? { paths: readonlyPaths(new Set(change.paths)) } : {}),
    ...(change.removedPaths ? { removedPaths: Object.freeze([...change.removedPaths]) } : {}),
  });
}

function selectPaths(
  changeSet: ChangeSet | undefined,
  notice: Notice | undefined,
  declarations?: DeclarationPaths,
) {
  const draft = notice?.draft;
  if (
    declarations === 'all' ||
    (notice && !notice.paths) ||
    (draft?.kind === 'reset' && !draft.paths)
  )
    return;
  const paths = new Set(notice?.paths);
  if (declarations) for (const path of declarations) paths.add(path);
  if (changeSet) {
    for (const path of Object.keys(changeSet.changes)) paths.add(path);
    for (const path of Object.keys(changeSet.errors)) paths.add(path);
    for (const path of Object.keys(changeSet.visibilityChanges)) paths.add(path);
    for (const path of Object.keys(changeSet.visibilityErrorChanges ?? {})) paths.add(path);
    for (const path of changeSet.deletedPaths) paths.add(path);
  }
  if (draft?.kind === 'edit') paths.add(draft.path);
  else if (draft) {
    for (const path of draft.paths ?? []) paths.add(path);
    for (const path of draft.removedPaths ?? []) paths.add(path);
  }
  return Object.freeze([...paths]);
}

// A consumer can retain the stop function after teardown. Drop its reference
// to the engine and callback when either side disconnects.
function stopHandle() {
  const handle = { release: undefined as (() => void) | undefined, stop: () => handle.release?.() };
  return handle;
}

/** Owned by one engine. Only a live registration keeps a listener reachable. */
export class AdapterPublisher {
  private version = 0;
  private state = 0;
  private schema = 0;
  private readonly bare = new Channel();
  private readonly owners = new WeakMap<WtValidation, Channel>();
  private readonly listeners = new Set<Registration>();
  private preparing: Publication | undefined;
  private delivering = false;

  constructor(
    private readonly inPreview: () => boolean,
    private readonly publish: (run: () => void) => void,
    private readonly invoke: (run: () => void) => void,
  ) {}

  attach(owner: WtValidation): void {
    this.owners.set(owner, new Channel());
  }

  detach(owner: WtValidation): void {
    const channel = this.owners.get(owner);
    if (!channel) return;
    channel.disposed = true;
    for (const listener of channel.listeners) listener.detach();
  }

  destroy(): void {
    this.bare.disposed = true;
    for (const listener of this.listeners) listener.detach();
  }

  get guarded(): boolean {
    return this.delivering || this.preparing !== undefined;
  }

  assertWritable(owner?: WtValidation): void {
    if (this.delivering && !(owner && this.owners.get(owner)?.disposed)) {
      throw new WtProtocolError(
        ErrorCode.ReentrantTransaction,
        'Cannot mutate during adapter delivery.',
      );
    }
  }

  private channel(owner?: WtValidation): Channel {
    const channel = owner === undefined ? this.bare : this.owners.get(owner);
    if (!channel) invalid('owner');
    if (this.bare.disposed || channel.disposed) invalid('disposed');
    return channel;
  }

  snapshot(owner?: WtValidation): AdapterSnapshot {
    return this.read(this.channel(owner));
  }

  private read(channel: Channel): AdapterSnapshot {
    const { version, state, schema } = this;
    const { last, validation, draft } = channel;
    if (last && last.version === version && last.validation === validation && last.draft === draft)
      return last;
    return (channel.last = Object.freeze({ version, state, schema, validation, draft }));
  }

  subscribe(listener: Listener, owner?: WtValidation): () => void {
    assertNotPreview(this.inPreview());
    if (typeof listener !== 'function') invalid('listener');
    const channel = this.channel(owner);
    const handle = stopHandle();
    const registration: Registration = {
      channel,
      listener,
      detach: () => {
        this.listeners.delete(registration);
        channel.listeners.delete(registration);
        handle.release = undefined;
      },
    };
    this.listeners.add(registration);
    channel.listeners.add(registration);
    handle.release = () => {
      assertNotPreview(this.inPreview());
      registration.detach();
    };
    return handle.stop;
  }

  /** Prepare history and validation before installing clocks or calling observers. */
  commit(
    changeSet: ChangeSet | undefined,
    schema: boolean,
    compiled: boolean,
    prepare: () => void,
    getDeclarations?: () => DeclarationPaths | undefined,
  ): void {
    if (compiled) this.bare.disposed = false;
    const publication: Publication = { notices: new Map(), deferred: [] };
    this.preparing = publication;
    try {
      prepare();
    } finally {
      this.preparing = undefined;
    }
    const declarations = this.listeners.size ? getDeclarations?.() : undefined;
    // Without a concrete declaration list a schema change invalidates every field.
    this.flush(
      publication,
      changeSet,
      schema,
      compiled,
      declarations ?? (schema ? 'all' : undefined),
    );
  }

  afterPreparation(run: () => void): void {
    if (this.preparing) this.preparing.deferred.push(run);
    else run();
  }

  validation(owner: WtValidation, notice: Notice): void {
    const channel = this.owners.get(owner);
    if (!channel || channel.disposed) return;
    if (this.preparing) this.preparing.notices.set(channel, notice);
    else this.publish(() => this.flush({ notices: new Map([[channel, notice]]), deferred: [] }));
  }

  private flush(
    { notices, deferred }: Publication,
    changeSet?: ChangeSet,
    schema = false,
    compiled = false,
    declarations?: DeclarationPaths,
  ): void {
    if (this.bare.disposed) return;
    const all = compiled || schema || !!changeSet;
    if (all) this.version++;
    if (compiled || changeSet) this.state++;
    if (schema) this.schema++;
    for (const [channel, notice] of notices) {
      if (notice.status) channel.validation++;
      if (notice.draft || notice.draftUpdated) channel.draft++;
    }
    if (this.listeners.size && (all || notices.size)) {
      // Standalone edits visit only the selected owner. A multi-owner silent
      // commit keeps the global registration order, skipping unaffected pairs.
      const live =
        !all && notices.size === 1 ? notices.keys().next().value?.listeners : this.listeners;
      const events = new Map<Channel, AdapterEvent>();
      this.delivering = true;
      try {
        for (const registration of Array.from(live ?? [])) {
          const { channel, listener } = registration;
          const notice = notices.get(channel);
          if ((!all && !notice) || !this.listeners.has(registration)) continue;
          let event = events.get(channel);
          if (!event) {
            event = {
              snapshot: this.read(channel),
              compiled,
              ...(changeSet ? { changeSet } : {}),
              ...(notice?.draft ? { draftChange: freezeDraft(notice.draft) } : {}),
            };
            if (!compiled)
              Object.defineProperty(event, fields, {
                value: selectPaths(changeSet, notice, declarations),
              });
            Object.freeze(event);
            events.set(channel, event);
          }
          const current = event;
          this.invoke(() => listener(current));
        }
      } finally {
        this.delivering = false;
      }
    }
    for (const [channel, notice] of notices) {
      if (!channel.disposed) notice.notify();
    }
    for (const notify of deferred) {
      if (!this.bare.disposed) notify();
    }
  }
}
