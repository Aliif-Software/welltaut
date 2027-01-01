import type { Explanation, Row, Schema } from './calculate.mjs';
import type { Action, ChangeSet, ValueNode } from './engine-options.mjs';
import { WtProtocolError } from './errors.mts';
import { cloneData } from './immutable.mts';

export interface ReadonlyEngineView {
  readonly isCompiled: boolean;
  getValue(path: string): ValueNode | undefined;
  isFieldVisible(path: string): boolean;
  explain(path: string): Explanation;
}
export interface PreviewView extends ReadonlyEngineView {
  getCollectionRows(path: string): readonly Row[];
  getPresentationRows(path: string): readonly Row[];
}
export interface Plugin {
  readonly name: string;
  init(view: ReadonlyEngineView): void;
  onCompile?(schema: Schema, view: ReadonlyEngineView): void;
  deriveCommands?(command: Action, view: ReadonlyEngineView): readonly Action[];
  afterTransaction?(change: ChangeSet, view: ReadonlyEngineView): void;
  onDestroy(): void;
}

export type PluginInput = Plugin | (() => Plugin);

export class Plugins {
  readonly #initializing = new Set<Plugin>();
  readonly #entries = new Set<Plugin>();
  readonly #view: ReadonlyEngineView;
  readonly #deliver: (fn: () => void, label?: string) => void;

  constructor(view: ReadonlyEngineView, deliver: (fn: () => void, label?: string) => void) {
    this.#view = view;
    this.#deliver = deliver;
  }
  register(plugin: Plugin): boolean {
    if (this.#entries.has(plugin) || this.#initializing.has(plugin)) return false;
    this.#initializing.add(plugin);
    try {
      plugin.init(this.#view);
      if (!this.#initializing.has(plugin)) return false;
      this.#entries.add(plugin);
    } finally {
      this.#initializing.delete(plugin);
    }
    return true;
  }
  install(entries: readonly PluginInput[], complete: (added: readonly Plugin[]) => void) {
    const added: Plugin[] = [];
    try {
      for (const entry of entries) {
        const instance = typeof entry === 'function' ? entry() : entry;
        if (this.register(instance)) added.push(instance);
      }
      complete(added);
    } catch (error) {
      for (const instance of added.reverse()) this.remove(instance);
      throw error;
    }
  }
  remove(plugin: Plugin) {
    if (this.#entries.delete(plugin)) this.#deliver(() => plugin.onDestroy(), 'Plugin onDestroy error:');
  }
  compiled(schema: Schema, entries: Iterable<Plugin> = this.#entries) {
    const plugins = [...entries];
    for (const plugin of plugins)
      if (this.#entries.has(plugin) && plugin.onCompile)
        this.#deliver(() => plugin.onCompile!(cloneData(schema), this.#view), 'Plugin onCompile error:');
  }
  get derives() {
    for (const entry of this.#entries) if (entry.deriveCommands) return true;
    return false;
  }
  derive(command: Action, receive: (derived: Action) => void) {
    for (const entry of this.#entries) {
      if (!entry.deriveCommands) continue;
      const actions = entry.deriveCommands(command, this.#view);
      if (!Array.isArray(actions)) throw new WtProtocolError('WT_INVALID_COMMAND');
      for (const action of actions) receive(action);
    }
  }
  committed(change: ChangeSet) {
    if (!this.#entries.size) return;
    const plugins = [...this.#entries];
    for (const entry of plugins)
      if (this.#entries.has(entry) && entry.afterTransaction)
        this.#deliver(() => entry.afterTransaction!(change, this.#view), 'Plugin afterTransaction error:');
  }
  destroy() {
    for (const entry of [...this.#initializing].reverse()) {
      this.#initializing.delete(entry);
      this.#deliver(() => entry.onDestroy(), 'Plugin onDestroy error:');
    }
    for (const entry of [...this.#entries].reverse()) this.remove(entry);
  }
}
