import { describe, it } from 'vitest';

import type { JsonSchemaCode } from '../src';
import { compile, dialect, extended, field, list, record, ref, rejects } from './fixtures';

describe('closed Draft 2020-12 profile', () => {
  it('requires a closed record root and an exact dialect', () => {
    for (const input of [null, 0, true, false, [], '']) rejects(input, 'schema', '', '');
    rejects({}, 'type', 'type', '');
    rejects({ type: 'string' }, 'type', 'type', '/type');
    rejects({ type: 'object', additionalProperties: false }, 'schema', 'properties', '');
    rejects({ ...record({}), properties: [] }, 'schema', 'properties', '/properties');
    rejects({ ...record({}), $defs: false }, 'schema', '$defs', '/$defs');
    rejects(
      { ...record({}), $schema: 'http://json-schema.org/draft-07/schema#' },
      'dialect',
      '$schema',
      '/$schema',
    );
    compile({ ...record({}), $schema: dialect });
  });

  it('rejects open records and schema-valued extras at every depth', () => {
    for (const [wrap, prefix] of [
      [(value: object) => value, ''],
      [field, '/properties/x'],
      [(value: object) => field(list(value)), '/properties/x/items'],
    ] as const) {
      const open = { type: 'object', properties: {} };
      rejects(wrap(open), 'openObject', 'additionalProperties', prefix);
      rejects(
        wrap({ ...open, additionalProperties: true }),
        'openObject',
        'additionalProperties',
        prefix + '/additionalProperties',
      );
      rejects(
        wrap({ ...open, additionalProperties: { type: 'number' } }),
        'placement',
        'additionalProperties',
        prefix + '/additionalProperties',
      );
      compile(wrap({ ...open, additionalProperties: false }));
    }
  });

  it('distinguishes invalid keyword values from unsupported schemas', () => {
    for (const value of [null, 1, []]) {
      rejects(
        { ...record({}), additionalProperties: value },
        'schema',
        'additionalProperties',
        '/additionalProperties',
      );
      rejects(field({ type: 'string', format: value }), 'schema', 'format', '/properties/x/format');
    }
  });

  it('rejects invalid paths without evaluating field names as keywords', () => {
    for (const key of [
      '',
      'prototype',
      'constructor',
      '__proto__',
      'a~b/c',
      'a.b',
      'x[0]',
      'x-y',
      '0',
      'a'.repeat(129),
      'a") + secret',
    ]) {
      const escaped = key.replaceAll('~', '~0').replaceAll('/', '~1');
      rejects(record({ [key]: { type: 'integer' } }), 'path', key, '/properties/' + escaped);
      rejects(
        { ...record({}), $defs: { [key]: { type: 'integer' } } },
        'path',
        key,
        '/$defs/' + escaped,
      );
    }
    compile(
      record({
        type: { type: 'string' },
        items: { type: 'integer' },
        ['a'.repeat(128)]: { type: 'boolean' },
      }),
    );
  });

  it.each([
    '$id',
    '$anchor',
    '$dynamicRef',
    '$dynamicAnchor',
    '$vocabulary',
    '$comment',
    'prefixItems',
    'contains',
    'minContains',
    'maxContains',
    'unevaluatedItems',
    'unevaluatedProperties',
    'dependencies',
    'dependentSchemas',
    'dependentRequired',
    'propertyNames',
    'patternProperties',
    'minProperties',
    'maxProperties',
    'allOf',
    'anyOf',
    'oneOf',
    'not',
    'if',
    'then',
    'else',
    'contentEncoding',
    'contentMediaType',
    'contentSchema',
    'flags',
    'examples',
    'deprecated',
    'writeOnly',
    'x-other',
    'a~/b',
  ])('rejects unsupported %s, even in an unused definition', (key) => {
    const node = { type: 'string', [key]: true };
    const suffix = '/' + key.replaceAll('~', '~0').replaceAll('/', '~1');
    rejects(field(node), 'keyword', key, '/properties/x' + suffix);
    rejects({ ...record({}), $defs: { Unused: node } }, 'keyword', key, '/$defs/Unused' + suffix);
  });

  it('enforces reference shape, reachability and cycles', () => {
    rejects(ref('A'), 'ref', '$ref', '/$ref');
    for (const $ref of [
      '#',
      'https://example.org',
      '#A',
      '#/$defs/X',
      '#/$defs/A/type',
      '#/$defs/%41',
      42,
    ]) {
      rejects(
        { ...field({ $ref }), $defs: { A: { type: 'string' } } },
        'ref',
        '$ref',
        '/properties/x/$ref',
      );
    }
    rejects(
      { ...field({ ...ref('A'), title: '' }), $defs: { A: { type: 'string' } } },
      'refSibling',
      'title',
      '/properties/x/title',
    );
    rejects({ ...record({}), $defs: { A: ref('A') } }, 'refCycle', '$ref', '/$defs/A/$ref');
    rejects(
      { ...record({}), $defs: { A: ref('B'), B: field(ref('A')) } },
      'refCycle',
      '$ref',
      '/$defs/B/properties/x/$ref',
      ['/$defs/A/$ref'],
    );
    rejects({ ...field(ref('Missing')), z: 1 }, 'ref', '$ref', '/properties/x/$ref');
  });

  it('retains outer use sites for broken edges, sibling keywords and cycles', () => {
    const schema = (edge: object) => ({
      ...field(ref('Row')),
      $defs: { Row: record({ part: ref('Part') }), Part: edge },
    });
    const trace = ['/properties/x/$ref', '/$defs/Row/properties/part/$ref'];
    rejects(schema(ref('Missing')), 'ref', '$ref', '/$defs/Part/$ref', trace);
    rejects(
      schema({ ...ref('Row'), title: '' }),
      'refSibling',
      'title',
      '/$defs/Part/title',
      trace,
    );
    rejects(schema(ref('Part')), 'refCycle', '$ref', '/$defs/Part/$ref', trace);
  });

  it('attributes a bad definition to the first sorted use, including outer references', () => {
    const schema = {
      ...record({ z: ref('Bad'), a: ref('Group') }),
      $defs: {
        Bad: { type: 'string', maxLength: -1 },
        Group: record({ value: ref('Bad') }),
      },
    };
    rejects(schema, 'schema', 'maxLength', '/$defs/Bad/maxLength', [
      '/properties/a/$ref',
      '/$defs/Group/properties/value/$ref',
    ]);
    rejects(
      { ...field(ref('Part')), $defs: { Part: list(extended({})) } },
      'placement',
      'x-welltaut',
      '/$defs/Part/items/x-welltaut',
      ['/properties/x/$ref'],
    );
    rejects(
      field({ type: 'integer', minimum: 'x', title: 42 }),
      'schema',
      'minimum',
      '/properties/x/minimum',
    );
  });

  it('uses deterministic phase and UTF-16 order, including numeric-looking unsupported members', () => {
    rejects({ ...record({}), z: 1, '2': 1, '10': 1 }, 'keyword', '10', '/10');
    rejects(
      record({ z: { type: 'string', minLength: -1 }, a: { type: 'string', minLength: -1 } }),
      'schema',
      'minLength',
      '/properties/a/minLength',
    );
    rejects(
      record({ z: { type: 'boolean', items: {} }, a: { type: 'string', minLength: -1 } }),
      'placement',
      'items',
      '/properties/z/items',
    );
    rejects(
      record({ z: { type: 'boolean', const: 0 }, a: { type: 'string', minLength: -1 } }),
      'schema',
      'minLength',
      '/properties/a/minLength',
    );
  });

  const cases: [unknown, JsonSchemaCode, string, string][] = [
    [false, 'schema', 'x', ''],
    [true, 'schema', 'x', ''],
    [{}, 'type', 'type', ''],
    [{ type: 'array' }, 'schema', 'items', ''],
    [list(false), 'schema', 'items', '/items'],
    [list([{ type: 'number' }]), 'type', 'items', '/items'],
    [list(list({ type: 'number' })), 'type', 'items', '/items'],
    [{ ...list(record({})), uniqueItems: true }, 'placement', 'uniqueItems', '/uniqueItems'],
    [{ ...list({ type: 'integer' }), uniqueItems: 1 }, 'schema', 'uniqueItems', '/uniqueItems'],
    [{ ...list({ type: 'integer' }), minItems: 0.1 }, 'schema', 'minItems', '/minItems'],
    [{ ...list({ type: 'integer' }), maxItems: -1 }, 'schema', 'maxItems', '/maxItems'],
    [{ ...record({}), required: ['missing'] }, 'schema', 'required', '/required/0'],
    [{ ...field({ type: 'integer' }), required: ['x', 'x'] }, 'schema', 'required', '/required/1'],
    [{ type: 'number', minimum: '1' }, 'schema', 'minimum', '/minimum'],
    [
      { type: 'integer', exclusiveMaximum: true },
      'schema',
      'exclusiveMaximum',
      '/exclusiveMaximum',
    ],
    [{ type: 'integer', multipleOf: 0 }, 'schema', 'multipleOf', '/multipleOf'],
    [{ type: 'string', maxLength: -1 }, 'schema', 'maxLength', '/maxLength'],
    [{ type: 'string', format: 'uri' }, 'keyword', 'format', '/format'],
    [{ type: 'string', enum: [] }, 'schema', 'enum', '/enum'],
    [{ type: 'integer', enum: [0, -0] }, 'schema', 'enum', '/enum/1'],
    [{ type: 'integer', enum: [1, null] }, 'conflict', 'enum', '/enum/1'],
    [{ type: 'boolean', const: null }, 'conflict', 'const', '/const'],
    [{ type: 'string', const: [] }, 'schema', 'const', '/const'],
    [{ type: 'string', description: 1 }, 'schema', 'description', '/description'],
    [{ type: 'string', readOnly: 0 }, 'schema', 'readOnly', '/readOnly'],
    [{ type: 'string', title: false }, 'schema', 'title', '/title'],
    [list(extended({})), 'placement', 'x-welltaut', '/items/x-welltaut'],
    [{ ...record({}), 'x-welltaut': {} }, 'placement', 'x-welltaut', '/x-welltaut'],
    [{ type: 'string', $defs: {} }, 'placement', '$defs', '/$defs'],
    [{ type: 'number', $schema: dialect }, 'placement', '$schema', '/$schema'],
  ];
  it.each(cases)('reports %j as %s at %s', (node, code, key, pointer) => {
    rejects(field(node), code, key, '/properties/x' + pointer);
  });
  it('disallows unsupported unions', () => {
    for (const type of [
      'null',
      'any',
      '',
      null,
      [],
      ['null'],
      ['integer', 'number'],
      ['null', 'null'],
      ['null', 'array'],
      ['object', 'null'],
      ['string', 'boolean', 'null'],
    ]) {
      rejects(field({ type }), 'type', 'type', '/properties/x/type');
    }
  });
  it.each([
    'properties',
    'required',
    'additionalProperties',
    'items',
    'minItems',
    'maxItems',
    'uniqueItems',
    'minLength',
    'maxLength',
    'pattern',
    'format',
  ])('rejects misplaced %s', (keyword) => {
    rejects(
      field({ type: 'integer', [keyword]: {} }),
      'placement',
      keyword,
      '/properties/x/' + keyword,
    );
  });
  it.each(['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'])(
    'restricts %s to numbers',
    (keyword) => {
      rejects(
        field({ type: 'string', [keyword]: 1 }),
        'placement',
        keyword,
        '/properties/x/' + keyword,
      );
    },
  );
});
