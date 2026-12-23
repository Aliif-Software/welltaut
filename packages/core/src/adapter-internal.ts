// Keep the keys private to the package. The global registry lets both module
// formats operate on the same instance without sharing constructors.
declare const hostBrand: unique symbol;
export const ENGINE_INTERNAL_HOST: typeof hostBrand = Symbol.for('welltaut.internalHost.v1') as typeof hostBrand;

declare const draftsBrand: unique symbol;
declare const resetBrand: unique symbol;
declare const ruleBrand: unique symbol;
declare const rebindBrand: unique symbol;
declare const migrateBrand: unique symbol;
declare const compileBrand: unique symbol;
declare const restoreBrand: unique symbol;
declare const attachBrand: unique symbol;
declare const registryRollbackBrand: unique symbol;

export const ATTACH_RESTORED_PLUGINS: typeof attachBrand = Symbol.for(
  'welltaut.adapter.attachPlugins.v1',
) as typeof attachBrand;
export const CAPTURE_REGISTRY_ROLLBACK: typeof registryRollbackBrand = Symbol.for(
  'welltaut.adapter.registryRollback.v1',
) as typeof registryRollbackBrand;
export const RESTORE_OWNED_STATE: typeof restoreBrand = Symbol.for(
  'welltaut.adapter.restore.v1',
) as typeof restoreBrand;
export const COMPILE_WITH_EXTENSIONS: typeof compileBrand = Symbol.for(
  'welltaut.adapter.compile.v1',
) as typeof compileBrand;

export const SUBSCRIBE_DRAFTS: typeof draftsBrand = Symbol.for('welltaut.adapter.drafts.v1') as typeof draftsBrand;
export const SUBSCRIBE_RESET: typeof resetBrand = Symbol.for('welltaut.adapter.reset.v1') as typeof resetBrand;
export const HAS_RULE: typeof ruleBrand = Symbol.for('welltaut.adapter.rule.v1') as typeof ruleBrand;
export const REBIND_HISTORY: typeof rebindBrand = Symbol.for('welltaut.adapter.rebind.v1') as typeof rebindBrand;
export const MIGRATE_HISTORY: typeof migrateBrand = Symbol.for('welltaut.adapter.migrate.v1') as typeof migrateBrand;
