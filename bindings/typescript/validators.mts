import type { Input, Schema, Updates, ValidationContext } from './calculate.mjs';
import { type Engine, WtProtocolError } from './engine.mts';

export type CustomValidator = (value: Input | undefined, context: { path: string; engine: Engine }) => boolean;
type Outcomes = Record<string, boolean | null>;

/** Cache only host work. Rule ordering, severity, diagnostics and summaries belong to the core. */
export class Validators {
  readonly #engine: Engine;
  readonly #callbacks = new Map<string, CustomValidator>();
  readonly #names = new Map<string, string[]>();
  readonly #cache = new Map<string, Outcomes>();
  readonly #impure = new Set<string>();

  constructor(engine: Engine) {
    this.#engine = engine;
  }

  register(entries: readonly (readonly [string, CustomValidator])[]): void {
    const next = new Map<string, CustomValidator>();
    for (const [name, fn] of entries) {
      const trimmed = name.trim();
      if (!trimmed) throw new WtProtocolError('WT_INVALID_VALIDATOR_NAME', '', 'Validator name cannot be empty');
      next.set(trimmed, fn);
    }
    for (const [name, fn] of next) this.#callbacks.set(name, fn);
    if (this.#engine.isCompiled()) this.refresh(null);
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
        ])
      : new Set(this.#names.keys());
    for (const path of paths) {
      this.#cache.delete(path);
      this.#impure.delete(path);
    }
    if (!change)
      for (const path of this.#names.keys()) {
        if (!this.#cache.has(path) && !this.#impure.has(path)) this.#evaluate(path);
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
      const value = stored ? engine.explain(path).value : candidate;
      for (const name of names) {
        const fn = this.#callbacks.get(name)!;
        try {
          entries[name] =
            fn(structuredClone(value), {
              path,
              get engine() {
                accessed = true;
                return engine;
              },
            }) === true;
        } catch (error) {
          engine.logError('Validator "' + name + '" failed', error);
          entries[name] = null;
        }
      }
    }
    if (stored) {
      if (accessed) this.#impure.add(path);
      else this.#cache.set(path, entries);
    }
    return entries;
  }

  invalidate() {
    this.#cache.clear();
  }

  context(path?: string, candidate?: Input, selection?: ReadonlySet<string>): ValidationContext {
    const context: ValidationContext = { today: this.#engine.today() };
    if (!this.#names.size) return context;
    if (path !== undefined) {
      if (this.#names.has(path)) {
        const current = candidate === undefined ? this.#cache.get(path) : undefined;
        context.validators = { [path]: current ?? this.#evaluate(path, candidate) };
      }
    } else {
      const all: Record<string, Outcomes> = Object.create(null);
      for (const key of selection ?? this.#names.keys()) {
        if (this.#names.has(key)) all[key] = this.#cache.get(key) ?? this.#evaluate(key);
      }
      context.validators = all;
    }
    return context;
  }
}
