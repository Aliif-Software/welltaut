import {
  AuthoringSchema,
  CompileOptions,
  CustomValidatorFn,
  WtFunctionRegistration,
  WtPluginInput,
  WtSchema,
  EngineOptions,
  SchemaTransformOptions,
} from '@welltaut/core';

export interface UseWtEngineOptions extends CompileOptions, SchemaTransformOptions {
  readonly engineOptions?: EngineOptions;
  readonly functions?: readonly WtFunctionRegistration[];
  readonly validators?: Readonly<Record<string, CustomValidatorFn>>;
  readonly plugins?: readonly WtPluginInput[];
}

export type OwnedCompileOptions = CompileOptions & SchemaTransformOptions;

interface NullableCompileOptionsInput {
  readonly schemaVersion?: string | undefined;
  readonly schemaRegistry?: Record<string, AuthoringSchema> | undefined;
  readonly allowUnresolvedDependencies?: boolean | undefined;
  readonly positionBindings?: boolean | undefined;
}

export function serializeSchemaSignature(
  schema: WtSchema | AuthoringSchema | undefined,
): string | null {
  if (schema === undefined) return null;
  try {
    return JSON.stringify(schema);
  } catch {
    return null;
  }
}

function shallowRecordEqualIgnoringFunctions(
  left: Readonly<Record<string, unknown>> | undefined,
  right: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) {
    const present = left ?? right;
    return present === undefined || Object.keys(present).every((k) => present[k] === undefined);
  }
  for (const key of Object.keys(left)) {
    const lv = left[key];
    const rv = right[key];
    if (typeof lv === 'function' && typeof rv === 'function') continue;
    if (!Object.is(lv, rv)) return false;
  }
  for (const key of Object.keys(right)) {
    if (!Object.hasOwn(left, key) && right[key] !== undefined) return false;
  }
  return true;
}

export function haveEngineOptionsChanged(
  prev: EngineOptions | undefined,
  next: EngineOptions | undefined,
): boolean {
  if (prev === next) return false;
  if (!prev || !next) {
    const present = (prev ?? next) as Readonly<Record<string, unknown>> | undefined;
    return (
      present !== undefined &&
      Object.keys(present).some(
        (key) =>
          key !== 'clock' &&
          key !== 'idGenerator' &&
          key !== 'onTrace' &&
          key !== 'onQueuedDispatchError' &&
          present[key] !== undefined,
      )
    );
  }
  const {
    clock: _prevClock,
    idGenerator: _prevIdGenerator,
    onTrace: _prevOnTrace,
    onQueuedDispatchError: _prevOnQueuedDispatchError,
    logger: prevLogger,
    decimal: prevDecimal,
    ...prevRest
  } = prev;
  const {
    clock: _nextClock,
    idGenerator: _nextIdGenerator,
    onTrace: _nextOnTrace,
    onQueuedDispatchError: _nextOnQueuedDispatchError,
    logger: nextLogger,
    decimal: nextDecimal,
    ...nextRest
  } = next;
  if (
    !shallowRecordEqualIgnoringFunctions(
      prevRest as Readonly<Record<string, unknown>>,
      nextRest as Readonly<Record<string, unknown>>,
    )
  ) {
    return true;
  }
  return (
    !shallowRecordEqualIgnoringFunctions(
      prevLogger as Readonly<Record<string, unknown>> | undefined,
      nextLogger as Readonly<Record<string, unknown>> | undefined,
    ) ||
    !shallowRecordEqualIgnoringFunctions(
      prevDecimal as Readonly<Record<string, unknown>> | undefined,
      nextDecimal as Readonly<Record<string, unknown>> | undefined,
    )
  );
}

export function extractCompileOptions(
  options?: NullableCompileOptionsInput,
): OwnedCompileOptions | undefined {
  if (!options) return undefined;
  const { schemaVersion, schemaRegistry, allowUnresolvedDependencies, positionBindings } = options;
  if (
    schemaVersion === undefined &&
    schemaRegistry === undefined &&
    allowUnresolvedDependencies === undefined &&
    positionBindings === undefined
  ) {
    return undefined;
  }
  return {
    ...(schemaVersion !== undefined ? { schemaVersion } : {}),
    ...(schemaRegistry !== undefined ? { schemaRegistry } : {}),
    ...(allowUnresolvedDependencies !== undefined ? { allowUnresolvedDependencies } : {}),
    ...(positionBindings !== undefined ? { positionBindings } : {}),
  };
}

export function haveSchemaRegistryChanged(
  prev: Record<string, AuthoringSchema> | undefined,
  next: Record<string, AuthoringSchema> | undefined,
): boolean {
  if (prev === next) return false;
  const prevReg = serializeSchemaSignature(prev as unknown as WtSchema | undefined);
  const nextReg = serializeSchemaSignature(next as unknown as WtSchema | undefined);
  return prevReg === null || nextReg === null || prevReg !== nextReg;
}

export function haveCompileOptionsChanged(
  prev: UseWtEngineOptions | undefined,
  next: UseWtEngineOptions | undefined,
): boolean {
  if (prev === next) return false;
  if (prev?.schemaVersion !== next?.schemaVersion) return true;
  if (prev?.positionBindings !== next?.positionBindings) return true;
  if (prev?.allowUnresolvedDependencies !== next?.allowUnresolvedDependencies) return true;
  return haveSchemaRegistryChanged(prev?.schemaRegistry, next?.schemaRegistry);
}

function indexPropValidators(
  validators?: Readonly<Record<string, CustomValidatorFn>>,
): Map<string, CustomValidatorFn> {
  const byTrimmedName = new Map<string, CustomValidatorFn>();
  if (!validators) return byTrimmedName;
  for (const [name, validate] of Object.entries(validators)) {
    const trimmed = name.trim();
    if (!trimmed) continue;
    byTrimmedName.set(trimmed, validate);
  }
  return byTrimmedName;
}

export function collectChangedPropValidators(
  prevValidators: Readonly<Record<string, CustomValidatorFn>> | undefined,
  nextValidators: Readonly<Record<string, CustomValidatorFn>> | undefined,
): Array<readonly [string, CustomValidatorFn]> {
  if (!nextValidators || nextValidators === prevValidators) return [];
  const prevByTrimmedName = indexPropValidators(prevValidators);
  const collapsedNext = new Map<string, readonly [string, CustomValidatorFn]>();
  const invalidEntries: Array<readonly [string, CustomValidatorFn]> = [];
  for (const [rawName, validate] of Object.entries(nextValidators)) {
    const trimmed = rawName.trim();
    if (!trimmed) {
      invalidEntries.push([rawName, validate]);
      continue;
    }
    collapsedNext.set(trimmed, [rawName, validate]);
  }
  const changed: Array<readonly [string, CustomValidatorFn]> = [...invalidEntries];
  for (const [trimmed, entry] of collapsedNext) {
    if (prevByTrimmedName.get(trimmed) !== entry[1]) {
      changed.push(entry);
    }
  }
  return changed;
}
