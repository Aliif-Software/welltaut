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

// Intern children before their parents. Equal subtrees get the same ID whether
// the caller shared an array or supplied equivalent, separate copies.
function schemaSignature(root: object): string | null {
  const definitions = new Map<string, number>();
  const ids = new WeakMap<object, number>();
  function frame(source: object) {
    ids.set(source, -1);
    const keys = Array.isArray(source) ? undefined : Object.keys(source);
    const length = Array.isArray(source) ? source.length : (keys?.length ?? 0);
    const parts: unknown[] = [keys ? 'object' : 'array'];
    return { source, keys, length, parts, index: 0 };
  }
  const stack = [frame(root)];
  while (stack.length) {
    const current = stack[stack.length - 1];
    if (!current) break;
    if (current.index === current.length) {
      const definition = JSON.stringify(current.parts);
      const id = definitions.get(definition) ?? definitions.size;
      definitions.set(definition, id);
      ids.set(current.source, id);
      stack.pop();
      stack[stack.length - 1]?.parts.push([id]);
      continue;
    }
    const i = current.index++;
    const key = current.keys?.[i] ?? String(i);
    let value: unknown = Reflect.get(current.source, key);
    if (value && typeof value === 'object' && 'toJSON' in value && typeof value.toJSON === 'function') {
      value = value.toJSON(key);
    }
    if (current.keys) {
      if (value === undefined || typeof value === 'function' || typeof value === 'symbol') continue;
      current.parts.push(key);
    }
    if (value === null || typeof value !== 'object') {
      current.parts.push(value);
      continue;
    }
    const id = ids.get(value);
    if (id === -1) return null; // Cycle on the current path.
    if (id === undefined) stack.push(frame(value));
    else current.parts.push([id]);
  }
  // JSON escapes literal newlines, so boundaries between definitions are unambiguous.
  return Array.from(definitions.keys()).join('\n');
}

export function serializeSchemaSignature(
  schema: WtSchema | AuthoringSchema | Record<string, AuthoringSchema> | undefined,
): string | null {
  if (schema === undefined) return null;
  try {
    return schemaSignature(schema);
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

export function haveEngineOptionsChanged(prev: EngineOptions | undefined, next: EngineOptions | undefined): boolean {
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

export function extractCompileOptions(options?: NullableCompileOptionsInput): OwnedCompileOptions | undefined {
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
  const prevReg = serializeSchemaSignature(prev);
  const nextReg = serializeSchemaSignature(next);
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

function indexPropValidators(validators?: Readonly<Record<string, CustomValidatorFn>>): Map<string, CustomValidatorFn> {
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
