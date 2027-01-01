import type { Updates, ValidationResult } from './calculate.mjs';
import { type Engine } from './engine.mts';
import { immutable, sameData } from './immutable.mts';
import { request } from './request.mts';
import type { Validators } from './validators.mts';

/**
 * Preserve snapshot identity for pure committed checks. The portable graph reports invalidations, including wildcard
 * reads and changed ancestor ranks.
 */
export class ValidationRules<Slice> {
  readonly syncResultCache = new Map<string, ValidationResult>();
  readonly fieldSliceCache = new Map<string, Slice>();
  readonly impureValidationPaths = new Set<string>();
  readonly #engine: Engine;
  readonly #validators: Validators;

  constructor(engine: Engine, validators: Validators) {
    this.#engine = engine;
    this.#validators = validators;
    if (engine.isCompiled()) this.#index();
  }

  #index() {
    const registry = this.#engine.getFunctionRegistry();
    this.impureValidationPaths.clear();
    const { functions } = request(this.#engine.readSession, { validationFunctions: null });
    for (const [path, names] of Object.entries(functions)) {
      if (names.some((name) => registry.get(name)?.pure === false)) this.impureValidationPaths.add(path);
    }
  }

  computeSyncValidation(path: string) {
    return immutable(
      request(this.#engine.readSession, { validate: { path, context: this.#validators.context(path) } }).result,
    );
  }

  read(path: string) {
    if (this.#engine.isInTransaction()) return this.computeSyncValidation(path);
    const entry = this.syncResultCache.get(path);
    if (entry && !this.impureValidationPaths.has(path) && !this.#validators.impure.has(path)) return entry;
    const result = this.computeSyncValidation(path);
    if (entry && sameData(entry, result)) return entry;
    this.syncResultCache.set(path, result);
    return result;
  }

  refresh(change: Updates | null) {
    if (!change || change.metadataChangedPaths?.length || change.membershipChangedPaths?.length) this.#index();
    if (!change) {
      this.syncResultCache.clear();
      this.fieldSliceCache.clear();
      return;
    }
    for (const path of change.deletedPaths ?? []) this.fieldSliceCache.delete(path);
    for (const path of [...(change.deletedPaths ?? []), ...(change.metadataChangedPaths ?? [])])
      this.syncResultCache.delete(path);
    const paths = new Set([
      ...(change.validationChangedPaths ?? []),
      ...this.impureValidationPaths,
      ...this.#validators.impure,
    ]);
    for (const path of paths) {
      this.syncResultCache.delete(path);
      // Do not run a custom callback merely because an unrelated scope
      // changed. Rank-only changes have no value event to refresh the view.
      if (
        change.orderChangedPaths?.length &&
        !change.membershipChangedPaths?.length &&
        !this.impureValidationPaths.has(path) &&
        !this.#validators.impure.has(path)
      )
        this.read(path);
    }
    return paths;
  }
}
