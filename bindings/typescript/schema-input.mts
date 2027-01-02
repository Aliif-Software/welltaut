import { plainRecord } from './delivery.mts';
import { WtProtocolError } from './errors.mts';
import { cloneData } from './immutable.mts';
import type { Schema } from './protocol.mjs';
import { isInput } from './value-input.mts';

// Only declaration properties cross the portable schema boundary. UI annotations
// on structurally typed field objects are local to the authoring application.
const declarationKeys = new Set([
  'value',
  'rule',
  'visibility',
  'validations',
  'precision',
  'group',
  'numericInput',
  'collection',
]);

function readsToday(rule: unknown) {
  return typeof rule === 'string' && /\bTODAY\b/i.test(rule);
}

export function usesCalendar(schema: Schema): boolean {
  for (const field of Object.values(schema)) {
    const rule = field?.rule;
    const visibility = field?.visibility?.rule;
    if (
      readsToday(rule) ||
      readsToday(visibility) ||
      (Array.isArray(field?.validations) && field.validations.some((v) => readsToday(v?.rule)))
    )
      return true;
    if (field?.collection?.itemSchema && prepareSchema(field.collection.itemSchema).calendar) return true;
  }
  return false;
}

export interface PreparedSchema {
  schema: Schema;
  calendar: boolean;
}

// Validate depth/cycles, check default inputs, normalize defined properties
// and detect TODAY() calls in a single traversal of the authoring schema.
export function prepareSchema(
  schema: Schema,
  reserve?: (fields: number, rules: number) => void,
  lintField?: (field: Record<string, unknown>, path: string) => void,
): PreparedSchema {
  if (!plainRecord(schema)) throw new WtProtocolError('COMPILE_INVALID_METADATA');
  const active = new Set<Schema>();
  let calendar = false;
  function visit(source: Schema, prefix: string, top: boolean): Schema {
    if (!plainRecord(source) || active.size >= 256 || active.has(source))
      throw new WtProtocolError('COMPILE_INVALID_METADATA', prefix, 'Exceeded schema nesting depth');
    active.add(source);
    let rules = 0;
    // Build a dictionary directly. Object.fromEntries creates a new object
    // shape for each prefix of a large schema. A null prototype also keeps
    // every supplied key, including __proto__, for declaration validation.
    const fields: Schema = Object.create(null);
    const entries = Object.entries(source);
    for (let i = 0; i < entries.length; i++) {
      const [name, field] = entries[i]!;
      if (!plainRecord(field)) {
        if (lintField) {
          fields[name] = field;
          continue;
        }
        throw new WtProtocolError('COMPILE_INVALID_METADATA', name);
      }
      const normalized = definedProperties(field);
      if (lintField) lintField(normalized, prefix + name);
      else if (normalized.value !== undefined && !isInput(normalized.value)) {
        const path = prefix + name;
        throw new WtProtocolError('COMPILE_INVALID_METADATA', path, 'Invalid default value', {
          path,
          reason: 'INVALID_DEFAULT_VALUE',
        });
      }
      if (Array.isArray(normalized.value)) normalized.value = cloneData(normalized.value);
      const collection = normalized.collection as { itemSchema?: Schema } | undefined;
      if (collection?.itemSchema && typeof collection.itemSchema === 'object') {
        normalized.collection = {
          ...collection,
          itemSchema: visit(collection.itemSchema, prefix + name + '[*].', false),
        };
      }
      if (normalized.rule !== undefined) {
        rules++;
        if (!calendar && readsToday(normalized.rule)) calendar = true;
      }
      const visibility = normalized.visibility as { rule?: unknown } | undefined;
      if (!calendar && Array.isArray(normalized.validations) && normalized.validations.some((v) => readsToday(v?.rule)))
        calendar = true;
      if (!calendar && readsToday(visibility?.rule)) calendar = true;
      fields[name] = normalized;
    }
    active.delete(source);
    if (top) reserve?.(entries.length, rules);
    return fields;
  }
  return { schema: visit(schema, '', true), calendar };
}

export function normalizeSchema(schema: Schema, reserve?: (fields: number, rules: number) => void): Schema {
  return prepareSchema(schema, reserve).schema;
}

// Read each enumerable property once, including accessors. A single
// supplied property needs no filtering or second pass over the entries.
function definedProperties(field: object): Record<string, unknown> {
  const entries = Object.entries(field);
  if (entries.length === 1) {
    const [key, value] = entries[0]!;
    return value === undefined || !declarationKeys.has(key) ? {} : { [key]: value };
  }
  const out: Record<string, unknown> = {};
  for (let i = 0; i < entries.length; i++) {
    const [key, value] = entries[i]!;
    if (value !== undefined && declarationKeys.has(key)) out[key] = value;
  }
  return out;
}
