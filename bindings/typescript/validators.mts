import type { Input, Schema, Updates, ValidationContext } from './calculate.mjs';
import { type Engine, WtProtocolError } from './engine.mts';
import { cloneData } from './immutable.mts';

export type CustomValidator = (value: Input | undefined, context: { path: string; engine: Engine }) => boolean;
type Outcomes = Record<string, boolean | null>;

/** Cache only host work. Rule ordering, severity, diagnostics and summaries belong to the core. */
export class Validators {
  readonly #engine: Engine;
  readonly #callbacks = new Map<string, CustomValidator>();
  readonly #names = new Map<string, string[]>();
  readonly #cache = new Map<string, Outcomes>();
  readonly impure = new Set<string>();

  constructor(engine: Engine) {
    this.#engine = engine;
  }

  snapshot() {
    const before = new Validators(this.#engine);
    for (const [key, fn] of this.#callbacks) before.#callbacks.set(key, fn);
    // A batch may change the values before the old and new callbacks are compared.
    if (!this.#engine.isInTransaction()) for (const [key, value] of this.#cache) before.#cache.set(key, value);
    return before;
  }

  affected(previous: Validators) {
    const schema = this.#engine.getSchema();
    previous.#index(schema);
    this.#index(schema);
    const paths: string[] = [];
    for (const [path, names] of this.#names) {
      if (names.some((key) => previous.#callbacks.get(key) !== this.#callbacks.get(key))) paths.push(path);
    }
    return paths;
  }

  register(entries: readonly (readonly [string, CustomValidator])[]): void {
    const next = new Map<string, CustomValidator>();
    for (const [name, fn] of entries) {
      const trimmed = name.trim();
      if (!trimmed) throw new WtProtocolError('WT_INVALID_VALIDATOR_NAME', '', 'Validator name cannot be empty');
      next.set(trimmed, fn);
    }
    for (const [name, fn] of next) this.#callbacks.set(name, fn);
    if (this.#engine.isCompiled()) {
      this.#index(this.#engine.getSchema());
      for (const [path, names] of this.#names) {
        if (!names.some((key) => next.has(key))) continue;
        this.#cache.delete(path);
        this.impure.delete(path);
      }
    }
  }

  callback(name: string) {
    return this.#callbacks.get(name.trim());
  }

  has(name: string) {
    return this.#callbacks.has(name.trim()) || ['required', 'requiredTrue', 'email'].includes(name.trim());
  }

  #index(schema: Schema) {
    this.#names.clear();
    for (const [path, field] of Object.entries(schema)) {
      const names = field.validations?.map((v) => v.rule.trim()).filter((key) => this.#callbacks.has(key));
      if (names?.length) this.#names.set(path, names);
    }
  }

  refresh(change: Updates | null) {
    if (!this.#callbacks.size) return;
    if (!change || change.metadataChangedPaths?.length || change.orderChangedPaths?.length) {
      this.#index(this.#engine.getSchema());
      for (const path of this.#cache.keys()) if (!this.#names.has(path)) this.#cache.delete(path);
    }
    if (!change) this.#cache.clear();
    const paths = change
      ? new Set([
          ...Object.keys(change.values),
          ...Object.keys(change.errors),
          ...Object.keys(change.visibilityChanges ?? {}),
          ...(change.metadataChangedPaths ?? []),
          ...(change.deletedPaths ?? []),
          ...(change.replacedFields ?? []),
        ])
      : new Set(this.#names.keys());
    for (const path of paths) {
      this.#cache.delete(path);
      if (!change || !this.#names.has(path)) this.impure.delete(path);
    }
    if (!change)
      for (const path of this.#names.keys()) {
        if (!this.#cache.has(path) && !this.impure.has(path)) this.#evaluate(path);
      }
  }

  #evaluate(path: string, candidate?: Input): Outcomes {
    const entries: Outcomes = Object.create(null);
    const names = this.#names.get(path);
    if (!names) return entries;
    const engine = this.#engine;
    const stored = candidate === undefined;
    let accessed = false;
    if (!stored || engine.isFieldVisible(path)) {
      const field = stored ? engine.explain(path) : undefined;
      if (field?.error) {
        for (const name of names) entries[name] = true;
        return entries;
      }
      const value = stored ? field?.value : candidate;
      for (const name of names) {
        const fn = this.#callbacks.get(name)!;
        try {
          entries[name] =
            fn(cloneData(value), {
              path,
              get engine() {
                accessed = true;
                return engine;
              },
            }) === true;
        } catch (error) {
          if (error instanceof WtProtocolError && error.details.reason === 'previewMutation') throw error;
          engine.logError('Validator "' + name + '" failed', error);
          entries[name] = null;
        }
      }
    }
    if (stored && !engine.isInTransaction()) {
      if (accessed || this.impure.has(path)) this.impure.add(path);
      else this.#cache.set(path, entries);
    }
    return entries;
  }

  invalidate() {
    this.#cache.clear();
  }

  context(path?: string, candidate?: Input, selection?: ReadonlySet<string>): ValidationContext {
    const context: ValidationContext = {};
    if (!this.#names.size) return context;
    if (path !== undefined) {
      if (this.#names.has(path)) {
        const current = candidate === undefined && !this.#engine.isInTransaction() ? this.#cache.get(path) : undefined;
        context.validators = { [path]: current ?? this.#evaluate(path, candidate) };
      }
    } else {
      const all: Record<string, Outcomes> = Object.create(null);
      for (const key of selection ?? this.#names.keys()) {
        if (this.#names.has(key))
          all[key] = (this.#engine.isInTransaction() ? undefined : this.#cache.get(key)) ?? this.#evaluate(key);
      }
      context.validators = all;
    }
    return context;
  }
}
