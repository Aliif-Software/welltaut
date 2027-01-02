import type { Engine } from './engine.mjs';
import { internalHost, type Notice } from './lifecycle.mts';
import type { FieldDraftChange } from './validation.mjs';

interface Pending extends Notice {
  results: boolean;
  edits: Set<string>;
  paths?: Set<string>;
}

// Several staged edits and an engine update can belong to one publication.
// Install a single mutable notice while the adapter publisher prepares the
// commit. It advances all owner clocks before delivering any callbacks.
export class ValidationDelivery {
  #pending?: Pending;
  readonly #send: (notice: Pending) => void;
  readonly #engine: Engine;
  readonly #owner: object;
  readonly #detach: () => void;

  constructor(engine: Engine, owner: object, send: (notice: Pending) => void) {
    this.#engine = engine;
    this.#owner = owner;
    this.#send = send;
    engine[internalHost].adapters?.attach(owner);
    this.#detach = engine[internalHost].attachLifecycleObserver({
      onAfterCommitEffects: () => this.finishReset(),
    });
  }

  publish(status: boolean, results: boolean, paths?: Iterable<string>, draft?: FieldDraftChange, defer = false) {
    if (!status && !results && !draft) return;
    const pending = this.#pending;
    if (pending) {
      pending.status ||= status;
      pending.results ||= results;
      if (draft?.kind === 'reset') pending.draft = draft;
      if (draft?.kind === 'edit' && draft.path !== undefined) {
        pending.edits.add(draft.path);
        pending.draftUpdated = true;
        if (pending.draft?.kind !== 'reset') pending.draft = pending.edits.size === 1 ? draft : undefined;
      }
      if (!paths) pending.paths = undefined;
      else if (pending.paths) for (const path of paths) pending.paths.add(path);
      return;
    }
    const notice: Pending = {
      edits: new Set(draft?.kind === 'edit' && draft.path !== undefined ? [draft.path] : []),
      status,
      results,
      paths: paths ? new Set(paths) : undefined,
      draft,
      notify: () => {
        if (this.#pending === notice) this.#pending = undefined;
        this.#send(notice);
      },
    };
    this.#pending = notice;
    const publisher = this.#engine[internalHost].adapters;
    if (publisher) publisher.validation(this.#owner, notice);
    else if (!defer) notice.notify();
  }

  finishReset() {
    if (!this.#engine[internalHost].adapters) this.#pending?.notify();
  }

  resetting(path: string) {
    const draft = this.#pending?.draft;
    return draft?.kind === 'reset' && (!draft.paths || draft.paths.has(path));
  }

  destroy() {
    this.#detach();
    this.#pending = undefined;
    this.#engine[internalHost].adapters?.detach(this.#owner);
  }
}
