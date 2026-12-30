import { plainRecord } from './delivery.mts';
import { WtProtocolError } from './errors.mts';
import { cloneData } from './immutable.mts';
import type { Schema } from './protocol.mjs';
import { isInput } from './value-input.mts';

// Check the template stack before invoking JSON.stringify. Reusing a template
// in independent branches is legal, a cycle through its own ancestors is not.
export function checkSchemaDepth(schema: Schema) {
  const active = new Set<Schema>();
  function visit(fields: Schema, prefix: string) {
    if (active.size >= 256 || active.has(fields))
      throw new WtProtocolError('COMPILE_INVALID_METADATA', prefix, 'Exceeded schema nesting depth');
    active.add(fields);
    for (const [name, field] of Object.entries(fields)) {
      if (field?.value !== undefined && !isInput(field.value)) {
        const path = prefix + name;
        throw new WtProtocolError('COMPILE_INVALID_METADATA', path, 'Invalid default value', {
          path,
          reason: 'INVALID_DEFAULT_VALUE',
        });
      }
      const item = field?.collection?.itemSchema;
      if (item && typeof item === 'object') visit(item, prefix + name + '[*].');
    }
    active.delete(fields);
  }
  visit(schema, '');
}

function readsToday(rule: unknown) {
  return typeof rule === 'string' && /\bTODAY\b/i.test(rule);
}

export function usesCalendar(schema: Schema): boolean {
  for (const field of Object.values(schema)) {
    const rule = field?.rule;
    const visibility = field?.visibility?.rule;
    if (readsToday(rule) || readsToday(visibility)) return true;
    if (field?.collection?.itemSchema && usesCalendar(field.collection.itemSchema)) return true;
  }
  return false;
}

export function normalizeSchema(schema: Schema, reserve?: (fields: number, rules: number) => void): Schema {
  if (!plainRecord(schema)) throw new WtProtocolError('COMPILE_INVALID_METADATA');
  checkSchemaDepth(schema);
  return normalizeFields(schema, reserve);
}

// Read each enumerable property once, including accessors. A single
// supplied property needs no filtering or second pass over the entries.
function definedProperties(field: object): Record<string, unknown> {
  const entries = Object.entries(field);
  if (entries.length === 1) {
    const [key, value] = entries[0]!;
    return value === undefined ? {} : { [key]: value };
  }
  return Object.fromEntries(entries.filter(([, value]) => value !== undefined));
}

function normalizeFields(schema: Schema, reserve?: (fields: number, rules: number) => void): Schema {
  let rules = 0;
  const fields = Object.entries(schema).map(([path, field]) => {
    if (!plainRecord(field)) throw new WtProtocolError('COMPILE_INVALID_METADATA', path);
    const normalized = definedProperties(field);
    if (Array.isArray(field.value)) normalized.value = cloneData(field.value);
    const collection = schema[path]!.collection;
    if (collection?.itemSchema)
      normalized.collection = { ...collection, itemSchema: normalizeFields(collection.itemSchema) };
    if (normalized.rule) rules++;
    return [path, normalized];
  });
  reserve?.(fields.length, rules);
  return Object.fromEntries(fields);
}
