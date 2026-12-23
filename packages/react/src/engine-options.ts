import {
  AuthoringSchema,
  CompileOptions,
  CustomValidatorFn,
  WtFunctionRegistration,
  WtPluginInput,
  WtSchema,
  EngineOptions,
  ErrorCode,
  WtProtocolError,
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

// Bound generated children independently of the number of scalar entries in a schema.
const MAX_DYNAMIC_READS = 100_000;
// A proxy can also synthesize a matching descriptor. Limit the open path, not array width.
export const MAX_SIGNATURE_DEPTH = 100_000;

function signatureScalarMarker(value: unknown): unknown {
  if (value === undefined) return ['undef'];
  if (typeof value === 'bigint') return ['bigint', String(value)];
  if (typeof value === 'function' || typeof value === 'symbol') return [typeof value];
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return ['num', 'NaN'];
    if (!Number.isFinite(value)) return ['num', value > 0 ? 'Inf' : '-Inf'];
    if (Object.is(value, -0)) return ['num', '-0'];
  }
  return value;
}

// Intern children before their parents. Equal subtrees get the same ID whether
// the caller shared an array or supplied equivalent, separate copies.
function schemaSignature(root: object, plain = false): string | null {
  const definitions = new Map<string, number>();
  const ids = new WeakMap<object, number>();
  const activeReceivers = new Set<object>();
  let dynamicReads = 0;
  let entered = 0;
  function frame(source: object, receiver?: object) {
    // Negative IDs identify open ancestors. Only the plain metadata fallback
    // records back-references. Core validates arrays used as field values.
    entered += 1;
    ids.set(source, -entered);
    if (receiver !== undefined) activeReceivers.add(receiver);
    // Encode present indices and length so sparse arrays cost only their actual entries.
    const array = Array.isArray(source);
    const keys = array
      ? Object.getOwnPropertyNames(source).filter((key) => {
          const index = Number(key);
          return Number.isInteger(index) && index >= 0 && index < source.length && String(index) === key;
        })
      : Object.keys(source);
    // Plain traversal skips toJSON, but a Date stores its time outside its enumerable keys.
    const parts: unknown[] =
      plain && source instanceof Date
        ? ['date', signatureScalarMarker(Date.prototype.getTime.call(source))]
        : array
          ? ['array', source.length]
          : ['object'];
    return { source, receiver, keys, array, parts, index: 0 };
  }
  const stack = [frame(root)];
  while (stack.length) {
    const current = stack[stack.length - 1];
    if (!current) break;
    const key = current.keys[current.index++];
    if (key === undefined) {
      const definition = JSON.stringify(current.parts);
      const id = definitions.get(definition) ?? definitions.size;
      definitions.set(definition, id);
      ids.set(current.source, id);
      if (current.receiver !== undefined) activeReceivers.delete(current.receiver);
      stack.pop();
      stack[stack.length - 1]?.parts.push([id]);
      continue;
    }
    const raw: unknown = Reflect.get(current.source, key);
    let value: unknown = raw;
    let receiver: object | undefined;
    if (
      !plain &&
      raw &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      'toJSON' in raw &&
      typeof raw.toJSON === 'function'
    ) {
      if (activeReceivers.has(raw) || (ids.get(raw) ?? 0) < 0) return null;
      receiver = raw;
      value = raw.toJSON(key);
    }
    if (!current.array && (value === undefined || typeof value === 'function' || typeof value === 'symbol')) continue;
    current.parts.push(key);
    if (value === null || typeof value !== 'object') {
      current.parts.push(signatureScalarMarker(value));
      continue;
    }
    const id = ids.get(value);
    if (!plain && ((id !== undefined && id < 0) || activeReceivers.has(value))) return null;
    if (id === undefined) {
      // A proxy can manufacture a child even when the target has a plain data descriptor.
      const generated = receiver || Object.getOwnPropertyDescriptor(current.source, key)?.value !== raw;
      if (
        stack.length >= (plain ? 2 * MAX_SIGNATURE_DEPTH : MAX_SIGNATURE_DEPTH) ||
        (generated && ++dynamicReads > MAX_DYNAMIC_READS)
      )
        return null;
      stack.push(frame(value, receiver));
    } else current.parts.push([id]);
  }
  // JSON escapes literal newlines, so boundaries between definitions are unambiguous.
  return Array.from(definitions.keys()).join('\n');
}

type SignatureInput = WtSchema | AuthoringSchema | Record<string, AuthoringSchema> | undefined;

export function serializeSchemaSignature(schema: SignatureInput, plain = false): string | null {
  if (schema === undefined) return null;
  try {
    return schemaSignature(schema, plain);
  } catch {
    return null;
  }
}

// A bounded JSON signature can fail for a toJSON hook or a very deep but finite
// value. Compare the underlying data before deciding to discard live edits.
export function observedSignature(schema: SignatureInput): string | null {
  const signature = serializeSchemaSignature(schema);
  if (signature !== null || !schema) return signature;
  const plain = serializeSchemaSignature(schema, true);
  if (plain !== null) return 'plain:' + plain;
  throw new WtProtocolError(ErrorCode.CompileInvalidMetadata, 'Cannot safely compare inline schemas.');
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
  return observedSignature(prev) !== observedSignature(next);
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
