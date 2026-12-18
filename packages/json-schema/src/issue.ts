import type { JsonSchemaCode, JsonSchemaIssue } from './types';

export interface Site {
  readonly pointer: string;
  readonly trace?: readonly string[];
}

export const root: Site = { pointer: '' };

export function pointer(parent: string, name: string | number): string {
  return parent + '/' + String(name).replaceAll('~', '~0').replaceAll('/', '~1');
}

export function child(parent: Site, name: string | number): Site {
  return { ...parent, pointer: pointer(parent.pointer, name) };
}

const messages: Record<JsonSchemaCode, string> = {
  schema: 'Expected a supported JSON schema or keyword value.',
  dialect: 'Only the Draft 2020-12 schema URI is supported.',
  keyword: 'Unsupported keyword or format.',
  placement: 'Keyword is not supported at this location.',
  type: 'Expected a supported JSON type.',
  path: 'Unsafe or unsupported property name.',
  openObject: 'Every object requires additionalProperties set to false.',
  ref: 'Expected a nonroot, local reference to a named definition.',
  refCycle: 'Recursive references are unsupported.',
  refSibling: 'A reference cannot have sibling keywords.',
  limit: 'Resource limit exceeded.',
  pattern: 'Unsupported or unmatched pattern.',
  precision: 'Value is outside the numeric profile.',
  extension: 'Invalid WellTaut extension.',
  conflict: 'Incompatible declarations.',
  expression: 'Invalid or unresolved WellTaut expression.',
  required: 'Required property is absent.',
  additional: 'Undeclared property.',
  enum: 'Value is outside the enumeration.',
  const: 'Value differs from the constant.',
  bound: 'Value is outside the allowed range.',
  multiple: 'Value is not a multiple of the step.',
  length: 'String length is outside the allowed range.',
  items: 'Array length is outside the allowed range.',
  unique: 'Array contains a duplicate.',
};

// Only the boundary catches these. One refusal ends the operation, including size preflight.
export class Refusal {
  constructor(readonly issues: readonly JsonSchemaIssue[]) {}
}

export function fail(code: JsonSchemaCode, keyword: string, at: Site, instance?: string): never {
  const issue: JsonSchemaIssue = Object.freeze({
    code,
    keyword,
    schemaPointer: at.pointer,
    message: messages[code],
    ...(instance === undefined ? {} : { instancePointer: instance }),
    ...(at.trace ? { refTrace: Object.freeze(at.trace) } : {}),
  });
  throw new Refusal(Object.freeze([issue]));
}

export function invalid(code: JsonSchemaCode, key: string, parent: Site, instance?: string): never {
  fail(code, key, child(parent, key), instance);
}
