import { expect } from 'vitest';

import {
  compileJsonSchema,
  type CompiledJsonSchema,
  type JsonSchemaCode,
  type JsonSchemaIssue,
} from '../src';

export const dialect = 'https://json-schema.org/draft/2020-12/schema';
export const record = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
export const field = (x: unknown) => record({ x });
export const list = (items: unknown) => ({ type: 'array', items });
export const ref = (name: string) => ({ $ref: `#/$defs/${name}` });
export const extended = (options: unknown, type: unknown = 'string') => ({
  type,
  'x-welltaut': options,
});

export function compile(schema: unknown): CompiledJsonSchema {
  const result = compileJsonSchema(schema);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(Object.isFrozen(result)).toBe(true);
  return result.value;
}

export function issue(
  issues: readonly JsonSchemaIssue[],
  code: JsonSchemaCode,
  keyword: string,
  schemaPointer: string,
  instancePointer?: string,
  refTrace?: readonly string[],
) {
  expect(issues).toStrictEqual([
    {
      code,
      keyword,
      schemaPointer,
      message: expect.stringMatching(/\S/),
      ...(instancePointer === undefined ? {} : { instancePointer }),
      ...(refTrace ? { refTrace } : {}),
    },
  ]);
  expect(Object.isFrozen(issues)).toBe(true);
  expect(Object.isFrozen(issues[0])).toBe(true);
  if (refTrace) expect(Object.isFrozen(issues[0]?.refTrace)).toBe(true);
}

export function rejects(
  schema: unknown,
  code: JsonSchemaCode,
  keyword: string,
  pointer: string,
  trace?: readonly string[],
) {
  const result = compileJsonSchema(schema);
  if (result.ok) throw new Error('Unexpected compilation success');
  expect(Object.isFrozen(result)).toBe(true);
  expect(Object.keys(result).sort()).toEqual(['issues', 'ok']);
  issue(result.issues, code, keyword, pointer, undefined, trace);
}
