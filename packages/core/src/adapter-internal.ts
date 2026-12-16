// Keep the keys private to the package. The global registry lets both module
// formats operate on the same instance without sharing constructors.
declare const draftsBrand: unique symbol;
declare const resetBrand: unique symbol;
declare const ruleBrand: unique symbol;
declare const rebindBrand: unique symbol;
declare const migrateBrand: unique symbol;
declare const compileBrand: unique symbol;

export const COMPILE_WITH_EXTENSIONS: typeof compileBrand = Symbol.for(
  'welltaut.adapter.compile.v1',
) as typeof compileBrand;

export const SUBSCRIBE_DRAFTS: typeof draftsBrand = Symbol.for(
  'welltaut.adapter.drafts.v1',
) as typeof draftsBrand;
export const SUBSCRIBE_RESET: typeof resetBrand = Symbol.for(
  'welltaut.adapter.reset.v1',
) as typeof resetBrand;
export const HAS_RULE: typeof ruleBrand = Symbol.for(
  'welltaut.adapter.rule.v1',
) as typeof ruleBrand;
export const REBIND_HISTORY: typeof rebindBrand = Symbol.for(
  'welltaut.adapter.rebind.v1',
) as typeof rebindBrand;
export const MIGRATE_HISTORY: typeof migrateBrand = Symbol.for(
  'welltaut.adapter.migrate.v1',
) as typeof migrateBrand;
