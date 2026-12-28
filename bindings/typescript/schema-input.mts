import { WtProtocolError } from './errors.mts';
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

export function usesCalendar(schema: Schema): boolean {
  for (const field of Object.values(schema)) {
    if ([field?.rule, field?.visibility?.rule].some((rule) => typeof rule === 'string' && /\bTODAY\b/i.test(rule)))
      return true;
    if (field?.collection?.itemSchema && usesCalendar(field.collection.itemSchema)) return true;
  }
  return false;
}
